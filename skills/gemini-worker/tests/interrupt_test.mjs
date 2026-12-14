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
const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.ps1', import.meta.url));

test('cancellation identity includes both the Codex thread and turn', () => {
  const thread = randomUUID(), turn = randomUUID();
  assert.notEqual(interruptMarker(thread, turn), interruptMarker(randomUUID(), turn));
  assert.notEqual(interruptMarker(thread, turn), interruptMarker(thread, randomUUID()));
  assert.throws(() => interruptMarker(thread, '../other'), /UUID/);
});

test('Codex CLI rejects missing or mismatched binding before launch and still supports dry runs', windows, () => {
  const thread = randomUUID();
  const run = (args, dryRun = false) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, CODEX_THREAD_ID: thread, AGY_BIN: 'no-agy-in-this-test' },
    input: JSON.stringify({ prompt: 'test', dryRun }), encoding: 'utf8', windowsHide: true
  });
  assert.match(JSON.parse(run([]).stdout).error, /--codex-turn/);
  assert.match(JSON.parse(run(['--stream', '--codex-turn', randomUUID(), randomUUID()]).stdout).error, /Wrong Codex thread/);
  assert.equal(JSON.parse(run([], true).stdout).dryRun, true);
});

test('Windows turn cancellation covers both CLI modes and keeps other work alive', windows, async t => {
  const { root, exe, start: launch } = workerFixture(t, cli);
  const thread = randomUUID(), turn = randomUUID(), other = randomUUID(), both = randomUUID();
  const chat = path.dirname(path.dirname(interruptMarker(thread, turn)));
  assert.equal(fs.existsSync(chat), false);
  t.after(() => {
    for (const id of [turn, other, both]) fs.rmSync(interruptMarker(thread, id), { force: true });
    for (const dir of [path.join(chat, 'cancelled-turns'), chat]) if (fs.existsSync(dir)) fs.rmdirSync(dir);
  });

  function start(id, stream = false) {
    const args = [...(stream ? ['--stream'] : []), '--codex-turn', thread, id];
    return launch({ CODEX_THREAD_ID: thread, AGY_BIN: exe }, { args, stream });
  }

  function interrupt(id) {
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const run = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', hook],
      { input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: thread, turn_id: id }),
        windowsHide: true, encoding: 'utf8', timeout: 3000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), '');
  }

  const single = start(turn), stream = start(other, true);
  const a = await started(single), b = await started(stream);
  interrupt(turn);
  await cancelled(single, a);
  assert.ok(b.every(alive));
  const late = start(turn);
  await cancelled(late, []);
  assert.equal(fs.existsSync(late.file), false);
  interrupt(other);
  await cancelled(stream, b);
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
