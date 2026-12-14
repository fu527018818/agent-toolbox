import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Only a dedicated Windows CLI may own the job. The OS closes its last handle
// even when the host terminates the wrapper without running JS cleanup.
export function bindWorkerJob(host, interrupted) {
  function check() {
    if (!interrupted()) return;
    const message = { ok: false, outcome: 'failed', abortedReason: 'user_interrupt',
      error: host + ' interrupted this turn. Inspect changes before resuming.' };
    try { fs.writeSync(1, JSON.stringify(message) + '\n'); }
    finally { process.exit(1); }
  }

  check();
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./bind-job.ps1', import.meta.url));
  const result = spawnSync(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, String(process.pid)
  ], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Cannot bind worker to a Windows job. ' + result.stderr.trim());
  check();
  const timer = setInterval(check, 200).unref();
  return { check, close: () => clearInterval(timer) };
}
