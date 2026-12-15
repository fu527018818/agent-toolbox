import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { killProcessTree } from '../../../shared/worker/runtime.mjs';
import { counters } from './events.mjs';
import { assertWorkerCaller, workerCli } from './gemini.mjs';

const GRACE_CLOSE_MS = 3000;
const isValidSessionId = id => typeof id === 'string' && Boolean(id) && !/^-|\s/.test(id);

function realCwdKey(cwd) {
  const resolved = fs.realpathSync.native(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function requestSignature(request) {
  return JSON.stringify({
    cwd: realCwdKey(request.cwd),
    effort: request.effort ?? null,
    model: request.model ? String(request.model) : null,
    outputSchema: request.outputSchema ? String(request.outputSchema).trim() : null,
    denyRules: Array.isArray(request.denyRules) ? request.denyRules.map(item => String(item ?? '').trim()).filter(Boolean) : [],
    capacityThreshold: request.capacityThreshold ?? 1,
    sandbox: request.sandbox !== false
  });
}

function validateReusableRequest(request, boundSessionId, boundSignature) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Invalid reusable worker request.');
  }
  if (request.workflowMode !== 'delegate' || request.taskAction !== 'analyze' || request.readOnly !== true ||
      request.keepSkills !== true || request.rawPrompt !== false || request.sandbox === false ||
      request.keepMcp || request.addDir || request.allowCommands || request.dangerouslyBypass ||
      request.dryRun) {
    throw new Error('Reusable worker only permits read-only delegate/analyze requests.');
  }
  const signature = requestSignature(request);
  if (!boundSessionId) {
    if (request.mode !== 'analyze' || request.sessionId != null) {
      throw new Error('Reusable worker must begin with analyze.');
    }
  } else {
    if (request.mode !== 'resume' || request.sessionId !== boundSessionId) {
      throw new Error('Reusable worker follow-up requires the bound sessionId.');
    }
    if (signature !== boundSignature) {
      throw new Error('Reusable worker request configuration changed.');
    }
  }
  return signature;
}

export function createReusableWorker({ threadId, turnId, idleTimeoutMs, onIdleExit, cli = workerCli } = {}) {
  let child = null;
  let lines = null;
  let childClosed = false;
  let reusable = false;
  let boundSessionId = null;
  let boundSignature = null;
  let active = null;
  let pendingProbe = null;
  let closingPromise = null;
  let closeWaiter = null;
  let notifiedIdleExit = false;

  function resolveProbe(value) {
    const probe = pendingProbe;
    if (!probe) return;
    pendingProbe = null;
    clearTimeout(probe.timer);
    probe.signal?.removeEventListener('abort', probe.onAbort);
    probe.resolve(value);
  }

  function notifyIdleExit() {
    if (notifiedIdleExit || active || closingPromise) return;
    notifiedIdleExit = true;
    onIdleExit?.();
  }

  function failActive(error) {
    const current = active;
    if (!current) return;
    active = null;
    current.signal?.removeEventListener('abort', current.onAbort);
    reusable = false;
    current.reject(error);
  }

  function detachListeners() {
    lines?.close();
    lines = null;
  }

  function spawnWorker(request) {
    assertWorkerCaller(cli);
    const proc = spawn(process.execPath, [cli, '--codex-turn', threadId, turnId, '--reuse-readonly'], {
      cwd: request.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, CODEX_GEMINI_CHILD: 'worker' }
    });
    child = proc;
    childClosed = false;
    const { promise, resolve } = Promise.withResolvers();
    closeWaiter = promise;

    lines = createInterface({ input: proc.stderr });
    lines.on('line', line => {
      const current = active;
      if (!current?.activity || current.signal?.aborted) return;
      let value;
      try { value = JSON.parse(line); } catch { return; }
      if (value?.provider === 'gemini') current.activity(counters(value));
    });
    lines.on('error', () => { /* handled via child close / error */ });
    proc.stdout.resume();

    proc.on('message', message => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'pong' && pendingProbe && message.probeId === pendingProbe.probeId) {
        const ok = Boolean(message.reusable) && isReusable(pendingProbe.sessionId);
        if (!ok) reusable = false;
        resolveProbe(ok);
        return;
      }
      const current = active;
      if (!current || message.requestId !== current.requestId) return;
      if (message.type === 'progress') {
        if (current.activity && !current.signal?.aborted && message.data?.provider === 'gemini') {
          current.activity(counters(message.data));
        }
        return;
      }
      if (message.type === 'result') {
        active = null;
        current.signal?.removeEventListener('abort', current.onAbort);
        const { code, result, reusable: workerReusable } = message;
        if (current.signal?.aborted) {
          reusable = false;
          void close(true).finally(() => current.reject(current.signal.reason));
          return;
        }
        const okSession = isValidSessionId(result?.sessionId);
        let canStayOpen = Boolean(workerReusable) && result?.ok === true && result?.outcome === 'completed' &&
          okSession && proc.connected && proc.exitCode === null && !proc.signalCode;
        if (canStayOpen) {
          if (!boundSessionId) boundSessionId = result.sessionId;
          else if (boundSessionId !== result.sessionId) canStayOpen = false;
        }
        reusable = canStayOpen;
        if (!reusable) {
          void close(false).finally(() => current.resolve({ code, result }));
        } else {
          current.resolve({ code, result });
        }
      }
    });

    const onFatal = cause => {
      reusable = false;
      resolveProbe(false);
      if (active) {
        const error = cause instanceof Error ? cause : new Error('Reusable worker disconnected.');
        const current = active;
        active = null;
        current.signal?.removeEventListener('abort', current.onAbort);
        void close(true).finally(() => current.reject(error));
      } else {
        void close(true);
      }
    };

    proc.on('error', onFatal);
    proc.stdin.on('error', err => { if (!closingPromise) onFatal(err); });
    proc.stdout.on('error', err => { if (!closingPromise) onFatal(err); });
    proc.once('disconnect', () => {
      reusable = false;
      resolveProbe(false);
      if (active) onFatal(new Error('Reusable worker IPC disconnected.'));
      else {
        notifyIdleExit();
        void close(true);
      }
    });
    proc.once('close', code => {
      childClosed = true;
      reusable = false;
      resolveProbe(false);
      detachListeners();
      if (active) {
        failActive(new Error('Reusable worker exited without a result (exit ' + code + ').'));
      } else {
        notifyIdleExit();
      }
      resolve();
    });
  }

  function close(force = false) {
    reusable = false;
    resolveProbe(false);
    if (!child || childClosed) return Promise.resolve();
    if (closingPromise) {
      if (force && child.exitCode === null && !child.signalCode) killProcessTree(child);
      return closingPromise;
    }
    const proc = child;
    const waitClose = closeWaiter ?? Promise.resolve();
    let grace;
    if (force) {
      try { proc.stdin?.end(); } catch { /* ignore */ }
      killProcessTree(proc);
    } else {
      let sent = false;
      if (proc.connected) {
        try {
          proc.send({ type: 'close' }, error => {
            if (error && !childClosed) killProcessTree(proc);
          });
          sent = true;
        } catch { /* fallback below */ }
      }
      try { proc.stdin?.end(); } catch { /* ignore */ }
      if (!sent && !childClosed) {
        killProcessTree(proc);
      } else {
        grace = setTimeout(() => {
          if (!childClosed && proc.exitCode === null && !proc.signalCode) killProcessTree(proc);
        }, GRACE_CLOSE_MS);
        grace.unref?.();
      }
    }
    closingPromise = waitClose.finally(() => {
      clearTimeout(grace);
    });
    return closingPromise;
  }

  function isReusable(sessionId) {
    return Boolean(
      reusable &&
      child &&
      !childClosed &&
      child.connected &&
      child.exitCode === null &&
      !child.signalCode &&
      boundSessionId &&
      boundSessionId === sessionId
    );
  }

  async function checkReusable(sessionId, signal) {
    signal?.throwIfAborted();
    if (!isReusable(sessionId) || active || closingPromise || pendingProbe) return false;
    const probeId = randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (pendingProbe?.probeId !== probeId) return;
        pendingProbe = null;
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        if (pendingProbe?.probeId !== probeId) return;
        reusable = false;
        resolveProbe(false);
      }, 2000);
      timer.unref?.();
      pendingProbe = { probeId, sessionId, resolve, signal, onAbort, timer };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        child.send({ type: 'ping', probeId }, error => {
          if (error && pendingProbe?.probeId === probeId) {
            reusable = false;
            resolveProbe(false);
          }
        });
      } catch {
        reusable = false;
        resolveProbe(false);
      }
    });
  }

  async function run(request, { threadId: reqThread, turnId: reqTurn, signal, activity }) {
    assertWorkerCaller(cli);
    if (reqThread !== threadId || reqTurn !== turnId) {
      throw new Error('Reusable worker turn mismatch.');
    }
    if (active) throw new Error('Reusable worker already has an active request.');
    if (closingPromise) throw new Error('Reusable worker is closing.');
    signal.throwIfAborted();

    const signature = validateReusableRequest(request, boundSessionId, boundSignature);
    if (!child) {
      boundSignature = signature;
      spawnWorker(request);
    } else if (!reusable || childClosed || !child.connected || child.exitCode !== null || child.signalCode !== null) {
      throw new Error('Reusable worker is no longer available.');
    }

    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!active || active.requestId !== requestId) return;
        const current = active;
        active = null;
        reusable = false;
        if (child?.connected) {
          try { child.send({ type: 'cancel', requestId }, () => {}); } catch { /* ignore */ }
        }
        void close(true).finally(() => current.reject(signal.reason));
      };
      active = { requestId, resolve, reject, activity, signal, onAbort };
      signal.addEventListener('abort', onAbort, { once: true });

      const payload = { type: 'run', requestId, request };
      if (idleTimeoutMs != null) payload.idleTimeoutMs = idleTimeoutMs;
      try {
        child.send(payload, error => {
          if (error && active?.requestId === requestId) {
            reusable = false;
            const current = active;
            active = null;
            signal.removeEventListener('abort', onAbort);
            void close(true).finally(() => current.reject(error));
          }
        });
      } catch (error) {
        reusable = false;
        active = null;
        signal.removeEventListener('abort', onAbort);
        void close(true).finally(() => reject(error));
      }
    });
  }

  return { run, isReusable, checkReusable, close };
}
