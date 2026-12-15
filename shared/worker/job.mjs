import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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
  // Restricted permits individual commands but blocks .ps1 files. Pass only
  // the bundled C# source over stdin, independent of the repository path.
  const result = spawnSync(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -TypeDefinition ([Console]::In.ReadToEnd()) -ErrorAction Stop; [WorkerJob]::Bind(${process.pid})`
  ], {
    input: fs.readFileSync(new URL('./bind-job.cs', import.meta.url)),
    windowsHide: true, encoding: 'utf8', timeout: 10000
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Cannot bind worker to a Windows job. ' + result.stderr.trim());
  check();
  const timer = setInterval(check, 200).unref();
  return { check, close: () => clearInterval(timer) };
}
