import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 as path } from 'node:path';

// AGY discovers its shell via PATH. Probe exact paths without searching the
// workspace, and leave unrelated startup failures to AGY.
export function windowsAgyEnv(env, exists = existsSync, probe = spawnSync) {
  const keys = Object.keys(env);
  const key = keys.find(name => name.toUpperCase() === 'PATH');
  if (!key || !env[key]) return env;
  const entries = env[key].split(';');
  const files = entries.map(entry => {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    return path.isAbsolute(dir) ? path.join(dir, 'pwsh.exe') : null;
  });
  const excluded = new Set();

  function check(file, environment) {
    return probe(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      env: environment, windowsHide: true, encoding: 'utf8', timeout: 3000
    });
  }

  function filteredEnv() {
    const remaining = entries.filter((_, i) => !excluded.has(files[i]?.toLowerCase()));
    return { ...env, [key]: remaining.join(';') };
  }

  for (const file of files) {
    if (!file) continue;
    const id = file.toLowerCase();
    if (excluded.has(id) || !exists(file)) continue;
    const result = check(file, env);
    if (result.status === 0) return excluded.size ? filteredEnv() : env;
    if (result.error || result.status == null ||
        !/doesn't fully support CET/i.test(`${result.stderr}\n${result.stdout}`)) return env;
    excluded.add(id);
  }
  if (!excluded.size) return env;

  const systemRoot = env[keys.find(name => name.toUpperCase() === 'SYSTEMROOT')];
  if (!systemRoot) return env;
  const fallback = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const candidate = filteredEnv();
  // Codex's Node REPL can omit PATHEXT. Windows PowerShell then resolves
  // git.exe but cannot find the bare git command used by the read-only rules.
  if (!keys.some(name => name.toUpperCase() === 'PATHEXT')) candidate.PATHEXT = '.COM;.EXE;.BAT;.CMD';
  return check(fallback, candidate).status === 0 ? candidate : env;
}

export function spawnAgy(command, args, options) {
  if (process.platform !== 'win32') return spawn(command, args, options);
  return spawn(command, args, { ...options, env: windowsAgyEnv(options.env) });
}
