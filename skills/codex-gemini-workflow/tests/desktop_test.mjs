import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { once } from 'node:events';
import { workerRequest } from '../scripts/gemini.mjs';
import { finished } from 'node:stream/promises';
import { alive, until } from '../../../tests/windows-worker-fixture.mjs';
import { snapshot, launch } from '../scripts/desktop.mjs';

const windows = { skip: process.platform !== 'win32', timeout: 45000 };
const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.mjs', import.meta.url));
const internal = fileURLToPath(new URL('../worker/run-gemini.mjs', import.meta.url));
const evidence = { action: 'accept', diff: 'read new hello.txt', checks: 'node test.mjs exited 0' };
const feedback = [{ location: 'hello.txt', problem: 'missing again', expected: 'Hello again', verify: 'read the text' }];

const preload = new URL('./fixtures/mock-providers.mjs', import.meta.url);
const cli = fileURLToPath(new URL('../scripts/workflow.mjs', import.meta.url));

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow desktop '));
  t.after(() => {
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const cwd = path.join(tmp, 'git');
  fs.mkdirSync(cwd);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd, windowsHide: true }).status, 0);
  const thread = randomUUID();
  const log = path.join(tmp, 'agy.log');
  function records() {
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  }
  const env = { NODE_OPTIONS: '--import=' + preload.href, AGY_BIN: 'fixture-agy', AGY_LOG: log, USERPROFILE: tmp, HOME: tmp, CODEX_HOME: tmp,
    CODEX_THREAD_ID: thread, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  function begin(task, extra = {}, turn = randomUUID(), options) {
    const overrides = { ...env, DELEGATE: task.mode === 'delegate' ? task.resume?.taskAction ?? task.action : '', ...extra };
    const meta = { 'x-codex-turn-metadata': { thread_id: overrides.CODEX_THREAD_ID, turn_id: turn } };
    const previous = { ...process.env };
    let run;
    try {
      Object.assign(process.env, overrides);
      run = launch(meta, task, options);
    } finally {
      for (const key of Object.keys(overrides)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
    t.after(async () => {
      run.cancel();
      await run.close?.();
    });
    return run;
  }
  async function collect(run, task) {
    const events = [];
    for (let event; (event = await run.waitForEvent());) events.push(event);
    const { result } = await run.finished;
    assert.ok(!JSON.stringify(events).includes('private tool'));
    assert.equal(events.at(-1).data.status, result.status);
    if (task.mode === 'delegate') {
      assert.ok(events.every(e => e.source !== 'codex-sdk'));
      assert.equal(run.progress()['codex-sdk'], undefined);
      assert.deepEqual(result.usage.sdk, []);
    }
    return { events, result };
  }
  async function start(task, extra, turn, options) {
    const run = begin(task, extra, turn, options);
    return (await collect(run, task)).result;
  }
  const task = { mode: 'collaborate', action: 'execute', authorized: true, cwd, goal: 'add greeting',
    decisions: [], allowedPaths: ['hello.txt'], excludedPaths: [], acceptance: ['greeting'],
    checks: ['node test.mjs'], baseline: snapshot(cwd) };
  return { cwd, thread, start, begin, collect, records, task, env: { ...process.env, ...env } };
}

test('desktop accepts once with evidence after an independent review, without another model call', windows, async t => {
  const { start, task } = fixture(t);
  const first = await start(task);
  assert.equal(first.status, 'ready_for_acceptance', JSON.stringify(first));
  assert.equal('guardActive' in first, false);
  const accept = overrides => start({ ...task, resume: { ...first.pause, ...evidence, ...overrides } }, { NO_MODELS: '1' });
  assert.equal((await accept({ checks: 'ok' })).status, 'failed');
  assert.equal((await accept({ diff: '' })).status, 'failed');
  assert.equal((await accept({ sessionId: 'another' })).reason, 'stale_continuation');
  const closed = await accept();
  assert.equal(closed.status, 'accepted');
  assert.deepEqual(closed.usage, { sdk: [], gemini: [] });
  assert.deepEqual(closed.metrics, { stages: [], agyStarts: 0, agyReuses: 0, implementationRounds: 0, reworkRounds: 0 });
  assert.equal((await accept()).reason, 'stale_continuation');
});

test('desktop rework uses the same session and cannot replay a failed review', windows, async t => {
  const { cwd, start, task } = fixture(t);
  const first = await start(task);
  const repair = result => ({ ...task, resume: { ...result.continuation, feedback } });
  const second = await start(repair(first));
  assert.equal(second.status, 'ready_for_acceptance', JSON.stringify(second));
  assert.equal(second.workflowId, first.workflowId);
  assert.equal(second.roundsUsed, 2);
  assert.equal(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8'), 'Hello again');
  assert.equal((await start(repair(second), { NO_REVIEW: '1' })).status, 'failed');
  assert.equal((await start(repair(second))).reason, 'stale_continuation');
});

test('a denied write cannot be accepted or resumed after the shared Interrupt hook', windows, async t => {
  const { cwd, thread, env, start, task } = fixture(t);
  const turn = randomUUID();
  const standalone = spawnSync(process.execPath, [internal, '--codex-turn', thread, turn], { cwd, env,
    windowsHide: true, input: JSON.stringify({ cwd, mode: 'execute', prompt: 'test' }), encoding: 'utf8' });
  assert.match(JSON.parse(standalone.stdout).error, /@gemini/);
  const rejected = await start(task, { DENIED: '1' }, turn);
  assert.equal(rejected.status, 'needs_review');
  assert.equal((await start({ ...task, resume: { ...rejected.pause, ...evidence } })).reason, 'desktop_acceptance_required');
  const stop = spawnSync(process.execPath, [hook], { cwd, env, windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: thread, turn_id: turn }) });
  assert.equal(stop.status, 0);
  const request = { ...task, resume: { ...rejected.continuation, feedback } };
  const later = await start(request);
  assert.equal(later.status, 'cancelled');
  assert.deepEqual(later.changedFiles, ['hello.txt']);
  assert.equal((await start(request)).reason, 'stale_continuation');
});

test('the existing read-only turn index also prevents resuming an interrupted previous turn', windows, async t => {
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite) return t.skip('This Node build has no SQLite support');
  const { thread, env, start, task } = fixture(t);
  const turn = randomUUID();
  const first = await start(task, {}, turn);
  const { DatabaseSync } = sqlite;
  const db = new DatabaseSync(path.join(env.CODEX_HOME, 'thread_history_1.sqlite'));
  try {
    db.exec('CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT)');
    db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?)').run(thread, turn, 'interrupted');
  } finally { db.close(); }
  const sign = { ...task, resume: { ...first.pause, ...evidence } };
  assert.equal((await start(sign)).status, 'cancelled');
  assert.equal((await start(sign)).reason, 'stale_continuation');
});

test('both read actions and delegated writes continue through the CLI without SDK calls', windows, async t => {
  const { cwd, start } = fixture(t);
  for (const task of [
    { mode: 'delegate', action: 'review', cwd, goal: 'review', review: { commit: 'HEAD' } },
    { mode: 'delegate', action: 'analyze', cwd, goal: 'investigate' },
    { mode: 'delegate', action: 'execute', cwd, goal: 'write', authorized: true,
      allowedPaths: ['other.txt'], baseline: snapshot(cwd) }
  ]) {
    const first = await start(task);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.equal(first.pause, undefined);
    const again = await start({ ...task, action: 'resume', resume: { ...first.continuation, message: 'continue' } });
    assert.equal(again.message, 'continued', JSON.stringify(again));
    assert.equal(again.roundsUsed, 2);
    assert.equal(again.sessionId, first.sessionId);
    for (const run of [first, again]) {
      assert.equal(run.metrics.agyStarts, 1);
      assert.equal(run.metrics.agyReuses, 0);
      assert.equal(run.metrics.reworkRounds, 0);
      assert.equal(run.metrics.stages.find(s => s.source === 'gemini').toolCalls, 1);
    }
  }
});

test('a later delegated write in another App thread invalidates acceptance even after restoring identical bytes', windows, async t => {
  const { cwd, start, task } = fixture(t);
  const first = await start(task);
  const after = snapshot(cwd);
  const delegated = { mode: 'delegate', action: 'execute', cwd, goal: 'write', authorized: true,
    allowedPaths: ['other.txt'], baseline: after };
  assert.equal((await start(delegated, { CODEX_THREAD_ID: randomUUID() })).status, 'completed');
  fs.unlinkSync(path.join(cwd, 'other.txt'));
  assert.deepEqual(snapshot(cwd), after);
  assert.equal((await start({ ...task, resume: { ...first.pause, ...evidence } })).reason, 'superseded_write');
});

async function reaped(records) {
  const pids = records.filter(r => r.kind === 'input').flatMap(r => [r.worker, r.agy, r.child].filter(Boolean));
  assert.ok(pids.length);
  await until(() => pids.every(pid => !alive(pid)));
}

test('five rounds alternate a single live AGY and Worker with fresh SDK reviews, then shut down before handoff', windows, async t => {
  const { task, start, records } = fixture(t);
  const result = await start(task, { REWORK: '4', DESCENDANT: '1' });
  assert.equal(result.status, 'ready_for_acceptance', JSON.stringify(result));
  assert.equal(result.roundsUsed, 5);
  assert.equal(result.continuation, undefined);
  assert.deepEqual(result.usage.gemini.map(r => r.usage.total_tokens), [10, 10, 10, 10, 10]);
  assert.equal(result.metrics.agyStarts, 1);
  assert.equal(result.metrics.agyReuses, 4);
  assert.equal(result.metrics.implementationRounds, 1);
  assert.equal(result.metrics.reworkRounds, 4);
  assert.deepEqual(result.metrics.stages.filter(s => s.source === 'gemini').map(s =>
    [s.round, s.toolCalls, s.toolFailures, s.agyReuses]), [1, 2, 3, 4, 5].map(n => [n, 1, 0, Number(n > 1)]));
  assert.equal(result.worker.exitCode, 0);
  assert.equal(result.worker.code, 0);
  const log = records();
  assert.deepEqual(log.map(r => r.kind), Array(5).fill(['input', 'review']).flat());
  assert.deepEqual(log.filter(r => r.kind === 'input').map(r => r.seq), [1, 2, 3, 4, 5]);
  assert.equal(new Set(log.map(r => r.agy)).size, 1);
  assert.equal(new Set(log.map(r => r.worker)).size, 1);
  await reaped(log);
});

test('planning stays lazy and a desktop decision resumes in a new AGY with the original session and remaining rounds', windows, async t => {
  const { task, start, records } = fixture(t);
  const blocked = await start(task, { FAULT: 'plan' });
  assert.equal(blocked.reason, 'decision_required');
  assert.equal(blocked.metrics.agyStarts, 0);
  assert.equal(blocked.metrics.implementationRounds, 0);
  assert.deepEqual(records(), []);
  const first = await start(task, { FAULT: 'decision' });
  assert.equal(first.reason, 'decision_required');
  await reaped(records());
  const resume = { ...first.continuation, action: 'decide', decisions: ['Say hello again'], feedback };
  const second = await start({ ...task, resume }, { REWORK: '2' });
  assert.equal(second.status, 'ready_for_acceptance', JSON.stringify(second));
  assert.equal(second.workflowId, first.workflowId);
  assert.equal(second.roundsUsed, 3);
  assert.equal(second.metrics.implementationRounds, 0);
  assert.equal(second.metrics.reworkRounds, 2);
  assert.equal(second.metrics.agyStarts, 1);
  assert.equal(second.metrics.agyReuses, 1);
  assert.deepEqual(second.usage.gemini.map(s => s.round), [2, 3]);
  assert.equal(second.sessionId, first.sessionId);
  const writes = records().filter(r => r.kind === 'input');
  assert.deepEqual(writes.map(r => [r.resumed, r.seq]), [[false, 1], [true, 1], [true, 2]]);
  assert.notEqual(writes[0].agy, writes[1].agy);
  assert.notEqual(writes[0].worker, writes[1].worker);
  assert.equal(writes[1].agy, writes[2].agy);
  await reaped(writes);
});

test('separate invocations never share a process even in the same App turn and directory', windows, async t => {
  const { task, cwd, start, records } = fixture(t);
  const turn = randomUUID();
  const first = await start(task, { SESSION: 'task-a' }, turn);
  assert.equal(first.status, 'ready_for_acceptance');
  await reaped(records());
  fs.unlinkSync(path.join(cwd, 'hello.txt'));
  const second = await start(task, { SESSION: 'task-b' }, turn);
  assert.equal(second.status, 'ready_for_acceptance');
  assert.notEqual(first.workflowId, second.workflowId);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(new Set(records().map(r => r.agy)).size, 2);
  assert.equal(new Set(records().map(r => r.worker)).size, 2);
  await reaped(records());
});

test('both Worker transports distinguish provider throttling from ordinary diagnostic text', windows, async t => {
  for (const delegated of [false, true]) {
    const { task, start, records } = fixture(t);
    const input = delegated ? { cwd: task.cwd, mode: 'delegate', action: 'analyze', goal: 'Inspect' } : task;
    const normal = await start(input, { FAULT: 'diagnostic' });
    assert.equal(normal.status, delegated ? 'completed' : 'ready_for_acceptance', JSON.stringify(normal));
    const next = delegated ? input : { ...input, resume: { ...normal.continuation, feedback } };
    const limited = await start(next, { FAULT: 'http429' });
    assert.equal(limited.status, 'model_at_capacity', JSON.stringify(limited));
    assert.equal(limited.continuation, undefined);
    assert.equal(limited.pause, undefined);
    assert.equal(records().filter(r => r.kind === 'input').length, 2);
    await reaped(records());
  }
});

test('uncertain writes, malformed or duplicate results, capacity and failed shutdown cannot issue tickets or replay', windows, async t => {
  for (const fault of ['partial', 'broken', 'duplicate', 'capacity', 'changed', 'missing', 'stale', 'shutdown', 'stuck']) {
    const { task, start, records } = fixture(t);
    const followup = ['changed', 'missing', 'stale'].includes(fault);
    const result = await start(task, { FAULT: fault, REWORK: followup ? '1' : '0', DESCENDANT: '1' });
    assert.equal(result.status, fault === 'capacity' ? 'model_at_capacity' : 'failed', JSON.stringify({ fault, result }));
    if (followup) assert.equal(result.reason, fault === 'stale' ? 'Stale AGY result.' : 'missing_or_changed_session');
    assert.equal(result.continuation, undefined, fault);
    assert.equal(result.pause, undefined, fault);
    assert.deepEqual(result.changedFiles, ['hello.txt']);
    const writes = records().filter(r => r.kind === 'input');
    assert.equal(writes.length, followup ? 2 : 1, fault);
    assert.equal(result.metrics.agyStarts, 1, fault);
    assert.equal(result.metrics.agyReuses, Number(followup), fault);
    assert.equal(new Set(writes.map(r => r.agy)).size, 1);
    await reaped(writes);
  }
});

test('losing the idle AGY interrupts the ongoing SDK review and never starts a replacement', windows, async t => {
  const { task, begin, records } = fixture(t);
  const run = begin(task, { FAULT: 'review-wait', DESCENDANT: '1', HOLD_SDK: '1' });
  await until(() => records().some(r => r.kind === 'review'));
  const [write, review] = records();
  assert.ok(alive(review.sdkChild));
  process.kill(write.agy);
  const { result } = await run.finished;
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.equal(result.pause, undefined);
  assert.deepEqual(records().map(r => r.kind), ['input', 'review']);
  await reaped(records());
  await until(() => !alive(review.sdkChild));
});

test('cancelling one desktop task during SDK review leaves the other task running', windows, async t => {
  const left = fixture(t), right = fixture(t);
  const a = left.begin(left.task, { FAULT: 'review-wait', DESCENDANT: '1' });
  const b = right.begin(right.task, { FAULT: 'busy', DESCENDANT: '1' });
  await until(() => left.records().some(r => r.kind === 'review') && right.records().length > 0);
  a.cancel();
  const first = (await a.finished).result;
  assert.equal(first.status, 'cancelled');
  assert.equal(first.continuation, undefined);
  assert.deepEqual(first.changedFiles, ['hello.txt']);
  await reaped(left.records());
  const [other] = right.records();
  assert.ok([other.worker, other.agy, other.child].every(alive));
  b.cancel();
  const second = (await b.finished).result;
  assert.equal(second.status, 'cancelled');
  assert.equal(first.metrics.agyStarts, 1);
  assert.equal(first.metrics.stages.at(-1).stage, 'review');
  assert.equal(second.metrics.agyStarts, 1);
  assert.equal(second.metrics.stages.at(-1).stage, 'execute');
  await reaped(right.records());
});

test('desktop IPC disconnect during review cancels the entire bound process tree', windows, async t => {
  const { task, env, thread, records } = fixture(t);
  const child = spawn(process.execPath, [cli, '--desktop', '--codex-turn', thread, randomUUID()], {
    cwd: task.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    env: { ...env, FAULT: 'review-wait', DESCENDANT: '1' }
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const done = new Promise(resolve => child.once('exit', resolve));
  const drained = finished(child.stdout);
  child.stdin.end(JSON.stringify(task));
  await until(() => records().some(r => r.kind === 'review'));
  child.disconnect();
  assert.equal(await done, 1, stdout);
  await drained;
  assert.equal(JSON.parse(stdout).status, 'cancelled');
  await reaped(records());
});

test('an edit during AGY shutdown invalidates the handoff before a ticket is created', windows, async t => {
  const { task, start, records } = fixture(t);
  const result = await start(task, { FAULT: 'late-write' });
  assert.equal(result.reason, 'workspace_changed');
  assert.equal(result.pause, undefined);
  await reaped(records());
});

test('private IPC rejects pipelining, session, directory, settings and permission changes before a second dispatch', windows, async t => {
  for (const change of ['concurrent', 'cwd', 'readOnly', 'session', 'settings', 'round', 'downgrade']) {
    const { task, thread, records, env } = fixture(t);
    const child = spawn(process.execPath, [internal, '--codex-turn', thread, randomUUID()], {
      cwd: task.cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...env, CODEX_GEMINI_CHILD: 'worker', FAULT: change === 'concurrent' ? 'busy' : '' }
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const done = once(child, 'close');
    const first = workerRequest(task, null, []);
    const replies = [];
    child.on('message', message => replies.push(message));
    child.send({ type: 'request', request: first, round: 1 });
    if (change === 'concurrent') await until(() => records().length > 0);
    else {
      await until(() => replies.some(r => r.type !== 'activity'));
      assert.equal(replies.at(-1).type, 'result', JSON.stringify(replies));
      assert.equal(replies.at(-1).result.exitCode, undefined);
    }
    const request = workerRequest(task, null, feedback, 'gemini-id');
    if (change === 'cwd') request.cwd = path.dirname(task.cwd);
    if (change === 'readOnly') request.readOnly = true;
    if (change === 'session') request.sessionId = 'another';
    if (change === 'settings') request.denyRules = [];
    if (change === 'downgrade') {
      const dir = fs.readdirSync(env.TMP).find(f => f.startsWith('agent-toolbox-worker-'));
      const file = fs.readdirSync(path.join(env.TMP, dir)).find(f => f.endsWith('.write'));
      fs.unlinkSync(path.join(env.TMP, dir, file));
    }
    child.send({ type: 'request', request, round: change === 'round' ? 3 : 2 });
    assert.equal((await done)[0], 1, change);
    assert.equal(replies.at(-1).type, 'failure', change);
    assert.equal(records().length, 1);
    await reaped(records());
    assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
  }
});

test('readonly reuse keeps one Worker and AGY across follow-ups with effort, metrics, independent events and close', windows, async t => {
  const { cwd, begin, collect, records, env } = fixture(t);
  const turn = randomUUID();
  const analyze = { mode: 'delegate', action: 'analyze', cwd, goal: 'investigate architecture', effort: 'high' };
  const run1 = begin(analyze, { DESCENDANT: '1' }, turn, { reuse: true });
  const { events: events1, result: first } = await collect(run1, analyze);
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.equal(first.message, 'done');
  assert.equal(first.roundsUsed, 1);
  assert.equal(first.metrics.agyStarts, 1);
  assert.equal(first.metrics.agyReuses, 0);
  assert.equal(first.metrics.implementationRounds, 0);
  assert.equal(first.metrics.reworkRounds, 0);
  assert.deepEqual(first.usage.gemini.map(r => r.usage.total_tokens), [10]);
  assert.equal(events1[0].workflowId, first.workflowId);

  const followup = { ...analyze, action: 'resume', resume: { ...first.continuation, message: 'dig deeper' } };
  const run2 = begin(followup, {}, turn, { reuse: true });
  const { events: events2, result: second } = await collect(run2, followup);
  assert.equal(second.status, 'completed', JSON.stringify(second));
  assert.equal(second.message, 'continued');
  assert.equal(second.workflowId, first.workflowId);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.roundsUsed, 2);
  assert.equal(second.metrics.agyStarts, 0);
  assert.equal(second.metrics.agyReuses, 1);
  assert.equal(second.metrics.implementationRounds, 0);
  assert.equal(second.metrics.reworkRounds, 0);
  assert.deepEqual(second.usage.gemini.map(r => r.usage.total_tokens), [10]);
  assert.equal(events2[0].workflowId, second.workflowId);
  assert.ok(events2[0].sequence <= events1.at(-1).sequence);

  const inputs = records().filter(r => r.kind === 'input');
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs.map(r => [r.seq, r.resumed, r.effort]), [[1, false, 'high'], [2, false, 'high']]);
  assert.equal(new Set(inputs.map(r => r.agy)).size, 1);
  assert.equal(new Set(inputs.map(r => r.worker)).size, 1);

  // Closing the superseded Turn 1 handle must not tear down the active idle chain.
  await run1.close();
  assert.ok(alive(inputs[0].agy));
  await run2.close();
  await run2.close();
  await reaped(inputs);
  assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
});

test('readonly reuse isolates tickets, effort, permissions, cross-turn and idle expiry', windows, async t => {
  const { cwd, thread, begin, start, records, env, collect } = fixture(t);
  const turn1 = randomUUID();
  const turn2 = randomUUID();
  const analyze = { mode: 'delegate', action: 'analyze', cwd, goal: 'inspect entry', effort: 'low' };
  const meta = { 'x-codex-turn-metadata': { thread_id: thread, turn_id: turn1 } };
  assert.throws(() => launch(meta, analyze, { reuse: 'yes' }), /Invalid reuse option/);
  assert.throws(() => launch(meta, analyze, { reuse: true, idleTimeoutMs: 120001 }), /Invalid idleTimeoutMs/);

  const first = await start(analyze, { DESCENDANT: '1' }, turn1, { reuse: true });
  assert.equal(first.status, 'completed');
  const firstInput = records().filter(r => r.kind === 'input').at(-1);
  assert.ok(alive(firstInput.agy));
  // Changing effort must not reuse, evict the live chain or consume the ticket.
  const wrongEffort = await start(
    { ...analyze, effort: 'high', action: 'resume', resume: { ...first.continuation, message: 'more' } },
    {}, turn1, { reuse: true }
  );
  assert.equal(wrongEffort.reason, 'stale_continuation');
  assert.equal(records().length, 1);
  assert.ok(alive(firstInput.agy));

  // Cross-turn follow-up does not reuse; it spawns a fresh one-shot process and evicts the old idle chain.
  const crossTurn = await start(
    { ...analyze, action: 'resume', resume: { ...first.continuation, message: 'next turn' } },
    {}, turn2, { reuse: true }
  );
  assert.equal(crossTurn.status, 'completed', JSON.stringify(crossTurn));
  assert.equal(crossTurn.roundsUsed, 2);
  assert.equal(crossTurn.metrics.agyStarts, 1);
  assert.equal(crossTurn.metrics.agyReuses, 0);
  const crossInputs = records().filter(r => r.kind === 'input');
  assert.equal(crossInputs.length, 2);
  assert.notEqual(crossInputs[0].agy, crossInputs[1].agy);
  assert.notEqual(crossInputs[0].worker, crossInputs[1].worker);
  assert.equal(crossInputs[1].resumed, true);
  await reaped(crossInputs);
  // Consumed ticket cannot be replayed.
  assert.equal((await start(
    { ...analyze, action: 'resume', resume: { ...first.continuation, message: 'replay' } },
    {}, turn2, { reuse: true }
  )).reason, 'stale_continuation');

  // Idle expiry closes the cached process so a later follow-up does not reuse it.
  const turn3 = randomUUID();
  const third = await start(analyze, { DESCENDANT: '1' }, turn3, { reuse: true, idleTimeoutMs: 150 });
  const beforeExpiry = records().filter(r => r.kind === 'input').at(-1);
  await reaped([beforeExpiry]);
  const afterExpiry = await start(
    { ...analyze, action: 'resume', resume: { ...third.continuation, message: 'after idle' } },
    {}, turn3, { reuse: true, idleTimeoutMs: 150 }
  );
  assert.equal(afterExpiry.status, 'completed');
  assert.equal(afterExpiry.metrics.agyStarts, 1);
  assert.equal(afterExpiry.metrics.agyReuses, 0);
  const afterExpiryInput = records().filter(r => r.kind === 'input').at(-1);
  assert.notEqual(beforeExpiry.agy, afterExpiryInput.agy);
  assert.equal(afterExpiryInput.resumed, true);

  // Even when the desktop event loop blocks synchronously past idleTimeoutMs before timer callbacks run,
  // an immediate follow-up checks the deadline before sending and falls back cleanly to one-shot.
  const turn4 = randomUUID();
  const fourth = await start(analyze, { DESCENDANT: '1' }, turn4, { reuse: true, idleTimeoutMs: 120 });
  const beforeBlockedCount = records().filter(r => r.kind === 'input').length;
  const beforeBlocked = records().filter(r => r.kind === 'input').at(-1);
  const deadline = Date.now() + 200;
  while (Date.now() < deadline) { /* block desktop event loop past idleTimeoutMs */ }
  const afterBlockedRun = begin(
    { ...analyze, action: 'resume', resume: { ...fourth.continuation, message: 'after sync stall' } },
    {}, turn4, { reuse: true, idleTimeoutMs: 120 }
  );
  const { result: afterBlocked } = await collect(afterBlockedRun, analyze);
  assert.equal(afterBlocked.status, 'completed', JSON.stringify(afterBlocked));
  assert.equal(afterBlocked.metrics.agyStarts, 1);
  assert.equal(afterBlocked.metrics.agyReuses, 0);
  const blockedInputs = records().filter(r => r.kind === 'input');
  assert.equal(blockedInputs.length, beforeBlockedCount + 1);
  const afterBlockedInput = blockedInputs.at(-1);
  assert.notEqual(beforeBlocked.agy, afterBlockedInput.agy);
  assert.notEqual(beforeBlocked.worker, afterBlockedInput.worker);
  assert.equal(afterBlockedInput.resumed, true);
  await reaped([beforeBlocked, afterBlockedInput]);

  // Private IPC for read-only analyze rejects write escalation, effort drift and .write marker tampering.
  for (const change of ['write', 'effort', 'escalate']) {
    const beforeCount = records().length;
    const child = spawn(process.execPath, [internal, '--codex-turn', thread, randomUUID()], {
      cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...env, CODEX_GEMINI_CHILD: 'worker', DELEGATE: 'analyze' }
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const done = once(child, 'close');
    const replies = [];
    child.on('message', message => replies.push(message));
    const initialReq = workerRequest(analyze, null, [], null, [], undefined);
    child.send({ type: 'request', request: initialReq, round: 1 });
    await until(() => replies.some(r => r.type === 'result'));
    const nextReq = change === 'write'
      ? workerRequest({ mode: 'collaborate', action: 'execute', authorized: true, cwd, goal: 'x',
          decisions: [], allowedPaths: ['hello.txt'], excludedPaths: [], acceptance: ['ok'],
          checks: [], baseline: snapshot(cwd) }, null, feedback, 'gemini-id')
      : workerRequest({ ...analyze, effort: change === 'effort' ? 'high' : 'low' }, null, [], 'gemini-id', [], 'follow');
    if (change === 'escalate') {
      const dir = fs.readdirSync(env.TMP).find(f => f.startsWith('agent-toolbox-worker-'));
      const marker = createHash('sha256').update(JSON.stringify(['gemini', path.resolve(cwd), 'gemini-id'])).digest('hex') + '.write';
      fs.writeFileSync(path.join(env.TMP, dir, marker), '');
    }
    child.send({ type: 'request', request: nextReq, round: 2 });
    assert.equal((await done)[0], 1, change);
    assert.equal(replies.at(-1).type, 'failure', change);
    assert.equal(records().length, beforeCount + 1, change);
    await reaped([records().at(-1)]);
    assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
  }
});

test('readonly reuse active close waits for result, active work ignores idle timeout, cancel and fault clean up without replay', windows, async t => {
  // Active work longer than idleTimeoutMs stays alive, and active close() waits for the result before teardown.
  {
    const { cwd, begin, collect, records, env } = fixture(t);
    const turn = randomUUID();
    const analyze = { mode: 'delegate', action: 'analyze', cwd, goal: 'slow read' };
    const run1 = begin(analyze, { DELAY_MS: '280', DESCENDANT: '1' }, turn, { reuse: true, idleTimeoutMs: 120 });
    const { result: first } = await collect(run1, analyze);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.equal(first.metrics.agyStarts, 1);

    const followup = { ...analyze, action: 'resume', resume: { ...first.continuation, message: 'wait for close' } };
    const run2 = begin(followup, {}, turn, { reuse: true, idleTimeoutMs: 120 });
    await until(() => records().filter(r => r.kind === 'input').length === 2);
    const closing = run2.close();
    const { result: second } = await collect(run2, followup);
    await closing;
    assert.equal(second.status, 'completed', JSON.stringify(second));
    assert.equal(second.metrics.agyStarts, 0);
    assert.equal(second.metrics.agyReuses, 1);
    const inputs = records().filter(r => r.kind === 'input');
    assert.equal(inputs.length, 2);
    assert.equal(new Set(inputs.map(r => r.agy)).size, 1);
    await reaped(inputs);
    assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
  }

  // Cancel during active reused follow-up tears down cleanly and consumes the ticket.
  {
    const { cwd, begin, start, records, env } = fixture(t);
    const turn = randomUUID();
    const analyze = { mode: 'delegate', action: 'analyze', cwd, goal: 'cancel read' };
    const first = await start(analyze, { FAULT_SEQ: '2', FAULT: 'busy', DESCENDANT: '1' }, turn, { reuse: true });
    assert.equal(first.status, 'completed');
    const followup = { ...analyze, action: 'resume', resume: { ...first.continuation, message: 'hang' } };
    const run2 = begin(followup, {}, turn, { reuse: true });
    await until(() => records().filter(r => r.kind === 'input').length === 2);
    run2.cancel();
    const { result: cancelled } = await run2.finished;
    assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled));
    assert.equal(cancelled.continuation, undefined);
    await reaped(records());
    assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
    assert.equal((await start(followup, {}, turn, { reuse: true })).reason, 'stale_continuation');
  }

  // Faults on a reused follow-up fail closed without continuation or resend.
  for (const fault of ['partial', 'capacity', 'stale', 'duplicate']) {
    const { cwd, start, records, env } = fixture(t);
    const turn = randomUUID();
    const analyze = { mode: 'delegate', action: 'analyze', cwd, goal: 'fault ' + fault };
    const first = await start(analyze, { FAULT_SEQ: '2', FAULT: fault, DESCENDANT: '1' }, turn, { reuse: true });
    assert.equal(first.status, 'completed', fault);
    const followup = { ...analyze, action: 'resume', resume: { ...first.continuation, message: 'fail' } };
    const second = await start(followup, {}, turn, { reuse: true });
    assert.equal(second.status, fault === 'capacity' ? 'model_at_capacity' : 'failed', JSON.stringify({ fault, second }));
    assert.equal(second.continuation, undefined, fault);
    assert.equal(second.pause, undefined, fault);
    const inputs = records().filter(r => r.kind === 'input');
    assert.equal(inputs.length, 2, fault);
    assert.equal(new Set(inputs.map(r => r.agy)).size, 1, fault);
    await reaped(inputs);
    assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
  }
});
