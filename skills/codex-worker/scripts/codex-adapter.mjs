import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { parseTranscript } from '../../../shared/worker/result.mjs';
import { normalizeRequest } from '../../../shared/worker/request.mjs';
import { buildPrompt, buildWorkerPreamble } from '../../../shared/worker/prompt.mjs';

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max']);
const MODEL_CAPACITY_RE = /selected model is at capacity\b/i;
const BLOCKED_RECURSIVE_SKILLS = ['codex-worker', 'gemini-worker', 'claude-consult', 'claude-web'];
const BLOCKED_SKILLS_CONFIG = `skills.config=[${BLOCKED_RECURSIVE_SKILLS.map((name) => `{name="${name}",enabled=false}`).join(',')}]`;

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

export function buildCodexInvocation(options = {}, env = process.env) {
  const { mode, cwd, effort: explicitEffort, keepSkills, rawPrompt, readOnly, review, sessionId, capacityThreshold } =
    normalizeRequest(options, 'codex', EFFORTS, null, { inheritEffort: true });
  const persist = mode === 'resume' ? true : Boolean(options.persist);
  const codexHome = resolveCodexHome(env);
  const explicitModel = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;
  const model = explicitModel || discoverDefaultModel(codexHome);
  const effort = explicitEffort || discoverDefaultEffort(codexHome);
  const serviceTier = options.serviceTier === undefined
    ? null
    : (options.serviceTier === null ? null : String(options.serviceTier));
  const platform = options.platform || process.platform;
  const existingDeveloperInstructions = readExistingDeveloperInstructions(codexHome);
  const reviewPromptText = mode === 'review' ? String(options.prompt ?? '').trim() : '';
  const inlineReviewFocus = reviewPromptText ? `Review focus:\n${reviewPromptText}` : '';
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

  const sandbox = readOnly ? 'read-only' : 'workspace-write';
  if (mode === 'analyze' || mode === 'execute') {
    args.push('-s', sandbox);
    args.push('-C', cwd);
    if (Array.isArray(options.addDir)) {
      for (const dir of options.addDir) {
        if (dir) args.push('--add-dir', path.resolve(dir));
      }
    }
  } else {
    args.push('-c', `sandbox_mode="${sandbox}"`);
  }
  if (review) {
    if (review.uncommitted) args.push('--uncommitted');
    else if (review.base) args.push('--base', String(review.base));
    else if (review.commit) args.push('--commit', String(review.commit));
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

  const stdinPrompt = review ? null : buildPrompt(options.prompt, { rawPrompt, keepSkills });
  if (sessionId) args.push(sessionId);
  if (stdinPrompt !== null) args.push('-');

  const command = resolveCodexBin(env, { platform });
  const { env: proxyEnv, proxy } = withWindowsSystemProxy(env, {
    enabled: options.useSystemProxy !== false,
    platform
  });
  const workerEnv = withRipgrepOnPath(proxyEnv, command, { platform });

  return {
    command,
    args,
    cwd,
    mode,
    model,
    effort,
    serviceTier,
    proxy,
    env: workerEnv,
    persist,
    readOnly, sessionId, capacityThreshold,
    stdinPrompt
  };
}

export function isModelAtCapacityText(text) {
  return typeof text === 'string' && MODEL_CAPACITY_RE.test(text);
}

function consume(result, event) {
  switch (event.type) {
    case 'thread.started':
      result.sessionId = event.thread_id ?? null;
      break;
    case 'item.completed':
      if (event.item?.type === 'error') return event.item.message;
      if (event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        result.lastMessage = event.item.text;
      }
      break;
    case 'turn.completed':
      result.completed = true;
      result.usage = event.usage ?? null;
      break;
    case 'turn.failed':
      result.failed = true;
      return event.error?.message || 'Turn failed.';
    case 'error':
      return event.message;
  }
}

export function parseJsonlOutput(stdout) {
  return parseTranscript(consume, stdout);
}

export const codexAdapter = {
  provider: 'codex', build: buildCodexInvocation, consume, isModelAtCapacityText
};
