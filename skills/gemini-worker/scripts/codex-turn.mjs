import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { bindWorkerJob } from '../../../shared/worker/job.mjs';
import { turnGuard } from './guard.mjs';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// Match the installed Interrupt hook's per-turn marker. A Gemini conversation
// may outlive the Codex turn that launched it, so never key cancellation by it.
export function interruptMarker(threadId, turnId) {
  if (!uuid.test(threadId) || !uuid.test(turnId)) throw new Error('Expected Codex thread and turn UUIDs.');
  const hash = createHash('sha256').update(threadId.toLowerCase()).digest('hex');
  return path.join(os.homedir(), '.cache', 'claude-consult', 'chats', hash, 'cancelled-turns', turnId + '.json');
}

// The hook can be missing or untrusted on a new installation.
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
export function bindCodexTurn(args, onInterrupt) {
  const thread = process.env.CODEX_THREAD_ID;
  if (!args.length && (!thread || process.platform !== 'win32')) return;
  if (args.length !== 3 || args[0] !== '--codex-turn') {
    throw new Error('Pass --codex-turn <thread_id> <turn_id> from the current Codex request metadata.');
  }
  const [, threadId, turnId] = args;
  const marker = interruptMarker(threadId, turnId);
  if (thread && thread.toLowerCase() !== threadId.toLowerCase()) throw new Error('Wrong Codex thread.');
  if (process.platform !== 'win32') throw new Error('--codex-turn requires Windows.');

  // The hook skips unknown chats. Register before job setup, and leave shared
  // cancellation markers in place for other workers and late starts.
  const dir = path.dirname(path.dirname(marker));
  fs.mkdirSync(dir, { recursive: true });
  const interrupted = interruptedTurn(threadId, turnId);
  const guard = turnGuard(threadId, turnId);
  const job = bindWorkerJob('Codex', () => fs.existsSync(marker) || guard.cancelled() || interrupted?.(), onInterrupt);
  return { ...job, guard };
}
