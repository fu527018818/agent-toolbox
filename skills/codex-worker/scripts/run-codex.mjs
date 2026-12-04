import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODES = new Set(['analyze', 'execute', 'review', 'resume']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max']);
const DEFAULT_EFFORT = { analyze: 'ultra', review: 'ultra', execute: 'ultra', resume: 'ultra' };
export const DIRECT_MODEL = 'gpt-6.2-astra';
export const RELAY_MODELS = ['gpt-6.2-astra', 'gpt-6.1-sol', 'deepseek-v4.1-flash-1017'];
const MODEL_ALIASES = {
  '6.2': 'gpt-6.2-astra',
  astra: 'gpt-6.2-astra',
  '6.1': 'gpt-6.1-sol',
  sol: 'gpt-6.1-sol',
  deepseek: 'deepseek-v4.1-flash-1017'
};
const DEFAULT_SERVICE_TIER = 'priority';
const DEFAULT_CAPACITY_THRESHOLD = 2;
const MODEL_CAPACITY_RE = /selected model is at capacity\b/i;

const WORKER_PREAMBLE_WITH_SKILLS = [
  'Worker execution rules:',
  '- Execute only the assigned task within the stated file and command boundaries.',
  '- You may apply relevant local code-quality or analysis skills (such as tidy-code, code-analysis, or decision-lock) to maximize accuracy and code quality, strictly inside the assigned scope.',
  '- Never use a skill to widen scope, redesign unrelated code, perform unrequested repo-wide refactors, or delegate to other agents (such as claude-consult, claude-web, or nested Codex sessions).',
  '- Report concrete facts only: exact file paths, line numbers, commands run, exit codes, and any blockers or unfinished items.'
].join('\n');

const WORKER_PREAMBLE_NO_SKILLS = [
  'Worker execution rules:',
  '- Execute only the assigned task within the stated file and command boundaries.',
  '- Do not load or apply host skills (such as tidy-code, audit-refactor-project, claude-consult, or claude-web) and do not delegate to other agents.',
  '- Do not widen scope, redesign unrelated code, or perform unrequested refactors.',
  '- Report concrete facts only: exact file paths, line numbers, commands run, exit codes, and any blockers or unfinished items.'
].join('\n');

export function resolveCodexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function discoverActiveProvider(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return 'openai';
  const raw = fs.readFileSync(configPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break;
    const match = trimmed.match(/^model_provider\s*=\s*["']([^"']+)["']/);
    if (match) return match[1].trim() || 'openai';
  }
  return 'openai';
}

export function resolveModel(requestedModel, isRelay = false) {
  const raw = String(requestedModel ?? '').trim();
  if (!raw) return isRelay ? RELAY_MODELS[0] : DIRECT_MODEL;
  return MODEL_ALIASES[raw.toLowerCase()] || raw;
}

function findWindowsDesktopCodex(windowsAppsDir, { queryAppx = true, env = process.env } = {}) {
  if (windowsAppsDir && fs.existsSync(windowsAppsDir)) {
    try {
      const entries = fs.readdirSync(windowsAppsDir, { withFileTypes: true });
      const candidates = entries
        .filter(entry => entry.isDirectory() && /^OpenAI\.Codex_/i.test(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const name of candidates) {
        const exe = path.join(windowsAppsDir, name, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(exe)) return exe;
      }
    } catch {
      // C:\Program Files\WindowsApps denies directory listing to standard users; fall through to Appx query.
    }
  }
  if (!queryAppx) return null;
  const probe = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation"],
    { env, windowsHide: true, encoding: 'utf8' }
  );
  if (probe.status !== 0 || !probe.stdout) return null;
  const locations = probe.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const dir of locations) {
    const exe = path.join(dir, 'app', 'resources', 'codex.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

export function resolveCodexBin(env = process.env, {
  platform = process.platform,
  windowsAppsDir = path.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsApps'),
  checkPath = true,
  queryAppx = true
} = {}) {
  if (env.CODEX_BIN) return env.CODEX_BIN;
  if (platform !== 'win32') return 'codex';
  if (checkPath) {
    const probe = spawnSync('where.exe', ['codex'], { env, windowsHide: true, stdio: 'ignore' });
    if (probe.status === 0) return 'codex';
  }
  return findWindowsDesktopCodex(windowsAppsDir, { queryAppx, env }) || 'codex';
}

export function discoverConfigSuppressions(codexHome, { keepPlugins = false, keepMcp = false } = {}) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return [];
  const raw = fs.readFileSync(configPath, 'utf8');
  const overrides = [];
  const seen = new Set();

  if (!keepPlugins) {
    for (const match of raw.matchAll(/^\s*\[plugins\.("[^"]+"|[A-Za-z0-9_-]+)\]\s*$/gm)) {
      const key = match[1];
      const expr = `plugins.${key}.enabled=false`;
      if (!seen.has(expr)) {
        seen.add(expr);
        overrides.push(expr);
      }
    }
  }

  if (!keepMcp) {
    for (const match of raw.matchAll(/^\s*\[mcp_servers\.("[^"]+"|[A-Za-z0-9_-]+)\]\s*$/gm)) {
      const key = match[1];
      const expr = `mcp_servers.${key}.enabled=false`;
      if (!seen.has(expr)) {
        seen.add(expr);
        overrides.push(expr);
      }
    }
  }

  return overrides;
}

export function buildPrompt(prompt, { rawPrompt = false, keepSkills = true } = {}) {
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('prompt is required and must be non-empty.');
  if (rawPrompt) return text;
  const preamble = keepSkills ? WORKER_PREAMBLE_WITH_SKILLS : WORKER_PREAMBLE_NO_SKILLS;
  return `${preamble}\n\n---\n\n${text}`;
}

export function buildCodexInvocation(options = {}, env = process.env) {
  const mode = options.mode || 'analyze';
  if (!MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${[...MODES].join(', ')}.`);
  }
  if (options.dangerouslyBypass) {
    throw new Error('dangerouslyBypass is disabled in codex-worker.');
  }

  const cwd = path.resolve(options.cwd || process.cwd());
  const effort = options.effort || DEFAULT_EFFORT[mode];
  if (!EFFORTS.has(effort)) {
    throw new Error(`Invalid effort "${effort}". Expected one of: ${[...EFFORTS].join(', ')}.`);
  }
  const persist = mode === 'resume' ? true : Boolean(options.persist);
  const keepSkills = options.keepSkills !== false;
  const codexHome = resolveCodexHome(env);
  const provider = discoverActiveProvider(codexHome);
  const isRelay = provider !== 'openai';
  const model = resolveModel(options.model, isRelay);
  const availableModels = isRelay ? [...RELAY_MODELS] : [DIRECT_MODEL];
  const defaultServiceTier = /^deepseek/i.test(model) ? null : DEFAULT_SERVICE_TIER;
  const serviceTier = options.serviceTier === undefined
    ? defaultServiceTier
    : (options.serviceTier === null ? null : String(options.serviceTier));
  const args = ['exec'];

  if (mode === 'resume') {
    args.push('resume');
  } else if (mode === 'review') {
    args.push('review');
  }

  // Common isolation flags
  args.push('--json');
  args.push('--disable', 'hooks');
  if (!keepSkills) {
    args.push('--enable', 'skip_host_skill_discovery');
    args.push('-c', 'suppress_unstable_features_warning=true');
  }
  args.push('-c', 'notify=[]');
  args.push('-c', `model_reasoning_effort="${effort}"`);
  if (serviceTier) {
    args.push('-c', `service_tier="${serviceTier}"`);
  }

  for (const expr of discoverConfigSuppressions(codexHome, {
    keepPlugins: Boolean(options.keepPlugins),
    keepMcp: Boolean(options.keepMcp)
  })) {
    args.push('-c', expr);
  }

  args.push('-m', model);

  if (mode === 'analyze' || mode === 'execute') {
    const sandbox = mode === 'analyze' ? 'read-only' : 'workspace-write';
    args.push('-s', sandbox);
    args.push('-C', cwd);
    if (Array.isArray(options.addDir)) {
      for (const dir of options.addDir) {
        if (dir) args.push('--add-dir', path.resolve(dir));
      }
    }
  } else if (mode === 'review') {
    args.push('-c', 'sandbox_mode="read-only"');
    const review = options.review || {};
    const targets = [Boolean(review.uncommitted), Boolean(review.base), Boolean(review.commit)].filter(Boolean).length;
    if (targets > 1) {
      throw new Error('review accepts at most one of uncommitted, base, or commit.');
    }
    if (review.uncommitted) args.push('--uncommitted');
    else if (review.base) args.push('--base', String(review.base));
    else if (review.commit) args.push('--commit', String(review.commit));
    else args.push('--uncommitted');
    if (review.title) args.push('--title', String(review.title));
  }

  if (options.worktree) args.push('--worktree');
  if (!persist) args.push('--ephemeral');
  if (options.skipGitRepoCheck !== false && mode !== 'review') {
    args.push('--skip-git-repo-check');
  }
  if (options.outputSchema) {
    args.push('--output-schema', path.resolve(options.outputSchema));
  }

  let stdinPrompt = null;
  const promptOpts = { rawPrompt: Boolean(options.rawPrompt), keepSkills };
  if (mode === 'resume') {
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId || sessionId === '--last') {
      throw new Error('resume mode requires an explicit sessionId (never --last).');
    }
    stdinPrompt = buildPrompt(options.prompt, promptOpts);
    args.push(sessionId, '-');
  } else if (mode === 'review') {
    if (options.prompt && String(options.prompt).trim()) {
      stdinPrompt = buildPrompt(options.prompt, promptOpts);
      args.push('-');
    }
  } else {
    stdinPrompt = buildPrompt(options.prompt, promptOpts);
    args.push('-');
  }

  return {
    command: resolveCodexBin(env),
    args,
    cwd,
    mode,
    provider,
    isRelay,
    model,
    availableModels,
    effort,
    serviceTier,
    persist,
    stdinPrompt,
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
      if (event.type === 'error' && typeof event.message === 'string') return event.message;
      if (event.type === 'turn.failed' && typeof event.error?.message === 'string') return event.error.message;
      if (event.type === 'item.completed' && event.item?.type === 'error' && typeof event.item.message === 'string') {
        return event.item.message;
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

export function parseJsonlOutput(stdout) {
  let sessionId = null;
  let lastMessage = '';
  let usage = null;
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
    if (event.type === 'thread.started' && event.thread_id) {
      sessionId = event.thread_id;
    } else if (event.type === 'item.completed' && event.item) {
      if (event.item.type === 'agent_message' && typeof event.item.text === 'string') {
        lastMessage = event.item.text;
      } else if (event.item.type === 'error' && event.item.message) {
        errors.push(event.item.message);
      }
    } else if (event.type === 'turn.completed' && event.usage) {
      usage = event.usage;
    } else if (event.type === 'error' && event.message) {
      errors.push(event.message);
    } else if (event.type === 'turn.failed' && event.error?.message) {
      errors.push(event.error.message);
    }
  }

  if (!lastMessage && nonJsonLines.length) {
    lastMessage = nonJsonLines.join('\n');
  }

  return { sessionId, lastMessage, usage, errors };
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

export async function runCodex(options = {}, env = process.env) {
  const invocation = buildCodexInvocation(options, env);
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: invocation.mode,
      provider: invocation.provider,
      isRelay: invocation.isRelay,
      model: invocation.model,
      availableModels: invocation.availableModels,
      effort: invocation.effort,
      serviceTier: invocation.serviceTier,
      persisted: invocation.persist,
      cwd: invocation.cwd,
      command: invocation.command,
      args: invocation.args,
      stdinPrompt: invocation.stdinPrompt
    };
  }

  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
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
      const parsed = parseJsonlOutput(stdout);
      const errors = [...parsed.errors];
      const capacityErrorCount = Math.max(stdoutCapacityHits, stderrCapacityHits);
      if (spawnError) errors.push(spawnError.message);
      if (capacityAborted) {
        errors.push(`Aborted after ${capacityErrorCount} model-at-capacity errors ("Selected model is at capacity. Please try a different model.").`);
      }
      const trimmedStderr = stderr.trim();
      resolve({
        ok: !capacityAborted && !spawnError && exitCode === 0,
        mode: invocation.mode,
        provider: invocation.provider,
        isRelay: invocation.isRelay,
        model: invocation.model,
        effort: invocation.effort,
        serviceTier: invocation.serviceTier,
        exitCode: exitCode ?? 1,
        ...(capacityAborted ? { abortedReason: 'model_at_capacity' } : {}),
        ...(capacityErrorCount > 0 ? { capacityErrorCount } : {}),
        sessionId: parsed.sessionId,
        persisted: invocation.persist,
        durationMs: Date.now() - startedAt,
        lastMessage: parsed.lastMessage,
        usage: parsed.usage,
        ...(errors.length ? { errors } : {}),
        ...(trimmedStderr ? { stderr: trimmedStderr.slice(0, 4000) } : {})
      });
    };

    child.on('error', (error) => finish(1, error));
    child.on('close', (code) => finish(code));

    if (invocation.stdinPrompt != null) {
      child.stdin.end(invocation.stdinPrompt, 'utf8');
    } else {
      child.stdin.end();
    }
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
    const result = await runCodex(request);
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
