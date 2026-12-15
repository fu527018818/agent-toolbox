import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { platform } from 'node:os';
import path from 'node:path';
import { important, terminalStatuses, terminalType } from './events.mjs';
import { digest } from './workspace.mjs';

export const DEFAULT_IDLE_MS = 120000;
const GRACE_CLOSE_MS = 3000;
const CANCEL_GRACE_MS = 3000;
const DRAIN_MS = 2000;
const NODE_PROBE_TIMEOUT_MS = 5000;
const TASK_KEYS = new Set(['mode', 'action', 'cwd', 'goal', 'resume']);
const RESUME_KEYS = new Set(['workflowId', 'mode', 'taskAction', 'roundsUsed', 'sessionId', 'checkpoint', 'message']);

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const nonEmptyText = value => typeof value === 'string' && Boolean(value.trim());

let idleChain = null;

function killChild(child) {
  if (child?.pid && child.exitCode === null && !child.signalCode) {
    try { child.kill(); } catch { /* ignore */ }
  }
}

function onParentExit() {
  const chain = idleChain;
  idleChain = null;
  if (!chain) return;
  clearTimeout(chain.idleTimer);
  chain.idleTimer = null;
  killChild(chain.child);
}

function takeIdleChain() {
  const chain = idleChain;
  if (!chain) return null;
  idleChain = null;
  clearTimeout(chain.idleTimer);
  chain.idleTimer = null;
  globalThis.process?.off?.('exit', onParentExit);
  return chain;
}

function setIdleRef(child, keepAlive) {
  const method = keepAlive ? 'ref' : 'unref';
  for (const target of [child, child.channel, child.stdin, child.stdout, child.stderr]) {
    target?.[method]?.();
  }
}

function closeChain(chain, force = false, keepAlive = false) {
  if (!chain) return Promise.resolve();
  if (idleChain === chain) takeIdleChain();
  clearTimeout(chain.idleTimer);
  chain.idleTimer = null;
  chain.closing = true;
  if (chain.closed) return chain.closedPromise;
  if (keepAlive) {
    chain.child.ref?.();
    chain.graceTimer?.ref?.();
  }
  if (chain.closeStarted) {
    if (force) killChild(chain.child);
    return chain.closedPromise;
  }
  chain.closeStarted = true;
  setIdleRef(chain.child, keepAlive);

  if (force) {
    try { chain.child.stdin?.end(); } catch { /* ignore */ }
    killChild(chain.child);
    return chain.closedPromise;
  }

  let sent = false;
  if (chain.child.connected) {
    try {
      chain.child.send({ type: 'close' }, error => {
        if (error && !chain.closed) killChild(chain.child);
      });
      sent = true;
    } catch { /* fallback below */ }
  }
  try { chain.child.stdin?.end(); } catch { /* ignore */ }
  if (!sent && !chain.closed) {
    killChild(chain.child);
  } else {
    chain.graceTimer = setTimeout(() => {
      if (!chain.closed) killChild(chain.child);
    }, GRACE_CLOSE_MS);
    if (!keepAlive) chain.graceTimer.unref?.();
  }
  return chain.closedPromise;
}

function parkIdleChain(chain) {
  const previous = takeIdleChain();
  if (previous && previous !== chain) void closeChain(previous, false);
  chain.state = 'idle';
  idleChain = chain;
  setIdleRef(chain.child, false);
  globalThis.process?.once?.('exit', onParentExit);
  chain.idleTimer = setTimeout(() => {
    if (idleChain === chain) void closeChain(chain, false);
  }, chain.idleTimeoutMs);
  chain.idleTimer.unref?.();
}

export function validateReuseOptions(options) {
  if (options === undefined) return { reuse: false, idleTimeoutMs: DEFAULT_IDLE_MS };
  if (!isPlainObject(options)) throw new Error('Invalid launch options.');
  if (options.reuse !== undefined && typeof options.reuse !== 'boolean') {
    throw new Error('Invalid reuse option.');
  }
  let idleTimeoutMs = DEFAULT_IDLE_MS;
  if (options.idleTimeoutMs !== undefined) {
    if (!Number.isInteger(options.idleTimeoutMs) || options.idleTimeoutMs < 1 || options.idleTimeoutMs > DEFAULT_IDLE_MS) {
      throw new Error('Invalid idleTimeoutMs.');
    }
    idleTimeoutMs = options.idleTimeoutMs;
  }
  return { reuse: options.reuse === true, idleTimeoutMs };
}

function sameContinuation(a, b) {
  if (!a || !b) return false;
  return a.workflowId === b.workflowId &&
    a.checkpoint === b.checkpoint &&
    a.roundsUsed === b.roundsUsed &&
    a.sessionId === b.sessionId &&
    a.mode === b.mode &&
    a.taskAction === b.taskAction;
}

export function evictMatchingIdle(task) {
  const resume = task?.resume;
  if (!idleChain || !isPlainObject(resume)) return;
  if (idleChain.continuation?.workflowId === resume.workflowId &&
      idleChain.continuation?.checkpoint === resume.checkpoint) {
    void closeChain(takeIdleChain(), false);
  }
}

// Conservative desktop pre-screen without third-party dependencies. The child
// workflow always performs full parseRequest, prepareResume and consume checks.
function inspectEligibility(task) {
  if (platform() !== 'win32' || !isPlainObject(task)) return { eligible: false };
  if (Object.keys(task).some(key => !TASK_KEYS.has(key))) return { eligible: false };
  if (!nonEmptyText(task.cwd) || !path.isAbsolute(task.cwd) || !nonEmptyText(task.goal)) {
    return { eligible: false };
  }
  const resume = task.resume;
  if (resume === undefined) {
    if (task.mode !== 'delegate' || task.action !== 'analyze') return { eligible: false };
  } else {
    if (!isPlainObject(resume) || resume.action === 'cancel') return { eligible: false };
    if (Object.keys(resume).some(key => !RESUME_KEYS.has(key))) return { eligible: false };
    if ((task.mode !== undefined && task.mode !== 'delegate') ||
        (task.action !== undefined && task.action !== 'resume' && task.action !== 'analyze')) {
      return { eligible: false };
    }
    if (resume.mode !== 'delegate' || resume.taskAction !== 'analyze' ||
        !nonEmptyText(resume.workflowId) || !nonEmptyText(resume.checkpoint) ||
        !nonEmptyText(resume.sessionId) || !nonEmptyText(resume.message) ||
        !Number.isInteger(resume.roundsUsed) || resume.roundsUsed < 1) {
      return { eligible: false };
    }
  }
  let realCwd;
  try { realCwd = fs.realpathSync.native(task.cwd); }
  catch { return { eligible: false }; }
  const cwdKey = realCwd.toLowerCase();
  const taskDigest = digest({ mode: 'delegate', action: 'analyze', cwd: cwdKey, goal: task.goal });
  return { eligible: true, cwd: task.cwd, resume: resume ?? null, cwdKey, taskDigest };
}

function matchesIdleChain(chain, { threadId, turnId, cwdKey, taskDigest, resume }) {
  if (!chain || chain.state !== 'idle' || chain.closing || chain.closed) return false;
  if (!chain.child.connected || chain.child.exitCode !== null || chain.child.signalCode !== null) return false;
  if (!resume || !resume.message) return false;
  return chain.threadId === threadId.toLowerCase() &&
    chain.turnId === turnId.toLowerCase() &&
    chain.cwdKey === cwdKey &&
    chain.taskDigest === taskDigest &&
    sameContinuation(chain.continuation, resume);
}

export function resolveNodeExecPath(env) {
  let raw;
  try {
    raw = execFileSync('node', ['-p', 'globalThis.process.execPath'], {
      timeout: NODE_PROBE_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(env ? { env } : {})
    });
  } catch (error) {
    const detail = error?.message ? `: ${error.message}` : '';
    throw new Error(`Failed to resolve real Node executable path${detail}`, { cause: error });
  }
  if (typeof raw !== 'string') {
    throw new Error('Failed to resolve real Node executable path: invalid probe output.');
  }
  const resolved = raw.trim();
  if (!resolved || /[\r\n]/.test(resolved) || !path.isAbsolute(resolved)) {
    throw new Error('Failed to resolve real Node executable path: probe did not return a single absolute path.');
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    throw new Error(`Failed to resolve real Node executable path: executable not found at "${resolved}".`, { cause: error });
  }
  if (!stat.isFile()) {
    throw new Error(`Failed to resolve real Node executable path: "${resolved}" is not a file.`);
  }
  return resolved;
}

function createChain({ cli, threadId, turnId, cwd, cwdKey, taskDigest, idleTimeoutMs }) {
  const nodeExecPath = resolveNodeExecPath();
  const child = spawn(nodeExecPath, [cli, '--desktop', '--codex-turn', threadId, turnId, '--reuse-readonly'], {
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc']
  });
  child.stdout.resume();
  child.stderr.resume();

  const { promise: closedPromise, resolve: resolveClosed } = Promise.withResolvers();
  const chain = {
    child,
    threadId: threadId.toLowerCase(),
    turnId: turnId.toLowerCase(),
    cwdKey,
    taskDigest,
    idleTimeoutMs,
    continuation: null,
    state: 'starting',
    generation: 0,
    activeTurn: null,
    closing: false,
    closeStarted: false,
    closeAfterTurn: false,
    keepAliveOnClose: false,
    closed: false,
    failure: null,
    idleTimer: null,
    graceTimer: null,
    drainTimer: null,
    closedPromise
  };

  function drain() {
    if (chain.closed || !chain.activeTurn) return;
    chain.drainTimer ??= setTimeout(() => {
      chain.drainTimer = null;
      if (chain.child.pid && chain.child.exitCode === null && !chain.child.signalCode) {
        chain.failure ??= new Error('Workflow pipe disconnected. Inspect partial edits.');
        killChild(chain.child);
      }
      chain.child.stdout?.destroy?.();
      chain.child.stderr?.destroy?.();
      if (chain.activeTurn) {
        chain.activeTurn.settle({
          code: chain.child.exitCode,
          error: chain.failure ?? new Error('Workflow pipe disconnected. Inspect partial edits.'),
          reusable: false
        });
      }
    }, DRAIN_MS);
    chain.drainTimer.unref?.();
  }

  function onChildError(error) {
    if (chain.closed) return;
    if (chain.closing && !chain.activeTurn) return;
    chain.failure ??= error;
    killChild(chain.child);
    if (chain.activeTurn) drain();
  }

  function onMessage(message) {
    if (!isPlainObject(message)) return;
    if (message.type === 'idle_closed') {
      if (idleChain === chain) takeIdleChain();
      const current = chain.activeTurn;
      if (current && current.generation === chain.generation &&
          (message.requestId === undefined || message.requestId === current.requestId)) {
        if (current.onIdleClosed?.()) return;
      }
      if (!chain.activeTurn) void closeChain(chain, false);
      return;
    }
    const current = chain.activeTurn;
    if (!current || current.generation !== chain.generation || message.requestId !== current.requestId) return;
    if (message.type === 'event') {
      current.onEvent(message.event);
    } else if (message.type === 'result') {
      current.settle({
        code: message.code,
        result: message.result,
        reusable: Boolean(message.reusable)
      });
    }
  }

  chain.drain = drain;

  child.on('message', onMessage);
  child.on('error', onChildError);
  child.stdin.on('error', onChildError);
  child.stdout.on('error', onChildError);
  child.stderr.on('error', onChildError);

  child.once('exit', () => {
    if (chain.activeTurn) drain();
    else if (idleChain === chain) takeIdleChain();
  });
  child.once('disconnect', () => {
    if (chain.activeTurn) drain();
    else if (idleChain === chain) void closeChain(chain, false);
  });
  child.once('close', code => {
    chain.closed = true;
    chain.state = 'closed';
    clearTimeout(chain.idleTimer);
    clearTimeout(chain.graceTimer);
    clearTimeout(chain.drainTimer);
    chain.idleTimer = null;
    chain.graceTimer = null;
    chain.drainTimer = null;
    child.off('message', onMessage);
    child.off('error', onChildError);
    child.stdin.off('error', onChildError);
    child.stdout.off('error', onChildError);
    child.stderr.off('error', onChildError);
    if (idleChain === chain) takeIdleChain();
    if (chain.activeTurn) {
      chain.activeTurn.settle({
        code,
        error: chain.failure ?? new Error('Workflow stopped without a valid result (exit ' + code + '). Inspect partial edits.'),
        reusable: false
      });
    }
    resolveClosed();
  });

  return chain;
}

function dispatchTurn(chain, task, idleTimeoutMs, fallback) {
  chain.state = 'active';
  chain.idleTimeoutMs = idleTimeoutMs;
  chain.closeAfterTurn = false;
  const generation = ++chain.generation;
  const requestId = randomUUID();
  const launchEnv = typeof fallback === 'function' && globalThis.process?.env
    ? { ...globalThis.process.env }
    : undefined;
  setIdleRef(chain.child, true);

  const queue = [];
  const activity = {};
  const { promise: finished, resolve, reject } = Promise.withResolvers();
  finished.catch(() => {}); // A caller may await the terminal event first.
  const { promise: turnDone, resolve: resolveTurnDone } = Promise.withResolvers();
  let pending;
  let last;
  let closed = false;
  let cancelling = false;
  let cancelTimer = null;
  let fallbackRun = null;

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
    return new Promise(resolveWait => {
      const timer = setTimeout(() => {
        pending = undefined;
        resolveWait({ type: 'wait_timeout' });
      }, timeoutMs);
      pending = { resolve: resolveWait, timer };
    });
  }

  function onEvent(event) {
    if (closed || cancelling || fallbackRun) return;
    if (!event?.workflowId || !Number.isSafeInteger(event.sequence) || event.sequence <= (last?.sequence ?? 0) ||
        !['workflow', 'codex-sdk', 'gemini'].includes(event.source) ||
        (last && event.workflowId !== last.workflowId)) return;
    last = event;
    if (event.source === 'workflow' && event.data?.status) return; // terminal, released on settle
    activity[event.source] = event;
    if (important(event)) deliver(event);
  }

  function settle({ code, result, reusable, error }) {
    if (closed || fallbackRun) return;
    closed = true;
    clearTimeout(cancelTimer);
    cancelTimer = null;
    clearTimeout(chain.drainTimer);
    chain.drainTimer = null;
    if (chain.activeTurn?.requestId === requestId) chain.activeTurn = null;

    let finalResult = result;
    const success = ['completed', 'accepted', 'ready_for_acceptance'].includes(finalResult?.status);
    let canPark = Boolean(reusable);
    if (error || !terminalStatuses.includes(finalResult?.status) || (success && code !== 0) ||
        (last && finalResult.workflowId !== last.workflowId)) {
      const failure = error ?? new Error('Workflow stopped without a valid result (exit ' + code + '). Inspect partial edits.');
      reject(failure);
      finalResult = { status: 'failed', stage: last?.stage ?? 'input', roundsUsed: last?.round ?? 0 };
      canPark = false;
    } else {
      if (cancelling && finalResult.status !== 'cancelled') {
        finalResult = {
          status: 'cancelled', reason: 'user_interrupt', abortedReason: 'user_interrupt',
          workflowId: finalResult.workflowId, stage: finalResult.stage,
          roundsUsed: finalResult.roundsUsed, changedFiles: finalResult.changedFiles
        };
        canPark = false;
      }
      resolve({ code, result: finalResult });
    }

    const type = terminalType(finalResult);
    const terminal = last?.source === 'workflow' && last.type === type && last.data?.status === finalResult.status ? last : {
      workflowId: finalResult.workflowId ?? last?.workflowId ?? randomUUID(),
      sequence: (last?.sequence ?? 0) + 1,
      source: 'workflow', type, stage: finalResult.stage, round: finalResult.roundsUsed,
      timestamp: new Date().toISOString(), data: { status: finalResult.status }
    };
    activity.workflow = terminal;
    deliver(terminal);

    const parkable = canPark &&
      !cancelling &&
      !chain.closing &&
      !chain.closeAfterTurn &&
      !chain.closed &&
      finalResult.status === 'completed' &&
      Boolean(finalResult.continuation?.checkpoint) &&
      Boolean(finalResult.continuation?.sessionId) &&
      chain.child.connected &&
      chain.child.exitCode === null &&
      !chain.child.signalCode;

    if (parkable) {
      chain.continuation = structuredClone(finalResult.continuation);
      parkIdleChain(chain);
    } else {
      void closeChain(chain, cancelling || Boolean(error), chain.keepAliveOnClose);
    }
    resolveTurnDone();
  }

  function onIdleClosed() {
    if (closed || cancelling || fallbackRun || last || typeof fallback !== 'function') return false;
    if (chain.generation !== generation) return false;
    clearTimeout(cancelTimer);
    cancelTimer = null;
    clearTimeout(chain.drainTimer);
    chain.drainTimer = null;
    if (chain.activeTurn?.requestId === requestId) chain.activeTurn = null;
    void closeChain(chain, false, chain.keepAliveOnClose);

    let next;
    try {
      next = fallback(launchEnv);
    } catch (error) {
      settle({ code: 1, error, reusable: false });
      return true;
    }
    fallbackRun = next;
    let nextFinishedSettled = false;
    let nextEventsDrained = false;
    const maybeResolveTurnDone = () => {
      if (nextFinishedSettled && nextEventsDrained) resolveTurnDone();
    };
    next.finished.then(
      value => {
        resolve(value);
        nextFinishedSettled = true;
        maybeResolveTurnDone();
      },
      error => {
        reject(error);
        nextFinishedSettled = true;
        maybeResolveTurnDone();
      }
    );
    void (async () => {
      try {
        for (let event; (event = await next.waitForEvent({ timeoutMs: 2147483647 }));) {
          if (event.type === 'wait_timeout') continue;
          if (event.source) activity[event.source] = event;
          deliver(event);
        }
      } catch { /* fallbackRun.finished reports errors */ }
      closed = true;
      if (pending) {
        const waiter = pending;
        pending = undefined;
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
      nextEventsDrained = true;
      maybeResolveTurnDone();
    })();
    return true;
  }

  chain.activeTurn = { requestId, generation, onEvent, settle, onIdleClosed };

  const payload = { type: 'run', requestId, task, idleTimeoutMs };
  try {
    if (!chain.child.connected) {
      settle({ code: chain.child.exitCode, error: new Error('Reusable workflow IPC is disconnected.'), reusable: false });
    } else {
      chain.child.send(payload, error => {
        if (!error || closed || fallbackRun) return;
        if (typeof fallback === 'function' && !last && !chain.closed) {
          chain.failure ??= error;
          chain.drain?.();
          return;
        }
        settle({ code: chain.child.exitCode, error, reusable: false });
      });
    }
  } catch (error) {
    settle({ code: chain.child.exitCode, error, reusable: false });
  }

  return {
    finished,
    waitForEvent,
    progress() { return fallbackRun ? fallbackRun.progress() : { ...activity }; },
    cancel() {
      if (closed || cancelling) return;
      cancelling = true;
      queue.length = 0;
      if (fallbackRun) {
        fallbackRun.cancel();
        return;
      }
      chain.closeAfterTurn = true;
      let forced = false;
      const forceStop = error => {
        if (forced || closed || fallbackRun) return;
        forced = true;
        clearTimeout(cancelTimer);
        cancelTimer = null;
        if (error) chain.failure ??= error;
        void closeChain(chain, true, chain.keepAliveOnClose);
        chain.drain?.();
      };
      if (chain.child.connected) {
        try {
          chain.child.send({ type: 'cancel', requestId }, error => {
            if (error && !closed && !fallbackRun) forceStop(error);
          });
          cancelTimer = setTimeout(() => {
            forceStop(new Error('Reusable workflow cancel timed out.'));
          }, CANCEL_GRACE_MS);
        } catch (error) {
          forceStop(error);
        }
      } else {
        forceStop(new Error('Reusable workflow IPC is disconnected.'));
      }
    },
    async close() {
      if (fallbackRun) {
        await Promise.all([
          closeChain(chain, false, true),
          turnDone,
          Promise.resolve(fallbackRun.close?.())
        ]);
        return;
      }
      if (chain.generation !== generation) return;
      if (!closed) {
        chain.closeAfterTurn = true;
        chain.keepAliveOnClose = true;
        await turnDone;
        if (fallbackRun) {
          await Promise.all([
            closeChain(chain, false, true),
            Promise.resolve(fallbackRun.close?.())
          ]);
          return;
        }
        await chain.closedPromise;
        return;
      }
      if (chain.state === 'idle') {
        await closeChain(chain, false, true);
        return;
      }
      await chain.closedPromise;
    }
  };
}

export function launchReusable({ cli, threadId, turnId, task, idleTimeoutMs, fallback }) {
  const eligibility = inspectEligibility(task);
  if (!eligibility.eligible) {
    if (task?.resume?.action === 'cancel') evictMatchingIdle(task);
    return fallback();
  }

  const { cwd, resume, cwdKey, taskDigest } = eligibility;
  if (resume) {
    if (matchesIdleChain(idleChain, { threadId, turnId, cwdKey, taskDigest, resume })) {
      const chain = takeIdleChain();
      return dispatchTurn(chain, task, idleTimeoutMs, fallback);
    }
    return fallback();
  }

  // Starting a new reusable Turn 1 evicts any previously cached idle chain.
  const previous = takeIdleChain();
  if (previous) void closeChain(previous, false);

  const chain = createChain({
    cli, threadId, turnId, cwd, cwdKey, taskDigest, idleTimeoutMs
  });
  return dispatchTurn(chain, task, idleTimeoutMs);
}
