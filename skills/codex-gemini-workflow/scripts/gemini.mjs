import fs from 'node:fs';
import path from 'node:path';
import { discoverInstalledSkills, extractReferencedSkills, findAgentsFiles } from '../../../hooks/skill-gate.mjs';
import { delegateSchema, outputSchema, reportSchema } from './contracts.mjs';
import { additionalContext, allowed, pathInstructions, projectPath, workspaces } from './workspace.mjs';

const delegateOutput = JSON.stringify(outputSchema(delegateSchema));
const reportOutput = JSON.stringify(outputSchema(reportSchema));

function projectRules(task, paths) {
  const dirs = new Set(workspaces(task).map(scope => scope.cwd));
  for (const file of new Set(paths)) {
    if (!allowed(task, file)) continue;
    const target = path.resolve(task.cwd, file);
    dirs.add(fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : path.dirname(target));
  }
  const required = new Set();
  // Ancestors are shared, but identically named skills can resolve differently
  // in each subdirectory. Cache only the text, only for this request.
  const rules = new Map();
  for (const dir of dirs) {
    const files = findAgentsFiles(dir);
    if (!files.length) continue;
    const installed = discoverInstalledSkills(dir);
    for (const file of files) {
      if (!rules.has(file)) rules.set(file, fs.readFileSync(file, 'utf8'));
      for (const skill of extractReferencedSkills(rules.get(file), installed)) required.add(skill.primaryPath);
    }
  }
  return { skills: [...required], agentsFiles: [...rules.keys()].map(file => file.replaceAll('\\', '/')) };
}

function writePrompt(task, plan, feedback, sessionId, extraPaths, message) {
  const { goal, decisions, allowedPaths, excludedPaths, acceptance, checks, baseline } = task;
  const delegated = task.mode === 'delegate';
  const paths = sessionId || delegated ? workspaces(task).flatMap(scope =>
    scope.allowedPaths.map(file => projectPath(task, scope, file))) : [];
  const rules = projectRules(task, [...(plan?.paths ?? []), ...extraPaths, ...paths]);
  const instructions = [
    'agentsFiles lists existing AGENTS.md files found for the project roots and supplied paths. ' +
    'Check existence before reading any other AGENTS.md. Do not probe missing files with read_file.',
    ...(task.additionalWorkspaces ? [pathInstructions] : [])
  ];
  const context = { goal, decisions, allowedPaths, excludedPaths, protectedFiles: baseline?.files.map(item => item.path),
    acceptance, checks, ...rules, additionalWorkspaces: additionalContext(task) };
  return delegated ? [
    'You own this task. Answer the user directly in their language. Do not delegate or invoke workflows.',
    'Investigate, choose the solution within authorization, implement, self-review, test and fix issues yourself. ' +
      'Respect allowedPaths, exclusions, protected files, AGENTS.md and required skills. Never stage, commit, push or sign acceptance.',
    'Never expand permissions. Return blocked with questions for decisions outside user authorization. ' +
    'Otherwise return completed or failed with empty questions. Put the full answer in message. Report actual checks and exit codes only.',
    ...instructions,
    JSON.stringify({ ...context, action: task.action, userReply: message })
  ].join('\n') : [
    'Implement only the authorized task. Follow applicable AGENTS.md and use read_file on required skills before edits.',
    'Do not edit protected files or skill directories, delegate, invoke workflows, sign acceptance, stage, commit or push.',
    'Pause and return blockers for any new decision or scope conflict. Self-review the cumulative diff.',
    'Run the requested checks. Report commands verbatim, exit codes, self-review and blockers.',
    'List cumulative task changes still present in Git, including new files.',
    ...instructions,
    ...(!task.additionalWorkspaces ? ['Use cwd-relative paths with forward slashes.'] : []),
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
    ...(!readOnly && task.additionalWorkspaces && { addDir: task.additionalWorkspaces.map(scope => scope.cwd) }),
    cwd, prompt, progress: true, readOnly, keepSkills: true, rawPrompt: false, capacityThreshold: 1,
    denyRules: ['command(regex:.*workflow\\.mjs.*)'],
    outputSchema: delegated ? delegateOutput : reportOutput
  };
}
