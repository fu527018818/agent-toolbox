import fs from 'node:fs';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { createTranscript, summarize } from '../../../shared/worker/result.mjs';
import { killProcessTree } from '../../../shared/worker/runtime.mjs';
import { acquireSlot, rememberSession, sessionReadOnly } from '../../../shared/worker/state.mjs';
import { geminiAdapter } from './gemini-adapter.mjs';
import { spawnAgy } from './spawn-agy.mjs';

export const MAX_IDLE_MS = 120000;
const SAFETY_IDLE_MARGIN_MS = 5000;
const MAX_SAFETY_IDLE_MS = MAX_IDLE_MS + SAFETY_IDLE_MARGIN_MS;
const GRACE_CLOSE_MS = 3000;
const runGeminiUrl = new URL('./run-gemini.mjs', import.meta.url).href;

const isValidSessionId = id => typeof id === 'string' && Boolean(id) && !/^-|\s/.test(id);

function normalizeIdleMs(value, fallback = MAX_SAFETY_IDLE_MS, max = MAX_SAFETY_IDLE_MS) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error('Invalid idleTimeoutMs.');
  }
  return value;
}

function assertReadOnlyStreamCaller({ spawnFn, ipc, bindTurn }) {
  if (['sdk', 'agy'].includes(process.env.CODEX_GEMINI_CHILD)) {
    throw new Error('Workflow children cannot delegate.');
  }
  const production = spawnFn === spawnAgy || ipc === process;
  if (!production) return false;
  if (!isMainEntry(runGeminiUrl) || process.env.CODEX_GEMINI_CHILD !== 'worker' ||
      process.platform !== 'win32' || process.argv[2] !== '--codex-turn' ||
      process.argv[5] !== '--reuse-readonly' || process.argv.length !== 6 ||
      !process.connected) {
    throw new Error('Internal Worker only. Use @gemini in Codex App.');
  }
  if (typeof bindTurn !== 'function') {
    throw new Error('Reusable read-only worker requires a real Codex turn binding.');
  }
  return true;
}

function realCwdKey(cwd) {
  const resolved = fs.realpathSync.native(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function configSignature(options, invocation) {
  return JSON.stringify({
    cwd: realCwdKey(invocation.cwd),
    effort: options.effort ?? null,
    model: options.model ? String(options.model) : null,
    outputSchema: options.outputSchema ? String(options.outputSchema).trim() : null,
    denyRules: Array.isArray(options.denyRules) ? options.denyRules.map(item => String(item ?? '').trim()).filter(Boolean) : [],
    capacityThreshold: invocation.capacityThreshold,
    sandbox: options.sandbox !== false
  });
}

export function validateReadOnlyReuseRequest(options, boundSessionId) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Expected a JSON request object.');
  }
  const { workflowMode, taskAction, mode, readOnly } = options;
  if (workflowMode !== 'delegate' || taskAction !== 'analyze' || readOnly !== true ||
      options.keepSkills !== true || options.rawPrompt !== false || options.sandbox === false ||
      options.keepMcp || options.addDir || options.allowCommands || options.dangerouslyBypass ||
      options.dryRun) {
    throw new Error('Invalid read-only reusable workflow request.');
  }
  if (!boundSessionId) {
    if (mode !== 'analyze' || options.sessionId != null) {
      throw new Error('Reusable read-only worker must start with analyze.');
    }
  } else if (mode !== 'resume' || options.sessionId !== boundSessionId) {
    throw new Error('Reusable read-only follow-up requires matching sessionId.');
  }
}

function sendIpc(ipc, message) {
  if (!ipc || ipc.connected === false || typeof ipc.send !== 'function') return Promise.resolve(false);
  return new Promise(resolve => {
    try {
      ipc.send(message, error => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}

function withReuseMetadata(summary, processReused) {
  summary.processReused = processReused;
  summary.usageScope = 'session_cumulative';
  if (summary.numTurns != null) summary.numTurnsScope = 'session_cumulative';
  return summary;
}

export function runReadOnlyStream({
  env = process.env,
  spawnFn = spawnAgy,
  bindTurn,
  ipc = process,
  stdin = ipc === process ? process.stdin : null,
  idleMs = MAX_SAFETY_IDLE_MS
} = {}) {
  const production = assertReadOnlyStreamCaller({ spawnFn, ipc, bindTurn });
  let effectiveIdleMs = normalizeIdleMs(idleMs);
  let child = null;
  let slot = null;
  let turn = null;
  let boundSignature = null;
  let boundSessionId = null;
  let initSeen = false;
  let activeTurn = null;
  let idleTimer = null;
  let graceTimer = null;
  let closing = false;
  let deferFinish = false;
  let interrupted = false;
  let finished = false;
  let finalCode = 0;
  let tails = ['', ''];

  const { promise: done, resolve: resolveDone } = Promise.withResolvers();

  function clearIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function scheduleIdleTimer() {
    clearIdleTimer();
    if (closing || activeTurn) return;
    idleTimer = setTimeout(() => {
      void shutdown(false);
    }, effectiveIdleMs);
  }

  function clearTurnTimer(entry) {
    if (!entry) return;
    clearInterval(entry.progressTimer);
    entry.progressTimer = null;
  }

  function finishProcess(code) {
    if (finished) return;
    finished = true;
    clearIdleTimer();
    clearTimeout(graceTimer);
    graceTimer = null;
    clearTurnTimer(activeTurn);
    activeTurn = null;
    ipc.off?.('message', onMessage);
    ipc.off?.('disconnect', onDisconnect);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    stdin?.off?.('end', onStdinClose);
    stdin?.off?.('close', onStdinClose);
    stdin?.off?.('error', onStdinClose);
    stdin?.pause?.();
    try { turn?.close(); } catch { /* best-effort cleanup */ }
    turn = null;
    try { slot?.release(); } catch { /* best-effort cleanup */ }
    slot = null;
    if (ipc === process && process.connected) {
      try { process.disconnect(); } catch { /* ignore */ }
    }
    resolveDone(code);
  }

  async function shutdown(force = false, code = finalCode) {
    if (closing) return done;
    closing = true;
    finalCode = code;
    clearIdleTimer();
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
      if (activeTurn && !activeTurn.settled) {
        await completeActiveTurn({
          exitCode: child?.exitCode ?? code,
          error: activeTurn.error,
          aborted: activeTurn.aborted,
          childExited: true
        });
        return done;
      }
      finishProcess(finalCode);
      return done;
    }
    try { child.stdin?.end(); } catch { /* ignore */ }
    if (force || activeTurn) {
      killProcessTree(child);
    } else {
      graceTimer = setTimeout(() => {
        if (child && child.pid && child.exitCode === null && child.signalCode === null) killProcessTree(child);
      }, GRACE_CLOSE_MS);
      graceTimer.unref?.();
    }
    return done;
  }

  function stopChildAndRelease(force = true) {
    closing = true;
    deferFinish = true;
    clearIdleTimer();
    const waitExit = new Promise(resolve => {
      if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('close', () => resolve());
    });
    if (child && child.pid && child.exitCode === null && child.signalCode === null) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      if (force) killProcessTree(child);
      else {
        graceTimer = setTimeout(() => {
          if (child && child.pid && child.exitCode === null && child.signalCode === null) killProcessTree(child);
        }, GRACE_CLOSE_MS);
        graceTimer.unref?.();
      }
    }
    return waitExit.then(() => {
      clearTimeout(graceTimer);
      graceTimer = null;
      try { slot?.release(); } catch { /* best-effort cleanup */ }
      slot = null;
    });
  }

  function interruptNow() {
    if (interrupted) return;
    interrupted = true;
    finalCode = 1;
    if (activeTurn) {
      activeTurn.interrupted = true;
      activeTurn.error ??= new Error('Codex interrupted this turn. Inspect changes before resuming.');
    }
    void shutdown(true, 1);
  }

  function onSignal() {
    interruptNow();
  }

  function onDisconnect() {
    void shutdown(true, activeTurn ? 1 : finalCode);
  }

  function onStdinClose() {
    if (closing) return;
    if (activeTurn && !activeTurn.settled) {
      activeTurn.error ??= new Error('Managed worker stdin disconnected.');
      void shutdown(true, 1);
      return;
    }
    void shutdown(false, finalCode);
  }

  function consumeEvent(result, event) {
    if (event.event === 'init') {
      const id = event.conversation_id;
      if (!isValidSessionId(id)) {
        activeTurn.protocolError = new Error('Invalid conversation ID in AGY init event.');
        return activeTurn.protocolError.message;
      }
      if (boundSessionId && id !== boundSessionId) {
        activeTurn.protocolError = new Error('AGY conversation ID changed during reused session.');
        return activeTurn.protocolError.message;
      }
      initSeen = true;
      boundSessionId = id;
    }

    if (event.event === 'result') {
      if (!event.result || typeof event.result !== 'object' || Array.isArray(event.result)) {
        activeTurn.protocolError = new Error('AGY emitted a result event without a valid payload.');
        return activeTurn.protocolError.message;
      }
    }

    if (event.event === 'error' && !geminiAdapter.isModelAtCapacityText(event.message)) {
      const detail = typeof event.message === 'string' && event.message.trim()
        ? event.message.trim()
        : 'AGY emitted a terminal error event.';
      activeTurn.protocolError = new Error(detail);
      return detail;
    }

    const eventId = event.event === 'result' ? event.result?.conversation_id
      : event.event === 'step_update' ? event.step_update?.conversation_id
      : event.event === 'init' ? event.conversation_id : undefined;
    if (eventId != null) {
      if (!isValidSessionId(eventId)) {
        activeTurn.protocolError = new Error('Invalid conversation ID from AGY.');
        return activeTurn.protocolError.message;
      }
      if (boundSessionId && eventId !== boundSessionId) {
        activeTurn.protocolError = new Error('AGY conversation ID drifted during reused session.');
        return activeTurn.protocolError.message;
      }
      boundSessionId ??= eventId;
    }

    const error = geminiAdapter.consume(result, event);
    if (event.event === 'result' && event.result) {
      activeTurn.sawResult = true;
    }
    return error;
  }

  async function completeActiveTurn({ exitCode, error, aborted = false, childExited = false }) {
    const entry = activeTurn;
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTurnTimer(entry);
    activeTurn = null;

    let turnError = error ?? entry.protocolError ?? entry.error ?? null;
    if (!turnError && !aborted && !entry.interrupted) {
      try { turn?.check(); } catch (cause) { turnError = cause; }
    }
    if (entry.interrupted || interrupted) {
      const summary = withReuseMetadata({
        ok: false,
        outcome: 'failed',
        mode: entry.invocation.mode,
        effort: entry.invocation.effort,
        readOnly: true,
        exitCode: exitCode ?? 1,
        abortedReason: 'user_interrupt',
        sessionId: boundSessionId,
        durationMs: Date.now() - entry.started,
        lastMessage: '',
        usage: null,
        error: 'Codex interrupted this turn. Inspect changes before resuming.',
        errors: ['Codex interrupted this turn. Inspect changes before resuming.']
      }, entry.processReused);
      if (!childExited) {
        await stopChildAndRelease(true);
      } else {
        try { slot?.release(); } catch { /* best-effort cleanup */ }
        slot = null;
      }
      await sendIpc(ipc, { type: 'result', requestId: entry.requestId, code: 1, result: summary, reusable: false });
      finishProcess(1);
      return;
    }

    const parsed = entry.transcript.finish();
    if (entry.invocation.workflowMode) {
      parsed.events = entry.transcript.events;
      parsed.idleMs = Date.now() - entry.lastActivity;
    }
    if (!turnError && !aborted && !initSeen) {
      turnError = new Error('Missing init event from AGY stream.');
    }
    if (!turnError && !aborted && entry.sawResult && (!isValidSessionId(parsed.sessionId) || parsed.sessionId !== boundSessionId)) {
      turnError = new Error('Missing or changed AGY conversation ID.');
    }

    const summary = withReuseMetadata(summarize(entry.invocation, parsed, {
      exitCode: turnError ? (exitCode && exitCode !== 0 ? exitCode : 1) : exitCode,
      durationMs: Date.now() - entry.started,
      stderr: entry.stderr,
      error: turnError,
      hits: Math.max(...entry.hits),
      aborted
    }), entry.processReused);

    if (summary.ok && summary.sessionId) {
      rememberSession(geminiAdapter.provider, entry.invocation, summary.sessionId);
    }

    const canReuse = !closing && !interrupted && !childExited && !turnError && !aborted &&
      summary.ok === true && summary.outcome === 'completed' &&
      initSeen && isValidSessionId(boundSessionId) && summary.sessionId === boundSessionId &&
      child && child.exitCode === null && child.signalCode === null &&
      child.stdin && !child.stdin.destroyed && child.stdin.writable &&
      child.stdout && !child.stdout.destroyed && !child.stdout.readableEnded;

    const code = summary.ok ? 0 : 1;
    if (!canReuse) {
      finalCode = code;
      if (!childExited) {
        // Ensure AGY is terminated and slot released before reporting a non-reusable result.
        await stopChildAndRelease(true);
      } else {
        try { slot?.release(); } catch { /* best-effort cleanup */ }
        slot = null;
      }
      await sendIpc(ipc, { type: 'result', requestId: entry.requestId, code, result: summary, reusable: false });
      finishProcess(code);
      return;
    }

    const sent = await sendIpc(ipc, { type: 'result', requestId: entry.requestId, code: 0, result: summary, reusable: true });
    if (!sent) {
      void shutdown(true, 1);
      return;
    }
    scheduleIdleTimer();
  }

  function handleLine(line, channel, fromClose = false) {
    if (!activeTurn) {
      const trimmed = line.trim();
      if (!trimmed || closing) return;
      if (channel === 1) {
        if (geminiAdapter.isModelAtCapacityText(trimmed)) void shutdown(true, 1);
        return;
      }
      let event;
      try { event = JSON.parse(trimmed); } catch { return; }
      if (event?.event === 'error' || geminiAdapter.isModelAtCapacityText(event?.message ?? '')) {
        void shutdown(true, 1);
      }
      return;
    }

    const entry = activeTurn;
    if (entry.settled) return;
    entry.lastActivity = Date.now();
    let message;
    if (channel === 0) {
      message = entry.transcript.push(line);
    } else {
      entry.stderr = (entry.stderr + line + '\n').slice(-4000);
      message = line;
    }

    if (!entry.aborted && geminiAdapter.isModelAtCapacityText(message)) {
      if (++entry.hits[channel] >= entry.invocation.capacityThreshold) {
        entry.aborted = true;
        if (!fromClose) {
          closing = true;
          killProcessTree(child);
        } else {
          void completeActiveTurn({ exitCode: null, aborted: true, childExited: true });
        }
        return;
      }
    }

    if (entry.protocolError) {
      void completeActiveTurn({ exitCode: 1, error: entry.protocolError, childExited: fromClose });
      return;
    }

    if (entry.sawResult && !entry.aborted && !fromClose) {
      void completeActiveTurn({ exitCode: 0, childExited: false });
    }
  }

  function attachChild(proc) {
    let stdoutEnded = false;
    function onStdoutEnded() {
      if (stdoutEnded) return;
      stdoutEnded = true;
      if (tails[0]) {
        const tail = tails[0];
        tails[0] = '';
        handleLine(tail, 0, true);
      }
      if (activeTurn && !activeTurn.settled) {
        if (!activeTurn.sawResult && !activeTurn.aborted && !activeTurn.protocolError) {
          activeTurn.error ??= new Error('AGY stdout closed before completing the turn.');
        }
        void completeActiveTurn({
          exitCode: proc.exitCode ?? (activeTurn.sawResult ? 0 : 1),
          error: activeTurn.error,
          aborted: activeTurn.aborted,
          childExited: proc.exitCode !== null || proc.signalCode !== null
        });
      } else if (!closing && !finished) {
        void shutdown(false, finalCode);
      }
    }

    for (const [channel, stream] of [proc.stdout, proc.stderr].entries()) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        const lines = (tails[channel] + chunk).split(/\r?\n/);
        tails[channel] = lines.pop();
        for (const line of lines) handleLine(line, channel);
      });
      stream.on('error', err => {
        if (activeTurn && !activeTurn.settled) {
          activeTurn.error ??= err;
          void shutdown(true, 1);
        } else {
          void shutdown(true, 1);
        }
      });
    }
    proc.on('error', err => {
      if (activeTurn && !activeTurn.settled) {
        activeTurn.error ??= err;
        void completeActiveTurn({ exitCode: 1, error: err, childExited: true });
      } else {
        void shutdown(true, 1);
      }
    });
    proc.stdin.on('error', err => {
      if (closing) return;
      if (activeTurn && !activeTurn.settled) {
        activeTurn.error ??= err;
        void shutdown(true, 1);
      } else {
        void shutdown(true, 1);
      }
    });
    proc.stdout.once('end', onStdoutEnded);
    proc.stdout.once('close', onStdoutEnded);
    proc.once('close', exitCode => {
      clearTimeout(graceTimer);
      graceTimer = null;
      for (const [index, tail] of tails.entries()) {
        if (tail) {
          tails[index] = '';
          handleLine(tail, index, true);
        }
      }
      if (activeTurn && !activeTurn.settled) {
        void completeActiveTurn({
          exitCode,
          error: activeTurn.error,
          aborted: activeTurn.aborted,
          childExited: true
        });
      } else if (!finished && !deferFinish) {
        finishProcess(closing ? finalCode : (exitCode ?? 1));
      }
    });
  }

  async function handleRun(message) {
    const { requestId, request, idleTimeoutMs } = message;
    if (typeof requestId !== 'string' || !requestId) {
      await shutdown(true, 1);
      return;
    }
    if (closing || interrupted || activeTurn) {
      const error = activeTurn ? 'Worker already has an active request.' : 'Reusable worker is closing.';
      await sendIpc(ipc, {
        type: 'result', requestId, code: 1,
        result: { ok: false, outcome: 'failed', readOnly: true, exitCode: 1, error, errors: [error] },
        reusable: false
      });
      if (!activeTurn) void shutdown(true, 1);
      return;
    }

    clearIdleTimer();
    try {
      if (idleTimeoutMs != null) {
        effectiveIdleMs = normalizeIdleMs(idleTimeoutMs, MAX_IDLE_MS, MAX_IDLE_MS) + SAFETY_IDLE_MARGIN_MS;
      }
      turn?.check();
      if (interrupted) throw new Error('Codex interrupted this turn. Inspect changes before resuming.');
      validateReadOnlyReuseRequest(request, boundSessionId);

      const invocation = geminiAdapter.build(request, env);
      if (invocation.readOnly !== true) throw new Error('Read-only enforcement failed.');

      const signature = configSignature(request, invocation);
      const isReuseTurn = Boolean(child);
      if (!isReuseTurn) {
        slot = acquireSlot(geminiAdapter.provider);
        boundSignature = signature;
        child = spawnFn(invocation.command, invocation.args, {
          cwd: invocation.cwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
        attachChild(child);
      } else {
        if (signature !== boundSignature) {
          throw new Error('Reusable read-only request parameters changed.');
        }
        if (sessionReadOnly(geminiAdapter.provider, invocation.cwd, boundSessionId) !== true) {
          throw new Error('Session access changed. Open a new process.');
        }
        if (!initSeen || !boundSessionId || child.exitCode !== null || child.signalCode !== null ||
            !child.stdin || child.stdin.destroyed || !child.stdin.writable ||
            !child.stdout || child.stdout.destroyed || child.stdout.readableEnded) {
          throw new Error('Reusable AGY process is no longer available.');
        }
      }

      const started = Date.now();
      activeTurn = {
        requestId,
        invocation,
        processReused: isReuseTurn,
        started,
        lastActivity: started,
        transcript: createTranscript(consumeEvent),
        hits: [0, 0],
        stderr: '',
        aborted: false,
        sawResult: false,
        protocolError: null,
        error: null,
        interrupted: false,
        settled: false,
        progressTimer: null
      };

      if (request.progress) {
        activeTurn.progressTimer = setInterval(() => {
          if (!activeTurn || activeTurn.settled) return;
          const now = Date.now();
          void sendIpc(ipc, {
            type: 'progress',
            requestId: activeTurn.requestId,
            data: {
              provider: geminiAdapter.provider,
              mode: activeTurn.invocation.mode,
              events: activeTurn.transcript.events,
              toolCalls: activeTurn.transcript.toolCalls,
              elapsedMs: now - activeTurn.started,
              idleMs: now - activeTurn.lastActivity
            }
          });
        }, 60000);
        activeTurn.progressTimer.unref?.();
      }

      child.stdin.write(invocation.stdinPayload, 'utf8', err => {
        if (err && activeTurn && !activeTurn.settled) {
          activeTurn.error ??= err;
          void shutdown(true, 1);
        }
      });
    } catch (error) {
      const summary = {
        ok: false,
        outcome: 'failed',
        readOnly: true,
        exitCode: 1,
        processReused: Boolean(child),
        error: error.message,
        errors: [error.message]
      };
      await stopChildAndRelease(true);
      await sendIpc(ipc, { type: 'result', requestId, code: 1, result: summary, reusable: false });
      finishProcess(1);
    }
  }

  function onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'run') {
      void handleRun(message);
    } else if (message.type === 'ping') {
      const aliveReusable = Boolean(
        !closing && !interrupted && !finished && !activeTurn &&
        initSeen && isValidSessionId(boundSessionId) &&
        child && child.pid && child.exitCode === null && child.signalCode === null &&
        child.stdin && !child.stdin.destroyed && child.stdin.writable &&
        child.stdout && !child.stdout.destroyed && !child.stdout.readableEnded
      );
      void sendIpc(ipc, { type: 'pong', probeId: message.probeId, reusable: aliveReusable });
    } else if (message.type === 'cancel') {
      interruptNow();
    } else if (message.type === 'close') {
      if (activeTurn) {
        closing = true;
      } else {
        void shutdown(false, 0);
      }
    }
  }

  try {
    turn = bindTurn?.(interruptNow) ?? null;
    if (production && (!turn || typeof turn.check !== 'function' || typeof turn.close !== 'function')) {
      throw new Error('Reusable read-only worker requires a real Codex turn binding.');
    }
    turn?.check();
  } catch (error) {
    finishProcess(1);
    return done;
  }

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  if (stdin) {
    stdin.once('end', onStdinClose);
    stdin.once('close', onStdinClose);
    stdin.once('error', onStdinClose);
    stdin.resume();
  }
  ipc.on?.('message', onMessage);
  ipc.once?.('disconnect', onDisconnect);
  scheduleIdleTimer();

  return done;
}
