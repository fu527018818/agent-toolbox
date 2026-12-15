import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { platform } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { important, terminalStatuses, terminalType } from './events.mjs';
import { evictMatchingIdle, launchReusable, resolveNodeExecPath, validateReuseOptions } from './reuse-desktop.mjs';
export { snapshot } from './workspace.mjs';

const cli = fileURLToPath(new URL('./workflow.mjs', import.meta.url));
const CANCEL_GRACE_MS = 3000;

// Only the desktop caller has live request metadata. Never cache it in a task.
function desktopTurn(requestMeta) {
  if (globalThis.process?.env?.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
  const { thread_id, turn_id } = requestMeta?.['x-codex-turn-metadata'] ?? {};
  if (!thread_id || !turn_id) throw new Error('Current desktop turn metadata required.');
  return { threadId: thread_id, turnId: turn_id };
}

// The optional Stop hook records only the desktop's explicit attestation.
// This command never starts a graph, a provider or an automatic review.
export function recordDecision(requestMeta, { sessionId, diff, checks, reason }) {
  const file = fileURLToPath(new URL('../../gemini-worker/scripts/accept.mjs', import.meta.url));
  const input = JSON.stringify({ ...desktopTurn(requestMeta), sessionId, diff, checks, reason });
  const child = spawnSync('node', [file], { input, encoding: 'utf8', windowsHide: true });
  if (child.error) throw child.error;
  const decision = JSON.parse(child.stdout);
  if (child.status !== 0) throw new Error(decision.error ?? 'Guard decision failed.');
  return decision;
}

function launchOneShot({ threadId, turnId }, task, env) {
  const input = JSON.stringify(task);
  const nodeBin = platform() === 'win32' ? resolveNodeExecPath(env) : 'node';
  const child = spawn(nodeBin, [cli, '--desktop', '--codex-turn', threadId, turnId], {
    cwd: task.cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    ...(env ? { env } : {})
  });
  const run = observe(child);
  child.stdin.end(input, 'utf8');
  return { ...run, close() { return Promise.resolve(); } };
}

export function launch(requestMeta, task, options) {
  const { reuse, idleTimeoutMs } = validateReuseOptions(options);
  const turn = desktopTurn(requestMeta);
  if (reuse) {
    return launchReusable({
      cli, ...turn, task, idleTimeoutMs,
      fallback: env => launchOneShot(turn, task, env)
    });
  }
  evictMatchingIdle(task);
  return launchOneShot(turn, task);
}

// Internal transport observer. No ability to start a model or dispatch work.
export function observe(child) {
  const queue = [];
  const activity = {};
  const { promise: finished, resolve, reject } = Promise.withResolvers();
  finished.catch(() => {}); // A caller may await the terminal event first.
  let pending, last, failure, exitTimer, cancelTimer;
  let closed = false, cancelling = false, stdout = '';

  function deliver(event) {
    if (pending) {
      const waiter = pending;
      pending = undefined;
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    } else {
      if (queue.length === 64) queue.shift();
      queue.push(event);
    }
  }

  function waitForEvent({ timeoutMs = 240000 } = {}) {
    if (queue.length) return Promise.resolve(queue.shift());
    if (closed) return Promise.resolve(null);
    if (pending) throw new Error('Only one event wait can be active.');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new Error('Invalid timeoutMs.');
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pending = undefined;
        resolve({ type: 'wait_timeout' });
      }, timeoutMs);
      pending = { resolve, timer };
    });
  }

  const lines = createInterface({ input: child.stderr });
  function onLine(line) {
    if (closed || cancelling) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event?.workflowId || !Number.isSafeInteger(event.sequence) || event.sequence <= (last?.sequence ?? 0) ||
        !['workflow', 'codex-sdk', 'gemini'].includes(event.source) ||
        (last && event.workflowId !== last.workflowId)) return;
    last = event;
    if (event.source === 'workflow' && event.data?.status) return; // terminal, released on close
    activity[event.source] = event;
    if (important(event)) deliver(event);
  }
  function onData(data) { stdout += data; }
  function onError(error) {
    if (closed || failure) return;
    failure = error;
    if (child.pid && child.exitCode === null && !child.signalCode) {
      try { child.kill(); } catch { /* ignore */ }
    }
    drain();
  }
  // Normal exit drains stdout and stderr before close. Bound the wait for a
  // broken pipe, spawn failure or a descendant holding an inherited handle.
  function drain() {
    exitTimer ??= setTimeout(() => {
      if (child.pid && child.exitCode === null && !child.signalCode) {
        onError(new Error('Workflow pipe disconnected. Inspect partial edits.'));
      }
      child.stdout.destroy();
      child.stderr.destroy();
      onClose(child.exitCode);
    }, 2000);
  }
  function onClose(code) {
    if (closed) return;
    closed = true;
    clearTimeout(exitTimer);
    clearTimeout(cancelTimer);
    exitTimer = undefined;
    cancelTimer = undefined;
    lines.off('line', onLine);
    lines.close();
    child.stdout.off('data', onData);
    child.off('exit', drain);
    child.off('disconnect', drain);
    for (const pipe of [child.stdout, child.stderr]) pipe.off('close', drain);
    child.off('close', onClose);
    for (const stream of [child, child.stdin, child.stdout, lines]) stream.off('error', onError);
    let result;
    try { result = JSON.parse(stdout); } catch { /* no complete result */ }
    const success = ['completed', 'accepted', 'ready_for_acceptance'].includes(result?.status);
    if (!terminalStatuses.includes(result?.status) || failure || (success && code !== 0) ||
        (last && result.workflowId !== last.workflowId)) {
      const error = failure ?? new Error('Workflow stopped without a valid result (exit ' + code + '). Inspect partial edits.');
      reject(error);
      result = { status: 'failed', stage: last?.stage ?? 'input', roundsUsed: last?.round ?? 0 };
    } else {
      if (cancelling && result.status !== 'cancelled') {
        result = { status: 'cancelled', reason: 'user_interrupt', abortedReason: 'user_interrupt',
          workflowId: result.workflowId, stage: result.stage, roundsUsed: result.roundsUsed, changedFiles: result.changedFiles };
      }
      resolve({ code, result });
    }
    // Wait for stdout and process cleanup before releasing the terminal event.
    const type = terminalType(result);
    const terminal = last?.source === 'workflow' && last.type === type && last.data?.status === result.status ? last : {
      workflowId: result.workflowId ?? last?.workflowId ?? randomUUID(), sequence: (last?.sequence ?? 0) + 1,
      source: 'workflow', type, stage: result.stage, round: result.roundsUsed,
      timestamp: new Date().toISOString(), data: { status: result.status }
    };
    activity.workflow = terminal;
    deliver(terminal);
    stdout = '';
  }
  lines.on('line', onLine);
  child.stdout.setEncoding('utf8').on('data', onData);
  for (const stream of [child, child.stdin, child.stdout, lines]) stream.on('error', onError);
  child.once('exit', drain);
  child.once('disconnect', drain);
  for (const pipe of [child.stdout, child.stderr]) pipe.once('close', drain);
  child.once('close', onClose);
  return {
    finished, waitForEvent,
    progress() { return { ...activity }; },
    cancel() {
      if (closed || cancelling) return;
      cancelling = true;
      queue.length = 0;
      let forced = false;
      const forceStop = error => {
        if (forced || closed) return;
        forced = true;
        clearTimeout(cancelTimer);
        cancelTimer = undefined;
        if (error) failure ??= error;
        if (child.pid && child.exitCode === null && !child.signalCode) {
          try { child.kill(); } catch { /* ignore */ }
        }
        drain();
      };
      if (child.connected) {
        try {
          child.send('cancel', error => {
            if (error && !closed) forceStop(error);
          });
          cancelTimer = setTimeout(() => {
            forceStop(new Error('Workflow cancel timed out. Inspect partial edits.'));
          }, CANCEL_GRACE_MS);
        } catch (error) {
          forceStop(error);
        }
      } else {
        forceStop();
      }
    }
  };
}
