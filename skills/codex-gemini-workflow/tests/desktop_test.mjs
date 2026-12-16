import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
import { connect, snapshot, launch, workspace } from '../scripts/desktop.mjs';
import { progressDirectory, readProgress } from '../scripts/progress.mjs';
import { report } from '../scripts/retrieval-report.mjs';
import { retrievalDirectory } from '../scripts/retrieval.mjs';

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
  let directory, stats;
  function begin(task, extra = {}, turn = randomUUID(), options) {
    const overrides = { ...env, DELEGATE: task.mode === 'delegate' ? task.resume?.taskAction ?? task.action : '', ...extra };
    const meta = { 'x-codex-turn-metadata': { thread_id: overrides.CODEX_THREAD_ID, turn_id: turn } };
    const previous = { ...process.env };
    let run;
    try {
      Object.assign(process.env, overrides);
      directory = progressDirectory();
      stats = retrievalDirectory();
      run = launch(meta, task, options);
    } finally {
      for (const key of Object.keys(overrides)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
    t.after(() => run.cancel());
    return run;
  }
  async function start(task, extra, turn) {
    const run = begin(task, extra, turn);
    const events = [];
    for (let event; (event = await run.waitForEvent());) events.push(event);
    const { result } = await run.finished;
    assert.ok(!JSON.stringify(events).includes('private tool'));
    assert.ok(events.length <= 2);
    if (events.length === 2) {
      assert.equal(events[0].type, 'workflow_started');
      assert.equal(events[0].cardId, task.resume ? undefined : run.cardId);
    }
    assert.equal(events.at(-1).data.status, result.status);
    if (run.cardId) {
      const card = progress(run);
      assert.equal(card.status, result.status);
      assert.ok(card.recent.every(row => row.label && row.text && row.owner));
      assert.equal(card.files, result.changedFiles.length);
      assert.equal(card.round, result.roundsUsed);
      if (extra?.FAULT === 'shutdown') assert.equal(card.recent[0].text, 'Gemini 退出异常');
      if (!task.resume) assert.equal(card.calls, result.metrics.stages.reduce((n, row) => n + (row.toolCalls ?? 0), 0));
    }
    if (task.mode === 'delegate') {
      assert.ok(events.every(e => e.source !== 'codex-sdk'));
      assert.equal(run.progress().status, result.status);
      assert.deepEqual(result.usage.sdk, []);
    }
    return result;
  }
  const task = { mode: 'collaborate', action: 'execute', authorized: true, cwd, goal: 'add greeting',
    decisions: [], allowedPaths: ['hello.txt'], excludedPaths: [], acceptance: ['greeting'],
    checks: ['node test.mjs'], baseline: snapshot(cwd) };
  const progress = run => readProgress(run.cardId, directory);
  return { cwd, thread, start, begin, records, task, progress, get stats() { return stats; }, env: { ...process.env, ...env } };
}

async function terminal(t, fx, extra = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/desktop.mjs', import.meta.url)), '--terminal'], {
    cwd: fx.cwd, env: { ...fx.env, ...extra }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  await until(() => stdout.includes('\n') || child.exitCode !== null);
  assert.equal(child.exitCode, null, stderr);
  const { id } = JSON.parse(stdout);
  const meta = { 'x-codex-turn-metadata': { thread_id: fx.thread, turn_id: randomUUID() } };
  const open = (task, options) => connect(meta, id, task, options);
  async function finish(code) {
    assert.equal((await closed)[0], code, stderr);
    assert.doesNotMatch(stdout + stderr, /task-private|private tool|mock-private|checkpoint|sessionId|continuation|metrics/);
    return stdout.trim().split('\n').slice(1).map(JSON.parse);
  }
  return { open, finish, meta, id, child };
}

test('native terminal transfers private results and accepts once without opening another card', windows, async t => {
  const fx = fixture(t);
  const task = { ...fx.task, goal: 'task-private' };
  const first = await terminal(t, fx, { SESSION: 'mock-private' });
  const run = await first.open(task);
  const [started, view] = await first.finish(0);
  assert.equal(started.type, 'workflow_started');
  assert.ok(started.cardId);
  assert.equal(view.status, 'ready_for_acceptance');
  assert.equal(view.canContinue, true);
  const { result } = await run.finished;
  assert.equal(result.sessionId, 'mock-private');
  assert.ok(result.pause.checkpoint);
  const second = await terminal(t, fx, { NO_MODELS: '1' });
  const sign = await second.open({ ...task, resume: { ...result.pause, ...evidence } });
  assert.deepEqual(await second.finish(0), [{ type: 'workflow_started' }, { status: 'accepted' }]);
  assert.equal((await sign.finished).result.status, 'accepted');
  assert.equal(fx.records().filter(row => row.kind === 'input').length, 1);
});

test('lost desktop pipe leaves the native task alive, reconnects once and can cancel the same tree', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { FAULT: 'busy', DESCENDANT: '1' });
  await assert.rejects(connect({}, host.id, fx.task), /metadata/);
  await assert.rejects(connect({ 'x-codex-turn-metadata': {
    thread_id: randomUUID(), turn_id: randomUUID()
  } }, host.id, fx.task));
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  const [input] = fx.records();
  run.disconnect();
  await assert.rejects(run.finished, /pipe closed/);
  await assert.rejects(host.open(fx.task));
  assert.ok(alive(input.agy));
  const joined = await host.open();
  assert.deepEqual(joined.task, fx.task);
  joined.cancel();
  const { result } = await joined.finished;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.pause, undefined);
  const [start, final] = await host.finish(1);
  assert.ok(start.cardId);
  assert.equal(final.status, 'cancelled');
  assert.equal(fx.records().length, 1);
  await reaped(fx.records());
});

test('terminal delivers a decision without a card and no result credentials reach stdout', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { FAULT: 'plan' });
  const run = await host.open(fx.task, { card: false });
  const [started, view] = await host.finish(1);
  assert.deepEqual(started, { type: 'workflow_started' });
  assert.equal(view.reason, 'decision_required');
  assert.ok(view.unresolved.length);
  assert.ok((await run.finished).result.continuation.checkpoint);
  assert.deepEqual(fx.records(), []);
});

test('the native terminal keeps the original turn interrupt binding after a desktop reconnect', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { FAULT: 'busy', DESCENDANT: '1' });
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  run.disconnect();
  await assert.rejects(run.finished);
  const joined = await connect({ 'x-codex-turn-metadata': {
    thread_id: fx.thread, turn_id: randomUUID()
  } }, host.id);
  const stop = spawnSync(process.execPath, [hook], { cwd: fx.cwd, env: fx.env, windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: fx.thread,
      turn_id: host.meta['x-codex-turn-metadata'].turn_id }) });
  assert.equal(stop.status, 0);
  assert.equal((await joined.finished).result.status, 'cancelled');
  assert.equal((await host.finish(1)).at(-1).status, 'cancelled');
  await reaped(fx.records());
});

test('closing the native terminal itself tears down its bound workflow and descendants', windows, async t => {
  const fx = fixture(t);
  const pidFile = path.join(fx.env.TMP, 'workflow.pid');
  const host = await terminal(t, fx, { FAULT: 'busy', DESCENDANT: '1', WORKFLOW_PID_FILE: pidFile });
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  const workflow = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(workflow));
  host.child.kill();
  await assert.rejects(run.finished);
  await until(() => !alive(workflow));
  await reaped(fx.records());
  assert.equal(fx.records().length, 1);
});

test('native terminal reports a lost private recipient without claiming a usable ticket', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { CARD_TEST: '700' });
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  run.disconnect();
  await assert.rejects(run.finished);
  const [, view] = await host.finish(0);
  assert.equal(view.status, 'ready_for_acceptance');
  assert.equal(view.localResultLost, true);
  assert.equal(view.canContinue, undefined);
  assert.equal(fx.records().filter(row => row.kind === 'input').length, 1);
});

test('SDK and private AGY IPC share anonymous task-local comparisons through rework and acceptance', windows, async t => {
  const { cwd, task, begin, start, env, progress } = fixture(t);
  fs.writeFileSync(path.join(cwd, 'private-file.txt'), 'PRIVATE DATA');
  const input = { ...task, baseline: snapshot(cwd) };
  const run = begin(input, { RETRIEVAL_TEST: '1', REWORK: '1' });
  const { result } = await run.finished;
  assert.equal(result.status, 'ready_for_acceptance', JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify([progress(run), run.progress(), result]), /retrieval|targetId|private-file|PRIVATE DATA/);
  const accepted = await start({ ...input, resume: { ...result.pause, ...evidence } });
  assert.equal(accepted.status, 'accepted');
  const directory = path.join(env.TMP, fs.readdirSync(env.TMP).find(name => name.startsWith('gemini-retrieval-')));
  const cli = fileURLToPath(new URL('../scripts/retrieval-report.mjs', import.meta.url));
  const query = spawnSync(process.execPath, [cli, '--workflow-id', result.workflowId, '--json'], {
    env: { ...env, NODE_OPTIONS: '' }, encoding: 'utf8', windowsHide: true
  });
  assert.equal(query.status, 0, query.stderr);
  const data = JSON.parse(query.stdout);
  assert.equal(data.skipped, 0);
  assert.deepEqual([data.tasks.length, data.tasks[0].launches, data.tasks[0].status], [1, 2, 'accepted']);
  assert.deepEqual([data.comparable, data.overlap, data.overlapRate], [2, 2, 1]);
  assert.equal(data.total.first.repeated, 1);
  assert.equal(data.total.rework.repeated, 2);
  assert.equal(data.total.review.comparable, 2);
  assert.equal(data.tasks[0].stages[0].usage.input_tokens, 50);
  for (const file of fs.readdirSync(directory)) {
    assert.doesNotMatch(fs.readFileSync(path.join(directory, file), 'utf8'), /private-file|PRIVATE DATA|add greeting|gemini-id|hello.txt/);
  }
});

test('parallel launches share a stats folder without merging tasks, opt-out and write errors do not block delivery', windows, async t => {
  const a = fixture(t), b = fixture(t);
  const shared = { TMP: a.env.TMP, TEMP: a.env.TEMP, USERPROFILE: a.env.USERPROFILE, HOME: a.env.HOME };
  const left = a.begin(a.task), right = b.begin(b.task, shared);
  assert.equal(a.stats, b.stats);
  const pair = await Promise.all([left.finished, right.finished]);
  assert.ok(pair.every(({ result }) => result.status === 'ready_for_acceptance'));
  assert.deepEqual(report({ directory: a.stats }).tasks.map(x => x.workflowId).sort(),
    pair.map(({ result }) => result.workflowId).sort());
  const disabled = fixture(t), broken = fixture(t);
  const off = disabled.begin(disabled.task, {}, undefined, { retrieval: false });
  const denied = broken.begin(broken.task);
  fs.writeFileSync(broken.stats, 'not a directory');
  const outcomes = await Promise.all([off.finished, denied.finished]);
  assert.ok(outcomes.every(({ result }) => result.status === 'ready_for_acceptance' && result.pause));
  assert.equal(fs.existsSync(disabled.stats), false);
  assert.equal(fs.readFileSync(broken.stats, 'utf8'), 'not a directory');
});

test('both Windows transports pass the authorized downstream repo to AGY and retain it on rework', windows, async t => {
  for (const mode of ['delegate', 'collaborate']) {
    const a = fixture(t), b = fixture(t);
    const name = mode === 'delegate' ? 'other.txt' : 'hello.txt';
    const extra = workspace(b.cwd, [name]);
    const task = { ...a.task, mode, allowedPaths: [], additionalWorkspaces: [extra] };
    const result = await a.start(task, { REWORK: '1' });
    assert.equal(result.status, mode === 'delegate' ? 'completed' : 'ready_for_acceptance', result.reason);
    assert.deepEqual(result.changedFiles, [extra.cwd.replaceAll('\\', '/') + '/' + name]);
    assert.equal(fs.readFileSync(path.join(b.cwd, name), 'utf8'), mode === 'delegate' ? 'Hello' : 'Hello again');
    assert.deepEqual(snapshot(a.cwd), task.baseline);
    if (mode === 'collaborate') {
      const signed = await a.start({ ...task, resume: { ...result.pause, ...evidence } }, { NO_MODELS: '1' });
      assert.equal(signed.status, 'accepted');
    }
  }
});

test('live cards keep read-only and collaborative work separate, then update the original card at acceptance', windows, async t => {
  const a = fixture(t), b = fixture(t);
  const analyze = a.begin({ mode: 'delegate', action: 'analyze', goal: 'PRIVATE', cwd: a.cwd }, { CARD_TEST: '1' });
  const edit = b.begin(b.task, { CARD_TEST: '1700' });
  await until(() => edit.cardId && b.progress(edit)?.recent.some(row => row.text === '正在运行 Node.js 测试'));
  const snapshot = b.progress(edit);
  assert.equal(snapshot.status, 'running');
  assert.equal(snapshot.files, null);
  assert.equal(snapshot.steps.find(step => step.state === 'active').active, '运行 Node.js 测试');
  assert.deepEqual(snapshot.steps.slice(0, 3).map(step => step.state), ['done', 'done', 'active']);
  assert.equal(snapshot.recent.filter(row => row.label === '阅读').length, 1);
  assert.ok(snapshot.recent.some(row => row.label === '编辑' && row.text.includes('entry.ts')));
  assert.equal((await analyze.finished).result.status, 'completed');
  assert.notEqual(analyze.cardId, edit.cardId);
  const read = a.progress(analyze);
  assert.equal(read.calls, 3);
  assert.equal(read.status, 'completed');
  assert.ok(read.recent.some(row => row.label === '搜索'));
  assert.ok(read.recent.some(row => row.label === '阅读'));
  assert.equal(read.recent.some(row => row.label === '编辑'), false);
  const first = (await edit.finished).result;
  const paused = b.progress(edit);
  assert.equal(first.status, 'ready_for_acceptance');
  assert.equal(paused.status, first.status);
  assert.equal(paused.steps.at(-1).state, 'waiting');
  assert.ok(paused.steps.slice(0, -1).every(step => step.state === 'done'));
  assert.ok(paused.recent.some(row => row.text === '核对验收条件'));
  assert.equal(paused.calls, 5);
  assert.deepEqual(paused.checks, { total: 1, failed: 0 });
  assert.equal(paused.files, 1);
  assert.doesNotMatch(JSON.stringify([read, snapshot, paused]), /PRIVATE|private tool|gemini-id|hello\.txt|add greeting/);
  const accept = () => b.begin({ ...b.task, resume: { ...first.pause, ...evidence } }, { NO_MODELS: '1' });
  const accepted = accept();
  assert.equal((await accepted.finished).result.status, 'accepted');
  assert.equal(accepted.cardId, edit.cardId);
  assert.equal(b.progress(edit).status, 'accepted');
  assert.ok(b.progress(edit).steps.every(step => step.state === 'done'));
  assert.equal(b.progress(edit).calls, 5);
  assert.equal((await accept().finished).result.reason, 'stale_continuation');
  assert.equal(b.progress(edit).status, 'accepted');
});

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

test('a slow clean AGY exit still earns a ticket after both processes close', windows, async t => {
  const { task, begin, records, progress } = fixture(t);
  const run = begin(task, { FAULT: 'slow-exit', DESCENDANT: '1' });
  await until(() => records().some(row => row.kind === 'closing'));
  const { result } = await run.finished;
  assert.equal(result.status, 'ready_for_acceptance', result.reason);
  assert.equal(result.worker.exitCode, 0);
  assert.equal(result.worker.code, 0);
  assert.ok(result.pause);
  assert.ok(progress(run).recent.some(row => row.text === '等待 Gemini 退出'));
  assert.deepEqual(records().map(row => row.kind), ['input', 'review', 'closing']);
  await reaped(records());
});

test('a stalled AGY shutdown remains cancellable and cannot publish a ticket', windows, async t => {
  const { task, begin, records, progress, env } = fixture(t);
  const run = begin(task, { FAULT: 'stuck', DESCENDANT: '1' });
  await until(() => records().some(row => row.kind === 'closing'));
  await until(() => progress(run)?.phase === '等待 Gemini 退出');
  assert.equal(progress(run).status, 'running');
  run.cancel();
  const { result } = await run.finished;
  assert.equal(result.status, 'cancelled');
  assert.equal(progress(run).status, 'cancelled');
  assert.equal(result.pause, undefined);
  assert.equal(result.continuation, undefined);
  assert.deepEqual(result.changedFiles, ['hello.txt']);
  await reaped(records());
  assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
});

test('uncertain writes, malformed or duplicate results, capacity and failed shutdown cannot issue tickets or replay', windows, async t => {
  for (const fault of ['partial', 'broken', 'duplicate', 'capacity', 'changed', 'missing', 'stale', 'shutdown']) {
    const { task, start, records } = fixture(t);
    const followup = ['changed', 'missing', 'stale'].includes(fault);
    const result = await start(task, { FAULT: fault, REWORK: followup ? '1' : '0', DESCENDANT: '1' });
    assert.equal(result.status, fault === 'capacity' ? 'model_at_capacity' : 'failed', JSON.stringify({ fault, result }));
    if (fault === 'shutdown') {
      assert.equal(result.stage, 'shutdown');
      assert.match(result.reason, /shutdown failed \(7\)/);
    }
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
  assert.equal(left.progress(a).status, 'cancelled');
  assert.equal(right.progress(b).status, 'running');
  assert.equal(first.continuation, undefined);
  assert.deepEqual(first.changedFiles, ['hello.txt']);
  await reaped(left.records());
  const [other] = right.records();
  assert.ok([other.worker, other.agy, other.child].every(alive));
  b.cancel();
  const second = (await b.finished).result;
  assert.equal(second.status, 'cancelled');
  assert.equal(right.progress(b).status, 'cancelled');
  assert.equal(first.metrics.agyStarts, 1);
  assert.equal(first.metrics.stages.at(-1).stage, 'review');
  assert.equal(second.metrics.agyStarts, 1);
  assert.equal(second.metrics.stages.at(-1).stage, 'execute');
  await reaped(right.records());
});

async function disconnectDuring(t, fault, phase) {
  const { task, env, thread, records } = fixture(t);
  const child = spawn(process.execPath, [cli, '--desktop', '--codex-turn', thread, randomUUID()], {
    cwd: task.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    env: { ...env, FAULT: fault, DESCENDANT: '1' }
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const done = new Promise(resolve => child.once('exit', resolve));
  const drained = finished(child.stdout);
  child.stdin.end(JSON.stringify(task));
  await until(() => records().some(r => r.kind === phase));
  child.disconnect();
  assert.equal(await done, 1, stdout);
  await drained;
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.pause, undefined);
  assert.equal(result.continuation, undefined);
  await reaped(records());
}

test('desktop IPC disconnect during review cancels the entire bound process tree', windows,
  t => disconnectDuring(t, 'review-wait', 'review'));

test('desktop IPC disconnect releases a Worker waiting for AGY shutdown', windows,
  t => disconnectDuring(t, 'stuck', 'closing'));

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
