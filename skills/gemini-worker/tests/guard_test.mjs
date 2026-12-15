import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { snapshot } from '../../codex-gemini-workflow/scripts/workspace.mjs';

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
const workflow = fileURLToPath(new URL('../../codex-gemini-workflow/scripts/workflow.mjs', import.meta.url));

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard test '));
  t.after(() => {
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const threadId = randomUUID(), turnId = randomUUID();
  const env = { ...process.env, USERPROFILE: tmp, HOME: tmp, CODEX_HOME: tmp,
    CODEX_THREAD_ID: threadId, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  function invoke(file, input, extra = {}, args = []) {
    const result = spawnSync(process.execPath, [file, ...args], {
      cwd: tmp, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, env: { ...env, ...extra }
    });
    assert.ok(result.stdout, result.error?.message || result.stderr);
    return JSON.parse(result.stdout);
  }
  const hook = (event, fields = {}, extra) => invoke(path.join(scripts, 'codex-guard-hook.mjs'),
    { hook_event_name: event, session_id: threadId, turn_id: turnId, ...fields }, extra);
  const accept = fields => invoke(path.join(scripts, 'accept.mjs'), { threadId, turnId, ...fields });
  return { tmp, threadId, turnId, hook, invoke, accept };
}

test('disabled, non-writing and child turns do not require acceptance', t => {
  const { hook, accept } = fixture(t);
  assert.deepEqual(hook('Stop'), {});
  hook('UserPromptSubmit', {}, { CODEX_GEMINI_CHILD: '1' });
  assert.match(accept({ reason: 'not authorized' }).error, /No stopped write/);
  hook('UserPromptSubmit', { prompt: 'How can I use Gemini?' });
  assert.deepEqual(hook('Stop'), {});
  assert.deepEqual(hook('PreToolUse'), {});
});

test('desktop acceptance is tied to the latest actual write and fresh review, with one Stop correction',
  { skip: process.platform !== 'win32' }, t => {
    const { tmp, threadId, turnId, hook, invoke, accept } = fixture(t);
    const cwd = path.join(tmp, 'git');
    fs.mkdirSync(cwd);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd, windowsHide: true }).status, 0);
    const task = { authorized: true, cwd, goal: 'add greeting', decisions: [], allowedPaths: ['hello.txt'],
      excludedPaths: [], acceptance: ['greeting'], checks: ['node test.mjs'], baseline: snapshot(cwd) };
    const args = ['--codex-turn', threadId, turnId];
    const provider = path.join(tmp, 'fake-agy.mjs');
    fs.writeFileSync(provider, [
      "import fs from 'node:fs';",
      "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
      "if (input.event !== 'user') process.exit(3);",
      "const second = process.argv.includes('--conversation');",
      "if (second && !process.argv.includes('gemini-id')) process.exit(4);",
      "fs.writeFileSync('hello.txt', second ? 'Hello again' : 'Hello');",
      "const structured_output = { files: ['hello.txt'], selfReview: 'read the greeting',",
      "  checks: [{ command: 'node test.mjs', exitCode: 0 }], blockers: [] };",
      "console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'gemini-id',",
      "  denied_actions: process.env.DENIED ? ['test'] : [], structured_output } }));"
    ].join('\n'));
    const preload = path.join(tmp, 'mock.mjs');
    const sdk = new URL('../../codex-gemini-workflow/node_modules/@openai/codex-sdk/dist/index.js', import.meta.url);
    fs.writeFileSync(preload, [
      "import cp from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "import { Codex } from " + JSON.stringify(sdk.href) + ";",
      "const spawn = cp.spawn;",
      "cp.spawn = (bin, args, opts) => bin === 'fixture-agy' ?",
      "  spawn(process.execPath, [" + JSON.stringify(provider) + ", ...args], { ...opts, env: { ...opts.env, NODE_OPTIONS: '' } }) : spawn(bin, args, opts);",
      "syncBuiltinESMExports();",
      "Codex.prototype.startThread = () => ({ run: async (prompt, {outputSchema}) => {",
      "  const result = outputSchema.properties.steps ? { status: 'ready', steps: ['add text'], paths: ['hello.txt'], blockers: [] } :",
      "  { status: 'pass', inspectedFiles: ['hello.txt'], findings: [], blockers: [], evidence: [{ criterion: 'greeting', evidence: 'read hello.txt' }] };",
      "  if (process.env.NO_REVIEW && !outputSchema.properties.steps) throw new Error('review unavailable');",
      "  return { finalResponse: JSON.stringify(result) };",
      "} });"
    ].join('\n'));
    const mock = { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, AGY_BIN: 'fixture-agy' };
    const run = (request, extra = {}) => invoke(workflow, request, { ...mock, ...extra }, args);
    const evidence = { sessionId: 'gemini-id', diff: 'read new hello.txt', checks: 'node test.mjs exited 0' };
    const feedback = [{ location: 'hello.txt', problem: 'missing again', expected: 'Hello again', verify: 'read the text' }];

    const disabled = run(task);
    assert.equal(disabled.status, 'ready_for_acceptance', JSON.stringify(disabled));
    assert.equal(disabled.guardActive, false);
    const close = result => ({ ...task, resume: { ...result.pause, action: 'accept',
      diff: evidence.diff, checks: evidence.checks } });
    assert.equal(run(close(disabled)).status, 'accepted');
    assert.deepEqual(hook('Stop'), {});
    fs.unlinkSync(path.join(cwd, 'hello.txt'));
    hook('UserPromptSubmit');
    const guarded = run(task);
    assert.deepEqual(accept(evidence), { accepted: true });
    assert.equal(run(close(guarded)).status, 'accepted');
    fs.unlinkSync(path.join(cwd, 'hello.txt'));
    const first = run(task);
    assert.equal(first.status, 'ready_for_acceptance', JSON.stringify(first));
    assert.equal(first.guardActive, true);
    assert.equal(hook('Stop').decision, 'block');
    assert.deepEqual(hook('Stop', { stop_hook_active: true }), {});
    assert.equal(run(close(first)).reason, 'desktop_acceptance_required');
    assert.ok(accept({ ...evidence, sessionId: 'another' }).error);
    assert.ok(accept({ ...evidence, checks: 'ok' }).error);
    assert.deepEqual(accept(evidence), { accepted: true });
    assert.equal(run({ ...task, resume: { ...close(first).resume, diff: 'a different diff' } }).reason,
      'desktop_acceptance_required');
    assert.deepEqual(hook('Stop'), {});

    const second = run({ ...task, resume: { ...first.continuation, feedback } });
    assert.equal(second.status, 'ready_for_acceptance', JSON.stringify(second));
    assert.equal(second.workflowId, first.workflowId);
    assert.equal(second.roundsUsed, 2);
    assert.equal(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8'), 'Hello again');
    assert.equal(hook('Stop').decision, 'block');
    assert.deepEqual(accept({ ...evidence, diff: 'read Hello again in hello.txt' }), { accepted: true });
    const failed = run({ ...task, resume: { ...second.continuation, feedback } }, { NO_REVIEW: '1' });
    assert.equal(failed.status, 'failed');
    const replay = run({ ...task, resume: { ...second.continuation, feedback } });
    assert.equal(replay.reason, 'stale_continuation');
    assert.equal(replay.roundsUsed, 2);
    assert.match(accept(evidence).error, /review/);
    assert.deepEqual(accept({ reason: 'review was unavailable' }), { blocked: true });
    assert.deepEqual(hook('Stop'), {});
    const standalone = invoke(path.join(scripts, 'run-gemini.mjs'), { cwd, mode: 'execute', prompt: 'test' },
      { ...mock, DENIED: '1' }, args);
    assert.equal(standalone.outcome, 'failed');
    assert.match(standalone.error, /@gemini/);
    assert.deepEqual(hook('Stop'), {});
    const denied = run({ ...task, baseline: snapshot(cwd), allowedPaths: ['new.txt'] }, { DENIED: '1' });
    assert.equal(denied.reason, 'scope_conflict');
    fs.unlinkSync(path.join(cwd, 'hello.txt'));
    const rejected = run(task, { DENIED: '1' });
    assert.equal(rejected.status, 'needs_review');
    assert.ok(accept(evidence).error);
    assert.equal(hook('Stop').decision, 'block');
    hook('Interrupt');
    const later = invoke(workflow, { ...task, resume: { ...rejected.continuation, feedback } }, mock,
      ['--codex-turn', threadId, randomUUID()]);
    assert.equal(later.status, 'cancelled');
    assert.deepEqual(later.changedFiles, ['hello.txt']);
    assert.deepEqual(hook('Stop'), {});
    assert.ok(accept(evidence).error);
  });
