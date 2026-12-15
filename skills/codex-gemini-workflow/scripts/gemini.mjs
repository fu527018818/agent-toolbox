import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverInstalledSkills, extractReferencedSkills, findAgentsFiles } from '../../../hooks/skill-gate.mjs';
import { createInterface } from 'node:readline';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { delegateSchema, outputSchema, reportSchema } from './contracts.mjs';
import { counters } from './events.mjs';
import { allowed, digest } from './workspace.mjs';

export const workerCli = fs.realpathSync(fileURLToPath(new URL('../../gemini-worker/scripts/run-gemini.mjs', import.meta.url)));

function projectSkills(task, paths) {
  const dirs = new Set([task.cwd]);
  for (const file of new Set(paths)) {
    if (!allowed(task, file)) continue;
    const target = path.resolve(task.cwd, file);
    dirs.add(fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : path.dirname(target));
  }
  const required = new Set();
  for (const dir of dirs) {
    const installed = discoverInstalledSkills(dir);
    for (const file of findAgentsFiles(dir)) {
      const content = fs.readFileSync(file, 'utf8');
      for (const skill of extractReferencedSkills(content, installed)) required.add(skill.primaryPath);
    }
  }
  return [...required];
}

function writePrompt(task, plan, feedback, sessionId, extraPaths, message) {
  const { goal, decisions, allowedPaths, excludedPaths, acceptance, checks, baseline } = task;
  const delegated = task.mode === 'delegate';
  const skills = projectSkills(task,
    [...(plan?.paths ?? []), ...extraPaths, ...(sessionId || delegated ? allowedPaths : [])]);
  const context = { goal, decisions, allowedPaths, excludedPaths, protectedFiles: baseline?.files.map(item => item.path),
    acceptance, checks, skills };
  return delegated ? [
    'You own this task. Answer the user directly in their language. Do not delegate or invoke workflows.',
    'Investigate, choose the solution within authorization, implement, self-review, test and fix issues yourself. ' +
      'Respect allowedPaths, exclusions, protected files, AGENTS.md and required skills. Never stage, commit, push or sign acceptance.',
    'Never expand permissions. Return blocked with questions for decisions outside user authorization. ' +
    'Otherwise return completed or failed with empty questions. Put the full answer in message. Report actual checks and exit codes only.',
    JSON.stringify({ ...context, action: task.action, userReply: message })
  ].join('\n') : [
    'Implement only the authorized task. Follow applicable AGENTS.md and use read_file on required skills before edits.',
    'Do not edit protected files or skill directories, delegate, invoke workflows, sign acceptance, stage, commit or push.',
    'Pause and return blockers for any new decision or scope conflict. Self-review the cumulative diff.',
    'Run the requested checks. Report commands verbatim, exit codes, self-review and blockers.',
    'List cumulative task changes still present in Git, including new files. Use cwd-relative paths with forward slashes.',
    JSON.stringify({ ...context, plan, feedback })
  ].join('\n');
}

export function workerRequest(task, plan, feedback, sessionId, extraPaths = [], message) {
  const { cwd, goal, action, review } = task;
  const delegated = task.mode === 'delegate';
  const readOnly = delegated && action !== 'execute';
  // The adapter already formats the review target for the initial review.
  const prompt = readOnly ? [
    'Do not install packages or run tests. Put the full answer in message, in the language of the user.',
    'If authorization or a decision is missing, return blocked with questions. Otherwise return completed or failed with questions: [].',
    'List only actual checks with exit codes.',
    JSON.stringify({ goal, action, review: sessionId ? review : undefined, userReply: message })
  ].join('\n') : writePrompt(task, plan, feedback, sessionId, extraPaths, message);
  return {
    workflowMode: task.mode ?? 'collaborate', taskAction: task.action ?? 'execute',
    mode: sessionId ? 'resume' : task.action ?? 'execute', ...(sessionId ? { sessionId } : {}),
    ...(review && !sessionId ? { review } : {}),
    ...(readOnly ? { effort: action === 'review' ? 'high' : task.effort ?? 'medium' } : {}),
    cwd, prompt, progress: true, readOnly, keepSkills: true, rawPrompt: false, capacityThreshold: 1,
    denyRules: ['command(regex:.*workflow\\.mjs.*)'],
    outputSchema: JSON.stringify(outputSchema(delegated ? delegateSchema : reportSchema))
  };
}

// Always wait for close, including on abort and broken stdin. The bound Worker
// owns its descendants, so killing this one process closes its private job.
export function runGemini(request, { threadId, turnId, signal, activity, stderr }, cli = workerCli) {
  if (process.env.CODEX_GEMINI_CHILD) throw new Error('Workflow children cannot delegate.');
  if (cli === workerCli && !isMainEntry(new URL('./workflow.mjs', import.meta.url).href)) {
    throw new Error('Use the desktop workflow to start Gemini.');
  }
  signal.throwIfAborted();
  const child = spawn(process.execPath, [cli, '--codex-turn', threadId, turnId], {
    cwd: request.cwd, windowsHide: true, stdio: 'pipe', env: { ...process.env, CODEX_GEMINI_CHILD: 'worker' }
  });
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

// One invocation owns one private Worker IPC channel. The command-line path
// for a delegated request stays single-shot. No state survives this closure.
export function createGeminiTask({ threadId, turnId, signal, fail }) {
  if (process.env.CODEX_GEMINI_CHILD || !isMainEntry(new URL('./workflow.mjs', import.meta.url).href)) {
    throw new Error('Use the desktop workflow to start Gemini.');
  }
  const stopped = Promise.withResolvers();
  let child, pending, scope, closing = false, closed = false, exitCode, deadline;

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
    const { resolve } = pending;
    pending = undefined;
    resolve({ code: null, result: message.result });
  }

  function run(request, context) {
    signal.throwIfAborted();
    const { task, round, activity } = context;
    if (pending || closing || closed || threadId !== context.threadId || turnId !== context.turnId ||
        task.mode !== 'collaborate' || task.action !== 'execute' || request.cwd !== task.cwd ||
        !task.authorized || (scope && scope !== digest(task))) throw new Error('Gemini task changed or unavailable.');
    if (!child) {
      scope = digest(task);
      child = spawn(process.execPath, [workerCli, '--codex-turn', threadId, turnId], {
        cwd: request.cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, CODEX_GEMINI_CHILD: 'worker' }
      });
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
