import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = { skip: process.platform !== 'win32' };
const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shared interrupt 'quoted' "));
  t.after(() => {
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const node = path.join(tmp, "node 'copy'.exe");
  const script = path.join(tmp, "hook 'copy'.mjs");
  fs.copyFileSync(process.execPath, node);
  fs.copyFileSync(path.join(scripts, 'interrupt.mjs'), script);
  fs.copyFileSync(path.join(scripts, 'local_control.mjs'), path.join(tmp, 'local_control.mjs'));
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, TMP: tmp, TEMP: tmp, CODEX_HOME: tmp };
  for (const key of Object.keys(env)) if (/^(path|pathext)$/i.test(key)) delete env[key];
  const opts = { cwd: tmp, windowsHide: true, encoding: 'utf8', timeout: 3000 };
  const generated = spawnSync(node, [script, '--print-hooks'], { ...opts, env });
  assert.equal(generated.status, 0, generated.error?.message ?? generated.stderr);
  assert.equal(fs.existsSync(path.join(tmp, 'hooks.json')), false);
  assert.equal(fs.existsSync(path.join(tmp, '.cache')), false);
  const { hooks } = JSON.parse(generated.stdout);
  assert.deepEqual(Object.keys(hooks), ['Interrupt', 'SessionEnd']);
  const entry = hooks.Interrupt[0].hooks[0];
  assert.deepEqual(hooks.SessionEnd, hooks.Interrupt);
  assert.equal(entry.timeout, 3);
  assert.equal(entry.type, 'command');
  const example = JSON.parse(fs.readFileSync(new URL('../hooks.example.json', import.meta.url), 'utf8'));
  const normalize = command => command.replace(/& '[^\n]*'; if \(\$null/, '& paths; if ($null');
  for (const event of Object.keys(hooks)) {
    const sample = example.hooks[event][0].hooks[0];
    assert.equal(normalize(sample.command), normalize(entry.command));
    assert.equal(sample.timeout, 3);
  }
  function run(payload, ext = '.CPL') {
    return spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', entry.command], {
      ...opts, input: JSON.stringify(payload), env: { ...env, PATH: '', PATHEXT: ext }
    });
  }
  return { tmp, node, script, run };
}

test('shared Windows hooks find Node with restricted PATH, preserve turn boundaries and signal active Claude runs', windows, t => {
  const { tmp, run } = fixture(t);
  const thread = randomUUID(), turn = randomUUID(), active = randomUUID();
  const dir = path.join(fs.realpathSync.native(tmp), '.cache', 'claude-consult', 'chats',
    createHash('sha256').update(thread).digest('hex'));
  const marker = id => path.join(dir, 'cancelled-turns', id + '.json');
  const payload = { hook_event_name: 'Interrupt', session_id: thread, turn_id: turn };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'active-run.json'), JSON.stringify({ turnId: active }));
  const interrupt = run(payload);
  assert.equal(interrupt.status, 0, interrupt.error?.message ?? interrupt.stderr);
  assert.equal(interrupt.stdout, '');
  assert.equal(JSON.parse(fs.readFileSync(marker(turn))).turnId, turn);
  assert.equal(fs.existsSync(marker(active)), false);
  const end = run({ ...payload, hook_event_name: 'SessionEnd' }, '');
  assert.equal(end.status, 0, end.stderr);
  assert.equal(JSON.parse(fs.readFileSync(marker(active))).turnId, active);
  fs.writeFileSync(path.join(dir, 'active-run.json'), 'invalid');
  const warning = run({ ...payload, hook_event_name: 'SessionEnd' });
  assert.equal(warning.status, 0);
  assert.match(JSON.parse(warning.stdout).systemMessage, /unconfirmed/);
});

test('shared hook preserves PATHEXT entries and exit codes, including missing executables and scripts', windows, t => {
  const { script, node, run } = fixture(t);
  fs.writeFileSync(script, "console.log(process.env.PATHEXT); process.exitCode = 7;");
  // Windows PowerShell itself adds .CPL to PATHEXT before running -Command.
  for (const ext of ['.CPL', '.exe;.CMD;.CPL', '']) {
    const result = run({}, ext);
    assert.equal(result.status, 7, result.stderr);
    const actual = result.stdout.trim().split(';');
    assert.equal(actual.filter(item => item.toUpperCase() === '.EXE').length, 1);
    if (ext) assert.deepEqual(actual.slice(0, ext.split(';').length), ext.split(';'));
  }
  fs.unlinkSync(script);
  assert.equal(run({}).status, 1);
  fs.unlinkSync(node);
  assert.equal(run({}).status, 1);
});
