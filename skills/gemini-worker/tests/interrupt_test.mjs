import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { alive, cancelled, started, until, windows, workerFixture } from '../../../tests/windows-worker-fixture.mjs';
import { fileURLToPath } from 'node:url';
import { interruptMarker } from '../scripts/codex-turn.mjs';

const cli = fileURLToPath(new URL('../scripts/run-gemini.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.mjs', import.meta.url));

function notifyHook(event, thread, turn) {
  const run = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: event, session_id: thread, turn_id: turn }),
    windowsHide: true, encoding: 'utf8', timeout: 3000
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), '');
}

test('the shared Node hook skips unknown chats and uses only the active run on SessionEnd', t => {
  const thread = randomUUID(), active = randomUUID(), other = randomUUID();
  const marker = interruptMarker(thread, active);
  const chat = path.dirname(path.dirname(marker));
  const record = path.join(chat, 'active-run.json');
  assert.equal(fs.existsSync(chat), false);
  notifyHook('Interrupt', thread, other);
  assert.equal(fs.existsSync(chat), false);
  fs.mkdirSync(chat, { recursive: true });
  t.after(() => {
    for (const file of [record, marker, interruptMarker(thread, other)]) fs.rmSync(file, { force: true });
    if (fs.existsSync(path.dirname(marker))) fs.rmdirSync(path.dirname(marker));
    fs.rmdirSync(chat);
  });
  notifyHook('SessionEnd', thread, other);
  fs.writeFileSync(record, JSON.stringify({ turnId: active }));
  notifyHook('SessionEnd', thread, other);
  assert.equal(fs.existsSync(interruptMarker(thread, other)), false);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).turnId, active);
});

test('cancellation identity includes both the Codex thread and turn', () => {
  const thread = randomUUID(), turn = randomUUID();
  assert.notEqual(interruptMarker(thread, turn), interruptMarker(randomUUID(), turn));
  assert.notEqual(interruptMarker(thread, turn), interruptMarker(thread, randomUUID()));
  assert.throws(() => interruptMarker(thread, '../other'), /UUID/);
});

test('only the bound workflow can start the internal worker, never a standalone or stream request', windows, () => {
  const thread = randomUUID();
  const run = (args, child, mode = 'execute') => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, CODEX_THREAD_ID: thread, CODEX_GEMINI_CHILD: child, AGY_BIN: 'no-agy-in-this-test' },
    input: JSON.stringify({ prompt: 'test', mode, keepSkills: true, rawPrompt: false, readOnly: false }),
    encoding: 'utf8', windowsHide: true
  });
  const args = ['--codex-turn', thread, randomUUID()];
  for (const direct of [run([]), run(args), run(['--stream', ...args], 'worker'), run(args, 'agy')]) {
    assert.equal(direct.status, 1);
    assert.match(JSON.parse(direct.stdout).error, /@gemini/);
  }
  assert.match(JSON.parse(run(args, 'worker', 'analyze').stdout).error, /writable workflow/);
  assert.match(JSON.parse(run(['--codex-turn', randomUUID(), randomUUID()], 'worker').stdout).error, /Wrong Codex thread/);
});

test('Windows turn cancellation covers execution and repair and keeps other work alive', windows, async t => {
  const { root, exe, start: launch } = workerFixture(t, cli);
  const thread = randomUUID(), turn = randomUUID(), other = randomUUID(), both = randomUUID();
  const chat = path.dirname(path.dirname(interruptMarker(thread, turn)));
  assert.equal(fs.existsSync(chat), false);
  t.after(() => {
    for (const id of [turn, other, both]) fs.rmSync(interruptMarker(thread, id), { force: true });
    for (const dir of [path.join(chat, 'cancelled-turns'), chat]) if (fs.existsSync(dir)) fs.rmdirSync(dir);
  });

  function start(id, repair = false) {
    const args = ['--codex-turn', thread, id];
    const request = { mode: repair ? 'resume' : 'execute', sessionId: repair ? 'fixture' : undefined,
      keepSkills: true, rawPrompt: false, readOnly: false };
    return launch({ CODEX_THREAD_ID: thread, CODEX_GEMINI_CHILD: 'worker', AGY_BIN: exe }, { args, request });
  }

  function interrupt(id) {
    notifyHook('Interrupt', thread, id);
  }

  const single = start(turn), repair = start(other, true);
  const a = await started(single), b = await started(repair);
  interrupt(turn);
  await cancelled(single, a);
  assert.ok(b.every(alive));
  const late = start(turn);
  await cancelled(late, []);
  assert.equal(fs.existsSync(late.file), false);
  interrupt(other);
  await cancelled(repair, b);
  const first = start(both), second = start(both, true);
  const firstIds = await started(first), secondIds = await started(second);
  interrupt(both);
  await Promise.all([cancelled(first, firstIds), cancelled(second, secondIds)]);
  assert.equal(fs.readdirSync(root, { recursive: true }).some(f => f.endsWith('.lock')), false);

  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (sqlite) {
    const db = new sqlite.DatabaseSync(path.join(root, 'thread_history_1.sqlite'));
    try {
      db.exec('CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT)');
      const insert = db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?)');
      const fallback = randomUUID();
      insert.run(randomUUID(), fallback, 'interrupted');
      insert.run(thread, randomUUID(), 'interrupted');
      const run = start(fallback);
      const ids = await started(run);
      insert.run(thread, fallback, 'interrupted');
      await cancelled(run, ids);
      assert.equal(fs.existsSync(interruptMarker(thread, fallback)), false);
    } finally { db.close(); }
  }

  const next = randomUUID();
  const left = start(next), right = start(next, true);
  const x = await started(left), y = await started(right);
  left.child.kill();
  await left.closed;
  await until(() => x.every(pid => !alive(pid)));
  assert.ok(y.every(alive));
  right.child.kill();
  await right.closed;
  await until(() => y.every(pid => !alive(pid)));
});
