import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { after, test } from 'node:test';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-stream-'));
const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
for (const key of Object.keys(saved)) process.env[key] = fixture;
const { runStream } = await import('../scripts/stream.mjs');
const { rememberSession, sessionReadOnly, acquireSlot } = await import('../../../shared/worker/state.mjs');
for (const [key, value] of Object.entries(saved)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

const initial = { cwd: fixture, mode: 'analyze', prompt: 'Inspect.' };
const resume = { mode: 'resume', sessionId: 'test-stream', readOnly: true, prompt: 'Continue.' };
const result = (text, data) => ({
  event: 'result', result: { status: 'SUCCESS', conversation_id: resume.sessionId, response: text, ...data }
});

function setup(idleMs) {
  const input = new PassThrough();
  const output = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  const requests = [], results = [], launches = [];
  output.on('data', chunk => results.push(JSON.parse(chunk)));
  child.stdin.on('data', chunk => requests.push(JSON.parse(chunk).message.content));
  child.stdin.on('finish', () => child.emit('close', 0));
  const done = runStream({
    input, output, idleMs,
    spawnFn(command, args, settings) {
      assert.equal(settings.windowsHide, true);
      launches.push({ args, cwd: settings.cwd });
      return child;
    }
  });
  const send = request => input.write(JSON.stringify(request) + '\n');
  const emit = event => child.stdout.write(JSON.stringify(event) + '\n');
  return { input, output, child, requests, results, launches, done, send, emit };
}

test('two turns share one sandboxed child and reset message, timing and tool counters', async () => {
  const stream = setup();
  stream.send(initial);
  stream.emit({ event: 'init', conversation_id: resume.sessionId });
  const step = { event: 'step_update', step_update: { step_index: 3, step_type: 'tool' } };
  stream.emit(step);
  stream.emit(step);
  stream.emit(result('first'));
  stream.send(resume);
  stream.emit(result('second'));
  stream.input.end();
  assert.equal(await stream.done, 0);
  assert.equal(stream.launches.length, 1);
  assert.equal(stream.launches[0].cwd, fixture);
  assert.ok(stream.launches[0].args.includes('--sandbox'));
  assert.ok(!stream.launches[0].args.includes('--mode'));
  assert.equal(stream.requests.length, 2);
  assert.match(stream.requests[1], /Continue\.$/);
  assert.deepEqual(stream.results.map(item => [item.mode, item.lastMessage, item.toolCalls]),
    [['analyze', 'first', 1], ['resume', 'second', 0]]);
  assert.ok(stream.results.every(item => item.effort === 'medium'));
  assert.ok(stream.results.every(item => item.firstEventMs >= 0 && item.readOnly && item.ok));
});

test('rejects unsafe starts and does not acquire a worker', async () => {
  for (const override of [{ mode: 'review' }, { mode: 'resume' }, { sandbox: false }, { dryRun: true }, { keepMcp: true }]) {
    const stream = setup();
    stream.send({ ...initial, ...override });
    assert.equal(await stream.done, 1);
    assert.equal(stream.launches.length, 0);
  }
});

test('refuses cross-session, config, workspace or permission changes without writing the follow-up', async () => {
  for (const override of [{ sessionId: 'other' }, { readOnly: false }, { readOnly: undefined },
    { mode: 'execute' }, { model: 'other' }, { cwd: os.tmpdir() }, { allowCommands: ['foo'] }]) {
    const stream = setup();
    stream.send(initial);
    stream.emit(result('first'));
    stream.send({ ...resume, ...override });
    assert.equal(await stream.done, 1);
    assert.equal(stream.results.at(-1).outcome, 'failed');
    assert.equal(stream.requests.length, 1);
  }
});

test('writable reuse requires an explicit match and stops on an external downgrade', async () => {
  const stream = setup();
  stream.send({ ...initial, mode: 'execute' });
  stream.emit(result('first'));
  assert.equal(sessionReadOnly('gemini', fixture, resume.sessionId), false);
  stream.send({ ...resume, readOnly: false });
  stream.emit(result('second'));
  rememberSession('gemini', { cwd: fixture, readOnly: true }, resume.sessionId);
  stream.send({ ...resume, readOnly: false });
  assert.equal(await stream.done, 1);
  assert.equal(stream.requests.length, 2);
  assert.equal(sessionReadOnly('gemini', fixture, resume.sessionId), true);
});

test('stops on denied actions, failure, mismatched ID, repeated capacity or concurrent input', async () => {
  for (const [outcome, respond] of [
    ['needs_review', stream => stream.emit(result('denied', { denied_actions: ['write'] }))],
    ['failed', stream => stream.emit(result('', { status: 'FAILED' }))],
    ['failed', stream => {
      stream.emit({ event: 'init', conversation_id: 'other' });
      stream.emit(result('mismatch'));
    }],
    ['model_at_capacity', stream => stream.child.stderr.write('quota exceeded\nquota exceeded\n')],
    ['failed', stream => stream.send(resume)],
    ['incomplete', stream => stream.child.emit('close', 0)]
  ]) {
    const stream = setup();
    stream.send(initial);
    respond(stream);
    assert.equal(await stream.done, 1);
    assert.equal(stream.results[0].outcome, outcome);
    assert.equal(stream.requests.length, 1);
  }
});

test('stream progress uses the same 60-second interval as single requests', async context => {
  const intervals = [];
  context.mock.method(globalThis, 'setInterval', (callback, delay) => {
    intervals.push(delay);
  });
  const stream = setup();
  stream.send({ ...initial, progress: true });
  stream.emit(result('first'));
  stream.send(resume);
  stream.emit(result('second'));
  stream.input.end();
  assert.equal(await stream.done, 0);
  assert.deepEqual(intervals, [60000, 60000]);
});

function assertSlotsFree() {
  const first = acquireSlot('gemini');
  try {
    const second = acquireSlot('gemini');
    second.release();
  } finally {
    first.release();
  }
}

test('idle limit is between turns only and releases the concurrency slot', async () => {
  const stream = setup(25);
  stream.send(initial);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(stream.child.stdin.writableEnded, false);
  stream.emit(result('done'));
  assert.equal(await stream.done, 0);
  assert.equal(stream.child.stdin.writableEnded, true);
  assertSlotsFree();
});

test('losing either client pipe during a turn stops the child and never retries', async () => {
  for (const pipe of ['input', 'output']) {
    const stream = setup();
    stream.send({ ...initial, mode: 'execute' });
    if (pipe === 'input') stream.input.end();
    else stream.output.destroy();
    assert.equal(await stream.done, 1);
    assert.equal(stream.child.stdin.writableEnded, true);
    assert.equal(stream.requests.length, 1);
    assert.equal(stream.results.some(item => item.ok), false);
  }
});

test('destroying client input without EOF cancels an active write and ignores late success', async () => {
  const stream = setup();
  stream.send({ ...initial, mode: 'execute' });
  stream.input.destroy();
  await setImmediate();
  stream.emit(result('late success'));
  stream.output.destroy();
  assert.equal(await stream.done, 1);
  assert.deepEqual(stream.results.map(item => item.outcome), ['failed']);
  assert.equal(stream.child.stdin.writableEnded, true);
  assert.equal(sessionReadOnly('gemini', fixture, resume.sessionId), true);
  assertSlotsFree();
});

for (const event of ['end', 'destroy']) {
  test('AGY stdout ' + event + ' during a turn stops the child without waiting for process exit', async () => {
    const stream = setup();
    stream.send(initial);
    stream.child.stdout[event]();
    await setImmediate();
    const stopped = stream.child.stdin.writableEnded;
    stream.input.end();
    assert.equal(await stream.done, 1);
    assert.equal(stopped, true);
    assert.equal(stream.results.length, 1);
    assert.equal(stream.results[0].ok, false);
    assert.equal(stream.requests.length, 1);
    assertSlotsFree();
  });
}

test('stdout EOF drains a final unterminated result and prevents another turn', async () => {
  const stream = setup();
  stream.send(initial);
  stream.child.stdout.end(JSON.stringify(result('first')));
  await setImmediate();
  stream.send(resume);
  stream.input.end();
  assert.equal(await stream.done, 0);
  assert.equal(stream.requests.length, 1);
  assert.deepEqual(stream.results.map(item => item.lastMessage), ['first']);
});

test('a follow-up must have its own conversation evidence, not just a requested ID', async () => {
  const stream = setup();
  stream.send(initial);
  stream.emit(result('first'));
  stream.send(resume);
  stream.emit(result('second', { conversation_id: undefined }));
  assert.equal(await stream.done, 1);
  assert.match(stream.results.at(-1).error, /Missing stream session ID/);
});
