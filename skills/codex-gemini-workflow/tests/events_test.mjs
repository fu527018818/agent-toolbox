import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { observe } from '../scripts/desktop.mjs';
import { eventStream } from '../scripts/events.mjs';

function fixture() {
  const sent = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 1, connected: true, exitCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    send(message) { sent.push(message); },
    kill() { sent.push('kill'); }
  });
  const run = observe(child);
  const line = event => child.stderr.write(JSON.stringify(event) + '\n');
  const emit = eventStream('id', line);
  function close(status = 'completed', code = 0, reason, extra = {}) {
    if (status) child.stdout.write(JSON.stringify({ status, reason, roundsUsed: 1, stage: 'inspect', workflowId: 'id', ...extra }));
    child.exitCode = code;
    child.emit('exit', code);
    child.emit('close', code);
  }
  function released() {
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) {
      for (const name of ['data', 'close', 'exit', 'disconnect', 'error']) {
        assert.equal(stream.listenerCount(name), 0, name);
      }
    }
  }
  return { child, run, emit, line, close, sent, released };
}

test('desktop queues early events, ignores duplicates, wakes an active wait and releases the terminal once', async () => {
  const { child, run, emit, line, close, released } = fixture();
  child.stderr.write('unstructured diagnostic\n');
  emit('stage_started', 'plan', 0, {}, 'codex-sdk');
  line(run.progress()['codex-sdk']);
  line({ ...run.progress()['codex-sdk'], workflowId: 'other', sequence: 99 });
  assert.equal((await run.waitForEvent()).sequence, 1);
  const next = run.waitForEvent();
  assert.throws(() => run.waitForEvent(), /one event wait/);
  emit('stage_started', 'execute', 1, { action: 'execute' }, 'gemini');
  assert.equal((await next).sequence, 2);
  emit('checks_completed', 'checks', 1, { files: 3, checks: 1, failed: 0 }, 'gemini');
  emit('stage_started', 'review', 1, {}, 'codex-sdk');
  emit('rework_required', 'rework', 1, { findings: 1 }, 'codex-sdk');
  emit('decision_required', 'inspect', 1, { status: 'blocked' });
  close('blocked', 1, 'decision_required');
  for (const type of ['checks_completed', 'stage_started', 'rework_required', 'decision_required']) {
    assert.equal((await run.waitForEvent()).type, type);
  }
  assert.equal(run.progress().workflow.sequence, 6);
  assert.equal((await run.finished).result.status, 'blocked');
  assert.equal(await run.waitForEvent(), null);
  released();
});

test('heartbeats only update snapshots, one timer per long wait, timeout continues the same run', async t => {
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { timers.set(fn, ms); return fn; });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  const { run, emit, close, sent, released } = fixture();
  const waiting = run.waitForEvent();
  for (let i = 1; i <= 500; i++) emit('activity', 'execute', 1, { events: i }, 'gemini');
  assert.equal(run.progress().gemini.data.events, 500);
  assert.deepEqual([...timers.values()], [240000]);
  const timer = timers.keys().next().value;
  timers.delete(timer);
  timer();
  assert.deepEqual(await waiting, { type: 'wait_timeout' });
  const continued = run.waitForEvent({ timeoutMs: 150000 });
  emit('activity', 'review', 1, { tool: 'command_execution' }, 'codex-sdk');
  emit('completed', 'inspect', 1, { status: 'completed' });
  assert.deepEqual([...timers.values()], [150000]);
  close();
  assert.equal((await continued).type, 'completed');
  assert.equal(timers.size, 0);
  assert.deepEqual(sent, []);
  assert.equal(await run.waitForEvent(), null);
  released();
});

test('event backlog is bounded and preserves the final result', async () => {
  const { run, emit, close } = fixture();
  for (let i = 0; i < 200; i++) emit('stage_started', 'execute', i + 1, {}, 'gemini');
  close('ready_for_acceptance');
  const received = [];
  for (let event; (event = await run.waitForEvent());) received.push(event);
  assert.equal(received.length, 64);
  assert.equal(received.at(-1).type, 'ready_for_acceptance');
  assert.equal(new Set(received.map(e => e.sequence)).size, 64);
});

test('desktop cancellation is idempotent and suppresses late progress and success', async () => {
  const { run, emit, close, sent, released } = fixture();
  const waiting = run.waitForEvent();
  run.cancel();
  run.cancel();
  emit('stage_started', 'review', 1, {}, 'codex-sdk');
  const metrics = { agyStarts: 1, agyReuses: 0 };
  close('completed', 0, undefined, { metrics, continuation: { checkpoint: 'late' }, message: 'late' });
  assert.equal((await waiting).type, 'cancelled');
  const { result } = await run.finished;
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.metrics, metrics);
  assert.equal(result.continuation, undefined);
  assert.equal(result.message, undefined);
  assert.equal(await run.waitForEvent(), null);
  run.cancel();
  assert.deepEqual(sent, ['cancel']);
  released();
});

test('spawn failures, pipe errors and exit without valid output settle both promises and release listeners', async () => {
  for (const kind of ['spawn', 'stdin', 'stdout', 'stderr', 'crash', 'late', 'invalid', 'unknown']) {
    const { child, run, close, released } = fixture();
    const waiting = run.waitForEvent();
    if (kind === 'spawn') {
      child.pid = undefined;
      child.emit('error', new Error('spawn failed'));
    } else if (child[kind]) child[kind].emit('error', new Error('broken pipe'));
    if (kind === 'invalid') child.stdout.write('{');
    close(kind === 'late' ? 'completed' : kind === 'unknown' ? 'unexpected' : null, 9);
    await assert.rejects(run.finished, /spawn failed|broken pipe|without a valid result/);
    assert.equal((await waiting).type, 'failed');
    assert.equal(await run.waitForEvent(), null);
    released();
  }
});

test('an orphaned pipe or disconnected IPC cannot strand an event waiter', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const kind of ['exit', 'disconnect', 'pipe']) {
    const { child, run, sent, released } = fixture();
    const waiting = run.waitForEvent();
    if (kind === 'exit') child.exitCode = 3;
    if (kind === 'pipe') child.stdout.emit('close');
    else child.emit(kind);
    t.mock.timers.tick(2000);
    await assert.rejects(run.finished);
    assert.equal((await waiting).type, 'failed');
    assert.deepEqual(sent, kind === 'exit' ? [] : ['kill']);
    released();
  }
});
