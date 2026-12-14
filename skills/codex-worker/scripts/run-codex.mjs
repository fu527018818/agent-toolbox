import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODES = new Set(['analyze', 'execute', 'review', 'resume']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max']);
const DEFAULT_SERVICE_TIER = null;
const DEFAULT_CAPACITY_THRESHOLD = 2;
const MODEL_CAPACITY_RE = /selected model is at capacity\b/i;
const BLOCKED_RECURSIVE_SKILLS = ['codex-worker', 'claude-consult', 'claude-web'];
const BLOCKED_SKILLS_CONFIG = `skills.config=[${BLOCKED_RECURSIVE_SKILLS.map((name) => `{name="${name}",enabled=false}`).join(',')}]`;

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
    '- Never invoke recursive delegation skills (such as codex-worker, claude-consult, or claude-web) or delegate to other agents.',
    '- Do not widen scope, redesign unrelated code, or perform unrequested refactors.',
    '- Self-check before finishing: review your own diff and run the relevant verification commands (or state clearly why verification was not run).',
    '- If a requirement is ambiguous, conflicts with AGENTS.md or existing code, or requires a product/architecture decision outside your brief, stop and report the conflict and options back to the caller instead of guessing.',
    '- Report concise, concrete facts: what changed (exact file paths and key symbols), commands run and exit codes, self-check findings, and any blockers or open questions.'
  ].join('\n');
}

export const WORKER_PREAMBLE = buildWorkerPreamble(true);

export function buildWindowsDeveloperGuidance() {
  return [
    'Windows shell & search rules:',
    '- Match command syntax to the shell you invoke: never pass PowerShell cmdlets or variables (`Get-Content`, `Get-ChildItem`, `$x=...`) to `cmd.exe /c`. On `exit 255` or `not recognized`, switch shells instead of repeating the same shell.',
    '- Prefer `rg` or `git grep` for code search. Never run unguarded recursive directory scans from a repository root or into `node_modules`, `target`, `.git`, `dist`, or `build`.'
  ].join('\n');
}

export function resolveCodexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function discoverDefaultModel(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return null;
  const raw = fs.readFileSync(configPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break;
    const match = trimmed.match(/^model\s*=\s*["']([^"']+)["']/);
    if (match) return match[1].trim() || null;
  }
  return null;
}

export function discoverDefaultEffort(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return null;
  const raw = fs.readFileSync(configPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break;
    const match = trimmed.match(/^model_reasoning_effort\s*=\s*["']([^"']+)["']/);
    if (match) return match[1].trim() || null;
  }
  return null;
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

function resolveCandidateRgDir(candidatePath) {
  if (!candidatePath) return null;
  try {
    const resolved = path.resolve(candidatePath);
    if (!fs.existsSync(resolved)) return null;
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      return path.basename(resolved).toLowerCase() === 'rg.exe' ? path.dirname(resolved) : null;
    }
    if (stat.isDirectory() && fs.existsSync(path.join(resolved, 'rg.exe'))) {
      return resolved;
    }
  } catch {
    return null;
  }
  return null;
}

export function parseWindowsProxyServer(rawServer) {
  const value = String(rawServer ?? '').trim();
  if (!value) return null;
  const ensureUrl = (entry) => {
    const trimmed = String(entry ?? '').trim();
    if (!trimmed) return null;
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  };
  if (value.includes('=')) {
    const map = {};
    for (const part of value.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const proto = part.slice(0, idx).trim().toLowerCase();
      const addr = part.slice(idx + 1).trim();
      if (proto && addr) map[proto] = addr;
    }
    const http = ensureUrl(map.http || map.https || map.socks);
    const https = ensureUrl(map.https || map.http || map.socks);
    return http || https ? { http: http || https, https: https || http } : null;
  }
  const url = ensureUrl(value);
  return url ? { http: url, https: url } : null;
}

export function discoverWindowsSystemProxy({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return null;
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const enableProbe = spawnSync('reg.exe', ['query', key, '/v', 'ProxyEnable'], {
    env,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (enableProbe.status !== 0 || !enableProbe.stdout) return null;
  const enableMatch = enableProbe.stdout.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
  if (!enableMatch || Number(enableMatch[1]) !== 1) return null;

  const serverProbe = spawnSync('reg.exe', ['query', key, '/v', 'ProxyServer'], {
    env,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (serverProbe.status !== 0 || !serverProbe.stdout) return null;
  const serverMatch = serverProbe.stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
  if (!serverMatch) return null;
  return parseWindowsProxyServer(serverMatch[1]);
}

export function withWindowsSystemProxy(env = process.env, {
  enabled = true,
  platform = process.platform,
  systemProxy = undefined
} = {}) {
  if (!enabled || platform !== 'win32') return { env, proxy: null };
  const proxy = systemProxy !== undefined ? systemProxy : discoverWindowsSystemProxy({ platform, env });
  if (!proxy || (!proxy.http && !proxy.https)) return { env, proxy: null };

  const nextEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const lower = k.toLowerCase();
    if (lower === 'http_proxy' || lower === 'https_proxy' || lower === 'all_proxy') continue;
    nextEnv[k] = v;
  }
  const httpProxy = proxy.http || proxy.https;
  const httpsProxy = proxy.https || proxy.http;
  nextEnv.HTTP_PROXY = httpProxy;
  nextEnv.HTTPS_PROXY = httpsProxy;
  nextEnv.http_proxy = httpProxy;
  nextEnv.https_proxy = httpsProxy;
  return { env: nextEnv, proxy: httpsProxy };
}

export function withRipgrepOnPath(env = process.env, codexBin = null, {
  platform = process.platform,
  checkPath = true
} = {}) {
  if (platform !== 'win32') return env;
  if (checkPath) {
    const probe = spawnSync('where.exe', ['rg'], { env, windowsHide: true, stdio: 'ignore' });
    if (probe.status === 0) return env;
  }

  const candidates = [];
  if (env.CODEX_WORKER_RG) candidates.push(env.CODEX_WORKER_RG);
  if (env.RIPGREP_PATH) candidates.push(env.RIPGREP_PATH);
  if (codexBin && path.isAbsolute(codexBin)) {
    candidates.push(path.join(path.dirname(codexBin), 'rg.exe'));
  }
  const userProfile = env.USERPROFILE || os.homedir();
  const localAppData = env.LOCALAPPDATA;
  if (userProfile) {
    candidates.push(path.join(userProfile, '.local', 'bin', 'rg.exe'));
    candidates.push(path.join(userProfile, '.cargo', 'bin', 'rg.exe'));
  }
  if (localAppData) {
    candidates.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'rg.exe'));
  }

  let rgDir = null;
  for (const candidate of candidates) {
    rgDir = resolveCandidateRgDir(candidate);
    if (rgDir) break;
  }
  if (!rgDir) return env;

  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  const currentPath = String(env[pathKey] || '');
  const parts = currentPath.split(';').map((part) => part.trim()).filter(Boolean);
  const normalizedTarget = rgDir.toLowerCase();
  if (parts.some((part) => part.toLowerCase() === normalizedTarget)) return env;

  return {
    ...env,
    [pathKey]: currentPath ? `${currentPath};${rgDir}` : rgDir
  };
}

export function readExistingDeveloperInstructions(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return '';
  const raw = fs.readFileSync(configPath, 'utf8');
  const firstTableIdx = raw.search(/^\s*\[/m);
  const topLevel = firstTableIdx === -1 ? raw : raw.slice(0, firstTableIdx);

  const match = topLevel.match(/^\s*developer_instructions\s*=\s*/m);
  if (!match) return '';
  const rest = topLevel.slice(match.index + match[0].length);

  if (rest.startsWith("'''")) {
    const end = rest.indexOf("'''", 3);
    if (end === -1) return '';
    return rest.slice(3, end).replace(/^\r?\n/, '').trim();
  }
  if (rest.startsWith('"""')) {
    const end = rest.indexOf('"""', 3);
    if (end === -1) return '';
    return rest.slice(3, end).replace(/^\r?\n/, '').trim();
  }
  if (rest.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i];
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        try {
          return JSON.parse(rest.slice(0, i + 1)).trim();
        } catch {
          return rest.slice(1, i).trim();
        }
      }
    }
    return '';
  }
  if (rest.startsWith("'")) {
    const end = rest.indexOf("'", 1);
    return end === -1 ? '' : rest.slice(1, end).trim();
  }
  return '';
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
  return rawPrompt ? text : `${buildWorkerPreamble(keepSkills)}\n\n---\n\n${text}`;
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
  const explicitEffort = typeof options.effort === 'string' && options.effort.trim() ? options.effort.trim() : null;
  if (explicitEffort && !EFFORTS.has(explicitEffort)) {
    throw new Error(`Invalid effort "${explicitEffort}". Expected one of: ${[...EFFORTS].join(', ')}.`);
  }
  const persist = mode === 'resume' ? true : Boolean(options.persist);
  const keepSkills = options.keepSkills !== false;
  const rawPrompt = Boolean(options.rawPrompt);
  const codexHome = resolveCodexHome(env);
  const explicitModel = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;
  const model = explicitModel || discoverDefaultModel(codexHome);
  const effort = explicitEffort || discoverDefaultEffort(codexHome);
  const serviceTier = options.serviceTier === undefined
    ? DEFAULT_SERVICE_TIER
    : (options.serviceTier === null ? null : String(options.serviceTier));
  const platform = options.platform || process.platform;
  const existingDeveloperInstructions = readExistingDeveloperInstructions(codexHome);
  const reviewPromptText = mode === 'review' ? String(options.prompt ?? '').trim() : '';
  const review = mode === 'review' ? (options.review || {}) : {};
  const reviewTargetCount = mode === 'review'
    ? [Boolean(review.uncommitted), Boolean(review.base), Boolean(review.commit)].filter(Boolean).length
    : 0;
  if (reviewTargetCount > 1) {
    throw new Error('review accepts at most one of uncommitted, base, or commit.');
  }
  const hasExplicitReviewTarget = reviewTargetCount === 1;
  const inlineReviewFocus = mode === 'review' && hasExplicitReviewTarget && reviewPromptText
    ? `Review focus:\n${reviewPromptText}`
    : '';
  const preamble = rawPrompt ? '' : buildWorkerPreamble(keepSkills);
  const windowsGuidance = !rawPrompt && platform === 'win32' ? buildWindowsDeveloperGuidance() : '';
  const mergedDeveloperInstructions = [
    existingDeveloperInstructions,
    windowsGuidance,
    preamble,
    inlineReviewFocus
  ].filter(Boolean).join('\n\n');
  const args = ['exec'];

  if (mode === 'resume') {
    args.push('resume');
  } else if (mode === 'review') {
    args.push('review');
  }

  // Common isolation flags (non-recursive skills enabled by default; keepSkills: false enables strict no-skills mode)
  args.push('--json');
  args.push('--disable', 'hooks');
  if (keepSkills) {
    args.push('-c', BLOCKED_SKILLS_CONFIG);
  } else {
    args.push('--enable', 'skip_host_skill_discovery');
    args.push('-c', 'skills.include_instructions=false');
    args.push('-c', 'suppress_unstable_features_warning=true');
  }
  args.push('-c', 'notify=[]');
  if (explicitEffort) {
    args.push('-c', `model_reasoning_effort="${explicitEffort}"`);
  }
  if (serviceTier) {
    args.push('-c', `service_tier="${serviceTier}"`);
  }
  if (preamble || windowsGuidance || inlineReviewFocus) {
    args.push('-c', `developer_instructions=${JSON.stringify(mergedDeveloperInstructions)}`);
  }

  for (const expr of discoverConfigSuppressions(codexHome, {
    keepPlugins: Boolean(options.keepPlugins),
    keepMcp: Boolean(options.keepMcp)
  })) {
    args.push('-c', expr);
  }

  if (explicitModel) {
    args.push('-m', explicitModel);
  }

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
    if (review.uncommitted) args.push('--uncommitted');
    else if (review.base) args.push('--base', String(review.base));
    else if (review.commit) args.push('--commit', String(review.commit));
    else if (!reviewPromptText) args.push('--uncommitted');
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
  if (mode === 'resume') {
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId || sessionId === '--last') {
      throw new Error('resume mode requires an explicit sessionId (never --last).');
    }
    stdinPrompt = buildPrompt(options.prompt, { rawPrompt, keepSkills });
    args.push(sessionId, '-');
  } else if (mode === 'review') {
    if (reviewPromptText && !hasExplicitReviewTarget) {
      stdinPrompt = buildPrompt(reviewPromptText, { rawPrompt, keepSkills });
      args.push('-');
    }
  } else {
    stdinPrompt = buildPrompt(options.prompt, { rawPrompt, keepSkills });
    args.push('-');
  }

  return {
    command: resolveCodexBin(env),
    args,
    cwd,
    mode,
    model,
    effort,
    serviceTier,
    persist,
    progress: options.progress !== false,
    stdinPrompt,
    capacityThreshold: Number.isInteger(options.capacityThreshold) && options.capacityThreshold >= 1
      ? options.capacityThreshold
      : DEFAULT_CAPACITY_THRESHOLD
  };
}

function formatElapsed(elapsedMs) {
  const totalSec = Math.max(0, Math.floor((elapsedMs || 0) / 1000));
  const min = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const sec = String(totalSec % 60).padStart(2, '0');
  return `${min}:${sec}`;
}

function summarizeText(text, maxLen = 100) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

export function formatProgressEvent(event, elapsedMs = 0) {
  if (!event || typeof event !== 'object') return null;
  const prefix = `[${formatElapsed(elapsedMs)}]`;
  const type = event.type;

  if (type === 'thread.started') {
    const sid = event.thread_id ? String(event.thread_id).slice(0, 8) : '';
    return `${prefix} session${sid ? ` ${sid}` : ''} started`;
  }
  if (type === 'turn.started') {
    return `${prefix} thinking...`;
  }
  if (type === 'turn.completed') {
    const u = event.usage;
    if (u && (u.input_tokens != null || u.output_tokens != null)) {
      return `${prefix} turn done (in=${u.input_tokens ?? 0}, out=${u.output_tokens ?? 0})`;
    }
    return `${prefix} turn done`;
  }
  if (type === 'turn.failed') {
    return `${prefix} turn failed: ${summarizeText(event.error?.message || 'unknown error', 120)}`;
  }
  if (type === 'error' && event.message) {
    return `${prefix} error: ${summarizeText(event.message, 120)}`;
  }
  if (type === 'item.started' && event.item) {
    const item = event.item;
    if (item.type === 'command_execution') {
      return `${prefix} run: ${summarizeText(item.command || item.cmd || 'command', 100)}`;
    }
    if (item.type === 'mcp_tool_call') {
      const name = [item.server, item.tool].filter(Boolean).join('.') || item.name || 'mcp';
      return `${prefix} tool: ${summarizeText(name, 80)}`;
    }
    if (item.type === 'web_search') {
      return `${prefix} search: ${summarizeText(item.query || '', 80)}`;
    }
    return null;
  }
  if (type === 'item.completed' && event.item) {
    const item = event.item;
    if (item.type === 'command_execution') {
      const code = item.exit_code ?? item.exitCode;
      const cmd = summarizeText(item.command || item.cmd || 'command', 80);
      return `${prefix} run done${code != null ? ` (exit ${code})` : ''}: ${cmd}`;
    }
    if (item.type === 'file_change') {
      const list = Array.isArray(item.changes)
        ? item.changes.map((c) => c?.path).filter(Boolean)
        : (item.path ? [item.path] : []);
      const shown = list.slice(0, 3).join(', ');
      const extra = list.length > 3 ? ` +${list.length - 3}` : '';
      return `${prefix} edit: ${summarizeText(shown || 'files', 100)}${extra}`;
    }
    if (item.type === 'agent_message' && item.text) {
      return `${prefix} message: ${summarizeText(item.text, 80)}`;
    }
    if (item.type === 'error' && item.message) {
      return `${prefix} error: ${summarizeText(item.message, 120)}`;
    }
    return null;
  }
  return null;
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
  const { env: proxyEnv, proxy } = withWindowsSystemProxy(env, {
    enabled: options.useSystemProxy !== false
  });
  const workerEnv = withRipgrepOnPath(proxyEnv, invocation.command);
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: invocation.mode,
      model: invocation.model,
      effort: invocation.effort,
      serviceTier: invocation.serviceTier,
      ...(proxy ? { proxy } : {}),
      persisted: invocation.persist,
      cwd: invocation.cwd,
      command: invocation.command,
      args: invocation.args,
      stdinPrompt: invocation.stdinPrompt
    };
  }

  const startedAt = Date.now();
  const emitProgress = (line) => {
    if (!invocation.progress || !line) return;
    if (typeof options.onProgress === 'function') {
      options.onProgress(line);
    } else {
      process.stderr.write(`${line}\n`);
    }
  };
  emitProgress(`[00:00] codex ${invocation.mode} | model=${invocation.model || 'default'} effort=${invocation.effort || 'default'} cwd=${path.basename(invocation.cwd)}`);

  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: workerEnv,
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

    const handleProgressLine = (line) => {
      if (!invocation.progress) return;
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      try {
        const event = JSON.parse(trimmed);
        emitProgress(formatProgressEvent(event, Date.now() - startedAt));
      } catch {
        // Ignore non-JSON lines for progress output.
      }
    };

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
      for (const line of lines) {
        if (isStdout) handleProgressLine(line);
        checkCapacityLine(line, isStdout);
      }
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
      if (stdoutLineBuf) {
        handleProgressLine(stdoutLineBuf);
        checkCapacityLine(stdoutLineBuf, true);
      }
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
        model: invocation.model,
        effort: invocation.effort,
        serviceTier: invocation.serviceTier,
        ...(proxy ? { proxy } : {}),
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
