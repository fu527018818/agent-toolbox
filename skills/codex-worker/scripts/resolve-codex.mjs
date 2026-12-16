import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function fileExists(file) {
  try { return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; } // An inaccessible package must not mask the next candidate.
}

function desktopBinary(dir) {
  if (!path.isAbsolute(dir)) return;
  const exe = path.join(dir, 'app', 'resources', 'codex.exe');
  if (fileExists(exe)) return exe;
}

function registeredPackage(env, probe) {
  const shell = path.win32.join(env.SystemRoot || process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n' +
    'Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation';
  let result;
  try {
    result = probe(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { env, encoding: 'utf8', windowsHide: true, timeout: 3000 });
  } catch { return; }
  if (result.status !== 0 || !result.stdout) return;
  for (const line of result.stdout.split(/\r?\n/)) {
    const exe = desktopBinary(line.trim());
    if (exe) return exe;
  }
}

function installedPackage(root) {
  if (!path.isAbsolute(root)) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return; } // Standard users often cannot list WindowsApps.
  const packages = entries.filter(entry => entry.isDirectory() &&
    /^OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(?:x64|arm64|x86|neutral)__/i.test(entry.name));
  packages.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  for (const item of packages) {
    const exe = desktopBinary(path.join(root, item.name));
    if (exe) return exe;
  }
}

export function resolveCodexBin(env = process.env, {
  platform = process.platform, cwd = process.cwd(), probe = spawnSync,
  windowsAppsDir = path.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsApps')
} = {}) {
  if (platform !== 'win32') return env.CODEX_BIN || 'codex';
  const override = env.CODEX_BIN?.trim().replace(/^"(.*)"$/, '$1');
  const name = override || 'codex.exe';
  const binary = /\.(exe|com)$/i.test(name) ? name : name + '.exe';
  // where.exe can report a .cmd shim which spawn() cannot execute without a shell.
  if (/[\\/]/.test(binary)) {
    const file = path.resolve(cwd, binary);
    if (fileExists(file)) return file;
  } else {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
    for (const entry of (env[key] || '').split(';')) {
      const dir = entry.trim().replace(/^"(.*)"$/, '$1');
      if (!path.isAbsolute(dir)) continue;
      const file = path.join(dir, binary);
      if (fileExists(file)) return file;
    }
  }
  if (override) throw new Error('Cannot find the configured Codex executable. Check CODEX_BIN.');
  const desktop = registeredPackage(env, probe) || installedPackage(windowsAppsDir);
  if (desktop) return desktop;
  throw new Error('Cannot find codex.exe. Set CODEX_BIN to its full path or install Codex CLI or Codex Desktop.');
}
