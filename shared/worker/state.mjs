import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const root = path.join(os.tmpdir(), 'agent-toolbox-worker-' + digest(os.homedir()).slice(0, 16));

// Cache only a writable marker for persisted sessions. A miss always resolves to read-only.
function marker(provider, cwd, sessionId) {
  return path.join(root, digest([provider, cwd, sessionId]) + '.write');
}

export function sessionReadOnly(provider, cwd, sessionId) {
  return !fs.existsSync(marker(provider, cwd, sessionId));
}

export function rememberSession(provider, invocation, sessionId) {
  if (!sessionId || invocation.persist === false) return;
  const file = marker(provider, invocation.cwd, sessionId);
  if (invocation.readOnly) {
    fs.rmSync(file, { force: true });
  } else {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '', { mode: 0o600 });
  }
}

// The owner filename lets competing cleanup attempts remove only the dead owner's
// entry. Never remove a slot recursively or take it from a live process.
function reclaim(slot) {
  try {
    const [owner] = fs.readdirSync(slot);
    if (owner && /^\d+$/.test(owner)) {
      try {
        process.kill(Number(owner), 0);
        return false;
      } catch (error) {
        if (error.code !== 'ESRCH') return false;
      }
      fs.unlinkSync(path.join(slot, owner));
    } else if (owner || Date.now() - fs.statSync(slot).mtimeMs < 30000) {
      return false;
    }
    fs.rmdirSync(slot);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (error.code === 'ENOTEMPTY') return false;
    throw error;
  }
}

export function workerSlots(provider) {
  return [0, 1].map(index => path.join(root, provider + '-' + index + '.lock'));
}

// Used by the provider pool and by a single workflow workspace lock.
export function tryAcquireSlot(slot) {
  const owner = path.join(slot, String(process.pid));
  try {
    fs.mkdirSync(slot);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!reclaim(slot)) return null;
    try { fs.mkdirSync(slot); }
    catch (retry) {
      if (retry.code === 'EEXIST') return null;
      throw retry;
    }
  }
  fs.writeFileSync(owner, '', { flag: 'wx' });
  function release() {
    process.off('exit', release);
    fs.unlinkSync(owner);
    fs.rmdirSync(slot);
  }
  process.once('exit', release);
  return { owner, release };
}

export function acquireSlot(provider) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const slot of workerSlots(provider)) {
    const lease = tryAcquireSlot(slot);
    if (lease) return lease;
  }
  throw new Error(`Two ${provider} workers are already active. Wait for a free slot.`);
}
