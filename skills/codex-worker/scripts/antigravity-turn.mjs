import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { bindWorkerJob } from '../../../shared/worker/job.mjs';
import { workerSlots } from '../../../shared/worker/state.mjs';

function tag(id) {
  if (typeof id !== 'string' || !id.trim()) return;
  return '+' + createHash('sha256').update(id).digest('hex');
}

// AGY normally terminates run_command directly, even without a Stop hook.
// The existing per-process slot doubles as a mailbox for hosts that emit Stop.
export function bindAntigravityTurn(owner) {
  if (process.platform !== 'win32') return;
  const identity = tag(process.env.ANTIGRAVITY_CONVERSATION_ID);
  if (!identity) return;
  fs.writeFileSync(owner, identity, { flag: 'r+' });
  return bindWorkerJob('Antigravity', () => fs.readFileSync(owner, 'utf8').startsWith('!'));
}

export function signalWorkers({ hookEventName, conversationId, terminationReason }) {
  const identity = tag(conversationId);
  if (hookEventName !== 'Stop' || !identity || !terminationReason) return;
  // A normal ending detaches these slots from later turns of this conversation.
  // A cancelled slot stays cancelled across repeated or late notifications.
  const signal = terminationReason === 'USER_CANCELED' ? '!' : '-';
  for (const slot of workerSlots('codex')) {
    let fd;
    try {
      const [pid] = fs.readdirSync(slot);
      if (!/^\d+$/.test(pid)) continue;
      // Use one handle for both operations so slot reuse cannot redirect a write.
      fd = fs.openSync(path.join(slot, pid), 'r+');
      if (fs.readFileSync(fd, 'utf8') === identity) fs.writeSync(fd, signal, 0);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}

if (isMainEntry(import.meta.url)) {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  signalWorkers(event);
  process.stdout.write('{}\n');
}
