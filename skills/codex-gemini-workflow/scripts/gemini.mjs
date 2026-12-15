import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverInstalledSkills, extractReferencedSkills, findAgentsFiles } from '../../../hooks/skill-gate.mjs';
import { outputSchema, reportSchema } from './contracts.mjs';
import { allowed } from './workspace.mjs';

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

export function workerRequest(task, plan, feedback, sessionId, extraPaths = []) {
  const { cwd, goal, decisions, allowedPaths, excludedPaths, acceptance, checks, baseline } = task;
  const skills = projectSkills(task, [...(plan?.paths ?? []), ...extraPaths, ...(sessionId ? allowedPaths : [])]);
  const prompt = [
    'Implement only the authorized task. Follow applicable AGENTS.md and use read_file on required skills before edits.',
    'Do not edit protected files or skill directories, delegate, invoke workflows, sign acceptance, stage, commit or push.',
    'Pause and return blockers for any new decision or scope conflict. Self-review the cumulative diff.',
    'Run the requested checks. Report commands verbatim, exit codes, self-review and blockers.',
    'List cumulative task changes still present in Git, including new files. Use cwd-relative paths with forward slashes.',
    JSON.stringify({ goal, decisions, allowedPaths, excludedPaths, protectedFiles: baseline.files.map(item => item.path),
      acceptance, checks, plan, feedback, skills })
  ].join('\n');
  return {
    mode: sessionId ? 'resume' : 'execute', ...(sessionId ? { sessionId } : {}),
    cwd, prompt, progress: true, readOnly: false, keepSkills: true, rawPrompt: false, capacityThreshold: 1,
    denyRules: ['command(regex:.*workflow\\.mjs.*)', 'command(regex:.*accept\\.mjs.*)'],
    outputSchema: JSON.stringify(outputSchema(reportSchema))
  };
}

// Always wait for close, including on abort and broken stdin. The bound Worker
// owns its descendants, so killing this one process closes its private job.
export function runGemini(request, { threadId, turnId, signal, stderr = process.stderr }, cli = workerCli) {
  if (process.env.CODEX_GEMINI_CHILD) throw new Error('Workflow children cannot delegate.');
  signal.throwIfAborted();
  const child = spawn(process.execPath, [cli, '--codex-turn', threadId, turnId], {
    cwd: request.cwd, windowsHide: true, stdio: 'pipe', env: { ...process.env, CODEX_GEMINI_CHILD: 'worker' }
  });
  return new Promise((resolve, reject) => {
    let stdout = '', error;
    const cancel = () => child.kill();
    signal.addEventListener('abort', cancel, { once: true });
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.pipe(stderr, { end: false });
    child.on('error', cause => { error = cause; });
    child.stdin.on('error', cause => { error ??= cause; });
    child.once('close', code => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) return reject(signal.reason);
      if (error) return reject(error);
      try { resolve({ code, result: JSON.parse(stdout) }); }
      catch { reject(new Error('Invalid Worker JSON (exit ' + code + ').')); }
    });
    child.stdin.end(JSON.stringify(request), 'utf8');
  });
}
