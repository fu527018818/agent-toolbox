import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { observe, summary } from '../scripts/desktop.mjs';
import { eventStream } from '../scripts/events.mjs';

function fixture(card) {
  const sent = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 1, connected: true, exitCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    send(message) { sent.push(message); },
    kill() { sent.push('kill'); }
  });
  const run = observe(child, card);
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

test('only startup and process exit wake the desktop while the card receives every valid stage', async () => {
  const received = [];
  const { child, run, emit, line, close, released } = fixture({ id: 'card-id', update: e => received.push(e) });
  child.stderr.write('unstructured diagnostic\n');
  emit('workflow_started', 'workflow', 0);
  emit('stage_started', 'plan', 0, {}, 'codex-sdk');
  line(received.at(-1));
  line({ ...received.at(-1), workflowId: 'other', sequence: 99 });
  assert.deepEqual(await run.waitForEvent(), { type: 'workflow_started', cardId: 'card-id' });
  const next = run.waitForEvent();
  assert.throws(() => run.waitForEvent(), /one event wait/);
  emit('stage_started', 'execute', 1, { action: 'execute' }, 'gemini');
  emit('checks_completed', 'checks', 1, { files: 3, checks: 1, failed: 0 }, 'gemini');
  emit('stage_started', 'review', 1, {}, 'codex-sdk');
  emit('rework_required', 'rework', 1, { findings: 1 }, 'codex-sdk');
  emit('decision_required', 'inspect', 1, { status: 'blocked' });
  close('blocked', 1, 'decision_required');
  assert.deepEqual(await next, { type: 'decision_required', data: { status: 'blocked' } });
  assert.deepEqual(received.map(e => e.sequence), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(run.progress(), { status: 'blocked', stage: 'inspect', round: 1 });
  assert.equal((await run.finished).result.status, 'blocked');
  assert.equal(await run.waitForEvent(), null);
  released();
});

test('heartbeats only update snapshots, one timer per long wait, timeout continues the same run', async t => {
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { timers.set(fn, ms); return fn; });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  const { run, emit, close, sent, released } = fixture();
  const waiting = run.waitForEvent({ timeoutMs: 240000 });
  for (let i = 1; i <= 500; i++) emit('activity', 'execute', 1, { events: i }, 'gemini');
  assert.deepEqual(run.progress(), { status: 'running', stage: 'execute', round: 1 });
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

test('a long run has the same model-facing output as a short run, without periodic timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function collect(count) {
    const { run, emit, close } = fixture({ id: 'card', update() {} });
    emit('workflow_started', 'workflow', 0);
    const first = await run.waitForEvent();
    let woken = false;
    const waiting = run.waitForEvent().then(event => { woken = true; return event; });
    for (let i = 0; i < count; i++) {
      emit('activity', 'execute', 1, { tool: 'read', step: i, toolCalls: i, file: 'PRIVATE.ts' }, 'gemini');
      if (!(i % 100)) emit('activity', 'execute', 1, { elapsedMs: i * 5000 }, 'gemini');
      if (!(i % 2000)) emit('stage_started', 'review', 1, {}, 'codex-sdk');
    }
    t.mock.timers.tick(12 * 3600000);
    await Promise.resolve();
    assert.equal(woken, false);
    close('ready_for_acceptance', 0, undefined, { metrics: { toolCalls: count }, usage: { tokens: count },
      worker: { stderr: 'PRIVATE' }, evidence: [{ criterion: 'visible', evidence: 'passed' }],
      pause: { checkpoint: 'PRIVATE' }, continuation: { checkpoint: 'PRIVATE' }, checks: [{ command: 'test', exitCode: 0 }] });
    const { result } = await run.finished;
    assert.equal(result.metrics.toolCalls, count);
    assert.equal(result.pause.checkpoint, 'PRIVATE');
    assert.deepEqual(await waiting, { type: 'ready_for_acceptance', data: { status: result.status } });
    assert.equal(await run.waitForEvent(), null);
    return JSON.stringify([first, summary(result)]);
  }
  const short = await collect(1);
  assert.equal(await collect(10000), short);
  assert.doesNotMatch(short, /PRIVATE|checkpoint|usage|metrics|toolCalls/);
  assert.match(short, /visible.*passed/);
});

test('resuming the same card never advertises a second show action', async () => {
  const { run, emit, close } = fixture({ id: 'original', update() {} });
  emit('workflow_started', 'workflow', 1, { resuming: true });
  emit('stage_started', 'execute', 2, { action: 'resume' }, 'gemini');
  close('accepted');
  assert.equal(run.cardId, 'original');
  assert.deepEqual(await run.waitForEvent(), { type: 'workflow_started' });
  assert.deepEqual(await run.waitForEvent(), { type: 'completed', data: { status: 'accepted' } });
  assert.deepEqual(summary((await run.finished).result), { status: 'accepted' });
});

test('final projection preserves decisions and review evidence without duplicating payloads or credentials', () => {
  const questions = ['which branch?'];
  const decision = summary({ status: 'blocked', stage: 'inspect', reason: 'decision_required',
    unresolved: questions, questions, continuation: { sessionId: 'PRIVATE' } });
  assert.deepEqual(decision, { status: 'blocked', stage: 'inspect', reason: 'decision_required', questions, canContinue: true });
  const blocker = { question: 'approve?', reason: 'contract', impact: 'API' };
  assert.deepEqual(summary({ status: 'blocked', reason: 'decision_required', unresolved: [blocker] }).unresolved, [blocker]);
  const error = summary({ status: 'needs_review', reason: 'worker_error', stage: 'execute', worker: {
    deniedActions: ['PRIVATE'], stderr: 'PRIVATE' }, unresolved: ['denied', 'denied', { message: 'inspect', output: 'PRIVATE' }],
    changedFiles: ['x.ts'] });
  assert.deepEqual(error.issues, ['denied', 'inspect']);
  assert.deepEqual(error.changedFiles, ['x.ts']);
  assert.ok(error.permissionDenied && error.moreDetails);
  assert.doesNotMatch(JSON.stringify(error), /PRIVATE/);
  assert.deepEqual(summary({ status: 'cancelled', unresolved: ['scan failed'] }).unresolved, ['scan failed']);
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
