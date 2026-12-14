import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { interruptMarker } from '../scripts/codex-turn.mjs';

const cli = fileURLToPath(new URL('../scripts/run-gemini.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.ps1', import.meta.url));
const windows = { skip: process.platform !== 'win32', timeout: 30000 };

test('cancellation identity includes both the Codex thread and turn', () => {
  const thread = randomUUID(), turn = randomUUID();
  assert.notEqual(interruptMarker(thread, turn), interruptMarker(randomUUID(), turn));
  assert.notEqual(interruptMarker(thread, turn), interruptMarker(thread, randomUUID()));
  assert.throws(() => interruptMarker(thread, '../other'), /UUID/);
});

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code !== 'ESRCH') throw e; return false; }
}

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

async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await wait(40);
  }
  assert.fail('Timed out waiting for worker state.');
}

test('Windows turn cancellation covers both CLI modes and keeps other work alive', windows, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-turn-'));
  const thread = randomUUID(), turn = randomUUID(), other = randomUUID(), both = randomUUID();
  const chat = path.dirname(path.dirname(interruptMarker(thread, turn)));
  assert.equal(fs.existsSync(chat), false);
  const children = [];
  t.after(async () => {
    for (const w of children) if (w.child.exitCode === null && !w.child.signalCode) w.child.kill();
    await Promise.all(children.map(w => w.closed));
    for (const id of [turn, other, both]) fs.rmSync(interruptMarker(thread, id), { force: true });
    for (const dir of [path.join(chat, 'cancelled-turns'), chat]) if (fs.existsSync(dir)) fs.rmdirSync(dir);
    if (path.dirname(root) === path.resolve(os.tmpdir())) fs.rmSync(root, { recursive: true, force: true });
  });

  // A real Windows executable exercises the CLI's normal spawn path, including
  // the job inherited by a grandchild. No AGY install, login or network needed.
  const source = path.join(root, 'fixture.cs');
  const exe = path.join(root, 'fixture.exe');
  fs.writeFileSync(source, [
    'using System; using System.IO; using System.Diagnostics; using System.Threading;',
    'class Fixture { static void Main(string[] args) {',
    '  if (args.Length == 1 && args[0] == "child") { Thread.Sleep(20000); return; }',
    '  Console.ReadLine();',
    '  var p = Process.Start(new ProcessStartInfo(typeof(Fixture).Assembly.Location, "child")',
    '    { UseShellExecute = false, CreateNoWindow = true });',
    '  File.WriteAllText(Environment.GetEnvironmentVariable("PID_FILE"), Process.GetCurrentProcess().Id + " " + p.Id);',
    '  Thread.Sleep(20000);',
    '} }'
  ].join('\n'));
  const framework = process.arch === 'ia32' ? 'Framework' : 'Framework64';
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/out:' + exe, source], { cwd: root, windowsHide: true, env: { ...process.env, TMP: root, TEMP: root } });

  function start(id, stream = false) {
    const file = path.join(root, randomUUID());
    const child = spawn(process.execPath, [cli, ...(stream ? ['--stream'] : []), '--codex-turn', thread, id],
      { cwd: root, windowsHide: true, env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root,
        CODEX_HOME: root, CODEX_THREAD_ID: thread, AGY_BIN: exe, PID_FILE: file } });
    const w = { child, file, closed: once(child, 'close'), output: '', errors: '' };
    children.push(w);
    child.stdout.on('data', chunk => { w.output += chunk; });
    child.stderr.on('data', chunk => { w.errors += chunk; });
    child.stdin.write(JSON.stringify({ mode: 'analyze', prompt: 'test' }) + '\n');
    if (!stream) child.stdin.end();
    return w;
  }

  function interrupt(id) {
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const run = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', hook],
      { input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: thread, turn_id: id }),
        windowsHide: true, encoding: 'utf8', timeout: 3000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), '');
  }

  async function started(w) {
    await until(() => (fs.existsSync(w.file) && fs.statSync(w.file).size > 0) || w.child.exitCode !== null);
    assert.ok(fs.existsSync(w.file), w.errors + w.output);
    const ids = fs.readFileSync(w.file, 'utf8').split(' ').map(Number);
    assert.equal(ids.length, 2);
    assert.ok(ids.every(alive));
    return ids;
  }

  async function cancelled(w, ids) {
    await until(() => w.child.exitCode !== null);
    assert.equal((await w.closed)[0], 1);
    assert.equal(JSON.parse(w.output).abortedReason, 'user_interrupt');
    await until(() => ids.every(pid => !alive(pid)));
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
