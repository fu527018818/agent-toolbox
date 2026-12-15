import path from 'node:path';
import { parseTranscript } from '../../../shared/worker/result.mjs';
import { normalizeRequest, reviewTarget } from '../../../shared/worker/request.mjs';
import { buildPrompt } from '../../../shared/worker/prompt.mjs';

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const MODEL_CAPACITY_RE = /(?:selected model is at capacity|model is (?:currently )?(?:overloaded|at capacity)|resource_exhausted|quota exceeded|rate limit exceeded)\b/i;

const RECURSION_DENY_RULES = [
  'command(codex)',
  'command(agy)',
  'command(regex:.*run-codex\\.mjs.*)',
  'command(regex:.*run-gemini\\.mjs.*)'
];

// Limit automatic grants to common inspection commands. Git status and
// fingerprints are still checked independently by the workflow.
const GIT_ALLOW_RULE = 'command(regex:^git([ \\t]+--no-pager)?[ \\t]+' +
  '(status|diff|show|log|blame|ls-files|ls-tree|rev-parse|rev-list|merge-base|grep|describe|shortlog)' +
  '([ \\t]+[^\\r\\n;&|<>$`]+)?$)';
const GIT_OUTPUT_DENY = 'command(regex:^git[ \\t].*[ \\t]--(output|ext-diff|textconv|exec-path).*$)';
const READ_ONLY_RULES = [
  '- This task is read-only. Do not modify files or run commands that change local or remote state. Use Git only for inspection. Never change the worktree, index, refs, configuration or remotes.',
  '- Run each Git command directly in its own tool call. Start with `git` (e.g. `git status --short`). Do not wrap commands in `cmd /c` or another shell.'
];

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function dedupe(items) {
  return [...new Set(items)];
}

export function buildReviewPrompt(review = {}, promptText = '') {
  review = reviewTarget(review);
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
  }

  if (promptText) {
    parts.push(`Review focus:\n${promptText}`);
  }
  parts.push('Report concrete findings with exact file paths, line numbers, severity, and reproduction/impact. Skip pure style nits unless they hide bugs.');
  return parts.join('\n\n');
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
    allow.push(GIT_ALLOW_RULE);
  }
  allow.push(...normalizeStringList(allowCommands));

  const deny = [...RECURSION_DENY_RULES];
  if (readOnly) {
    deny.push('write_file(*)', 'edit_file(*)', GIT_OUTPUT_DENY);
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
  const { mode, cwd, effort, keepSkills, rawPrompt, readOnly, review, sessionId, capacityThreshold } =
    normalizeRequest(options, 'gemini', EFFORTS, null);
  const keepMcp = Boolean(options.keepMcp);
  const sandbox = options.sandbox !== false;

  const body = mode === 'review'
    ? buildReviewPrompt(review, String(options.prompt ?? '').trim())
    : options.prompt;
  const userPrompt = buildPrompt(body, {
    rawPrompt, keepSkills, delegated: options.workflowMode === 'delegate', extraRules: readOnly ? READ_ONLY_RULES : []
  });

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
    '--disable-slash-commands'
  ];
  // Leave the selected AGY variant intact for execution and follow-ups.
  if (effort !== null) args.push('--effort', effort);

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
    sessionId, capacityThreshold, workspaceRoot: options.workspaceRoot, workflowMode: options.workflowMode ?? 'collaborate'
  };
}

export function isModelAtCapacityText(text) {
  return typeof text === 'string' && MODEL_CAPACITY_RE.test(text);
}

const toolSteps = new WeakMap();
function consume(result, event) {
  result.deniedActions ??= [];
  result.status ??= null;
  result.numTurns ??= null;
  if (event.event === 'init') {
    result.sessionId = event.conversation_id ?? null;
  } else if (event.event === 'step_update' && event.step_update) {
    const step = event.step_update;
    if (step.tool_info && Number.isInteger(step.step_index)) {
      if (!toolSteps.has(result)) toolSteps.set(result, new Set());
      result.toolCalls = toolSteps.get(result).add(step.step_index).size;
    }
    result.sessionId ??= step.conversation_id ?? null;
    if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
      result.streamedMessage = (result.streamedMessage || '') + step.text_delta;
    }
    return step.tool_info?.error?.message;
  } else if (event.event === 'result' && event.result) {
    const data = event.result;
    result.completed = true;
    result.status = data.status ?? null;
    result.failed = Boolean(data.error) || data.status !== 'SUCCESS';
    result.sessionId = data.conversation_id ?? result.sessionId;
    if (typeof data.response === 'string') result.lastMessage = data.response;
    result.structuredOutput = data.structured_output;
    result.usage = data.usage ?? null;
    result.numTurns = data.num_turns ?? null;
    if (Array.isArray(data.denied_actions)) result.deniedActions = data.denied_actions;
    return data.error;
  } else if (event.event === 'error') {
    return event.message;
  }
}

export function parseStreamJsonOutput(stdout) {
  return parseTranscript(consume, stdout);
}

export const geminiAdapter = {
  provider: 'gemini', build: buildGeminiInvocation, consume, isModelAtCapacityText
};
