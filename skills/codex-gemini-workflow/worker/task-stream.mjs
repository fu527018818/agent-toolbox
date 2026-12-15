import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { createTranscript, summarize } from '../../../shared/worker/result.mjs';
import { acquireSlot, rememberSession, sessionReadOnly } from '../../../shared/worker/state.mjs';
import { bindCodexTurn } from '../scripts/codex-turn.mjs';
import { buildGeminiInvocation, geminiAdapter } from './gemini-adapter.mjs';
import { spawnAgy } from './spawn-agy.mjs';

const EFFORTS = new Set(['low', 'medium', 'high']);

// AGY reports cumulative counters. Never attribute an unknown delta to a turn.
function turnUsage(current, previous) {
  if (previous === undefined) return current;
  if (!current || !previous) return null;
  const delta = {};
  for (const [key, value] of Object.entries(current)) {
    const before = previous[key];
    if (Number.isSafeInteger(value) && Number.isSafeInteger(before) && value >= before) delta[key] = value - before;
  }
  return Object.keys(delta).length ? delta : null;
}

// Private to the bound Windows Worker. Exiting it also closes the Job handle,
// including on a broken parent pipe or while a descendant holds AGY's pipes.
export function serveTask(validateRequest) {
  if (!isMainEntry(new URL('./run-gemini.mjs', import.meta.url).href) ||
      process.env.CODEX_GEMINI_CHILD !== 'worker' || !process.send) throw new Error('Internal Worker only.');
  const env = { ...process.env, CODEX_GEMINI_CHILD: 'agy' };
  let binding, child, settings, session, active, round, usage, lastTurn;
  let closing = false, stopped = false, reusable = false;

  function end(message, code) {
    if (stopped) return;
    stopped = true;
    clearInterval(active?.timer);
    if (!process.connected) process.exit(1);
    process.send(message, () => process.exit(code));
  }
  function fail(error) {
    end({ type: 'failure', reason: error.message }, 1);
  }
  function send(message) {
    if (!process.connected) process.exit(1);
    process.send({ ...message, round }, error => { if (error) process.exit(1); });
  }

  function consume(result, event) {
    if (!event?.event || typeof event.event !== 'string') throw new Error('Invalid AGY event.');
    for (const id of [event.conversation_id, event.step_update?.conversation_id, event.result?.conversation_id]) {
      if (id == null) continue;
      if (typeof id !== 'string' || !id || /^-|\s/.test(id) || (session && session !== id)) {
        throw new Error('missing_or_changed_session');
      }
      session = id;
    }
    const error = geminiAdapter.consume(result, event);
    active.complete = result.completed;
    return error;
  }

  function receive(line, diagnostic) {
    if (stopped || !line.trim()) return;
    if (diagnostic && geminiAdapter.isModelAtCapacityText(line)) throw new Error('model_at_capacity');
    if (!active) {
      if (!diagnostic) throw new Error('Unexpected AGY output between requests.');
      return;
    }
    const { transcript, invocation, started, timer } = active;
    active.lastActivity = Date.now();
    if (diagnostic) {
      active.stderr = (active.stderr + line + '\n').slice(-4000);
      return;
    }
    const count = transcript.events;
    const error = transcript.push(line);
    if (geminiAdapter.isModelAtCapacityText(error)) throw new Error('model_at_capacity');
    if (count === transcript.events) throw new Error('Malformed AGY output.');
    if (!active.complete) return;
    binding.check();
    if (stopped) return;
    clearInterval(timer);
    const parsed = transcript.finish();
    parsed.events = transcript.events;
    parsed.idleMs = 0;
    const result = summarize(invocation, parsed, {
      live: true, durationMs: Date.now() - started, stderr: active.stderr
    });
    if (result.ok && (!parsed.sessionId || parsed.sessionId !== session)) throw new Error('missing_or_changed_session');
    if (result.ok && parsed.numTurns != null) {
      if (!Number.isSafeInteger(parsed.numTurns) || parsed.numTurns <= (lastTurn ?? 0)) {
        throw new Error('Stale AGY result.');
      }
      lastTurn = parsed.numTurns;
    }
    if (result.ok) rememberSession('gemini', invocation, session);
    result.usage = turnUsage(parsed.usage, usage);
    usage = parsed.usage;
    reusable = result.outcome === 'completed';
    active = undefined;
    send({ type: 'result', result });
  }

  function launch(invocation) {
    // acquireSlot releases on the dedicated Worker's exit, even on cancellation.
    acquireSlot('gemini');
    child = spawnAgy(invocation.command, invocation.args, {
      cwd: invocation.cwd, env, windowsHide: true, stdio: 'pipe'
    });
    child.once('spawn', () => send({ type: 'activity', agyStarts: 1, agyReuses: 0 }));
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.once('exit', code => {
      if (!closing) fail(new Error('AGY exited unexpectedly (' + code + '). Inspect partial edits.'));
    });
    child.once('close', code => {
      if (!closing || code !== 0) return fail(new Error('AGY shutdown failed (' + code + '). Inspect partial edits.'));
      end({ type: 'closed', exitCode: code }, 0);
    });
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on('error', fail);
      lines.on('line', line => {
        try { receive(line, stream === child.stderr); } catch (error) { fail(error); }
      });
    }
    child.stdout.once('close', () => {
      if (!closing) fail(new Error('AGY output closed unexpectedly. Inspect partial edits.'));
    });
  }

  function request(message) {
    if (stopped) return;
    binding.check();
    if (stopped) return;
    if (active || closing) throw new Error('Wait for the current Gemini result.');
    if (message.type === 'close' && child) {
      closing = true;
      child.stdin.end();
      // A stuck CLI or inherited pipe must not hold the job and its slot.
      setTimeout(() => fail(new Error('AGY shutdown timed out. Inspect partial edits.')), 2000).unref();
      return;
    }
    if (message.type !== 'request' || !Number.isSafeInteger(message.round) || message.round < 1) {
      throw new Error('Invalid task request.');
    }
    const options = message.request;
    validateRequest(options);
    const { mode, sessionId, prompt, ...fixed } = options;
    const collaborativeWrite = options.workflowMode === 'collaborate' && options.taskAction === 'execute' &&
      options.readOnly === false && !options.effort && (mode !== 'execute' || sessionId === undefined);
    const readOnlyAnalyze = options.workflowMode === 'delegate' && options.taskAction === 'analyze' &&
      options.readOnly === true && EFFORTS.has(options.effort) && (mode !== 'analyze' || sessionId === undefined);
    if ((!collaborativeWrite && !readOnlyAnalyze) ||
        options.capacityThreshold !== 1 || options.progress !== true || !options.outputSchema ||
        options.model || options.dryRun || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('Expected a collaborative write or read-only analyze request.');
    }
    const invocation = buildGeminiInvocation(options, env);
    const reuse = Boolean(child);
    if (!reuse) {
      if (readOnlyAnalyze && (mode !== 'analyze' || sessionId !== undefined || message.round !== 1)) {
        throw new Error('Expected an initial read-only analyze request.');
      }
      settings = fixed;
      session = invocation.sessionId;
      launch(invocation);
    } else if (!reusable || message.round !== round + 1 || !isDeepStrictEqual(fixed, settings) ||
        mode !== 'resume' || sessionId !== session ||
        sessionReadOnly('gemini', invocation.cwd, session) !== invocation.readOnly) {
      throw new Error('Gemini task settings, session or permissions changed.');
    }
    round = message.round;
    const started = Date.now();
    const transcript = createTranscript(consume);
    active = { invocation, transcript, started, lastActivity: started, stderr: '' };
    active.timer = setInterval(() => {
      send({ type: 'activity', events: transcript.events, toolCalls: transcript.toolCalls, toolFailures: transcript.toolFailures,
        elapsedMs: Date.now() - started, idleMs: Date.now() - active.lastActivity });
    }, 60000);
    // Process queued disconnects and cancellation after synchronous Windows shell probes.
    setImmediate(() => {
      binding.check();
      if (stopped || !process.connected) return;
      child.stdin.write(invocation.stdinPayload, 'utf8');
      if (reuse) send({ type: 'activity', agyStarts: 0, agyReuses: 1 });
    });
  }

  process.once('disconnect', () => process.exit(1));
  process.on('error', fail);
  try { binding = bindCodexTurn(process.argv.slice(2), () => fail(new Error('user_interrupt'))); }
  catch (error) { return fail(error); }
  process.on('message', message => {
    if (message?.type === 'cancel') process.exit(1);
    try { request(message); } catch (error) { fail(error); }
  });
}
