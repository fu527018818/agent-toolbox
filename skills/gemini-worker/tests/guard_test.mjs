import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { snapshot, launch, recordDecision } from '../../codex-gemini-workflow/scripts/desktop.mjs';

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
  return { tmp, threadId, turnId, hook, invoke, accept, env };
}

function providers(tmp) {
  const provider = path.join(tmp, 'fake-agy.mjs');
  fs.writeFileSync(provider, [
    "import fs from 'node:fs';",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "if (input.event !== 'user') process.exit(3);",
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
  const sdk = new URL('../../codex-gemini-workflow/node_modules/@openai/codex-sdk/dist/index.js', import.meta.url);
  fs.writeFileSync(preload, [
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import { Codex } from " + JSON.stringify(sdk.href) + ";",
    "const spawn = cp.spawn;",
    "cp.spawn = (bin, args, opts) => bin === 'fixture-agy' ?",
    "  spawn(process.execPath, [" + JSON.stringify(provider) + ", ...args], { ...opts, env: { ...opts.env, NODE_OPTIONS: '' } }) : spawn(bin, args, opts);",
    "syncBuiltinESMExports();",
    "if (process.env.DELEGATE) Codex.prototype.startThread = () => { throw new Error('Unexpected SDK thread'); };",
    "else Codex.prototype.startThread = () => ({ run: async (prompt, {outputSchema}) => {",
    "  const result = outputSchema.properties.steps ? { status: 'ready', steps: ['add text'], paths: ['hello.txt'], blockers: [] } :",
    "  { status: 'pass', inspectedFiles: ['hello.txt'], findings: [], blockers: [], evidence: [{ criterion: 'greeting', evidence: 'read hello.txt' }] };",
    "  if (process.env.NO_REVIEW && !outputSchema.properties.steps) throw new Error('review unavailable');",
    "  return { finalResponse: JSON.stringify(result) };",
    "} });"
  ].join('\n'));
  return { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, AGY_BIN: 'fixture-agy' };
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
    const mock = providers(tmp);
    const run = (request, extra = {}) => invoke(workflow, request, { ...mock, ...extra }, ['--desktop', ...args]);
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
      ['--desktop', '--codex-turn', threadId, randomUUID()]);
    assert.equal(later.status, 'cancelled');
    assert.deepEqual(later.changedFiles, ['hello.txt']);
    assert.deepEqual(hook('Stop'), {});
    assert.ok(accept(evidence).error);
  });

test('desktop routes both modes through the real CLI and isolates guard decisions across writes',
  { skip: process.platform !== 'win32' }, async t => {
    const { tmp, threadId, turnId, hook, accept, env } = fixture(t);
    const cwd = path.join(tmp, 'git');
    fs.mkdirSync(cwd);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd, windowsHide: true }).status, 0);
    const mock = providers(tmp);
    const meta = { 'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId } };
    function isolated(overrides, call) {
      const previous = { ...process.env };
      try {
        Object.assign(process.env, overrides);
        return call();
      } finally {
        for (const key of Object.keys(overrides)) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
      }
    }
    async function start(task, action = task.action) {
      const overrides = { ...env, ...mock, DELEGATE: task.mode === 'delegate' ? action : '' };
      const run = isolated(overrides, () => launch(meta, task));
      const events = [];
      for (let event; (event = await run.waitForEvent());) events.push(event);
      const { result } = await run.finished;
      if (task.mode === 'delegate') {
        assert.ok(events.every(e => e.source !== 'codex-sdk'));
        assert.equal(run.progress()['codex-sdk'], undefined);
        assert.deepEqual(result.usage.sdk, []);
        assert.ok(!JSON.stringify(events).includes('private tool'));
        assert.equal(events.at(-1).type, result.status, JSON.stringify(result));
      }
      return result;
    }
    const read = { cwd, mode: 'delegate', goal: 'review', action: 'review', review: { commit: 'HEAD' } };
    const disabled = await start(read);
    assert.equal(disabled.guardActive, false);
    assert.equal(disabled.status, 'completed', JSON.stringify(disabled));
    const delegated = { mode: 'delegate', action: 'execute', cwd, goal: 'write', authorized: true,
      allowedPaths: ['other.txt'], baseline: snapshot(cwd) };
    assert.equal((await start(delegated)).status, 'completed');
    assert.deepEqual(hook('Stop'), {});
    fs.unlinkSync(path.join(cwd, 'other.txt'));

    hook('UserPromptSubmit');
    const first = await start(delegated);
    assert.equal(first.guardActive, true);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.equal(first.pause, undefined);
    assert.deepEqual(hook('Stop'), {});
    const evidence = { sessionId: 'gemini-id', diff: 'read new hello.txt', checks: 'node test.mjs exited 0' };
    assert.match(accept(evidence).error, /No stopped write/);
    const again = await start({ ...delegated, action: 'resume', resume: { ...first.continuation, message: 'continue' } }, 'execute');
    assert.equal(again.message, 'continued', JSON.stringify(again));
    assert.equal(again.roundsUsed, 2);
    assert.equal(again.sessionId, first.sessionId);
    assert.deepEqual(hook('Stop'), {});

    const task = { mode: 'collaborate', action: 'execute', authorized: true, cwd, goal: 'add greeting',
      decisions: [], allowedPaths: ['hello.txt'], excludedPaths: [], acceptance: ['greeting'],
      checks: ['node test.mjs'], baseline: snapshot(cwd) };
    const collab = await start(task);
    assert.equal(collab.status, 'ready_for_acceptance', JSON.stringify(collab));
    assert.equal(hook('Stop').decision, 'block');
    const analysis = await start({ mode: 'delegate', action: 'analyze', cwd, goal: 'analyze' });
    assert.equal(analysis.status, 'completed', JSON.stringify(analysis));
    assert.equal(hook('Stop').decision, 'block');
    assert.deepEqual(isolated(env, () => recordDecision(meta, evidence)), { accepted: true });
    fs.unlinkSync(path.join(cwd, 'other.txt'));
    const latest = await start({ ...delegated, baseline: snapshot(cwd) });
    assert.equal(latest.status, 'completed');
    assert.throws(() => isolated(env, () => recordDecision(meta, evidence)), /latest completed/);
    assert.deepEqual(hook('Stop'), {});
    fs.writeFileSync(path.join(cwd, 'other.txt'), 'Hello again'); // same bytes, newer write
    const stale = await start({ ...task, resume: { ...collab.pause, action: 'accept',
      diff: evidence.diff, checks: evidence.checks } });
    assert.equal(stale.reason, 'superseded_write');
  });
