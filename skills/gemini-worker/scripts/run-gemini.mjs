import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODES = new Set(['analyze', 'execute', 'review', 'resume']);
const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_EFFORT = { analyze: 'medium', review: 'high', execute: 'max', resume: 'max' };
const DEFAULT_CAPACITY_THRESHOLD = 2;
const MODEL_CAPACITY_RE = /(?:selected model is at capacity|model is (?:currently )?(?:overloaded|at capacity)|resource_exhausted|quota exceeded|rate limit exceeded)\b/i;

const RECURSION_DENY_RULES = [
  'command(codex)',
  'command(agy)',
  'command(regex:.*run-codex\\.mjs.*)',
  'command(regex:.*run-gemini\\.mjs.*)'
];

const READ_ONLY_GIT_ALLOW_RULES = [
  'command(regex:^git\\s+(status|diff|log|show|rev-parse|branch|ls-files|grep)(\\s.*)?$)'
];

export function buildWorkerPreamble(keepSkills = true) {
  const skillRules = keepSkills
    ? [
        '- Priority order: (1) explicit goals, scope, constraints, and decisions in this prompt > (2) repository AGENTS.md > (3) installed or repository skills (SKILL.md).',
        '- You may discover, read, and apply relevant non-recursive skills (SKILL.md) to guide execution and self-checks, but never let a skill widen scope or override decisions in this prompt.'
      ]
    : [
        '- Follow engineering rules in the repository AGENTS.md, but never discover, read, load, or apply any skills (host, repository, or bundled SKILL.md files).',
        '- If AGENTS.md or repository docs instruct using a skill (such as decision-lock, audit-refactor-project, tidy-code, concise-plan-docs, or code-analysis), that skill belongs strictly to the calling agent, not to you. Follow only the concrete constraints given in this prompt.'
      ];
  return [
    'Worker execution rules:',
    '- Execute only the assigned task within the stated goals, scope, and command boundaries.',
    ...skillRules,
    '- Never invoke recursive delegation skills (such as codex-worker, gemini-worker, claude-consult, or claude-web), run codex/agy CLIs, or delegate to other agents.',
    '- Do not widen scope, redesign unrelated code, or perform unrequested refactors.',
    '- If the target repository contains AGENTS.md, read it before editing files so repository rules and PreToolUse hooks are satisfied.',
    '- Self-check before finishing: review your own diff and run the relevant verification commands (or state clearly why verification was not run).',
    '- If a requirement is ambiguous, conflicts with AGENTS.md or existing code, or requires a product/architecture decision outside your brief, stop and report the conflict and options back to the caller instead of guessing.',
    '- Report concise, concrete facts: what changed (exact file paths and key symbols), commands run and exit codes, self-check findings, and any blockers or open questions.'
  ].join('\n');
}

export const WORKER_PREAMBLE = buildWorkerPreamble(true);

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function dedupe(items) {
  return [...new Set(items)];
}

export function buildReviewPrompt(review = {}, promptText = '') {
  const parts = [
    'Perform an independent read-only code review. Do not modify any files.'
  ];
  if (review.title) {
    parts.push(`Review title: ${String(review.title).trim()}`);
  }
  if (review.uncommitted) {
    parts.push('Target diff: inspect current uncommitted working-tree and staged changes (use `git status`, `git diff`, and `git diff --cached`).');
  } else if (review.base) {
    const base = String(review.base).trim();
    parts.push(`Target diff: inspect changes against base ref \`${base}\` (use \`git diff ${base}...HEAD\` and \`git log --oneline ${base}..HEAD\`).`);
  } else if (review.commit) {
    const commit = String(review.commit).trim();
    parts.push(`Target diff: inspect commit \`${commit}\` (use \`git show ${commit}\`).`);
  } else if (!promptText) {
    parts.push('Target diff: inspect current uncommitted working-tree and staged changes (use `git status`, `git diff`, and `git diff --cached`).');
  }

  if (promptText) {
    parts.push(`Review focus:\n${promptText}`);
  }
  parts.push('Report concrete findings with exact file paths, line numbers, severity, and reproduction/impact. Skip pure style nits unless they hide bugs.');
  return parts.join('\n\n');
}

export function buildPrompt(prompt, { rawPrompt = false, keepSkills = true } = {}) {
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('prompt is required and must be non-empty.');
  return rawPrompt ? text : `${buildWorkerPreamble(keepSkills)}\n\n---\n\n${text}`;
}

export function buildSessionSettings({
  readOnly,
  keepMcp = false,
  allowCommands = [],
  denyRules = [],
  sandbox = true
}) {
  const allow = [];
  if (readOnly) {
    allow.push(...READ_ONLY_GIT_ALLOW_RULES);
  }
  allow.push(...normalizeStringList(allowCommands));

  const deny = [...RECURSION_DENY_RULES];
  if (readOnly) {
    deny.push('write_file(*)');
  }
  if (!keepMcp) {
    deny.push('mcp(*)');
  }
  deny.push(...normalizeStringList(denyRules));

  const permissions = {};
  if (allow.length) permissions.allow = dedupe(allow);
  if (deny.length) permissions.deny = dedupe(deny);

  const settings = {
    notifications: false,
    disableSlashCommands: true,
    artifactReviewPolicy: 'always-proceed',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: Boolean(sandbox),
    permissions
  };

  if (!readOnly) {
    // Allow build/test commands in execute mode while keeping Deny > Ask > Allow active.
    settings.toolPermission = 'always-proceed';
  }

  return settings;
}

export function buildGeminiInvocation(options = {}, env = process.env) {
  const mode = options.mode || 'analyze';
  if (!MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${[...MODES].join(', ')}.`);
  }
  if (options.dangerouslyBypass) {
    throw new Error('dangerouslyBypass is disabled in gemini-worker.');
  }

  const cwd = path.resolve(options.cwd || process.cwd());
  const effort = options.effort || DEFAULT_EFFORT[mode];
  if (!EFFORTS.has(effort)) {
    throw new Error(`Invalid effort "${effort}". Expected one of: ${[...EFFORTS].join(', ')}.`);
  }

  const keepSkills = options.keepSkills !== false;
  const rawPrompt = Boolean(options.rawPrompt);
  const keepMcp = Boolean(options.keepMcp);
  const sandbox = options.sandbox !== false;
  const readOnly = mode === 'analyze' || mode === 'review' || (mode === 'resume' && Boolean(options.readOnly));

  const review = mode === 'review' ? (options.review || {}) : {};
  const reviewTargetCount = mode === 'review'
    ? [Boolean(review.uncommitted), Boolean(review.base), Boolean(review.commit)].filter(Boolean).length
    : 0;
  if (reviewTargetCount > 1) {
    throw new Error('review accepts at most one of uncommitted, base, or commit.');
  }

  let sessionId = null;
  if (mode === 'resume') {
    sessionId = String(options.sessionId || '').trim();
    if (!sessionId || sessionId === '--continue' || sessionId === '-c' || sessionId === '--last') {
      throw new Error('resume mode requires an explicit sessionId (never --continue or --last).');
    }
  }

  let userPrompt;
  if (mode === 'review') {
    const promptText = String(options.prompt ?? '').trim();
    const reviewBody = buildReviewPrompt(review, promptText);
    userPrompt = buildPrompt(reviewBody, { rawPrompt, keepSkills });
  } else {
    userPrompt = buildPrompt(options.prompt, { rawPrompt, keepSkills });
  }

  const settings = buildSessionSettings({
    readOnly,
    keepMcp,
    allowCommands: options.allowCommands,
    denyRules: options.denyRules,
    sandbox
  });

  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--print-timeout', '0s',
    '--disable-slash-commands',
    '--effort', effort
  ];

  if (sandbox) {
    args.push('--sandbox');
  }

  if (!readOnly) {
    args.push('--mode', 'accept-edits');
  }

  if (options.model) {
    args.push('--model', String(options.model));
  }

  if (sessionId) {
    args.push('--conversation', sessionId);
  }

  if (Array.isArray(options.addDir)) {
    for (const dir of options.addDir) {
      if (dir) args.push('--add-dir', path.resolve(dir));
    }
  }

  if (options.outputSchema) {
    const rawSchema = String(options.outputSchema).trim();
    if (rawSchema) {
      const schemaArg = rawSchema.startsWith('{') ? rawSchema : path.resolve(rawSchema);
      args.push('--json-schema', schemaArg);
    }
  }

  args.push('--settings', JSON.stringify(settings));

  const stdinPayload = `${JSON.stringify({
    event: 'user',
    message: { content: userPrompt }
  })}\n`;

  return {
    command: env.AGY_BIN || 'agy',
    args,
    cwd,
    mode,
    effort,
    readOnly,
    settings,
    stdinPrompt: userPrompt,
    stdinPayload,
    capacityThreshold: Number.isInteger(options.capacityThreshold) && options.capacityThreshold >= 1
      ? options.capacityThreshold
      : DEFAULT_CAPACITY_THRESHOLD
  };
}

function extractErrorTextFromLine(line, isStdout) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (isStdout) {
    try {
      const event = JSON.parse(trimmed);
      if (event.event === 'result' && typeof event.result?.error === 'string' && event.result.error) {
        return event.result.error;
      }
      if (event.event === 'step_update' && typeof event.step_update?.tool_info?.error?.message === 'string') {
        return event.step_update.tool_info.error.message;
      }
      if (event.event === 'error' && typeof event.message === 'string') {
        return event.message;
      }
      return null;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function isModelAtCapacityText(text) {
  return typeof text === 'string' && MODEL_CAPACITY_RE.test(text);
}

export function parseStreamJsonOutput(stdout) {
  let sessionId = null;
  let status = null;
  let lastMessage = '';
  let streamedMessage = '';
  let structuredOutput = undefined;
  let usage = null;
  let deniedActions = [];
  let numTurns = null;
  const errors = [];
  const nonJsonLines = [];

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      nonJsonLines.push(line);
      continue;
    }

    if (event.event === 'init') {
      if (event.conversation_id) sessionId = event.conversation_id;
    } else if (event.event === 'step_update' && event.step_update) {
      const su = event.step_update;
      if (su.conversation_id && !sessionId) sessionId = su.conversation_id;
      if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
        streamedMessage += su.text_delta;
      }
      if (su.state === 'ERROR' && typeof su.tool_info?.error?.message === 'string') {
        errors.push(su.tool_info.error.message);
      }
    } else if (event.event === 'result' && event.result) {
      const res = event.result;
      if (res.conversation_id) sessionId = res.conversation_id;
      if (typeof res.status === 'string') status = res.status;
      if (typeof res.response === 'string') lastMessage = res.response;
      if (res.structured_output !== undefined) structuredOutput = res.structured_output;
      if (res.usage) usage = res.usage;
      if (typeof res.num_turns === 'number') numTurns = res.num_turns;
      if (Array.isArray(res.denied_actions) && res.denied_actions.length) {
        deniedActions = res.denied_actions;
      }
      if (typeof res.error === 'string' && res.error) {
        errors.push(res.error);
      }
    } else if (event.event === 'error' && typeof event.message === 'string') {
      errors.push(event.message);
    }
  }

  if (!lastMessage && streamedMessage) {
    lastMessage = streamedMessage;
  }
  if (!lastMessage && nonJsonLines.length) {
    lastMessage = nonJsonLines.join('\n');
  }

  return {
    sessionId,
    status,
    lastMessage: lastMessage.trimEnd(),
    structuredOutput,
    usage,
    numTurns,
    deniedActions,
    errors
  };
}

function killProcessTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      stdio: 'ignore'
    });
  } else {
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 2000).unref();
  }
}

export async function runGemini(options = {}, env = process.env, { spawnFn = spawn } = {}) {
  const invocation = buildGeminiInvocation(options, env);
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: invocation.mode,
      effort: invocation.effort,
      readOnly: invocation.readOnly,
      cwd: invocation.cwd,
      command: invocation.command,
      args: invocation.args,
      settings: invocation.settings,
      stdinPrompt: invocation.stdinPrompt
    };
  }

  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawnFn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    let stdoutCapacityHits = 0;
    let stderrCapacityHits = 0;
    let capacityAborted = false;
    let settled = false;

    const checkCapacityLine = (line, isStdout) => {
      if (settled || capacityAborted) return;
      const errText = extractErrorTextFromLine(line, isStdout);
      if (!isModelAtCapacityText(errText)) return;
      if (isStdout) stdoutCapacityHits += 1;
      else stderrCapacityHits += 1;
      if (Math.max(stdoutCapacityHits, stderrCapacityHits) >= invocation.capacityThreshold) {
        capacityAborted = true;
        killProcessTree(child);
      }
    };

    const consumeLines = (chunk, isStdout) => {
      const combined = (isStdout ? stdoutLineBuf : stderrLineBuf) + chunk;
      const lines = combined.split(/\r?\n/);
      const tail = lines.pop() ?? '';
      if (isStdout) stdoutLineBuf = tail;
      else stderrLineBuf = tail;
      for (const line of lines) checkCapacityLine(line, isStdout);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      consumeLines(chunk, true);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      consumeLines(chunk, false);
    });

    const finish = (exitCode, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (stdoutLineBuf) checkCapacityLine(stdoutLineBuf, true);
      if (stderrLineBuf) checkCapacityLine(stderrLineBuf, false);
      const parsed = parseStreamJsonOutput(stdout);
      const errors = [...parsed.errors];
      const capacityErrorCount = Math.max(stdoutCapacityHits, stderrCapacityHits);
      if (spawnError) errors.push(spawnError.message);
      if (capacityAborted) {
        errors.push(`Aborted after ${capacityErrorCount} model-capacity/rate-limit errors.`);
      }
      const trimmedStderr = stderr.trim();
      const statusOk = parsed.status == null || parsed.status === 'SUCCESS';
      resolve({
        ok: !capacityAborted && !spawnError && exitCode === 0 && statusOk,
        mode: invocation.mode,
        effort: invocation.effort,
        exitCode: exitCode ?? 1,
        ...(parsed.status ? { status: parsed.status } : {}),
        ...(capacityAborted ? { abortedReason: 'model_at_capacity' } : {}),
        ...(capacityErrorCount > 0 ? { capacityErrorCount } : {}),
        sessionId: parsed.sessionId,
        durationMs: Date.now() - startedAt,
        lastMessage: parsed.lastMessage,
        ...(parsed.structuredOutput !== undefined ? { structuredOutput: parsed.structuredOutput } : {}),
        ...(parsed.numTurns != null ? { numTurns: parsed.numTurns } : {}),
        usage: parsed.usage,
        ...(parsed.deniedActions.length ? { deniedActions: parsed.deniedActions } : {}),
        ...(errors.length ? { errors } : {}),
        ...(trimmedStderr ? { stderr: trimmedStderr.slice(0, 4000) } : {})
      });
    };

    child.on('error', (error) => finish(1, error));
    child.on('close', (code) => finish(code));

    child.stdin.end(invocation.stdinPayload, 'utf8');
  });
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

async function main() {
  const raw = await readStdin();
  if (!raw) {
    process.stderr.write('Expected a JSON request object on stdin. See references/usage.md.\n');
    process.exitCode = 1;
    return;
  }
  let request;
  try {
    request = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`Invalid JSON on stdin: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  try {
    const result = await runGemini(request);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
    process.exitCode = 1;
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainEntry()) {
  await main();
}
