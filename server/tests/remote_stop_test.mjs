import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';

const home = fs.mkdtempSync(join(tmpdir(), 'consult-stop-'));
process.env.HOME = process.env.USERPROFILE = home;
const { cancel, groupAlive, status } = await import('../claude-consult/run_control.mjs');
const { digest, withProjectLock, home: runtimeHome } = await import('../claude-consult/runtime.mjs');
assert.equal(runtimeHome, home);
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

const ids = () => ({ key: randomUUID(), runId: randomUUID() });
async function waitFor(fn, timeout = 10000) {
  const end = performance.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await sleep(50);
  } while (performance.now() < end);
  assert.fail('Timed out waiting for test process.');
}

function start(t, scenario = 'wait', control = ids(), timeout = 40000, tail = 'ping\n') {
  const projectId = digest(control.key);
  const child = spawn(process.execPath, [join(import.meta.dirname, 'stop_fixture.mjs')], { windowsHide: true });
  let output = '', error = '';
  child.stdout.on('data', data => output += data);
  child.stderr.on('data', data => error += data);
  const closed = once(child, 'close');
  const frame = gzipSync(JSON.stringify({ projectId, control, scenario, timeout })).toString('base64');
  child.stdin.write(frame + '\n' + tail);
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      child.stdin.end();
      await waitFor(() => child.exitCode !== null || child.signalCode);
    }
  });
  const running = () => waitFor(() => {
    const record = status(control);
    if (child.exitCode !== null && !record.pid) assert.fail(error || output);
    return record.pid && record;
  });
  const finish = async () => {
    const [code] = await closed;
    assert.equal(code, 0, error);
    return JSON.parse(output);
  };
  return { child, control, projectId, running, finish, closed };
}

test('normal completion returns stdout and records exit', async t => {
  const task = start(t, 'complete');
  const result = await task.finish();
  assert.equal(result.status, 'finished');
  assert.equal(result.stdout.trim(), 'completed');
  assert.equal(status(task.control).remoteExited, true);
});

test('a cancel frame split across the request boundary is preserved', async t => {
  const task = start(t, 'wait', ids(), 3000, 'ping\nca');
  await task.running();
  task.child.stdin.end('ncel\n');
  assert.equal((await task.finish()).status, 'cancelled');
});

for (const [scenario, expected, stop] of [
  ['cancel frame', 'cancelled', task => task.child.stdin.write('cancel\n')],
  ['connection EOF', 'connection_lost', task => task.child.stdin.end()],
  ['separate cancel request', 'cancelled', task => cancel(task.control)],
  ['heartbeat expiry', 'lease_expired', () => {}],
  ['execution timeout', 'timeout', () => {}],
  ['relay death', 'helper_exited', task => task.child.kill('SIGKILL')]
]) {
  test(scenario, { timeout: 25000 }, async t => {
    const task = start(t, 'wait', ids(), expected === 'timeout' ? 500 : 40000);
    const { pid } = await task.running();
    const started = performance.now();
    stop(task);
    if (expected === 'helper_exited') {
      await task.closed;
      await waitFor(() => status(task.control).remoteExited);
    } else {
      const result = await task.finish();
      assert.equal(result.status, expected);
      assert.equal(result.remoteExited, true);
      assert.equal(result.stdout, undefined);
    }
    assert.equal(status(task.control).status, expected);
    assert.equal(groupAlive(pid), false);
    if (expected === 'lease_expired') assert.ok(performance.now() - started < 22000);
  });
}

test('relay death reaps a TERM-resistant group before unlocking', { skip: process.platform !== 'linux' }, async t => {
  const task = start(t, 'descendant');
  const { pid } = await task.running();
  await waitFor(() => fs.existsSync(join(home, 'ready')));
  task.child.kill('SIGKILL');
  await task.closed;
  const lock = () => withProjectLock(task.projectId, () => 'released');
  assert.equal((await lock()).status, 'project_busy');
  await waitFor(() => status(task.control).remoteExited);
  assert.equal(groupAlive(pid), false);
  await waitFor(async () => await lock() === 'released');
});

test('old cancellation cannot stop a new run of the same conversation', async t => {
  const old = ids();
  cancel(old);
  const task = start(t, 'delayed', { ...ids(), key: old.key });
  await task.running();
  cancel(old);
  assert.equal((await task.finish()).status, 'finished');
});

test('concurrent conversations remain isolated', async t => {
  const first = start(t), other = start(t, 'delayed');
  await Promise.all([first.running(), other.running()]);
  cancel(first.control);
  assert.equal((await first.finish()).status, 'cancelled');
  assert.equal((await other.finish()).status, 'finished');
});

test('cancellation before launch starts no process', async t => {
  const control = ids();
  cancel(control);
  const result = await start(t, 'wait', control).finish();
  assert.equal(result.status, 'cancelled');
  assert.equal(result.pid, undefined);
  assert.equal(result.remoteExited, true);
});
