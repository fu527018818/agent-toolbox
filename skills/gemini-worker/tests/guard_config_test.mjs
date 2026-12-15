import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guardStatus } from '../../codex-gemini-workflow/scripts/desktop.mjs';
import { buildGuardConfig, guardCommand, quotePowerShell } from '../scripts/guard-config.mjs';
import { turnGuard } from '../scripts/guard.mjs';

const exampleFile = fileURLToPath(new URL('../guard.example.json', import.meta.url));
const configCli = fileURLToPath(new URL('../scripts/guard-config.mjs', import.meta.url));
const hookCli = fileURLToPath(new URL('../scripts/codex-guard-hook.mjs', import.meta.url));
const windows = { skip: process.platform !== 'win32' };
const powershellExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function isolated(overrides, call) {
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return call();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guard config 'test' "));
  t.after(() => {
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const env = { USERPROFILE: tmp, HOME: tmp, CODEX_HOME: tmp, TMP: tmp, TEMP: tmp, TMPDIR: tmp, CODEX_GEMINI_CHILD: undefined };
  const hostileEnv = { ...process.env, ...env, PATH: '', PATHEXT: '.CPL' };
  delete hostileEnv.CODEX_GEMINI_CHILD;
  const runPs = (command, input = '', extra = {}) => spawnSync(powershellExe, ['-NoProfile', '-Command', command], {
    cwd: tmp, input, encoding: 'utf8', windowsHide: true, env: { ...hostileEnv, ...extra }
  });
  return { tmp, env, runPs };
}

function commandOf(config, event) {
  return config.hooks[event][0].hooks[0].command;
}

function timeoutOf(config, event) {
  return config.hooks[event][0].hooks[0].timeout;
}

function turnMeta(threadId, turnId) {
  return { 'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId } };
}

test('guard.example.json and guard-config.mjs preserve structure and timeouts', () => {
  const example = JSON.parse(fs.readFileSync(exampleFile, 'utf8'));
  assert.deepEqual(Object.keys(example.hooks), ['UserPromptSubmit', 'Interrupt', 'Stop']);
  assert.equal(timeoutOf(example, 'UserPromptSubmit'), 5);
  assert.equal(timeoutOf(example, 'Interrupt'), 3);
  assert.equal(timeoutOf(example, 'Stop'), 5);

  const run = spawnSync(process.execPath, [configCli], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  const generated = JSON.parse(run.stdout);
  assert.deepEqual(Object.keys(generated), ['hooks']);
  assert.deepEqual(Object.keys(generated.hooks), ['UserPromptSubmit', 'Interrupt', 'Stop']);
  assert.equal(timeoutOf(generated, 'UserPromptSubmit'), 5);
  assert.equal(timeoutOf(generated, 'Interrupt'), 3);
  assert.equal(timeoutOf(generated, 'Stop'), 5);

  const expectedCmd = guardCommand({
    nodePath: process.execPath,
    scriptPath: fs.realpathSync(hookCli)
  });
  for (const event of ['UserPromptSubmit', 'Interrupt', 'Stop']) {
    assert.equal(generated.hooks[event][0].hooks[0].type, 'command');
    assert.equal(commandOf(generated, event), expectedCmd);
  }
  assert.equal(quotePowerShell("C:\\a 'b'\\node.exe"), "'C:\\a ''b''\\node.exe'");
  assert.throws(() => quotePowerShell(''), /single-line path/);
  assert.throws(() => quotePowerShell('a\nb'), /single-line path/);
});

test('generated PowerShell hooks register, clean up no-write Stop, mark Interrupt, and keep guardStatus read-only', windows, t => {
  const { tmp, env, runPs } = fixture(t);
  const run = spawnSync(process.execPath, [configCli], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  const config = JSON.parse(run.stdout);

  const threadId = randomUUID();
  const turnId = randomUUID();
  const otherTurnId = randomUUID();
  const otherThreadId = randomUUID();
  const guardRoot = path.join(tmp, 'agent-toolbox-gemini');
  const meta = turnMeta(threadId, turnId);

  assert.deepEqual(isolated(env, () => guardStatus(meta)), { guardActive: false });
  assert.equal(fs.existsSync(guardRoot), false);

  assert.throws(() => isolated(env, () => guardStatus({})), /Current desktop turn metadata required/);
  assert.throws(() => isolated(env, () => guardStatus({ 'x-codex-turn-metadata': { thread_id: threadId } })),
    /Current desktop turn metadata required/);
  assert.throws(() => isolated({ ...env, CODEX_GEMINI_CHILD: '1' }, () => guardStatus(meta)),
    /Nested workflow is forbidden/);
  assert.equal(fs.existsSync(guardRoot), false);

  const promptRun = runPs(commandOf(config, 'UserPromptSubmit'), JSON.stringify({
    hook_event_name: 'UserPromptSubmit', session_id: threadId, turn_id: turnId, prompt: '检查本回合登记'
  }));
  assert.equal(promptRun.status, 0, promptRun.stderr);
  assert.deepEqual(JSON.parse(promptRun.stdout), {});
  assert.deepEqual(isolated(env, () => guardStatus(meta)), { guardActive: true });
  assert.deepEqual(isolated(env, () => guardStatus(turnMeta(threadId, otherTurnId))), { guardActive: false });
  assert.deepEqual(isolated(env, () => guardStatus(turnMeta(otherThreadId, turnId))), { guardActive: false });

  const stopRun = runPs(commandOf(config, 'Stop'), JSON.stringify({
    hook_event_name: 'Stop', session_id: threadId, turn_id: turnId
  }));
  assert.equal(stopRun.status, 0, stopRun.stderr);
  assert.deepEqual(JSON.parse(stopRun.stdout), {});
  assert.deepEqual(isolated(env, () => guardStatus(meta)), { guardActive: false });

  const interruptTurnId = randomUUID();
  const interruptMeta = turnMeta(threadId, interruptTurnId);
  const promptForInterrupt = runPs(commandOf(config, 'UserPromptSubmit'), JSON.stringify({
    hook_event_name: 'UserPromptSubmit', session_id: threadId, turn_id: interruptTurnId
  }), { PATHEXT: '' });
  assert.equal(promptForInterrupt.status, 0, promptForInterrupt.stderr);
  assert.deepEqual(JSON.parse(promptForInterrupt.stdout), {});
  assert.deepEqual(isolated(env, () => guardStatus(interruptMeta)), { guardActive: true });

  const interruptRun = runPs(commandOf(config, 'Interrupt'), JSON.stringify({
    hook_event_name: 'Interrupt', session_id: threadId, turn_id: interruptTurnId
  }));
  assert.equal(interruptRun.status, 0, interruptRun.stderr);
  assert.deepEqual(JSON.parse(interruptRun.stdout), {});
  assert.equal(isolated(env, () => turnGuard(threadId, interruptTurnId).cancelled()), true);

  const stopAfterInterrupt = runPs(commandOf(config, 'Stop'), JSON.stringify({
    hook_event_name: 'Stop', session_id: threadId, turn_id: interruptTurnId
  }));
  assert.equal(stopAfterInterrupt.status, 0, stopAfterInterrupt.stderr);
  assert.deepEqual(JSON.parse(stopAfterInterrupt.stdout), {});
});

test('paths with spaces and single quotes succeed and failures return non-zero exit codes', windows, t => {
  const { tmp, env, runPs } = fixture(t);
  const quotedDir = path.join(tmp, "dir with 'space' and quote");
  fs.mkdirSync(quotedDir);
  const quotedNode = path.join(quotedDir, "node 'copy'.exe");
  fs.copyFileSync(process.execPath, quotedNode);
  const quotedHook = path.join(quotedDir, "guard 'hook'.mjs");
  fs.writeFileSync(quotedHook, `import ${JSON.stringify(pathToFileURL(hookCli).href)};\n`);

  const cliWithQuotedNode = spawnSync(quotedNode, [configCli], { encoding: 'utf8', windowsHide: true });
  assert.equal(cliWithQuotedNode.status, 0, cliWithQuotedNode.stderr);
  const cliConfig = JSON.parse(cliWithQuotedNode.stdout);
  assert.ok(commandOf(cliConfig, 'UserPromptSubmit').includes(quotePowerShell(quotedNode)));

  const config = buildGuardConfig({ nodePath: quotedNode, scriptPath: quotedHook });
  const threadId = randomUUID();
  const turnId = randomUUID();
  const meta = turnMeta(threadId, turnId);

  const promptRun = runPs(commandOf(config, 'UserPromptSubmit'), JSON.stringify({
    hook_event_name: 'UserPromptSubmit', session_id: threadId, turn_id: turnId
  }));
  assert.equal(promptRun.status, 0, promptRun.stderr);
  assert.deepEqual(JSON.parse(promptRun.stdout), {});
  assert.deepEqual(isolated(env, () => guardStatus(meta)), { guardActive: true });

  const interruptRun = runPs(commandOf(config, 'Interrupt'), JSON.stringify({
    hook_event_name: 'Interrupt', session_id: threadId, turn_id: turnId
  }));
  assert.equal(interruptRun.status, 0, interruptRun.stderr);
  assert.deepEqual(JSON.parse(interruptRun.stdout), {});
  assert.equal(isolated(env, () => turnGuard(threadId, turnId).cancelled()), true);

  const badJson = runPs(commandOf(config, 'UserPromptSubmit'), '{not-json');
  assert.notEqual(badJson.status, 0);

  const exitSevenScript = path.join(quotedDir, "exit '7'.mjs");
  fs.writeFileSync(exitSevenScript, "console.error('boom'); process.exit(7);\n");
  const exitSeven = runPs(guardCommand({ nodePath: quotedNode, scriptPath: exitSevenScript }));
  assert.equal(exitSeven.status, 7);

  const missingNode = runPs(guardCommand({
    nodePath: path.join(quotedDir, "missing 'node'.exe"),
    scriptPath: quotedHook
  }));
  assert.notEqual(missingNode.status, 0);

  const missingScript = runPs(guardCommand({
    nodePath: quotedNode,
    scriptPath: path.join(quotedDir, "missing 'hook'.mjs")
  }));
  assert.notEqual(missingScript.status, 0);
});

test('guardStatus reads turn registration in-process when PATH is empty and PATHEXT is restricted', t => {
  const { tmp, env } = fixture(t);
  const threadId = randomUUID();
  const turnId = randomUUID();
  const otherTurnId = randomUUID();
  const guardRoot = path.join(tmp, 'agent-toolbox-gemini');
  const meta = turnMeta(threadId, turnId);
  const originalPath = process.env.PATH;
  const originalPathExt = process.env.PATHEXT;
  const originalChild = process.env.CODEX_GEMINI_CHILD;

  isolated({ ...env, PATH: '', PATHEXT: '.CPL' }, () => {
    assert.equal(process.env.PATH, '');
    assert.equal(process.env.PATHEXT, '.CPL');
    assert.deepEqual(guardStatus(meta), { guardActive: false });
    assert.equal(fs.existsSync(guardRoot), false);

    assert.throws(() => guardStatus({}), /Current desktop turn metadata required/);
    assert.throws(() => guardStatus({ 'x-codex-turn-metadata': { thread_id: threadId } }),
      /Current desktop turn metadata required/);
    assert.throws(() => isolated({ CODEX_GEMINI_CHILD: '1' }, () => guardStatus(meta)),
      /Nested workflow is forbidden/);
    assert.equal(fs.existsSync(guardRoot), false);

    assert.deepEqual(turnGuard(threadId, turnId).hook('UserPromptSubmit'), {});
    assert.deepEqual(guardStatus(meta), { guardActive: true });
    assert.deepEqual(guardStatus(turnMeta(threadId, otherTurnId)), { guardActive: false });

    assert.deepEqual(turnGuard(threadId, turnId).hook('Stop'), {});
    assert.deepEqual(guardStatus(meta), { guardActive: false });
  });

  assert.equal(process.env.PATH, originalPath);
  assert.equal(process.env.PATHEXT, originalPathExt);
  assert.equal(process.env.CODEX_GEMINI_CHILD, originalChild);
});
