import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Command, MemorySaver } from '@langchain/langgraph';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { bindCodexTurn, interruptMarker } from '../../gemini-worker/scripts/codex-turn.mjs';
import { matchesAcceptance, turnGuard } from '../../gemini-worker/scripts/guard.mjs';
import { consume, readPause, restorePause, savePause } from './checkpoints.mjs';
import { eventStream, terminalType } from './events.mjs';
import { limit, parseRequest } from './contracts.mjs';
import { buildGraph, recursionLimit } from './graph.mjs';
import { capacity, inspectWorkspace } from './nodes.mjs';
import { createReusableWorker } from './reuse-worker.mjs';
import { initial, resultOf, stop } from './state.mjs';

const REUSE_UNAVAILABLE = Symbol('reuse_unavailable');

async function prepareResume(runtime, resume, saver, config) {
  const { task, threadId, directory, last, poll } = runtime;
  const saved = readPause(resume, runtime);
  if (!saved) return stop('blocked', 'stale_continuation');
  runtime.plannedPaths = resume.plannedPaths;
  const { turnId, guardRun, checkpoint, kind } = saved;
  const previous = turnGuard(threadId, turnId);
  const action = resume.action ?? (task.mode === 'delegate' ? 'reply' : 'rework');
  if (previous.cancelled() || fs.existsSync(interruptMarker(threadId, turnId))) {
    consume(resume, directory);
    return stop('cancelled', 'user_interrupt');
  }
  if (action !== 'cancel') {
    const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
    last.changedFiles = changedFiles;
    if (expected !== checkpoint.channel_values.expected) return stop('blocked', 'stale_continuation');
    if (conflicts.length) return stop('blocked', 'scope_conflict', conflicts);
    const guarded = guardRun && previous.state(task.mode);
    if (guardRun && (guarded?.last?.id !== guardRun || guarded.running || guarded.superseded)) return stop('blocked', 'superseded_write');
    if (task.mode === 'delegate') {
      if (kind !== 'followup' || !resume.message) return stop('blocked', 'stale_continuation');
    } else if (action === 'accept') {
      if (kind !== 'acceptance' || (guardRun && !matchesAcceptance(guarded.decision, resume))) {
        return stop('blocked', 'desktop_acceptance_required');
      }
    } else {
      if (resume.roundsUsed >= limit) return stop('blocked', 'round_limit', resume.feedback);
      if ((action === 'decide') !== (kind === 'decision')) return stop('blocked', 'decision_required');
      if (resume.roundsUsed && (!resume.sessionId || !resume.feedback)) return stop('blocked', 'feedback_required');
    }
  }
  await restorePause(saver, config, saved);
  poll();
  if (runtime.beforeConsume && !(await runtime.beforeConsume(resume))) {
    return { [REUSE_UNAVAILABLE]: true };
  }
  if (!consume(resume, directory)) return stop('blocked', 'stale_continuation');
  const resolved = resume.decisions ? { ...task, decisions: [...task.decisions, ...resume.decisions] } : task;
  return new Command({ resume: { task: resolved, action, message: resume.message, feedback: resume.feedback, changedFiles: last.changedFiles } });
}

export async function runWorkflow(input, options = {}) {
  const start = Date.now();
  const { threadId, turnId, guard, signal = new AbortController().signal, check, stderr = process.stderr,
    progress = event => stderr.write(JSON.stringify(event) + '\n') } = options;
  const poll = () => { check?.(); signal.throwIfAborted(); };
  const runtime = { ...options, poll, last: initial() };
  let ticket;
  function finish(state, { rescan = state.status === 'cancelled' } = {}) {
    runtime.workflowId ??= randomUUID();
    runtime.emit ??= eventStream(runtime.workflowId, progress);
    const result = { ...resultOf(state), workflowId: runtime.workflowId,
      mode: runtime.task?.mode, action: runtime.task?.action };
    if (runtime.task && rescan) {
      try { result.changedFiles = inspectWorkspace(runtime).changedFiles; }
      catch (cause) { result.unresolved = [...result.unresolved, cause.message]; }
    }
    result.durationMs = Date.now() - start;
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
    poll();
    const { task, resume } = parseRequest(input);
    if (!isMainEntry(import.meta.url) && (!options.worker || (task.mode === 'collaborate' && !options.codex))) {
      throw new Error('Use the desktop workflow to start production providers.');
    }
    runtime.task = task;
    const workflowId = resume?.workflowId ?? randomUUID();
    runtime.workflowId = workflowId;
    runtime.emit = eventStream(workflowId, progress);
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
      if (entry?.[REUSE_UNAVAILABLE]) return { reuseUnavailable: true };
      if (!(entry instanceof Command)) return finish({ ...runtime.last, ...entry });
    }

    const state = await graph.invoke(entry, config);
    runtime.last = state;
    poll();
    const kind = state.__interrupt__?.[0]?.value;
    if (kind) {
      const current = inspectWorkspace(runtime);
      poll();
      if (current.expected !== state.expected || current.conflicts.length) {
        return finish({ ...state, changedFiles: current.changedFiles,
          ...stop('blocked', 'workspace_changed', current.conflicts) });
      }
      let guardRun = null;
      if (task.action === 'execute' && state.roundsUsed && guard?.enabled()) {
        const { last: latest, superseded } = guard.state(task.mode) ?? {};
        if (superseded || latest?.workflow !== process.pid || latest.sessionId !== state.sessionId) {
          return finish({ ...state, ...stop('blocked', 'superseded_write') });
        }
        guardRun = latest.id;
      }
      ticket = await savePause(saver, config, kind, {
        workflowId, task: state.task, threadId, turnId, guardRun, directory: options.directory,
        root: (task.baseline ?? runtime.readBaseline).root,
        plannedPaths: state.implementationPlan?.paths ?? runtime.plannedPaths
      });
      poll();
      if (guardRun && kind === 'acceptance') {
        try { guard.markReviewed(state.sessionId); }
        catch (error) {
          consume(ticket, options.directory);
          ticket = undefined;
          return finish({ ...state, ...stop('blocked', error.message) });
        }
      }
    }
    return finish(state);
  } catch (error) {
    // LangGraph may reject on abort while an adapter still owns a process.
    await runtime.active?.catch(() => {});
    if (ticket) { consume(ticket, options.directory); ticket = undefined; }
    check?.();
    const failure = signal.aborted ? stop('cancelled', 'user_interrupt') :
      stop(capacity.test(error.message) ? 'model_at_capacity' : 'failed', error.message, runtime.last.feedback);
    return finish({ ...runtime.last, ...failure }, { rescan: true });
  }
}

function sendIpc(message) {
  if (!process.connected) return Promise.resolve(false);
  return new Promise(resolve => {
    try {
      process.send(message, error => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}

async function runReusableDesktop(args) {
  if (args.length !== 3 || !process.connected || process.platform !== 'win32') {
    throw new Error('Reusable desktop workflow requires Windows IPC.');
  }
  const [, threadId, turnId] = args;
  let closing = false;
  let idleExited = false;
  let interrupted = false;
  let everRan = false;
  let exited = false;
  let active = null;
  let workerBridge = null;
  let turn = null;
  const { promise: done, resolve: resolveDone } = Promise.withResolvers();

  function shutdown(force = false, code = 0) {
    if (exited) return done;
    closing = true;
    if (active) {
      if (force) active.controller.abort();
      return done;
    }
    exited = true;
    process.off('message', onMessage);
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onInterrupt);
    process.off('disconnect', onDisconnect);
    process.stdin.off('end', onStdinClose);
    process.stdin.off('close', onStdinClose);
    process.stdin.off('error', onStdinClose);
    process.stdin.pause();
    void (workerBridge ? workerBridge.close(force) : Promise.resolve()).finally(() => {
      try { turn?.close(); } catch { /* ignore */ }
      if (process.connected) {
        try { process.disconnect(); } catch { /* ignore */ }
      }
      resolveDone(code);
    });
    return done;
  }

  function onInterrupt() {
    interrupted = true;
    closing = true;
    if (active) active.controller.abort();
    else if (everRan) void shutdown(true, 1);
  }

  function onDisconnect() {
    void shutdown(true, active ? 1 : 0);
  }

  function onStdinClose() {
    if (!closing) void shutdown(Boolean(active), active ? 1 : 0);
  }

  async function handleRun(message) {
    const { requestId, task, idleTimeoutMs } = message;
    if (typeof requestId !== 'string' || !requestId) {
      void shutdown(true, 1);
      return;
    }
    if (!active && idleExited && !interrupted) {
      closing = true;
      await sendIpc({ type: 'idle_closed', requestId });
      void shutdown(false, 0);
      return;
    }
    if (active || (closing && (everRan || !interrupted))) {
      const workflowId = randomUUID();
      const reason = active ? 'Reusable workflow already has an active request.' : 'Reusable workflow is closing.';
      await sendIpc({
        type: 'result', requestId, code: 1, reusable: false,
        result: { workflowId, stage: 'input', status: 'failed', reason, roundsUsed: 0, guardActive: Boolean(turn?.guard?.enabled()) }
      });
      if (!active) void shutdown(true, 1);
      return;
    }

    const isFollowup = everRan;
    everRan = true;
    const controller = new AbortController();
    if (interrupted) controller.abort();
    active = { requestId, controller };
    const workerIdleMs = Number.isInteger(idleTimeoutMs) && idleTimeoutMs >= 1 && idleTimeoutMs <= 120000
      ? idleTimeoutMs : undefined;
    workerBridge ??= createReusableWorker({
      threadId, turnId, idleTimeoutMs: workerIdleMs,
      onIdleExit() {
        idleExited = true;
        if (active || closing) return;
        closing = true;
        void sendIpc({ type: 'idle_closed' }).finally(() => void shutdown(false, 0));
      }
    });

    let bufferEvents = isFollowup;
    const bufferedEvents = [];
    const flushEvents = () => {
      bufferEvents = false;
      while (bufferedEvents.length) {
        void sendIpc({ type: 'event', requestId, event: bufferedEvents.shift() });
      }
    };

    let result;
    try {
      result = await runWorkflow(task, {
        threadId, turnId,
        check: turn.check,
        signal: controller.signal,
        guard: turn.guard,
        progress: event => {
          if (bufferEvents) bufferedEvents.push(event);
          else void sendIpc({ type: 'event', requestId, event });
        },
        beforeConsume: isFollowup ? async resume => {
          turn.check();
          controller.signal.throwIfAborted();
          if (interrupted || idleExited) return false;
          const ok = await workerBridge.checkReusable(resume.sessionId, controller.signal);
          turn.check();
          controller.signal.throwIfAborted();
          if (!ok) return false;
          flushEvents();
          return true;
        } : undefined,
        worker: (request, opts) => workerBridge.run(request, opts)
      });
    } catch (error) {
      const workflowId = randomUUID();
      result = { workflowId, stage: 'input', status: 'failed', reason: error.message, roundsUsed: 0 };
    }

    if (result?.reuseUnavailable) {
      if (interrupted || controller.signal.aborted) {
        result = {
          workflowId: randomUUID(), stage: 'resume', status: 'cancelled',
          reason: 'user_interrupt', abortedReason: 'user_interrupt', roundsUsed: task?.resume?.roundsUsed ?? 0
        };
        flushEvents();
      } else {
        closing = true;
        idleExited = true;
        await workerBridge.close(false);
        await sendIpc({ type: 'idle_closed', requestId });
        active = null;
        void shutdown(false, 0);
        return;
      }
    } else if (bufferEvents) {
      flushEvents();
    }

    const guardActive = turn.guard.enabled();
    if (guardActive && result.status === 'cancelled') turn.guard.hook('Interrupt');
    const ok = ['ready_for_acceptance', 'accepted', 'completed'].includes(result.status);
    const code = ok ? 0 : 1;
    const reusable = !closing && !interrupted &&
      result.status === 'completed' &&
      result.mode === 'delegate' &&
      result.action === 'analyze' &&
      Boolean(result.continuation?.sessionId) &&
      workerBridge.isReusable(result.sessionId);

    if (!reusable) {
      closing = true;
      await workerBridge.close(result.status === 'cancelled' || interrupted);
    }
    const sent = await sendIpc({
      type: 'result', requestId, code, reusable, result: { ...result, guardActive }
    });
    active = null;

    if (!reusable || !sent) {
      if (result.status === 'cancelled' || interrupted) {
        try { turn?.close(); } catch { /* ignore */ }
        process.exit(1);
      }
      void shutdown(!sent, sent ? code : 1);
    } else if (!workerBridge.isReusable(result.sessionId)) {
      idleExited = true;
      closing = true;
      void sendIpc({ type: 'idle_closed' }).finally(() => void shutdown(false, 0));
    }
  }

  function onMessage(message) {
    if (message === 'cancel') return onInterrupt();
    if (!message || typeof message !== 'object') return;
    if (message.type === 'run') {
      void handleRun(message);
    } else if (message.type === 'cancel') {
      closing = true;
      if (active && (!message.requestId || active.requestId === message.requestId)) {
        active.controller.abort();
      } else if (!active) {
        void shutdown(true, 1);
      }
    } else if (message.type === 'close') {
      if (active) closing = true;
      else void shutdown(false, 0);
    }
  }

  turn = bindCodexTurn(args, onInterrupt);
  process.channel?.ref?.();
  process.stdin.resume();
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onInterrupt);
  process.once('disconnect', onDisconnect);
  process.stdin.once('end', onStdinClose);
  process.stdin.once('close', onStdinClose);
  process.stdin.once('error', onStdinClose);
  process.on('message', onMessage);

  const code = await done;
  if (code !== 0) process.exitCode = code;
}

if (isMainEntry(import.meta.url)) {
  // Keep local task data out of inherited LangChain/LangSmith tracing. These
  // changes live only in this dedicated child process.
  for (const key of ['LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2']) {
    delete process.env[key];
  }
  if (process.argv[6] === '--reuse-readonly') {
    try {
      if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
      if (process.argv[2] !== '--desktop') throw new Error('Use @gemini through desktop.mjs.');
      if (process.argv.length !== 7) throw new Error('Invalid reusable workflow arguments.');
      await runReusableDesktop(process.argv.slice(3, 6));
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
      const args = process.argv.slice(3);
      if (!args.length) throw new Error('Pass --codex-turn <thread_id> <turn_id>.');
      turn = bindCodexTurn(args, cancel);
      let raw = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) raw += chunk;
      const result = await runWorkflow(JSON.parse(raw), {
        threadId: args[1], turnId: args[2], check: turn.check, signal: controller.signal, guard: turn.guard
      });
      const guardActive = turn.guard.enabled();
      if (guardActive && result.status === 'cancelled') turn.guard.hook('Interrupt');
      const output = JSON.stringify({ ...result, guardActive }) + '\n';
      if (result.status === 'cancelled') {
        // Exit closes the last kill-on-close Job handle even if inherited pipes remain open.
        process.stdout.write(output, () => process.exit(1));
      } else process.stdout.write(output);
      if (!['ready_for_acceptance', 'accepted', 'completed'].includes(result.status)) process.exitCode = 1;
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
