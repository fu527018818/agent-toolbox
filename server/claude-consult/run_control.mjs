import fs from 'node:fs';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { cache, checked, mkdir, readJson, uuid, writeJson } from './runtime.mjs';

function runFiles({ key, runId }) {
  const dir = checked(cache, 'runs', uuid(key), uuid(runId));
  mkdir(dir);
  return { state: checked(dir, 'state.json'), cancel: checked(dir, 'cancel.json') };
}

function stat(pid) {
  if (process.platform !== 'linux') return;
  try {
    const line = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = line.slice(line.lastIndexOf(')') + 1).trim().split(/\s+/);
    return { state: fields[0], group: Number(fields[2]), birth: fields[19] };
  } catch (error) {
    if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  }
}

export function groupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== 'linux') {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  // A dead group leader can leave live descendants. Zombies cannot execute.
  return fs.readdirSync('/proc').some(name => {
    if (!/^\d+$/.test(name)) return false;
    const info = stat(name);
    return info?.group === pid && info.state !== 'Z';
  });
}

async function terminateGroup({ pid, birth }) {
  for (const [signal, grace] of [['SIGTERM', 3000], ['SIGKILL', 2000]]) {
    const current = stat(pid);
    if (birth && current && current.birth !== birth) return false;
    try { process.kill(process.platform === 'linux' ? -pid : pid, signal); }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    const deadline = performance.now() + grace;
    while (performance.now() < deadline) {
      if (!groupAlive(pid)) return true;
      await sleep(100);
    }
  }
  return !groupAlive(pid);
}

export function status(control) {
  const files = runFiles(control);
  const record = readJson(files.state);
  if (!record) {
    const cancelled = !!readJson(files.cancel);
    return { runId: control.runId, status: cancelled ? 'cancelled' : 'not_found', remoteExited: cancelled };
  }
  const terminal = !['starting', 'running'].includes(record.status);
  return { ...record, remoteExited: terminal && !groupAlive(record.pid) };
}

export function cancel(control) {
  writeJson(runFiles(control).cancel, { reason: 'cancelled' });
  return status(control);
}

export class Lease {
  last = performance.now();
  reason = null;

  constructor(control) {
    this.runId = uuid(control.runId);
    this.files = runFiles(control);
  }

  receive(frame) {
    if (this.reason) return;
    if (frame === 'ping') this.last = performance.now();
    else this.reason = frame;
  }

  check() {
    return this.reason ||= readJson(this.files.cancel)?.reason ||
      (performance.now() - this.last > 15000 ? 'lease_expired' : null);
  }
}

// Keep control bytes separate from the single compressed request, even when
// request, heartbeat and cancel arrive in the same SSH packet.
export function controlReader(receive) {
  let pending = Buffer.alloc(0), stopped = false;
  return chunk => {
    if (stopped) return;
    const bytes = Buffer.concat([pending, chunk]);
    let start = 0, end;
    while ((end = bytes.indexOf(10, start)) !== -1) {
      const line = bytes.toString('latin1', start, end);
      if (line !== 'ping') {
        stopped = true;
        receive(line === 'cancel' ? 'cancelled' : 'connection_lost');
        return;
      }
      receive('ping');
      start = end + 1;
    }
    pending = bytes.subarray(start);
    if (pending.length > 256) {
      stopped = true;
      receive('connection_lost');
    }
  };
}

// The SSH-facing process only relays frames. The detached child owns both
// the lock and Claude, so loss of the relay cannot release the lock early.
export async function supervise(module, request, tail, input) {
  const worker = fork(module, ['--supervise'], {
    detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', execArgv: []
  });
  const reply = new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error('Analysis supervisor exited: ' + code)));
  });
  const initial = [];
  let started = false;
  const send = frame => {
    if (!started) initial.push(frame);
    else if (worker.connected) worker.send(frame, () => {});
  };
  const read = controlReader(send);
  const lost = () => send('connection_lost');
  // A control frame may start in the request packet and finish in the next.
  read(tail);
  if (input.readableEnded) lost();
  started = true;
  send({ request, initial });
  input.on('data', read);
  input.once('end', lost);
  input.once('error', lost);
  try { return await reply; }
  finally {
    input.pause();
    input.off('data', read);
    input.off('end', lost);
    input.off('error', lost);
    if (worker.connected) worker.disconnect();
  }
}

export function superviseTurn(execute) {
  return new Promise((resolve, reject) => {
    process.once('message', ({ request, initial }) => {
      try {
        const lease = new Lease(request.control);
        for (const frame of initial) lease.receive(frame);
        process.on('message', frame => lease.receive(frame));
        process.once('disconnect', () => lease.receive('helper_exited'));
        if (!process.connected) lease.receive('helper_exited');
        resolve(execute(request, lease));
      } catch (error) { reject(error); }
    });
  });
}

export async function run(binary, args, { cwd, env, text = '', timeout = 20000, lease }) {
  const record = { runId: lease?.runId, helperPid: process.ppid, helperBirth: stat(process.ppid)?.birth };
  const save = (status, remoteExited) => {
    Object.assign(record, { status, remoteExited });
    if (lease) writeJson(lease.files.state, record);
    return record;
  };
  // Publish "starting" before the last preflight cancellation check. A separate
  // stop request can now see that it must wait for an exit confirmation.
  if (lease) {
    save('starting', false);
    if (lease.check()) return save(lease.reason, true);
  }
  const child = spawn(binary, args, { cwd, env, detached: true, stdio: 'pipe', windowsHide: true });
  let stdout = '', stderr = '', reason, timer;
  const started = performance.now();
  const check = () => lease?.check() || (performance.now() - started >= timeout ? 'timeout' : null);
  child.stdout.setEncoding('utf8').on('data', data => stdout += data);
  child.stderr.setEncoding('utf8').on('data', data => stderr += data);
  const closed = once(child, 'close');
  const inputFailure = new Promise((_, reject) => {
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
  });
  try {
    if (child.pid) {
      record.pid = child.pid;
      record.birth = stat(child.pid)?.birth;
      save('running', false);
    }
    child.stdin.end(text);
    const stop = new Promise((resolve, reject) => {
      timer = setInterval(() => {
        try { if (check()) resolve(); } catch (error) { reject(error); }
      }, 100);
    });
    await Promise.race([closed, stop, inputFailure]);
    reason = check();
  } catch (error) {
    reason = 'error';
    throw error;
  } finally {
    clearInterval(timer);
    let exited = true;
    if (record.pid && groupAlive(record.pid)) exited = await terminateGroup(record);
    if (!exited) {
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      reason ||= 'cleanup_failed';
    }
    reason ||= check();
    save(reason || 'finished', exited);
  }
  if (reason) return record;
  const [code] = await closed;
  return { ...record, code: code ?? -1, stdout, stderr };
}
