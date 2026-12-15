import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { runWorkflow } from '../scripts/workflow.mjs';
import { runGemini, workerRequest } from '../scripts/gemini.mjs';
import { snapshot, launch } from '../scripts/desktop.mjs';
import { allowed } from '../scripts/workspace.mjs';
import { alive, cancelled, started, until, windows, workerFixture } from '../../../tests/windows-worker-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/workflow.mjs', import.meta.url));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow pauses '));
test.after(() => {
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  fs.rmSync(directory, { recursive: true, force: true });
});
const appThread = randomUUID();
const finding = { location: 'src/file.txt:1', problem: 'empty input loses a key', expected: 'preserve it', verify: 'node test.mjs' };
const blocker = { question: 'Which public API?', reason: 'incompatible signatures', impact: 'clients' };
const plan = { status: 'ready', paths: ['src/file.txt'], steps: ['retain empty keys'], blockers: [] };
const report = { files: [], selfReview: 'checked duplicate keys',
  checks: [{ command: 'node test.mjs', exitCode: 0 }], blockers: [] };
const pass = { status: 'pass', inspectedFiles: ['src/file.txt'], findings: [], blockers: [],
  evidence: [{ criterion: 'keep keys', evidence: 'src/file.txt now retains empty values' }] };
const rework = { ...pass, status: 'rework', findings: [finding], evidence: [] };
const completed = { ok: true, exitCode: 0, outcome: 'completed', sessionId: 'gemini-one',
  structuredOutput: report, usage: { total_tokens: 20 } };

function project(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow git '));
  t.after(() => {
    assert.equal(path.dirname(cwd), path.resolve(os.tmpdir()));
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe' });
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  git('init', '-q');
  fs.mkdirSync(path.join(cwd, 'src'));
  write('src/file.txt', 'original');
  write('user.txt', 'original');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  write('user.txt', 'staged');
  git('add', 'user.txt');
  write('user.txt', 'unstaged');
  write('notes 中文.txt', 'private work');
  const task = { authorized: true, cwd, goal: 'Fix empty keys', decisions: [], allowedPaths: ['src'],
    excludedPaths: ['src/private'], acceptance: ['keep keys'], checks: ['node test.mjs'], baseline: snapshot(cwd) };
  return { cwd, task, write, git };
}

function mock({ reviews = [pass], planning = plan, execute, onRun, onProgress, threadId = appThread } = {}) {
  const calls = [], contexts = [], requests = [], events = [];
  let threads = 0;
  const ids = { threadId, turnId: randomUUID() };
  const codex = {
    startThread(options) {
      const id = 'sdk-' + ++threads;
      assert.equal(options.sandboxMode, 'read-only');
      assert.equal(options.approvalPolicy, 'never');
      return { id, async run(prompt, { outputSchema, signal }) {
        const context = JSON.parse(prompt.split('\n').at(-1));
        assert.equal(options.workingDirectory, context.task.cwd);
        contexts.push(context);
        const stage = context.report ? 'review' : 'plan';
        calls.push(stage);
        assert.ok(outputSchema.required.includes('status'));
        assert.ok(signal instanceof AbortSignal);
        await onRun?.(stage, signal);
        const response = stage === 'plan' ? planning : reviews.shift();
        return { finalResponse: JSON.stringify(response), usage: { input_tokens: 10 } };
      } };
    }
  };
  async function worker(request, opts) {
    calls.push(request.mode);
    requests.push(request);
    assert.equal(opts.threadId, ids.threadId);
    assert.equal(opts.turnId, ids.turnId);
    assert.equal(request.readOnly, false);
    assert.equal(request.keepSkills, true);
    assert.equal(request.rawPrompt, false);
    assert.equal(request.progress, true);
    return await execute?.(request, opts.signal) ?? { code: 0, result: completed };
  }
  return { ...ids, directory, codex, worker, calls, contexts, requests, events,
    progress(event) { events.push(event); onProgress?.(event); } };
}

test('first pass inspects the real staged, unstaged and unreported new files without attributing user work', async t => {
  const { task, write, git } = project(t);
  const files = ['src/file.txt', 'src/新 file.txt'];
  const deps = mock({ execute() {
    write(files[0], 'index');
    git('add', files[0]);
    write(files[0], 'worktree');
    write(files[1], 'omitted');
    return { code: 0, result: { ...completed, structuredOutput: { ...report, files: [files[0]] } } };
  }, reviews: [{ ...pass, inspectedFiles: files }] });
  const result = await runWorkflow(task, deps);
  assert.equal(result.status, 'ready_for_acceptance', JSON.stringify(result));
  assert.deepEqual(result.changedFiles, files);
  assert.deepEqual(deps.calls, ['plan', 'execute', 'review']);
  assert.deepEqual(deps.contexts[1].changedFiles, files);
  assert.deepEqual(deps.contexts[1].task.baseline, task.baseline);
  assert.deepEqual(snapshot(task.cwd).files.filter(file => !files.includes(file.path)), task.baseline.files);
  assert.equal(result.sessionId, 'gemini-one');
  assert.deepEqual(result.usage.sdk.map(entry => entry.threadId), ['sdk-1', 'sdk-2']);
  assert.equal(result.usage.gemini[0].usage.total_tokens, 20);
  assert.equal(result.roundsUsed, 1);
  assert.ok(!JSON.stringify(deps.events).includes(task.goal));
});

test('authorization, baseline drift, dirty user paths, exclusions and unapproved planning stop before writing', async t => {
  const { task, write } = project(t);
  for (const [input, planning, expected] of [
    [{ ...task, authorized: false }, plan, 'failed'],
    [{ ...task, allowedPaths: ['../'] }, plan, 'failed'],
    [task, { ...plan, status: 'blocked', blockers: [blocker] }, 'blocked'],
    [task, { ...plan, paths: ['src/private/key'] }, 'blocked'],
    [task, { ...plan, paths: ['src/../other'] }, 'blocked'],
    [{ ...task, allowedPaths: ['.'] }, { ...plan, paths: ['user.txt'] }, 'blocked'],
    [task, { ...plan, steps: [] }, 'failed']
  ]) {
    const deps = mock({ planning });
    assert.equal((await runWorkflow(input, deps)).status, expected);
    assert.equal(deps.requests.length, 0);
  }
  write('notes 中文.txt', 'different, still untracked');
  const deps = mock();
  assert.equal((await runWorkflow(task, deps)).reason, 'baseline_changed');
  assert.deepEqual(deps.calls, []);
});

test('fresh review after each same-session repair including the fifth round', async t => {
  const { task } = project(t);
  for (const [count, last] of [[2, pass], [5, pass], [5, rework]]) {
    const deps = mock({ reviews: [...Array(count - 1).fill(rework), last] });
    const result = await runWorkflow(task, deps);
    assert.equal(result.roundsUsed, count);
    assert.equal(result.status, last === pass ? 'ready_for_acceptance' : 'blocked');
    assert.equal(result.usage.sdk.length, count + 1);
    assert.equal(deps.requests[0].sessionId, undefined);
    for (const req of deps.requests.slice(1)) {
      assert.equal(req.sessionId, 'gemini-one');
      assert.equal(req.mode, 'resume');
      assert.equal(req.cwd, task.cwd);
      assert.ok(req.prompt.includes(finding.problem));
    }
    assert.deepEqual(deps.contexts[2].previousFindings, [finding]);
    if (last === rework) assert.deepEqual(result.unresolved, [finding]);
    if (count === 5) assert.equal(result.continuation, undefined);
  }
});

test('Windows planning rejects case aliases of exclusions, baseline work and junctions', windows, t => {
  const { task, cwd } = project(t);
  task.allowedPaths = ['.'];
  fs.symlinkSync(path.join(cwd, 'src'), path.join(cwd, 'alias'), 'junction');
  for (const file of ['src/Private/key', 'User.TXT', '.Git/config', 'src/../notes', 'alias/file.txt']) {
    assert.equal(allowed(task, file), false, file);
  }
  assert.equal(allowed(task, 'src/private-copy/key'), true);
});

test('project skill discovery includes rules for planned subdirectories without passing extra write roots', t => {
  const { task, cwd, write } = project(t);
  const skill = path.join(cwd, 'src/.agents/skills/parser-skill');
  fs.mkdirSync(skill, { recursive: true });
  write('src/.agents/skills/parser-skill/SKILL.md', 'check duplicate keys');
  write('src/AGENTS.md', 'Use the `parser-skill` before editing.');
  const request = workerRequest(task, plan, []);
  assert.ok(request.prompt.includes('parser-skill/SKILL.md'));
  assert.ok(request.denyRules.some(rule => rule.includes('workflow')));
  assert.equal(request.addDir, undefined);
});

test('cross-process repair rediscovers skills for planned, changed and allowed paths without widening scope', async t => {
  const { task, cwd, write } = project(t);
  for (const name of ['planned', 'changed', 'other', 'private']) {
    const dir = 'src/' + name;
    fs.mkdirSync(path.join(cwd, dir, '.agents/skills', name), { recursive: true });
    write(dir + '/.agents/skills/' + name + '/SKILL.md', 'project rules');
    write(dir + '/AGENTS.md', 'Use `' + name + '` before editing.');
  }
  task.allowedPaths.push('src/other', 'src/private');
  task.baseline = snapshot(cwd);
  const deps = mock({
    planning: { ...plan, paths: ['src/planned/new.txt'] },
    execute() {
      write('src/changed/file.txt', 'partial');
      return { code: 0, result: { ...completed, outcome: 'needs_review' } };
    }
  });
  const first = await runWorkflow(task, deps);
  assert.equal(first.status, 'needs_review');
  assert.ok(deps.requests[0].prompt.includes('planned/SKILL.md'));
  const request = { ...task, resume: { ...first.continuation, feedback: [finding] } };
  const invalid = mock();
  const tampered = await runWorkflow({ ...task, resume: { ...request.resume, plannedPaths: ['src/other'] } }, invalid);
  assert.equal(tampered.reason, 'stale_continuation');
  assert.deepEqual(invalid.calls, []);
  const fixture = [
    "import fs from 'node:fs';",
    "import { runWorkflow } from " + JSON.stringify(pathToFileURL(cli).href) + ";",
    "const { request, options, response } = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "let sent;",
    "const result = await runWorkflow(request, { ...options, codex: {}, worker(input) {",
    "  sent = input; return { code: 0, result: response };",
    "} });",
    "console.log(JSON.stringify({ sent, result }));"
  ].join('\n');
  const options = { threadId: appThread, turnId: randomUUID(), directory };
  const response = { ...completed, outcome: 'needs_review' };
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', fixture], {
    cwd, input: JSON.stringify({ request, options, response }), stdio: 'pipe', windowsHide: true, encoding: 'utf8'
  });
  const { sent: resumed, result } = JSON.parse(output);
  assert.equal(result.status, 'needs_review');
  assert.deepEqual(result.continuation.plannedPaths, ['src/planned/new.txt']);
  assert.equal(resumed.mode, 'resume');
  assert.equal(resumed.sessionId, first.sessionId);
  assert.equal(resumed.addDir, undefined);
  const prompt = JSON.parse(resumed.prompt.split('\n').at(-1));
  assert.deepEqual(prompt.allowedPaths, task.allowedPaths);
  assert.deepEqual(prompt.skills.map(file => path.basename(path.dirname(file))).sort(), ['changed', 'other', 'planned']);
});

test('SDK capacity, invalid JSON and nested invocations fail closed', async t => {
  const { task } = project(t);
  const deps = mock({ onRun() { throw new Error('429 quota exceeded'); } });
  const exhausted = await runWorkflow(task, deps);
  assert.equal(exhausted.status, 'model_at_capacity');
  assert.equal(exhausted.reason, '429 quota exceeded');
  assert.deepEqual(deps.calls, ['plan']);
  const invalid = mock();
  invalid.codex.startThread = () => ({ run: async () => ({ finalResponse: 'broken' }) });
  assert.equal((await runWorkflow(task, invalid)).status, 'failed');
  assert.equal(invalid.requests.length, 0);
  for (const entry of [cli, fileURLToPath(new URL('../../gemini-worker/scripts/run-gemini.mjs', import.meta.url))]) {
    const result = spawnSync(process.execPath, [entry], { windowsHide: true, encoding: 'utf8',
      env: { ...process.env, CODEX_GEMINI_CHILD: 'sdk' }, input: '{}' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Nested workflow|cannot delegate/);
  }
  const previous = process.env.CODEX_GEMINI_CHILD;
  try {
    process.env.CODEX_GEMINI_CHILD = 'sdk';
    const nested = mock();
    assert.match((await runWorkflow(task, nested)).reason, /Nested workflow/);
    assert.deepEqual(nested.calls, []);
    assert.throws(() => runGemini({}, {}), /cannot delegate/);
    const internal = await import('../../gemini-worker/scripts/run-gemini.mjs');
    await assert.rejects(internal.runGemini({ dryRun: true }, {}), /cannot delegate/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_GEMINI_CHILD;
    else process.env.CODEX_GEMINI_CHILD = previous;
  }
});

test('a denied reply cannot switch sessions or reuse a missing session during repair', async t => {
  const { task } = project(t);
  for (const sessionId of ['another', undefined]) {
    const deps = mock({ reviews: [rework], execute(request) {
      if (request.mode === 'resume') return { code: 0, result: { ...completed, sessionId, outcome: 'needs_review' } };
    } });
    const result = await runWorkflow(task, deps);
    assert.equal(result.reason, 'missing_or_changed_session');
    assert.equal(result.continuation, undefined);
    assert.deepEqual(deps.calls, ['plan', 'execute', 'review', 'resume']);
  }
});

test('desktop can resume only with the original task, workspace, session, count and actionable feedback', async t => {
  const { task, write } = project(t);
  const first = await runWorkflow(task, mock({ execute() { write('src/file.txt', 'first'); } }));
  const resume = { ...first.continuation, feedback: [finding] };
  for (const invalid of [{ roundsUsed: 0 }, { roundsUsed: 2 }, { sessionId: 'other' }, { feedback: [] }, { checkpoint: '' }]) {
    const deps = mock();
    const stopped = await runWorkflow({ ...task, resume: { ...resume, ...invalid } }, deps);
    assert.notEqual(stopped.status, 'ready_for_acceptance');
    assert.deepEqual(deps.calls, []);
  }
  const deps = mock({ execute() { write('src/file.txt', 'fixed'); } });
  const second = await runWorkflow({ ...task, resume }, deps);
  assert.equal(second.roundsUsed, 2);
  assert.deepEqual(deps.calls, ['resume', 'review']);
  assert.equal(second.status, 'ready_for_acceptance');
  assert.equal((await runWorkflow({ ...task, resume }, mock())).reason, 'stale_continuation');
});

test('worker transport, non-clean outcomes, capacity and missing IDs never start a review', async t => {
  const { task, write } = project(t);
  const cases = [
    [{ outcome: 'needs_review', deniedActions: ['edit'] }, 'needs_review'],
    [{ errors: ['permission denied'] }, 'needs_review'],
    [{ outcome: 'failed', error: 'quota exceeded' }, 'model_at_capacity'],
    [{ outcome: 'model_at_capacity', abortedReason: 'model_at_capacity' }, 'model_at_capacity'],
    [{ outcome: 'incomplete' }, 'failed'], [{ outcome: 'failed' }, 'failed'], [{ exitCode: 1 }, 'failed'],
    [{ sessionId: null }, 'failed'], [{ sessionId: '--last' }, 'failed'], [{ structuredOutput: {} }, 'failed'],
    [{ abortedReason: 'user_interrupt' }, 'cancelled'], [{}, 'failed', 7],
    [{ structuredOutput: { ...report, blockers: [blocker] } }, 'blocked']
  ];
  for (const [override, status, code = 0] of cases) {
    const deps = mock({ execute: () => ({ code, result: { ...completed, ...override } }) });
    const result = await runWorkflow(task, deps);
    assert.equal(result.status, status, JSON.stringify(result));
    assert.deepEqual(deps.calls, ['plan', 'execute']);
  }
  const failure = await runWorkflow(task, mock({ execute() { write('src/file.txt', 'partial'); throw new Error('broken pipe'); } }));
  assert.equal(failure.stage, 'execute');
  assert.deepEqual(failure.changedFiles, ['src/file.txt']);
});

test('a failed repair never reports the previous checks or opens another checkpoint', async t => {
  const { task } = project(t);
  const deps = mock({ reviews: [rework], execute(request) {
    if (request.mode === 'resume') return { code: 0, result: { ...completed, structuredOutput: { files: [] } } };
  } });
  const result = await runWorkflow(task, deps);
  assert.equal(result.status, 'failed');
  assert.equal(result.roundsUsed, 2);
  assert.deepEqual(result.checks, []);
  assert.equal(result.selfReview, undefined);
  assert.equal(result.pause, undefined);
  assert.deepEqual(deps.calls, ['plan', 'execute', 'review', 'resume']);
});

test('incomplete evidence, disagreement with the worktree or a failed verification cannot pass', async t => {
  const { task, write } = project(t);
  for (const [review, checks, reason] of [
    [{ ...pass, evidence: [] }, report.checks, 'incomplete_evidence'],
    [{ ...pass, evidence: [{ criterion: 'keep keys', evidence: 'ok' }] }, report.checks, 'incomplete_evidence'],
    [pass, [], 'incomplete_evidence'],
    [pass, [{ command: 'node test.mjs', exitCode: 1 }], 'incomplete_evidence'],
    [{ ...pass, status: 'blocked', blockers: [blocker] }, report.checks, 'decision_required'],
    [{ ...rework, findings: [] }, [], 'Inconsistent review findings.']
  ]) {
    const deps = mock({ reviews: [review], execute: () => ({ code: 0,
      result: { ...completed, structuredOutput: { ...report, checks } } }) });
    assert.equal((await runWorkflow(task, deps)).reason, reason);
  }
  const phantom = mock({ execute: () => ({ code: 0, result: { ...completed,
    structuredOutput: { ...report, files: ['src/missing.txt'] } } }) });
  assert.equal((await runWorkflow(task, phantom)).reason, 'incomplete_evidence');
  const hidden = mock({ execute() { write('src/new.txt', 'new'); } });
  assert.equal((await runWorkflow(task, hidden)).reason, 'incomplete_evidence');
  fs.unlinkSync(path.join(task.cwd, 'src/new.txt'));
  const conflict = mock({ execute() { write('user.txt', 'changed'); } });
  assert.equal((await runWorkflow(task, conflict)).reason, 'scope_conflict');
  assert.deepEqual(conflict.calls, ['plan', 'execute']);
});

test('cancellation wins over late success in planning, writing, review and between rounds', async t => {
  const { task } = project(t);
  for (const [at, expected] of [['plan', ['plan']], ['execute', ['plan', 'execute']],
    ['review', ['plan', 'execute', 'review']], ['rework', ['plan', 'execute', 'review']]]) {
    const controller = new AbortController();
    const cancel = (stage, signal) => {
      if (stage === at) { controller.abort(); assert.ok(signal.aborted); }
    };
    const deps = mock({ reviews: [rework, pass], onRun: cancel,
      execute: (_, signal) => cancel('execute', signal),
      onProgress: event => { if (event.stage === 'rework') cancel('rework', controller.signal); } });
    const result = await runWorkflow(task, { ...deps, signal: controller.signal });
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(deps.calls, expected);
    assert.equal(result.continuation, undefined);
  }
});

const acceptance = { action: 'accept', diff: 'Inspected src/file.txt against the baseline',
  checks: 'node test.mjs passed with the empty key fixture' };

test('desktop decisions resume the interrupted stage, retaining the original authorization and session', async t => {
  const { task } = project(t);
  const decisions = ['Keep the public signature'];
  for (const stage of ['plan', 'inspect', 'review']) {
    const deps = mock({
      planning: stage === 'plan' ? { ...plan, status: 'blocked', blockers: [blocker] } : plan,
      reviews: [{ ...pass, status: 'blocked', blockers: [blocker] }],
      execute: stage === 'inspect' ? () => ({ code: 0, result: { ...completed,
        structuredOutput: { ...report, blockers: [blocker] } } }) : undefined
    });
    const paused = await runWorkflow(task, deps);
    assert.equal(paused.stage, stage);
    assert.equal(paused.reason, 'decision_required');
    assert.deepEqual(paused.unresolved, [blocker]);
    assert.equal(paused.pause.roundsUsed, stage === 'plan' ? 0 : 1);
    const next = mock();
    const resume = { ...paused.pause, action: 'decide', decisions };
    for (const invalid of [{ ...paused.pause, ...acceptance }, { ...paused.pause, feedback: [finding] }]) {
      assert.equal((await runWorkflow({ ...task, resume: invalid }, next)).status, 'blocked');
    }
    if (stage !== 'plan') {
      assert.equal((await runWorkflow({ ...task, resume }, next)).reason, 'feedback_required');
      resume.feedback = [finding];
    }
    assert.deepEqual(next.calls, []);
    const second = await runWorkflow({ ...task, resume }, next);
    assert.equal(second.status, 'ready_for_acceptance', JSON.stringify(second));
    assert.equal(second.workflowId, paused.workflowId);
    assert.equal(second.roundsUsed, paused.roundsUsed + 1);
    assert.deepEqual(next.calls, stage === 'plan' ? ['plan', 'execute', 'review'] : ['resume', 'review']);
    assert.ok(next.requests[0].prompt.includes(decisions[0]));
    assert.deepEqual(next.contexts.at(-1).task.decisions, decisions);
    const final = await runWorkflow({ ...task, decisions, resume: { ...second.pause, ...acceptance } }, next);
    assert.equal(final.status, 'accepted');
    assert.equal(final.continuation, undefined);
    assert.equal(next.requests.length, 1);
  }
});

test('pause contains no task, source, prompts, model output, usage or desktop evidence', async t => {
  const { task, write } = project(t);
  const secret = 'private-' + randomUUID();
  const deps = mock({ execute() {
    write('src/file.txt', secret);
    return { code: 0, result: { ...completed, stderr: secret, usage: { debug: secret },
      structuredOutput: { ...report, selfReview: secret } } };
  } });
  const result = await runWorkflow({ ...task, goal: secret }, deps);
  const raw = fs.readFileSync(path.join(directory, result.pause.checkpoint + '.json'), 'utf8');
  for (const value of [secret, 'user.txt', 'file.txt', task.cwd, 'keep keys', plan.steps[0], 'sdk-1', appThread]) {
    assert.ok(!raw.includes(value), value);
  }
  assert.ok(raw.length < 8192);
  assert.notEqual(result.workflowId, deps.threadId);
  assert.notEqual(result.workflowId, deps.turnId);
  assert.notEqual(result.workflowId, result.sessionId);
  assert.deepEqual(deps.events.filter(event => !event.status).map(event => event.stage),
    ['workflow', 'baseline', 'plan', 'execute', 'inspect', 'checks', 'review', 'verify']);
});

test('a denied write needs explicit feedback, and a pause cannot be reused across App threads or workspace drift', async t => {
  const { task, write } = project(t);
  const first = await runWorkflow(task, mock({ execute: () => ({ code: 0, result: { ...completed,
    outcome: 'needs_review', deniedActions: ['test'] } }) }));
  assert.equal(first.status, 'needs_review');
  const resume = { ...first.continuation, feedback: [finding] };
  const different = mock({ threadId: randomUUID() });
  assert.equal((await runWorkflow({ ...task, resume }, different)).reason, 'stale_continuation');
  assert.deepEqual(different.calls, []);
  const next = mock();
  for (const change of [{ goal: 'another' }, { allowedPaths: ['.'] }, { excludedPaths: [] }, { authorized: false }]) {
    assert.notEqual((await runWorkflow({ ...task, ...change, resume }, next)).status, 'ready_for_acceptance');
  }
  assert.equal((await runWorkflow({ ...task, resume: { ...first.pause, ...acceptance } }, next)).status, 'blocked');
  write('src/file.txt', 'other work');
  assert.equal((await runWorkflow({ ...task, resume }, next)).reason, 'stale_continuation');
  assert.deepEqual(next.calls, []);
  write('src/file.txt', 'original');
  const second = await runWorkflow({ ...task, resume }, next);
  assert.equal(second.roundsUsed, 2);
  assert.deepEqual(next.calls, ['resume', 'review']);
});

test('only one competing desktop command consumes a pause even with identical workspace bytes', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mock());
  const resume = { ...first.continuation, feedback: [finding] };
  const contenders = [mock(), mock()];
  const results = await Promise.all(contenders.map(deps => runWorkflow({ ...task, resume }, deps)));
  assert.deepEqual(results.map(r => r.reason).sort(), ['review_passed', 'stale_continuation']);
  assert.equal(contenders.flatMap(deps => deps.requests).length, 1);
});

test('a late workspace change or an in-repository checkpoint cannot be handed off for acceptance', async t => {
  const { task, write } = project(t);
  const inside = path.join(task.cwd, 'checkpoints');
  const invalid = await runWorkflow(task, { ...mock(), directory: inside });
  assert.equal(invalid.status, 'failed');
  assert.match(invalid.reason, /outside the Git workspace/);
  assert.equal(fs.existsSync(inside), false);
  const alias = path.join(directory, 'linked-' + randomUUID());
  fs.symlinkSync(task.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const linked = await runWorkflow(task, { ...mock(), directory: path.join(alias, 'checkpoints') });
    assert.match(linked.reason, /outside the Git workspace/);
    assert.equal(fs.existsSync(inside), false);
  } finally { fs.unlinkSync(alias); }
  const late = await runWorkflow(task, mock({ onProgress(event) {
    if (event.stage === 'verify') write('user.txt', 'external change');
  } }));
  assert.equal(late.reason, 'workspace_changed');
  assert.deepEqual(late.changedFiles, ['user.txt']);
  assert.equal(late.pause, undefined);
});

test('fifth-round acceptance can be closed without a sixth write or another review', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mock({ reviews: [...Array(4).fill(rework), pass] }));
  const deps = mock();
  assert.equal(first.continuation, undefined);
  const resume = { ...first.pause, feedback: [finding] };
  const denied = await runWorkflow({ ...task, resume }, deps);
  assert.equal(denied.reason, 'round_limit');
  const accepted = await runWorkflow({ ...task, resume: { ...first.pause, ...acceptance } }, deps);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.roundsUsed, 5);
  assert.equal((await runWorkflow({ ...task, resume }, deps)).reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
});

test('cancelling a pause consumes it and prevents all future work', async t => {
  const { task, write } = project(t);
  const first = await runWorkflow(task, mock({ execute() { write('src/file.txt', 'partial'); } }));
  write('src/later.txt', 'after pause');
  const deps = mock();
  const stopped = await runWorkflow({ ...task, resume: { ...first.pause, action: 'cancel' } }, deps);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.abortedReason, 'user_interrupt');
  assert.deepEqual(stopped.changedFiles, ['src/file.txt', 'src/later.txt']);
  assert.equal(stopped.pause, undefined);
  const replay = await runWorkflow({ ...task, resume: { ...first.pause, feedback: [finding] } }, deps);
  assert.equal(replay.reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
});

test('cancelling a pause still consumes it if the workspace is unavailable', async t => {
  const { task, cwd } = project(t);
  const first = await runWorkflow(task, mock());
  fs.renameSync(path.join(cwd, '.git'), path.join(cwd, 'unavailable-git'));
  const deps = mock();
  const result = await runWorkflow({ ...task, resume: { ...first.pause, action: 'cancel' } }, deps);
  assert.equal(result.status, 'cancelled');
  assert.ok(result.unresolved.length);
  assert.equal(fs.existsSync(path.join(directory, first.pause.checkpoint + '.json')), false);
  assert.deepEqual(deps.calls, []);
});

test('cross-process resume never replays an uncertain write even if Git saw no change', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mock());
  const request = { ...task, resume: { ...first.continuation, feedback: [finding] } };
  const calls = path.join(directory, 'dispatch-' + randomUUID());
  const fixture = [
    "import fs from 'node:fs';",
    "import { runWorkflow } from " + JSON.stringify(pathToFileURL(cli).href) + ";",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "const result = await runWorkflow(input, {",
    "  threadId: " + JSON.stringify(appThread) + ", turnId: " + JSON.stringify(randomUUID()) + ",",
    "  directory: " + JSON.stringify(directory) + ", codex: { startThread() { process.exit(8); } },",
    "  worker(request) { fs.appendFileSync(" + JSON.stringify(calls) + ", request.mode); process.exit(9); }",
    "});",
    "console.log(JSON.stringify(result));"
  ].join('\n');
  const run = () => spawnSync(process.execPath, ['--input-type=module', '--eval', fixture], {
    cwd: task.cwd, input: JSON.stringify(request), windowsHide: true, encoding: 'utf8'
  });
  const crashed = run();
  assert.equal(crashed.status, 9, crashed.stderr);
  const replay = run();
  assert.equal(JSON.parse(replay.stdout).reason, 'stale_continuation');
  assert.equal(fs.readFileSync(calls, 'utf8'), 'resume');
});

test('cancellation during inspection and verification discards success and awaits worker cleanup', async t => {
  const { task } = project(t);
  for (const stage of ['baseline', 'inspect', 'checks', 'verify']) {
    const controller = new AbortController();
    const deps = mock({ onProgress(event) { if (event.stage === stage) controller.abort(); } });
    const result = await runWorkflow(task, { ...deps, signal: controller.signal });
    assert.equal(result.status, 'cancelled');
    assert.equal(result.pause, undefined);
    assert.equal(deps.calls.includes('review'), stage === 'verify');
  }
  let closed = false;
  const controller = new AbortController();
  const deps = mock({ async execute() {
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 40));
    closed = true;
  } });
  assert.equal((await runWorkflow(task, { ...deps, signal: controller.signal })).status, 'cancelled');
  assert.ok(closed);
});

test('worker bridge passes desktop IDs only as arguments, streams progress and distinguishes exit status', async t => {
  const { task } = project(t);
  const file = path.join(task.cwd, 'mock worker.mjs');
  fs.writeFileSync(file, [
    "import fs from 'node:fs';",
    "console.error('progress');",
    "console.log(JSON.stringify({ args: process.argv.slice(2), input: JSON.parse(fs.readFileSync(0, 'utf8')) }));",
    "process.exitCode = 3;"
  ].join('\n'));
  const stderr = new PassThrough();
  const opts = { threadId: randomUUID(), turnId: randomUUID(), signal: new AbortController().signal, stderr };
  const response = await runGemini({ cwd: task.cwd, prompt: '中文' }, opts, file);
  assert.equal(response.code, 3);
  assert.equal(response.result.input.prompt, '中文');
  assert.deepEqual(response.result.args, ['--codex-turn', opts.threadId, opts.turnId]);
  assert.match(stderr.read().toString(), /progress/);
  assert.throws(() => launch({}, task), /metadata/);
  fs.writeFileSync(file, "console.log('not JSON')");
  await assert.rejects(runGemini(task, opts, file), /Invalid Worker JSON/);
});

test('Windows interrupt reaches a real SDK with a dummy executable and a bound Worker, without leaking descendants', windows, async t => {
  const { task } = project(t);
  const { root, exe, start, env } = workerFixture(t, cli);
  const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.mjs', import.meta.url));
  const preload = path.join(root, 'sdk-fixture.mjs');
  // Replace only the provider executable. The SDK still creates the thread,
  // serializes the schema, passes the AbortSignal, and spawns a real child.
  fs.writeFileSync(preload, [
    "import { Codex } from " + JSON.stringify(import.meta.resolve('@openai/codex-sdk')) + ";",
    "const original = Codex.prototype.startThread;",
    "Codex.prototype.startThread = function(options) {",
    "  if (process.env.FIXTURE === 'worker') return { run: async () => ({ finalResponse: JSON.stringify(" + JSON.stringify(plan) + ") }) };",
    "  return original.call(new Codex({ codexPathOverride: process.env.AGY_BIN }), options);",
    "};"
  ].join('\n'));
  const thread = randomUUID();
  const profile = { ...env, USERPROFILE: root, HOME: root, CODEX_THREAD_ID: thread };
  function begin(mode) {
    const turn = randomUUID();
    const w = start({ ...profile, AGY_BIN: exe, FIXTURE: mode, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href }, {
      args: ['--codex-turn', thread, turn],
      request: { mode: undefined, prompt: undefined, ...task }
    });
    return { w, turn };
  }
  function interrupt(turn) {
    const result = spawnSync(process.execPath, [hook], { windowsHide: true, env: profile,
      input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: thread, turn_id: turn }) });
    assert.equal(result.status, 0);
  }
  const planning = begin('sdk'), writing = begin('worker');
  const a = await started(planning.w), b = await started(writing.w);
  interrupt(planning.turn);
  assert.ok(fs.readdirSync(root, { recursive: true }).some(item => item.endsWith(planning.turn + '.json')));
  await cancelled(planning.w, a);
  assert.ok(b.every(alive));
  interrupt(writing.turn);
  await cancelled(writing.w, b);
  assert.equal(JSON.parse(writing.w.output).roundsUsed, 1);

  // The desktop has a separate IPC path for explicit revocation without a hook.
  const file = path.join(root, 'desktop-pids');
  const overrides = { USERPROFILE: root, HOME: root, TMP: root, TEMP: root, TMPDIR: root,
    CODEX_HOME: root, CODEX_THREAD_ID: thread, AGY_BIN: exe, FIXTURE: 'sdk', PID_FILE: file,
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href };
  const original = { ...process.env };
  let desktop;
  try {
    Object.assign(process.env, overrides);
    desktop = launch({ 'x-codex-turn-metadata': { thread_id: thread, turn_id: randomUUID() } }, task);
  } finally {
    for (const key of Object.keys(overrides)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
  t.after(() => desktop.cancel());
  await until(() => fs.existsSync(file) && fs.statSync(file).size > 0);
  const pids = fs.readFileSync(file, 'utf8').split(' ').map(Number);
  desktop.cancel();
  const stopped = await desktop.finished;
  assert.equal(stopped.code, 1);
  assert.equal(stopped.result.status, 'cancelled');
  await until(() => pids.every(pid => !alive(pid)));
});
