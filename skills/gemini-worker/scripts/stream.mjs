import { spawnAgy } from './spawn-agy.mjs';
import { createInterface } from 'node:readline';
import { createTranscript, summarize } from '../../../shared/worker/result.mjs';
import { killProcessTree } from '../../../shared/worker/runtime.mjs';
import { acquireSlot, rememberSession, sessionReadOnly } from '../../../shared/worker/state.mjs';
import { buildGeminiInvocation, geminiAdapter } from './gemini-adapter.mjs';

const firstFields = new Set(['mode', 'cwd', 'prompt', 'model', 'effort', 'keepSkills', 'denyRules', 'progress']);
const nextFields = new Set(['mode', 'sessionId', 'readOnly', 'prompt']);

function parseRequest(line, sessionId, readOnly) {
  const request = JSON.parse(line);
  if (!request || typeof request !== 'object' || typeof request.prompt !== 'string' || !request.prompt.trim()) {
    throw new Error('Expected a non-empty prompt.');
  }
  const allowed = sessionId ? nextFields : firstFields;
  for (const key of Object.keys(request)) {
    if (!allowed.has(key)) throw new Error('Unsupported stream field: ' + key);
  }
  if (sessionId) {
    if (request.mode !== 'resume' || request.sessionId !== sessionId || request.readOnly !== readOnly) {
      throw new Error('Expected resume with the same sessionId and readOnly value.');
    }
  } else if (!['analyze', 'execute'].includes(request.mode)) {
    throw new Error('Start a stream with analyze or execute.');
  }
  return request;
}

export function runStream({
  input = process.stdin, output = process.stdout, diagnostics = process.stderr,
  spawnFn = spawnAgy, idleMs = 120000, env = process.env, checkTurn
} = {}) {
  const client = createInterface({ input, terminal: false, crlfDelay: Infinity });
  let child, release, options, invocation, sessionId, turn, idle, progress, grace;
  let closing = false;
  let failed = false;
  let finished;
  const done = new Promise(resolve => { finished = resolve; });

  function cleanup(code) {
    clearTimeout(grace);
    clearTimeout(idle);
    clearInterval(progress);
    input.off('close', clientClosed);
    client.close();
    input.pause();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    output.off('error', interrupt);
    output.off('close', interrupt);
    release?.();
    finished(code);
  }

  function close(force = false) {
    if (closing) return;
    closing = true;
    clearTimeout(idle);
    clearInterval(progress);
    if (!child) return cleanup(failed ? 1 : 0);
    child.stdin.end();
    if (force || turn) killProcessTree(child);
    else grace = setTimeout(() => killProcessTree(child), 5000);
  }

  function clientClosed() {
    if (closing) return;
    if (turn) fail(new Error('Client disconnected during an active turn. Inspect changes before resuming.'));
    else close();
  }

  function interrupt() {
    if (closing) return;
    failed = true;
    close(true);
  }

  function fail(error) {
    if (failed) return;
    failed = true;
    output.write(JSON.stringify({ ok: false, outcome: 'failed', error: error.message }) + '\n');
    close();
  }

  function complete(exitCode, aborted = false) {
    checkTurn?.();
    clearInterval(progress);
    const parsed = turn.transcript.finish();
    const summary = summarize(invocation, parsed, {
      exitCode, durationMs: Date.now() - turn.start, stderr: turn.stderr,
      hits: Math.max(...turn.hits), aborted
    });
    if (exitCode === 0 && !closing) delete summary.exitCode;
    summary.firstEventMs = turn.firstEventMs;
    summary.toolCalls = turn.tools.size;
    turn = null;
    if (summary.outcome === 'completed') {
      if (!parsed.sessionId) throw new Error('Missing stream session ID.');
      if (!sessionId) {
        sessionId = parsed.sessionId;
        rememberSession('gemini', invocation, sessionId);
      }
    }
    output.write(JSON.stringify(summary) + '\n');
    if (summary.outcome !== 'completed') {
      failed = true;
      close(aborted);
    } else if (!closing) {
      idle = setTimeout(close, idleMs);
    }
  }

  function receive(line, channel) {
    if (!turn || failed || !line.trim()) return;
    turn.lastActivity = Date.now();
    let message;
    if (channel === 0) {
      turn.firstEventMs ??= turn.lastActivity - turn.start;
      message = turn.transcript.push(line);
    } else {
      turn.stderr = (turn.stderr + line + '\n').slice(-4000);
      message = line;
    }
    if (geminiAdapter.isModelAtCapacityText(message) && ++turn.hits[channel] >= invocation.capacityThreshold) {
      complete(null, true);
    } else if (turn.completed) {
      complete(0);
    }
  }

  function start() {
    release = acquireSlot('gemini').release;
    invocation = buildGeminiInvocation(options, env);
    child = spawnFn(invocation.command, invocation.args, {
      cwd: invocation.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.once('close', code => {
      closing = true;
      if (turn && !failed) complete(code);
      cleanup(failed || code !== 0 ? 1 : 0);
    });
    for (const [channel, stream] of [child.stdout, child.stderr].entries()) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', line => {
        try { receive(line, channel); } catch (error) { fail(error); }
      }).on('error', fail);
    }
    // Let readline flush a final result before EOF. A destroyed pipe can skip 'end'.
    child.stdout.once('end', close);
    child.stdout.once('close', close);
  }

  function consume(result, event) {
    const step = event.step_update;
    const id = event.result?.conversation_id ?? step?.conversation_id ?? event.conversation_id;
    if (id != null) {
      if (typeof id !== 'string' || !id || /^-|\s/.test(id) || (turn.id && id !== turn.id)) {
        throw new Error('Unexpected conversation ID from AGY.');
      }
      turn.id = id;
    }
    if (step?.step_type === 'tool') turn.tools.add(step.step_index);
    const error = geminiAdapter.consume(result, event);
    turn.completed = result.completed;
    return error;
  }

  function send(line) {
    if (closing || !line.trim()) return;
    checkTurn?.();
    if (turn) throw new Error('Wait for the current result before sending another request.');
    clearTimeout(idle);
    const request = parseRequest(line, sessionId, invocation?.readOnly);
    if (!child) {
      options = request;
      start();
    } else {
      if (sessionReadOnly('gemini', invocation.cwd, sessionId) !== invocation.readOnly) {
        throw new Error('Session access changed. Open a new process.');
      }
      invocation = buildGeminiInvocation({ ...options, ...request, cwd: invocation.cwd, effort: invocation.effort }, env);
    }
    const startTime = Date.now();
    turn = {
      start: startTime, lastActivity: startTime, transcript: createTranscript(consume),
      id: sessionId, tools: new Set(), hits: [0, 0], stderr: ''
    };
    if (options.progress) {
      progress = setInterval(() => diagnostics.write(JSON.stringify({
        provider: 'gemini', mode: invocation.mode, elapsedMs: Date.now() - turn.start,
        idleMs: Date.now() - turn.lastActivity, events: turn.transcript.events, toolCalls: turn.tools.size
      }) + '\n'), 60000);
    }
    child.stdin.write(invocation.stdinPayload);
  }

  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  output.once('error', interrupt);
  output.once('close', interrupt);
  input.once('close', clientClosed);
  client.on('line', line => {
    try { send(line); } catch (error) { fail(error); }
  }).on('close', clientClosed).on('error', fail);
  idle = setTimeout(close, idleMs);
  return done;
}
