import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { counters } from './events.mjs';
import { digest } from './workspace.mjs';

export const workerCli = fs.realpathSync(fileURLToPath(new URL('../worker/run-gemini.mjs', import.meta.url)));

function spawnWorker(cli, cwd, { threadId, turnId, signal }, stdio) {
  if (process.env.CODEX_GEMINI_CHILD) throw new Error('Workflow children cannot delegate.');
  if (cli === workerCli && !isMainEntry(new URL('./workflow.mjs', import.meta.url).href)) {
    throw new Error('Use the desktop workflow to start Gemini.');
  }
  signal.throwIfAborted();
  return spawn(process.execPath, [cli, '--codex-turn', threadId, turnId], {
    cwd, windowsHide: true, stdio, env: { ...process.env, CODEX_GEMINI_CHILD: 'worker' }
  });
}

// Always wait for close, including on abort and broken stdin. The bound Worker
// owns its descendants, so killing this one process closes its private job.
export function runWorkerOnce(request, context, cli = workerCli) {
  const { signal, activity, stderr } = context;
  const child = spawnWorker(cli, request.cwd, context, 'pipe');
  return new Promise((resolve, reject) => {
    let stdout = '', error;
    const cancel = () => child.kill();
    signal.addEventListener('abort', cancel, { once: true });
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    const lines = createInterface({ input: child.stderr });
    lines.on('line', line => {
      if (!activity) return stderr?.write(line + '\n');
      let value;
      try { value = JSON.parse(line); } catch { return; }
      if (value?.provider === 'gemini' && !signal.aborted) activity(counters(value));
    });
    lines.on('error', cause => { error ??= cause; cancel(); });
    child.on('error', cause => { error = cause; });
    child.stdout.on('error', cause => { error ??= cause; cancel(); });
    child.stdin.on('error', cause => { error ??= cause; cancel(); });
    child.once('close', code => {
      lines.close();
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) return reject(signal.reason);
      if (error) return reject(error);
      try { resolve({ code, result: JSON.parse(stdout) }); }
      catch { reject(new Error('Invalid Worker JSON (exit ' + code + ').')); }
    });
    child.stdin.end(JSON.stringify(request), 'utf8');
  });
}

const EFFORTS = new Set(['low', 'medium', 'high']);

// One invocation owns one private Worker IPC channel. The command-line path
// for a delegated request stays single-shot unless explicitly reused read-only.
export function createGeminiTask(binding) {
  const { signal, fail } = binding;
  const readOnly = binding.readOnly === true;
  const stopped = Promise.withResolvers();
  let child, pending, scope, lastRound, session, closing = false, closed = false, exitCode, deadline;

  function send(message) {
    if (!child.connected) return fail(new Error('Gemini Worker disconnected.'));
    child.send(message, error => { if (error && !closed) fail(error); });
  }
  function boundShutdown(ms) {
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      if (!closed) child.kill();
    }, ms);
  }
  function cancel() {
    pending?.reject(signal.reason);
    pending = undefined;
    if (closed) return;
    if (child.connected) child.send({ type: 'cancel' }, error => { if (error && !closed) child.kill(); });
    else child.kill();
    boundShutdown(1000);
  }

  function receive(message) {
    if (signal.aborted || closed) return;
    if (message?.type === 'failure') return fail(new Error(message.reason));
    if (message?.type === 'closed' && closing && exitCode === undefined && message.exitCode === 0) {
      exitCode = message.exitCode;
      return;
    }
    if (!pending || pending.round !== message?.round) return fail(new Error('Unexpected Gemini Worker response.'));
    if (message.type === 'activity') return pending.activity(counters(message));
    if (message.type !== 'result' || !message.result) return fail(new Error('Invalid Gemini Worker result.'));
    if (typeof message.result.sessionId === 'string' && message.result.sessionId) {
      session ??= message.result.sessionId;
    }
    const { resolve } = pending;
    pending = undefined;
    resolve({ code: null, result: message.result });
  }

  function run(request, { task, round, activity, threadId, turnId }) {
    signal.throwIfAborted();
    const expectedMode = readOnly ? 'delegate' : 'collaborate';
    const expectedAction = readOnly ? 'analyze' : 'execute';
    const validTask = readOnly
      ? task.mode === 'delegate' && task.action === 'analyze' && !task.authorized
      : task.mode === 'collaborate' && task.action === 'execute' && task.authorized === true;
    const validRequest = request.cwd === task.cwd &&
      request.readOnly === readOnly &&
      request.workflowMode === expectedMode &&
      request.taskAction === expectedAction &&
      (readOnly ? EFFORTS.has(request.effort) : request.effort === undefined) &&
      (!child
        ? (!readOnly || (round === 1 && request.mode === 'analyze' && request.sessionId === undefined))
        : (round === lastRound + 1 && request.mode === 'resume' && typeof request.sessionId === 'string' &&
           (!session || request.sessionId === session)));
    if (pending || closing || closed || threadId !== binding.threadId || turnId !== binding.turnId ||
        !validTask || !validRequest || (scope && scope !== digest(task))) {
      throw new Error('Gemini task changed or unavailable.');
    }
    if (!child) {
      scope = digest(task);
      child = spawnWorker(workerCli, request.cwd, binding, ['ignore', 'ignore', 'ignore', 'ipc']);
      signal.addEventListener('abort', cancel, { once: true });
      child.on('message', receive);
      child.on('error', fail);
      child.once('disconnect', () => {
        if (exitCode === undefined && !signal.aborted) fail(new Error('Gemini Worker disconnected. Inspect partial edits.'));
      });
      child.once('close', code => {
        closed = true;
        clearTimeout(deadline);
        signal.removeEventListener('abort', cancel);
        if ((exitCode !== 0 || code !== 0) && !signal.aborted) fail(new Error('Unexpected Worker exit (' + code + ').'));
        pending?.reject(signal.reason ?? new Error('Missing Gemini result.'));
        pending = undefined;
        stopped.resolve({ code, exitCode });
      });
    }
    lastRound = round;
    pending = { ...Promise.withResolvers(), round, activity };
    const { promise } = pending;
    send({ type: 'request', round, request });
    return promise;
  }

  async function close() {
    if (!child) return;
    if (!closing && !closed && !signal.aborted) {
      closing = true;
      boundShutdown(3000);
      send({ type: 'close' });
    }
    return stopped.promise;
  }
  return { run, close };
}
