import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { snapshot, launch } from '../scripts/desktop.mjs';

const windows = { skip: process.platform !== 'win32' };
const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.mjs', import.meta.url));
const internal = fileURLToPath(new URL('../../gemini-worker/scripts/run-gemini.mjs', import.meta.url));
const evidence = { action: 'accept', diff: 'read new hello.txt', checks: 'node test.mjs exited 0' };
const feedback = [{ location: 'hello.txt', problem: 'missing again', expected: 'Hello again', verify: 'read the text' }];

function providers(tmp) {
  const provider = path.join(tmp, 'fake-agy.mjs');
  fs.writeFileSync(provider, [
    "import fs from 'node:fs';",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "if (input.event !== 'user' || process.env.NO_MODELS) process.exit(3);",
    "const second = process.argv.includes('--conversation');",
    "if (second && !process.argv.includes('gemini-id')) process.exit(4);",
    "if (process.env.CODEX_GEMINI_CHILD !== 'agy') process.exit(5);",
    "const delegated = process.env.DELEGATE;",
    "const writable = process.argv.includes('accept-edits');",
    "const prompt = input.message.content;",
    "if (delegated && (!prompt.includes('You own technical decisions') || prompt.includes('to the lead'))) process.exit(6);",
    "if (delegated === 'review' && !second && !prompt.includes('git show HEAD')) process.exit(7);",
    "if (delegated && (delegated === 'execute') !== writable) process.exit(8);",
    "if (writable) fs.writeFileSync(delegated ? 'other.txt' : 'hello.txt', second ? 'Hello again' : 'Hello');",
    "console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, tool_info: { name: 'private tool' } } }));",
    "const structured_output = delegated ? { status: 'completed', message: second ? 'continued' : 'done', questions: [], checks: [] } : { files: ['hello.txt'], selfReview: 'read the greeting',",
    "  checks: [{ command: 'node test.mjs', exitCode: 0 }], blockers: [] };",
    "console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'gemini-id',",
    "  denied_actions: process.env.DENIED ? ['test'] : [], structured_output } }));"
  ].join('\n'));
  const preload = path.join(tmp, 'mock.mjs');
  const sdk = new URL(import.meta.resolve('@openai/codex-sdk'));
  fs.writeFileSync(preload, [
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import { Codex } from " + JSON.stringify(sdk.href) + ";",
    "const spawn = cp.spawn;",
    "cp.spawn = (bin, args, opts) => bin === 'fixture-agy' ?",
    "  spawn(process.execPath, [" + JSON.stringify(provider) + ", ...args], { ...opts, env: { ...opts.env, NODE_OPTIONS: '' } }) : spawn(bin, args, opts);",
    "syncBuiltinESMExports();",
    "if (process.env.DELEGATE || process.env.NO_MODELS) Codex.prototype.startThread = () => { throw new Error('Unexpected SDK thread'); };",
    "else Codex.prototype.startThread = () => ({ run: async (prompt, {outputSchema}) => {",
    "  const result = outputSchema.properties.steps ? { status: 'ready', steps: ['add text'], paths: ['hello.txt'], blockers: [] } :",
    "  { status: 'pass', inspectedFiles: ['hello.txt'], findings: [], blockers: [], evidence: [{ criterion: 'greeting', evidence: 'read hello.txt' }] };",
    "  if (process.env.NO_REVIEW && !outputSchema.properties.steps) throw new Error('review unavailable');",
    "  return { finalResponse: JSON.stringify(result) };",
    "} });"
  ].join('\n'));
  return { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, AGY_BIN: 'fixture-agy' };
}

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
  const env = { ...providers(tmp), USERPROFILE: tmp, HOME: tmp, CODEX_HOME: tmp,
    CODEX_THREAD_ID: thread, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  async function start(task, extra = {}, turn = randomUUID()) {
    const overrides = { ...env, DELEGATE: task.mode === 'delegate' ? task.resume?.taskAction ?? task.action : '', ...extra };
    const meta = { 'x-codex-turn-metadata': { thread_id: overrides.CODEX_THREAD_ID, turn_id: turn } };
    const previous = { ...process.env };
    let run;
    try {
      Object.assign(process.env, overrides);
      run = launch(meta, task);
    } finally {
      for (const key of Object.keys(overrides)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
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
    return result;
  }
  const task = { mode: 'collaborate', action: 'execute', authorized: true, cwd, goal: 'add greeting',
    decisions: [], allowedPaths: ['hello.txt'], excludedPaths: [], acceptance: ['greeting'],
    checks: ['node test.mjs'], baseline: snapshot(cwd) };
  return { cwd, thread, start, task, env: { ...process.env, ...env } };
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
