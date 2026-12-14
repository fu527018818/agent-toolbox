import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// Match the installed Interrupt hook's per-turn marker. A Gemini conversation
// may outlive the Codex turn that launched it, so never key cancellation by it.
export function interruptMarker(threadId, turnId) {
  if (!uuid.test(threadId) || !uuid.test(turnId)) throw new Error('Expected Codex thread and turn UUIDs.');
  const hash = createHash('sha256').update(threadId.toLowerCase()).digest('hex');
  return path.join(os.homedir(), '.cache', 'claude-consult', 'chats', hash, 'cancelled-turns', turnId + '.json');
}

function bindJob() {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./bind-job.ps1', import.meta.url));
  const result = spawnSync(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, String(process.pid)
  ], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Cannot bind Gemini worker to a Windows job. ' + result.stderr.trim());
}

// Some Windows installations cannot start the hook's outer PowerShell.
// Persisted Codex threads also record their final turn status. This optional
// index is version-specific; absence, contention or an unknown schema is never
// evidence that the user cancelled. Do not open the transcript.
function interruptedTurn(threadId, turnId) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(home, 'thread_history_1.sqlite');
  if (!fs.existsSync(file)) return;
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const status = db.prepare('SELECT status FROM thread_turns WHERE thread_id = ? AND turn_id = ?');
    process.once('exit', () => db.close());
    return () => {
      try { return status.get(threadId, turnId)?.status === 'interrupted'; }
      catch { return false; }
    };
  } catch {
    db?.close();
  }
}

// Only use in the dedicated CLI process. Closing this process also closes the
// last job handle, including when AGY has exited and descendants are still alive.
export function bindCodexTurn(args) {
  const thread = process.env.CODEX_THREAD_ID;
  if (!args.length && (!thread || process.platform !== 'win32')) return;
  if (args.length !== 3 || args[0] !== '--codex-turn') {
    throw new Error('Pass --codex-turn <thread_id> <turn_id> from the current Codex request metadata.');
  }
  const [, threadId, turnId] = args;
  const marker = interruptMarker(threadId, turnId);
  if (thread && thread.toLowerCase() !== threadId.toLowerCase()) throw new Error('Wrong Codex thread.');
  if (process.platform !== 'win32') throw new Error('--codex-turn requires Windows.');

  const interrupted = interruptedTurn(threadId, turnId);
  function check() {
    if (!fs.existsSync(marker) && !interrupted?.()) return;
    const message = { ok: false, outcome: 'failed', abortedReason: 'user_interrupt',
      error: 'Codex interrupted this turn. Inspect changes before resuming.' };
    try { fs.writeSync(1, JSON.stringify(message) + '\n'); }
    finally { process.exit(1); }
  }

  // The hook skips unknown chats. Register before job setup, and leave shared
  // cancellation markers in place for other workers and late starts.
  const dir = path.dirname(path.dirname(marker));
  fs.mkdirSync(dir, { recursive: true });
  check();
  bindJob();
  check();
  setInterval(check, 200).unref();
  return check;
}
