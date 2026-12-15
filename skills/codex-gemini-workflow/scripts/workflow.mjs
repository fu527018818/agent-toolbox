import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Command, MemorySaver } from '@langchain/langgraph';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { bindCodexTurn, interruptMarker } from './codex-turn.mjs';
import { consume, readPause, reserveWorkspace, restorePause, savePause } from './checkpoints.mjs';
import { eventStream, expectsCleanExit, summarizeStages, terminalType } from './events.mjs';
import { limit, parseRequest } from './contracts.mjs';
import { isCapacityError } from './provider-status.mjs';
import { createGeminiTask } from './worker-client.mjs';
import { buildGraph, recursionLimit } from './graph.mjs';
import { inspectWorkspace } from './workspace.mjs';
import { initial, resultOf, stop } from './state.mjs';

async function prepareResume(runtime, resume, saver, config) {
  const { task, threadId, directory, last, poll } = runtime;
  const saved = readPause(resume, runtime);
  if (!saved) return stop('blocked', 'stale_continuation');
  runtime.plannedPaths = resume.plannedPaths;
  runtime.pendingResume = resume;
  poll();
  const { turnId, writeId, checkpoint, kind } = saved;
  const action = resume.action ?? (task.mode === 'delegate' ? 'reply' : 'rework');
  if (fs.existsSync(interruptMarker(threadId, turnId)) || runtime.wasInterrupted?.(turnId)) {
    consume(resume, directory);
    return stop('cancelled', 'user_interrupt');
  }
  if (action !== 'cancel') {
    if (task.action === 'execute' && resume.roundsUsed) {
      if (!writeId) return stop('blocked', 'unverifiable_write');
      const reason = reserveWorkspace(runtime, writeId);
      if (reason) return stop('blocked', reason);
    }
    const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
    last.changedFiles = changedFiles;
    if (expected !== checkpoint.channel_values.expected) return stop('blocked', 'stale_continuation');
    if (conflicts.length) return stop('blocked', 'scope_conflict', conflicts);
    if (task.mode === 'delegate') {
      if (kind !== 'followup') return stop('blocked', 'stale_continuation');
    } else if (action === 'accept') {
      if (kind !== 'acceptance') return stop('blocked', 'desktop_acceptance_required');
    } else {
      if (resume.roundsUsed >= limit) return stop('blocked', 'round_limit', resume.feedback);
      if ((action === 'decide') !== (kind === 'decision')) return stop('blocked', 'decision_required');
      if (resume.roundsUsed && (!resume.sessionId || !resume.feedback)) return stop('blocked', 'feedback_required');
    }
  }
  await restorePause(saver, config, saved);
  poll();
  if (!consume(resume, directory)) return stop('blocked', 'stale_continuation');
  runtime.pendingResume = undefined;
  const resolved = resume.decisions ? { ...task, decisions: [...task.decisions, ...resume.decisions] } : task;
  return new Command({ resume: { task: resolved, action, message: resume.message, feedback: resume.feedback, changedFiles: last.changedFiles } });
}

export async function runWorkflow(input, options = {}) {
  const start = Date.now();
  const { threadId, turnId, signal: userSignal = new AbortController().signal, check, stderr = process.stderr,
    progress = event => stderr.write(JSON.stringify(event) + '\n') } = options;
  // A lost Worker must also interrupt an SDK review that is still running.
  const failureSignal = new AbortController();
  const signal = options.failureSignal
    ? AbortSignal.any([userSignal, failureSignal.signal, options.failureSignal])
    : AbortSignal.any([userSignal, failureSignal.signal]);
  const poll = () => { check?.(); signal.throwIfAborted(); };
  const runtime = { ...options, poll, last: initial(), gemini: null, stages: [] };
  let ticket, workerExit;
  function finish(state, { rescan = state.status === 'cancelled' } = {}) {
    runtime.workflowId ??= randomUUID();
    runtime.emit ??= eventStream(runtime.workflowId, progress);
    const result = { ...resultOf(state, workerExit), workflowId: runtime.workflowId,
      mode: runtime.task?.mode, action: runtime.task?.action };
    if (runtime.task && rescan) {
      try { result.changedFiles = inspectWorkspace(runtime).changedFiles; }
      catch (cause) { result.unresolved = [...result.unresolved, cause.message]; }
    }
    result.durationMs = Date.now() - start;
    result.metrics = summarizeStages(runtime.stages, result.mode);
    if (ticket) {
      if (state.status !== 'completed') result.pause = ticket;
      if (result.mode === 'delegate' || state.roundsUsed < limit) result.continuation = ticket;
    }
    runtime.emit(terminalType(result), state.stage, state.roundsUsed, {
      status: state.status, files: result.changedFiles.length, unresolved: result.unresolved.length, elapsedMs: result.durationMs
    });
    return result;
  }

  try {
    if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
    const { task, resume } = parseRequest(input);
    if (!resume) poll();
    if (!isMainEntry(import.meta.url) && (!options.worker || (task.mode === 'collaborate' && !options.codex))) {
      throw new Error('Use the desktop workflow to start production providers.');
    }
    runtime.task = task;
    const workflowId = resume?.workflowId ?? randomUUID();
    runtime.workflowId = workflowId;
    runtime.emit = eventStream(workflowId, progress);
    if (task.mode === 'collaborate' && !options.worker) {
      runtime.gemini = createGeminiTask({ threadId, turnId, signal, fail: error => failureSignal.abort(error) });
    }
    const saver = new MemorySaver();
    const config = { configurable: { thread_id: workflowId }, signal, recursionLimit, durability: 'sync' };
    const graph = buildGraph(runtime, saver);
    runtime.last = initial(task);
    let entry = runtime.last;
    runtime.emit('workflow_started', 'workflow', resume?.roundsUsed ?? 0,
      { mode: task.mode, action: task.action, resuming: Boolean(resume) });
    if (resume) {
      Object.assign(runtime.last, { stage: 'resume', roundsUsed: resume.roundsUsed, sessionId: resume.sessionId });
      entry = await prepareResume(runtime, resume, saver, config);
      poll();
      if (!(entry instanceof Command)) return finish({ ...runtime.last, ...entry });
    }

    const state = await graph.invoke(entry, config);
    runtime.last = state;
    // Do not issue a ticket until both AGY and its Worker have exited cleanly.
    workerExit = await runtime.gemini?.close();
    if (options.liveWorker) {
      // Drain buffered Worker IPC failures (e.g. duplicate output) before issuing a ticket.
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setImmediate(resolve));
    }
    poll();
    const kind = state.__interrupt__?.[0]?.value;
    if (kind) {
      const current = inspectWorkspace(runtime);
      poll();
      if (current.expected !== state.expected || current.conflicts.length) {
        return finish({ ...state, changedFiles: current.changedFiles,
          ...stop('blocked', 'workspace_changed', current.conflicts) });
      }
      ticket = await savePause(saver, config, kind, {
        workflowId, task: state.task, threadId, turnId, writeId: runtime.writeId, directory: options.directory,
        root: (task.baseline ?? runtime.readBaseline).root,
        plannedPaths: state.implementationPlan?.paths ?? runtime.plannedPaths
      });
      poll();
    }
    return finish(state);
  } catch (error) {
    // LangGraph may reject on abort while an adapter still owns a process.
    failureSignal.abort(error);
    await runtime.gemini?.close();
    await runtime.active?.catch(() => {});
    if (ticket) { consume(ticket, options.directory); ticket = undefined; }
    check?.();
    const cause = options.failureSignal?.aborted ? options.failureSignal.reason : failureSignal.signal.reason;
    const cancelled = userSignal.aborted || cause?.message === 'user_interrupt';
    if (cancelled && runtime.pendingResume) consume(runtime.pendingResume, options.directory);
    const failure = cancelled ? stop('cancelled', 'user_interrupt') :
      stop(isCapacityError(cause?.message) ? 'model_at_capacity' : 'failed', cause?.message ?? String(cause), runtime.last.feedback);
    return finish({ ...runtime.last, ...failure }, { rescan: true });
  } finally {
    runtime.lease?.release();
  }
}

const MAX_IDLE_MS = 120000;

function sameContinuation(a, b) {
  return Boolean(a && b) &&
    a.workflowId === b.workflowId &&
    a.checkpoint === b.checkpoint &&
    a.roundsUsed === b.roundsUsed &&
    a.sessionId === b.sessionId &&
    a.mode === b.mode &&
    a.taskAction === b.taskAction;
}

function isReusableContinuation(continuation) {
  return Boolean(
    continuation?.workflowId &&
    continuation?.checkpoint &&
    continuation?.sessionId &&
    continuation.mode === 'delegate' &&
    continuation.taskAction === 'analyze' &&
    Number.isInteger(continuation.roundsUsed) &&
    continuation.roundsUsed >= 1
  );
}

async function runReusableReadonly(args) {
  if (process.platform !== 'win32' || !process.send) {
    throw new Error('Reusable readonly mode requires Windows desktop IPC.');
  }
  const [, threadId, turnId] = args;
  const loopController = new AbortController();
  const workerFailController = new AbortController();
  const workerSignal = AbortSignal.any([loopController.signal, workerFailController.signal]);
  const { promise: done, resolve: finishLoop } = Promise.withResolvers();
  let turn, gemini, idleTimer, lastContinuation, activeRequestId = null, turns = 0;
  let busy = false, closing = false, exited = false;

  function send(message, callback) {
    if (!process.connected) {
      callback?.();
      return;
    }
    process.send(message, error => {
      if (error) void shutdown(1, false);
      callback?.(error);
    });
  }

  async function shutdown(code, notifyIdle = false) {
    if (exited) return;
    exited = true;
    closing = true;
    clearTimeout(idleTimer);
    idleTimer = null;
    process.off('message', onMessage);
    if (notifyIdle && process.connected) {
      await new Promise(resolve => {
        try { process.send({ type: 'idle_closed' }, () => resolve()); }
        catch { resolve(); }
      });
    }
    await gemini?.close().catch(() => {});
    turn?.close();
    if (process.connected) {
      try { process.disconnect(); } catch { /* ignore */ }
    }
    if (code !== 0) process.exit(code);
    process.exitCode = code;
    finishLoop();
  }

  async function finishWithResult(requestId, code, result) {
    if (exited) return;
    exited = true;
    closing = true;
    clearTimeout(idleTimer);
    idleTimer = null;
    process.off('message', onMessage);
    turn?.close();
    if (process.connected) {
      await new Promise(resolve => {
        try { process.send({ type: 'result', requestId, code, result, reusable: false }, () => resolve()); }
        catch { resolve(); }
      });
      try { process.disconnect(); } catch { /* ignore */ }
    }
    if (['cancelled', 'failed', 'model_at_capacity'].includes(result.status) || code !== 0) {
      process.exit(code || 1);
    }
    process.exitCode = code;
    finishLoop();
  }

  function abortLoop() {
    closing = true;
    clearTimeout(idleTimer);
    idleTimer = null;
    if (!loopController.signal.aborted) loopController.abort();
    if (!busy) void shutdown(1, false);
  }

  workerFailController.signal.addEventListener('abort', () => {
    if (!busy) void shutdown(1, false);
  }, { once: true });

  async function handleRun(requestId, task, idleTimeoutMs) {
    try {
      let parsed;
      try { parsed = parseRequest(task); } catch { parsed = null; }
      if (parsed && (parsed.task.mode !== 'delegate' || parsed.task.action !== 'analyze' ||
          parsed.resume?.action === 'cancel' || (turns === 0 && parsed.resume) ||
          (turns > 0 && !sameContinuation(lastContinuation, parsed.resume)))) {
        const workflowId = parsed.resume?.workflowId ?? randomUUID();
        const result = {
          workflowId, mode: parsed.task.mode, action: parsed.task.action, stage: 'input',
          status: 'failed', reason: 'Reusable readonly loop accepts only matching delegate analyze requests.',
          roundsUsed: parsed.resume?.roundsUsed ?? 0, changedFiles: [], checks: [], evidence: [], unresolved: []
        };
        busy = false;
        activeRequestId = null;
        await gemini?.close().catch(() => {});
        await finishWithResult(requestId, 1, result);
        return;
      }
      gemini ??= createGeminiTask({
        threadId, turnId, readOnly: true, signal: workerSignal,
        fail: error => workerFailController.abort(error)
      });
      let result = await runWorkflow(task, {
        threadId, turnId, check: turn.check, wasInterrupted: turn.wasInterrupted,
        signal: loopController.signal, failureSignal: workerFailController.signal,
        worker: gemini.run, liveWorker: true,
        progress: event => send({ type: 'event', requestId, event })
      });
      if (workerFailController.signal.aborted && result.status === 'completed') {
        if (result.continuation) consume(result.continuation);
        const cause = workerFailController.signal.reason;
        const { continuation: _c, pause: _p, ...rest } = result;
        result = {
          ...rest,
          status: isCapacityError(cause?.message) ? 'model_at_capacity' : 'failed',
          reason: cause?.message ?? String(cause)
        };
      }
      busy = false;
      activeRequestId = null;
      const code = expectsCleanExit(result.status) ? 0 : 1;
      const reusable = !closing &&
        !loopController.signal.aborted &&
        !workerFailController.signal.aborted &&
        result.status === 'completed' &&
        isReusableContinuation(result.continuation);
      if (reusable) {
        turns += 1;
        lastContinuation = result.continuation;
        send({ type: 'result', requestId, code, result, reusable: true });
        idleTimer = setTimeout(() => {
          if (!busy) void shutdown(0, true);
        }, idleTimeoutMs);
        return;
      }
      await gemini?.close().catch(() => {});
      await finishWithResult(requestId, code, result);
    } catch (error) {
      busy = false;
      activeRequestId = null;
      const workflowId = randomUUID();
      const result = {
        workflowId, stage: 'input', status: 'failed', reason: error.message,
        roundsUsed: 0, changedFiles: [], checks: [], evidence: [], unresolved: []
      };
      await gemini?.close().catch(() => {});
      await finishWithResult(requestId, 1, result);
    }
  }

  function onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'cancel') {
      if (message.requestId && activeRequestId && message.requestId !== activeRequestId) return;
      abortLoop();
      return;
    }
    if (message.type === 'close') {
      closing = true;
      clearTimeout(idleTimer);
      idleTimer = null;
      if (!busy) void shutdown(0, false);
      return;
    }
    if (message.type !== 'run') return;
    const { requestId, task, idleTimeoutMs = MAX_IDLE_MS } = message;
    if (typeof requestId !== 'string' || !requestId) {
      void shutdown(1, false);
      return;
    }
    if (closing || exited) {
      if (!busy && process.connected) {
        try { process.send({ type: 'idle_closed', requestId }); } catch { /* ignore */ }
      }
      return;
    }
    if (busy || workerFailController.signal.aborted || loopController.signal.aborted ||
        !Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > MAX_IDLE_MS) {
      void shutdown(1, false);
      return;
    }
    clearTimeout(idleTimer);
    idleTimer = null;
    busy = true;
    activeRequestId = requestId;
    void handleRun(requestId, task, idleTimeoutMs);
  }

  turn = bindCodexTurn(args, abortLoop);
  process.once('SIGINT', abortLoop);
  process.once('SIGTERM', abortLoop);
  process.once('disconnect', abortLoop);
  process.on('message', onMessage);
  await done;
}

if (isMainEntry(import.meta.url)) {
  // Keep local task data out of inherited LangChain/LangSmith tracing. These
  // changes live only in this dedicated child process.
  for (const key of ['LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2']) {
    delete process.env[key];
  }
  const rawArgs = process.argv.slice(3);
  const reuseReadonly = rawArgs.length === 4 && rawArgs[3] === '--reuse-readonly';
  const args = reuseReadonly ? rawArgs.slice(0, 3) : rawArgs;
  if (reuseReadonly) {
    try {
      if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
      if (process.argv[2] !== '--desktop') throw new Error('Use @gemini through desktop.mjs.');
      if (!args.length) throw new Error('Pass --codex-turn <thread_id> <turn_id>.');
      await runReusableReadonly(args);
    } catch (error) {
      const workflowId = randomUUID();
      eventStream(workflowId, event => console.error(JSON.stringify(event)))('failed', 'input', 0, { status: 'failed' });
      console.log(JSON.stringify({ workflowId, stage: 'input', status: 'failed', reason: error.message, roundsUsed: 0 }));
      process.exitCode = 1;
      if (process.connected) process.disconnect();
    }
  } else {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    process.on('message', message => { if (message === 'cancel') cancel(); });
    process.once('disconnect', cancel);
    process.channel?.unref();
    let turn;
    try {
      if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
      if (process.argv[2] !== '--desktop') throw new Error('Use @gemini through desktop.mjs.');
      if (!args.length) throw new Error('Pass --codex-turn <thread_id> <turn_id>.');
      turn = bindCodexTurn(args, cancel);
      let raw = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) raw += chunk;
      const result = await runWorkflow(JSON.parse(raw), {
        threadId: args[1], turnId: args[2], check: turn.check, wasInterrupted: turn.wasInterrupted, signal: controller.signal
      });
      const output = JSON.stringify(result) + '\n';
      if (['cancelled', 'failed', 'model_at_capacity'].includes(result.status)) {
        // An SDK descendant may still hold a pipe after abort (including a lost AGY during review).
        // Flush the result and close the workflow's kill-on-close Job handle.
        process.stdout.write(output, () => process.exit(1));
      } else process.stdout.write(output);
      if (!expectsCleanExit(result.status)) process.exitCode = 1;
    } catch (error) {
      const workflowId = randomUUID();
      eventStream(workflowId, event => console.error(JSON.stringify(event)))('failed', 'input', 0, { status: 'failed' });
      console.log(JSON.stringify({ workflowId, stage: 'input', status: 'failed', reason: error.message, roundsUsed: 0 }));
      process.exitCode = 1;
    } finally {
      turn?.close();
      if (process.connected) process.disconnect();
    }
  }
}
