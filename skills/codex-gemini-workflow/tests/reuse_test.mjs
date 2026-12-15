import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { launch, snapshot } from '../scripts/desktop.mjs';
import { runReadOnlyStream } from '../../gemini-worker/scripts/readonly-stream.mjs';
import { alive, until, windows } from '../../../tests/windows-worker-fixture.mjs';

const workerScript = fileURLToPath(new URL('../../gemini-worker/scripts/run-gemini.mjs', import.meta.url));
const workflowScript = fileURLToPath(new URL('../scripts/workflow.mjs', import.meta.url));
const desktopScript = fileURLToPath(new URL('../scripts/desktop.mjs', import.meta.url));
const guardHookScript = fileURLToPath(new URL('../../gemini-worker/scripts/codex-guard-hook.mjs', import.meta.url));
const stateModuleUrl = new URL('../../../shared/worker/state.mjs', import.meta.url).href;

function isolatedEnv(overrides, call) {
  const previous = { ...process.env };
  try {
    Object.assign(process.env, overrides);
    delete process.env.CODEX_GEMINI_CHILD;
    return call();
  } finally {
    for (const key of new Set([...Object.keys(overrides), 'CODEX_GEMINI_CHILD'])) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

async function withTimeout(promise, ms, label, onTimeout) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { onTimeout?.(); } catch { /* ignore */ }
          reject(new Error(`Timed out after ${ms}ms: ${label}`));
        }, ms);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function createFixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reuse test '));
  const cwd = path.join(tmp, 'repo');
  const otherCwd = path.join(tmp, 'other-repo');
  for (const dir of [cwd, otherCwd]) {
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, windowsHide: true }).status, 0);
    fs.writeFileSync(path.join(dir, 'app.txt'), 'initial\n');
    assert.equal(spawnSync('git', ['add', '.'], { cwd: dir, windowsHide: true }).status, 0);
    assert.equal(spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'init'], {
      cwd: dir, windowsHide: true
    }).status, 0);
  }

  const logFile = path.join(tmp, 'agy-events.jsonl');
  const scenarioFile = path.join(tmp, 'scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({}));

  const fakeAgy = path.join(tmp, 'fake-agy.mjs');
  fs.writeFileSync(fakeAgy, [
    "import fs from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    "const logFile = process.env.AGY_LOG;",
    "const scenarioFile = process.env.AGY_SCENARIO;",
    "const append = entry => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n');",
    "if (process.env.CODEX_GEMINI_CHILD !== 'agy') process.exit(5);",
    "const convIdx = process.argv.indexOf('--conversation');",
    "const initialConv = convIdx !== -1 ? process.argv[convIdx + 1] : null;",
    "const writable = process.argv.includes('accept-edits');",
    "const sessionId = initialConv || ('cid-' + process.pid);",
    "append({ type: 'spawn', args: process.argv.slice(2), writable, initialConv });",
    "let turn = 0;",
    "const readScenario = () => { try { return JSON.parse(fs.readFileSync(scenarioFile, 'utf8')); } catch { return {}; } };",
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', async line => {",
    "  if (!line.trim()) return;",
    "  const msg = JSON.parse(line);",
    "  if (msg.event !== 'user') process.exit(3);",
    "  turn++;",
    "  append({ type: 'input', turn, event: msg.event, content: msg.message?.content ?? '' });",
    "  const cfg = readScenario();",
    "  const step = cfg['turn' + turn] || cfg.default || {};",
    "  if (step.delayMs) await new Promise(r => setTimeout(r, step.delayMs));",
    "  if (turn === 1 && !step.skipInit) {",
    "    console.log(JSON.stringify({ event: 'init', conversation_id: step.initSessionId ?? sessionId, init: { cwd: process.cwd() } }));",
    "  }",
    "  if (step.mode === 'hang') return;",
    "  if (step.mode === 'crash') process.exit(9);",
    "  if (step.mode === 'missing_result_payload') {",
    "    console.log(JSON.stringify({ event: 'result' }));",
    "    return;",
    "  }",
    "  if (step.mode === 'terminal_error') {",
    "    console.log(JSON.stringify({ event: 'error', message: 'Backend session terminated unexpectedly' }));",
    "    return;",
    "  }",
    "  if (step.mode === 'stdout_eof_alive') return;",
    "  if (step.mode === 'capacity') {",
    "    console.log(JSON.stringify({ event: 'error', message: 'Selected model is at capacity. Please try again later.' }));",
    "    return;",
    "  }",
    "  const activeId = step.sessionId !== undefined ? step.sessionId : sessionId;",
    "  if (writable && step.writeFile) fs.writeFileSync(step.writeFile, step.writeContent ?? 'written');",
    "  if (!step.skipStep) {",
    "    console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: activeId ?? undefined, step_index: turn, tool_info: { name: 'read_file' } } }));",
    "  }",
    "  const usage = step.usage ?? { input_tokens: 100 * turn, output_tokens: 20 * turn, total_tokens: 120 * turn };",
    "  const structured_output = step.structuredOutput ?? (writable",
    "    ? { status: 'completed', message: 'write-turn-' + turn, questions: [], checks: [] }",
    "    : { status: 'completed', message: step.message ?? ('answer-' + turn + '-pid-' + process.pid), questions: [], checks: [] });",
    "  const resultPayload = {",
    "    status: step.resultStatus ?? 'SUCCESS',",
    "    ...(activeId !== null ? { conversation_id: activeId } : {}),",
    "    num_turns: step.numTurns ?? turn,",
    "    usage,",
    "    denied_actions: step.deniedActions ?? [],",
    "    structured_output",
    "  };",
    "  if (step.resultError) resultPayload.error = step.resultError;",
    "  console.log(JSON.stringify({ event: 'result', result: resultPayload }));",
    "  if (step.exitAfterMs) setTimeout(() => process.exit(0), step.exitAfterMs);",
    "});",
    "rl.on('close', () => { append({ type: 'stdin_close' }); process.exit(0); });"
  ].join('\n'));

  const preload = path.join(tmp, 'mock-agy.mjs');
  fs.writeFileSync(preload, [
    "import cp from 'node:child_process';",
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import { PassThrough } from 'node:stream';",
    "const spawn = cp.spawn;",
    "function isStdoutEofAliveScenario(scenarioPath) {",
    "  if (!scenarioPath) return false;",
    "  try {",
    "    const cfg = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));",
    "    return Object.values(cfg).some(step => step && typeof step === 'object' && step.mode === 'stdout_eof_alive');",
    "  } catch { return false; }",
    "}",
    "cp.spawn = (bin, args, opts) => {",
    "  if (bin !== 'fixture-agy') return spawn(bin, args, opts);",
    "  const child = spawn(process.execPath, [" + JSON.stringify(fakeAgy) + ", ...args], { ...opts, env: { ...opts?.env, NODE_OPTIONS: '' } });",
    "  const scenarioPath = opts?.env?.AGY_SCENARIO || process.env.AGY_SCENARIO;",
    "  const logPath = opts?.env?.AGY_LOG || process.env.AGY_LOG;",
    "  if (child.stdout && isStdoutEofAliveScenario(scenarioPath)) {",
    "    const realStdout = child.stdout;",
    "    const proxyStdout = new PassThrough();",
    "    Object.defineProperty(child, 'stdout', { value: proxyStdout, configurable: true, writable: true, enumerable: true });",
    "    if (Array.isArray(child.stdio)) child.stdio[1] = proxyStdout;",
    "    let buf = '';",
    "    let eofSent = false;",
    "    realStdout.setEncoding('utf8');",
    "    realStdout.on('data', chunk => {",
    "      if (eofSent) return;",
    "      buf += chunk;",
    "      const lines = buf.split(/\\r?\\n/);",
    "      buf = lines.pop();",
    "      for (const line of lines) {",
    "        proxyStdout.write(line + '\\n');",
    "        let parsed;",
    "        try { parsed = JSON.parse(line); } catch { parsed = null; }",
    "        if (parsed?.event === 'init') {",
    "          eofSent = true;",
    "          let aliveNow = false;",
    "          if (child.pid && child.exitCode === null && child.signalCode === null) {",
    "            try { process.kill(child.pid, 0); aliveNow = true; } catch { aliveNow = false; }",
    "          }",
    "          const stdinWritable = Boolean(child.stdin && !child.stdin.destroyed && child.stdin.writable && !child.stdin.writableEnded);",
    "          if (logPath) {",
    "            fs.appendFileSync(logPath, JSON.stringify({",
    "              pid: child.pid,",
    "              type: 'stdout_eof_injected',",
    "              alive: aliveNow,",
    "              exitCode: child.exitCode,",
    "              signalCode: child.signalCode,",
    "              stdinWritable",
    "            }) + '\\n');",
    "          }",
    "          proxyStdout.end();",
    "          realStdout.resume();",
    "          break;",
    "        }",
    "      }",
    "    });",
    "    realStdout.on('end', () => {",
    "      if (!eofSent) {",
    "        if (buf) proxyStdout.write(buf);",
    "        proxyStdout.end();",
    "      }",
    "    });",
    "    realStdout.on('error', err => {",
    "      if (!eofSent) proxyStdout.destroy(err);",
    "    });",
    "  }",
    "  return child;",
    "};",
    "syncBuiltinESMExports();"
  ].join('\n'));

  const threadId = randomUUID();
  const turnId = randomUUID();
  const env = {
    USERPROFILE: tmp,
    HOME: tmp,
    CODEX_HOME: tmp,
    CODEX_THREAD_ID: threadId,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    AGY_BIN: 'fixture-agy',
    AGY_LOG: logFile,
    AGY_SCENARIO: scenarioFile,
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href
  };

  const trackedRuns = [];
  t.after(async () => {
    for (const run of trackedRuns) {
      try {
        await withTimeout(
          Promise.resolve(run.close?.()),
          5000,
          'teardown run.close()',
          () => { run.cancel?.(); }
        );
      } catch {
        try { run.cancel?.(); } catch { /* ignore */ }
        try {
          await withTimeout(Promise.resolve(run.close?.()), 2000, 'teardown run.close() after cancel');
        } catch { /* ignore */ }
      }
    }
    const spawns = readLog().filter(entry => entry.type === 'spawn').map(entry => entry.pid);
    if (spawns.length) {
      await until(() => spawns.every(pid => !alive(pid))).catch(() => {});
    }
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function readLog() {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  }

  function setScenario(data) {
    fs.writeFileSync(scenarioFile, JSON.stringify(data));
  }

  function meta(tId = threadId, uId = turnId) {
    return { 'x-codex-turn-metadata': { thread_id: tId, turn_id: uId } };
  }

  function start(task, options, overrideMeta = meta(), extraEnv = {}) {
    const run = isolatedEnv({ ...env, ...extraEnv }, () => launch(overrideMeta, task, options));
    trackedRuns.push(run);
    return run;
  }

  async function drain(run) {
    const events = [];
    for (let event; (event = await run.waitForEvent());) events.push(event);
    const settled = await run.finished;
    return { events, ...settled };
  }

  function guardHook(event, tId = threadId, uId = turnId) {
    const hookEnv = { ...process.env, ...env, NODE_OPTIONS: '' };
    delete hookEnv.CODEX_GEMINI_CHILD;
    const res = spawnSync(process.execPath, [guardHookScript], {
      cwd: tmp,
      input: JSON.stringify({ hook_event_name: event, session_id: tId, turn_id: uId }),
      encoding: 'utf8',
      windowsHide: true,
      env: hookEnv
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  }

  return { tmp, cwd, otherCwd, threadId, turnId, env, meta, start, drain, readLog, setScenario, guardHook };
}

test('read-only delegate/analyze reuses one AGY process across follow-ups with independent results, events, cumulative scope and single-use tickets', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({
    turn1: { message: 'first-answer', usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 }, numTurns: 1 },
    turn2: { message: 'second-answer', usage: { input_tokens: 260, output_tokens: 55, total_tokens: 315 }, numTurns: 2 },
    turn3: { message: 'third-answer', usage: { input_tokens: 410, output_tokens: 90, total_tokens: 500 }, numTurns: 3 }
  });

  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Explain module boundaries' };
  const run1 = fx.start(task, { reuse: true });
  const first = await fx.drain(run1);

  assert.equal(first.code, 0);
  assert.equal(first.result.status, 'completed', JSON.stringify(first.result));
  assert.equal(first.result.message, 'first-answer');
  assert.equal(first.result.roundsUsed, 1);
  assert.equal(first.result.processReused, false);
  assert.equal(first.result.worker.processReused, false);
  assert.equal(first.result.worker.usageScope, 'session_cumulative');
  assert.equal(first.result.worker.numTurns, 1);
  assert.equal(first.result.worker.numTurnsScope, 'session_cumulative');
  assert.equal(first.result.usage.gemini.length, 1);
  assert.equal(first.result.usage.gemini[0].scope, 'session_cumulative');
  assert.equal(first.result.usage.gemini[0].usage.total_tokens, 120);
  assert.deepEqual(first.result.usage.sdk, []);
  assert.ok(first.events.every(e => e.source !== 'codex-sdk'));
  assert.equal(first.events.at(-1).type, 'completed');
  assert.equal(await run1.waitForEvent(), null);
  assert.ok(first.result.continuation?.checkpoint);

  const spawnsAfter1 = fx.readLog().filter(e => e.type === 'spawn');
  assert.equal(spawnsAfter1.length, 1);
  const agyPid = spawnsAfter1[0].pid;
  assert.ok(alive(agyPid), 'AGY process should stay alive while idle');

  // Follow-up #1 on the same live AGY process.
  const resume1 = { ...task, action: 'resume', resume: { ...first.result.continuation, message: 'Now explain error handling' } };
  const run2 = fx.start(resume1, { reuse: true });
  // Old handle close() must NEVER close the active run2!
  await run1.close();
  const second = await fx.drain(run2);

  assert.equal(second.code, 0);
  assert.equal(second.result.status, 'completed', JSON.stringify(second.result));
  assert.equal(second.result.message, 'second-answer');
  assert.equal(second.result.roundsUsed, 2);
  assert.equal(second.result.workflowId, first.result.workflowId);
  assert.equal(second.result.sessionId, first.result.sessionId);
  assert.equal(second.result.processReused, true);
  assert.equal(second.result.worker.processReused, true);
  assert.equal(second.result.worker.usageScope, 'session_cumulative');
  assert.equal(second.result.worker.numTurns, 2);
  assert.equal(second.result.usage.gemini.length, 1);
  assert.equal(second.result.usage.gemini[0].usage.total_tokens, 315);
  assert.equal(second.events.at(-1).type, 'completed');
  assert.equal(await run2.waitForEvent(), null);

  // Follow-up #2 on the same live AGY process.
  const run3 = fx.start({ ...task, action: 'resume', resume: { ...second.result.continuation, message: 'Summarize risks' } }, { reuse: true });
  const third = await fx.drain(run3);
  assert.equal(third.code, 0);
  assert.equal(third.result.message, 'third-answer');
  assert.equal(third.result.roundsUsed, 3);
  assert.equal(third.result.processReused, true);
  assert.equal(third.result.worker.numTurns, 3);

  const log = fx.readLog();
  const spawns = log.filter(e => e.type === 'spawn');
  const inputs = log.filter(e => e.type === 'input');
  assert.equal(spawns.length, 1, 'Expected exactly 1 AGY spawn across 3 turns');
  assert.equal(inputs.length, 3, 'Expected 3 user lines on the same AGY stdin');
  assert.ok(inputs.every(entry => entry.pid === agyPid));
  assert.ok(inputs[1].content.includes('Now explain error handling'));
  assert.ok(inputs[2].content.includes('Summarize risks'));

  // Replaying an already-consumed continuation fails closed without touching the live AGY.
  const replay = await fx.drain(fx.start(resume1, { reuse: true }));
  assert.equal(replay.result.status, 'blocked');
  assert.equal(replay.result.reason, 'stale_continuation');
  assert.equal(fx.readLog().filter(e => e.type === 'input').length, 3);

  // Explicit close is idempotent and terminates the idle AGY process cleanly.
  await run3.close();
  await run3.close();
  await until(() => !alive(agyPid));
});

test('scope isolation blocks mismatched goal, cwd, turn, thread and tampered session without touching the idle AGY', windows, async t => {
  const fx = createFixture(t);
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Inspect module A' };
  const run1 = fx.start(task, { reuse: true });
  const first = await fx.drain(run1);
  assert.equal(first.result.status, 'completed');
  const firstPid = fx.readLog().find(e => e.type === 'spawn').pid;
  assert.ok(alive(firstPid));

  const baseResume = { ...first.result.continuation, message: 'Follow up' };
  const mismatched = [
    [{ ...task, goal: 'Inspect module B', action: 'resume', resume: baseResume }, fx.meta()],
    [{ ...task, cwd: fx.otherCwd, action: 'resume', resume: baseResume }, fx.meta()],
    [{ ...task, action: 'resume', resume: { ...baseResume, checkpoint: '0'.repeat(64) } }, fx.meta()],
    [{ ...task, action: 'resume', resume: baseResume }, fx.meta(randomUUID(), fx.turnId)],
    [{ ...task, action: 'resume', resume: { ...baseResume, sessionId: 'other-session' } }, fx.meta()]
  ];
  for (const [req, reqMeta] of mismatched) {
    const res = await fx.drain(fx.start(req, { reuse: true }, reqMeta));
    assert.ok(['blocked', 'failed'].includes(res.result.status), JSON.stringify(res.result));
  }
  assert.equal(fx.readLog().filter(e => e.type === 'input').length, 1);

  await run1.close();
  await until(() => !alive(firstPid));
});

test('same thread_id with a different turn_id falls back to cold one-shot without reusing the old AGY', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({
    turn1: { message: 'turn-1-answer' }
  });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Turn isolation check' };
  const run1 = fx.start(task, { reuse: true });
  const first = await fx.drain(run1);
  assert.equal(first.result.status, 'completed');
  assert.equal(first.result.processReused, false);
  const firstPid = fx.readLog().find(e => e.type === 'spawn').pid;
  assert.ok(alive(firstPid));

  // Keep the exact valid continuation and thread_id, changing ONLY turn_id.
  fx.setScenario({ turn1: { message: 'different-turn-cold-answer' } });
  const otherTurnMeta = fx.meta(fx.threadId, randomUUID());
  const run2 = fx.start(
    { ...task, action: 'resume', resume: { ...first.result.continuation, message: 'Same thread, new turn' } },
    { reuse: true },
    otherTurnMeta
  );
  const second = await fx.drain(run2);
  assert.equal(second.result.status, 'completed', JSON.stringify(second.result));
  assert.equal(second.result.roundsUsed, 2);
  assert.equal(second.result.message, 'different-turn-cold-answer');
  assert.equal(second.result.processReused, undefined);

  const log = fx.readLog();
  const spawns = log.filter(e => e.type === 'spawn');
  const inputs = log.filter(e => e.type === 'input');
  assert.equal(spawns.length, 2, 'Changing only turn_id must spawn a cold AGY instead of hot-reusing');
  assert.notEqual(spawns[1].pid, firstPid);
  assert.equal(inputs.filter(e => e.pid === firstPid).length, 1, 'Old AGY must never receive the new turn');
  assert.equal(inputs.filter(e => e.pid === spawns[1].pid).length, 1);

  await run1.close();
  await until(() => !alive(firstPid));
});

test('delegate/review falls back to one-shot and at most one idle chain is cached across tasks', windows, async t => {
  const fx = createFixture(t);
  const taskA = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Inspect module A' };
  const firstA = await fx.drain(fx.start(taskA, { reuse: true }));
  assert.equal(firstA.result.status, 'completed');
  const firstPid = fx.readLog().find(e => e.type === 'spawn').pid;
  assert.ok(alive(firstPid));

  // delegate/review with { reuse: true } falls back to one-shot (separate AGY process).
  const reviewRes = await fx.drain(fx.start({ mode: 'delegate', action: 'review', cwd: fx.cwd, goal: 'Review HEAD', review: { commit: 'HEAD' } }, { reuse: true }));
  assert.equal(reviewRes.result.status, 'completed');
  assert.equal(reviewRes.result.processReused, undefined);
  assert.equal(fx.readLog().filter(e => e.type === 'spawn').length, 2);

  // Starting a second reusable Turn 1 evicts the previous idle chain (at most 1 idle chain).
  const runB = fx.start({ mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Inspect module B' }, { reuse: true });
  const firstB = await fx.drain(runB);
  assert.equal(firstB.result.status, 'completed');
  assert.equal(firstB.result.processReused, false);
  await until(() => !alive(firstPid));
  const secondPid = fx.readLog().filter(e => e.type === 'spawn').at(-1).pid;
  assert.notEqual(secondPid, firstPid);
  assert.ok(alive(secondPid));

  // Task A's valid continuation falls back to one-shot cold startup instead of reusing B's process.
  const coldResumeA = await fx.drain(fx.start({ ...taskA, action: 'resume', resume: { ...firstA.result.continuation, message: 'More on A' } }, { reuse: true }));
  assert.equal(coldResumeA.result.status, 'completed');
  assert.equal(coldResumeA.result.processReused, undefined);
  assert.equal(fx.readLog().filter(e => e.type === 'spawn').length, 4);

  await runB.close();
  await until(() => !alive(secondPid));
});

test('idle timeout closes idle AGY, never kills an in-flight turn, and expired follow-up falls back to cold startup', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({
    turn1: { delayMs: 250, message: 'slow-turn-1' },
    turn2: { message: 'cold-turn-2' }
  });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Slow read-only check' };
  const run1 = fx.start(task, { reuse: true, idleTimeoutMs: 120 });
  const first = await fx.drain(run1);
  assert.equal(first.result.status, 'completed', 'Idle timeout must not kill an in-flight turn');
  assert.equal(first.result.message, 'slow-turn-1');
  const firstPid = fx.readLog().find(e => e.type === 'spawn').pid;

  // Wait for the idle timer to fire and terminate the cached AGY process.
  await until(() => !alive(firstPid));

  // Follow-up after expiry falls back to normal one-shot cold startup.
  fx.setScenario({ turn1: { message: 'cold-resumed-answer' } });
  const run2 = fx.start({ ...task, action: 'resume', resume: { ...first.result.continuation, message: 'After expiry' } }, { reuse: true });
  const second = await fx.drain(run2);
  assert.equal(second.result.status, 'completed');
  assert.equal(second.result.message, 'cold-resumed-answer');
  assert.equal(second.result.processReused, undefined);
  const spawns = fx.readLog().filter(e => e.type === 'spawn');
  assert.equal(spawns.length, 2);
  assert.notEqual(spawns[1].pid, firstPid);
  assert.equal(spawns[1].initialConv, first.result.sessionId);
});

test('Git workspace drift while idle blocks follow-up and terminates the cached AGY without sending input', windows, async t => {
  const fx = createFixture(t);
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Check repo state' };
  const run1 = fx.start(task, { reuse: true });
  const first = await fx.drain(run1);
  assert.equal(first.result.status, 'completed');
  const agyPid = fx.readLog().find(e => e.type === 'spawn').pid;
  assert.ok(alive(agyPid));

  fs.writeFileSync(path.join(fx.cwd, 'app.txt'), 'mutated externally\n');

  const run2 = fx.start({ ...task, action: 'resume', resume: { ...first.result.continuation, message: 'Still valid?' } }, { reuse: true });
  const second = await fx.drain(run2);
  assert.equal(second.result.status, 'blocked');
  assert.equal(second.result.reason, 'stale_continuation');
  assert.equal(fx.readLog().filter(e => e.type === 'input').length, 1);
  await until(() => !alive(agyPid));
});

test('direct entry bypass, denied actions and missing init fail closed and clean up AGY', windows, async t => {
  const direct = spawnSync(process.execPath, [workerScript, '--codex-turn', randomUUID(), randomUUID(), '--reuse-readonly'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, CODEX_GEMINI_CHILD: '' }
  });
  assert.equal(direct.status, 1);
  assert.match(direct.stdout, /Internal Worker only/);

  const directWorkflow = spawnSync(process.execPath, [workflowScript, '--desktop', '--codex-turn', randomUUID(), randomUUID(), '--reuse-readonly'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, CODEX_GEMINI_CHILD: '' }
  });
  assert.equal(directWorkflow.status, 1);
  assert.match(directWorkflow.stdout, /Windows IPC/);

  // Denied action -> needs_review, not cached, AGY cleaned up.
  {
    const fx = createFixture(t);
    fx.setScenario({ turn1: { deniedActions: [{ action: 'write_file', display_name: 'Write' }] } });
    const res = await fx.drain(fx.start({ mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Check' }, { reuse: true }));
    assert.equal(res.result.status, 'needs_review');
    const pid = fx.readLog().find(e => e.type === 'spawn').pid;
    await until(() => !alive(pid));
  }

  // Missing init on turn 1 -> fails closed and cleans up AGY.
  {
    const fx = createFixture(t);
    fx.setScenario({ turn1: { skipInit: true } });
    const res = await fx.drain(fx.start({ mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Check init' }, { reuse: true }));
    assert.equal(res.result.status, 'failed');
    const pid = fx.readLog().find(e => e.type === 'spawn').pid;
    await until(() => !alive(pid));
  }
});

test('session drift on follow-up fails closed and terminates the cached AGY', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({
    turn1: { message: 'ok-1' },
    turn2: { sessionId: 'cid-drifted', message: 'bad-2' }
  });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Check drift' };
  const first = await fx.drain(fx.start(task, { reuse: true }));
  assert.equal(first.result.status, 'completed');
  const pid = fx.readLog().find(e => e.type === 'spawn').pid;
  const second = await fx.drain(fx.start({ ...task, action: 'resume', resume: { ...first.result.continuation, message: 'next' } }, { reuse: true }));
  assert.equal(second.result.status, 'failed');
  await until(() => !alive(pid));
});

test('capacity alert on follow-up aborts as model_at_capacity and terminates AGY', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({ turn1: { message: 'ok-1' }, turn2: { mode: 'capacity' } });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Check capacity' };
  const first = await fx.drain(fx.start(task, { reuse: true }));
  const pid = fx.readLog().find(e => e.type === 'spawn').pid;
  const second = await fx.drain(fx.start({ ...task, action: 'resume', resume: { ...first.result.continuation, message: 'next' } }, { reuse: true }));
  assert.equal(second.result.status, 'model_at_capacity');
  await until(() => !alive(pid));
});

test('crash after send on follow-up fails without replaying or respawning AGY', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({ turn1: { message: 'ok-1' }, turn2: { mode: 'crash' } });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Check crash' };
  const first = await fx.drain(fx.start(task, { reuse: true }));
  const pid = fx.readLog().find(e => e.type === 'spawn').pid;
  const second = await fx.drain(fx.start({ ...task, action: 'resume', resume: { ...first.result.continuation, message: 'do not replay' } }, { reuse: true }));
  assert.equal(second.result.status, 'failed');
  await until(() => !alive(pid));
  assert.equal(fx.readLog().filter(e => e.type === 'spawn').length, 1, 'Must never respawn or replay after send');
  assert.equal(fx.readLog().filter(e => e.type === 'input').length, 2, 'Turn 2 must only be sent once');
});

test('cancel() terminates an active reused turn and its AGY process without caching', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({ turn1: { message: 'ok-1' }, turn2: { mode: 'hang' } });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Cancel test' };
  const first = await fx.drain(fx.start(task, { reuse: true }));
  const pid = fx.readLog().find(e => e.type === 'spawn').pid;
  const run2 = fx.start({ ...task, action: 'resume', resume: { ...first.result.continuation, message: 'hang' } }, { reuse: true });
  await until(() => fx.readLog().filter(e => e.type === 'input').length === 2);
  run2.cancel();
  const second = await fx.drain(run2);
  assert.equal(second.result.status, 'cancelled');
  assert.equal(second.result.continuation, undefined);
  await until(() => !alive(pid));
});

test('active close() lets the in-flight turn finish and then closes AGY immediately', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({ turn1: { delayMs: 150, message: 'finished-then-closed' } });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Close after turn' };
  const run1 = fx.start(task, { reuse: true });
  const closing = run1.close();
  const first = await fx.drain(run1);
  assert.equal(first.result.status, 'completed');
  assert.equal(first.result.message, 'finished-then-closed');
  await closing;
  const pid = fx.readLog().find(e => e.type === 'spawn').pid;
  await until(() => !alive(pid));
});

test('Interrupt hook terminates an idle reused AGY process', windows, async t => {
  const fx = createFixture(t);
  fx.guardHook('UserPromptSubmit');
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Interrupt idle test' };
  const first = await fx.drain(fx.start(task, { reuse: true }));
  assert.equal(first.result.status, 'completed');
  const pid = fx.readLog().find(e => e.type === 'spawn').pid;
  assert.ok(alive(pid));
  fx.guardHook('Interrupt');
  await until(() => !alive(pid));
});

test('idle reused chain holds a real worker concurrency slot until closed', windows, async t => {
  const fx = createFixture(t);
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Slot test' };
  const run1 = fx.start(task, { reuse: true });
  const first = await fx.drain(run1);
  assert.equal(first.result.status, 'completed');
  const pid = fx.readLog().find(e => e.type === 'spawn').pid;
  assert.ok(alive(pid));

  const holdScript = [
    "import { acquireSlot } from " + JSON.stringify(stateModuleUrl) + ";",
    "const slot = acquireSlot('gemini');",
    "console.log('HELD');",
    "process.stdin.once('end', () => { slot.release(); process.exit(0); });",
    "process.stdin.resume();"
  ].join('\n');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', holdScript], {
    cwd: fx.tmp, windowsHide: true, env: { ...process.env, ...fx.env, NODE_OPTIONS: '' }
  });
  t.after(() => { try { holder.kill(); } catch {} });
  await new Promise((resolve, reject) => {
    holder.stdout.setEncoding('utf8').on('data', chunk => { if (chunk.includes('HELD')) resolve(); });
    holder.once('exit', code => reject(new Error('holder exited early: ' + code)));
  });

  // Both slots are occupied (1 idle reusable chain + 1 holder): a 3rd worker fails with concurrency limit.
  const blocked = await fx.drain(fx.start({ mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Third worker' }));
  assert.equal(blocked.result.status, 'failed');
  assert.match(blocked.result.reason + ' ' + JSON.stringify(blocked.result.unresolved), /already active/);

  // Closing the idle chain releases its slot, allowing a new worker to succeed.
  await run1.close();
  await until(() => !alive(pid));
  const afterClose = await fx.drain(fx.start({ mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'After release' }));
  assert.equal(afterClose.result.status, 'completed');

  holder.stdin.end();
  await wait(50);
});

test('default one-shot calls and writable delegate/execute paths remain compatible', windows, async t => {
  const fx = createFixture(t);
  const readTask = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Default one-shot' };
  const first = await fx.drain(fx.start(readTask));
  assert.equal(first.result.status, 'completed');
  assert.equal(first.result.processReused, undefined);
  const second = await fx.drain(fx.start({ ...readTask, action: 'resume', resume: { ...first.result.continuation, message: 'q2' } }));
  assert.equal(second.result.status, 'completed');
  assert.equal(second.result.processReused, undefined);
  const readSpawns = fx.readLog().filter(e => e.type === 'spawn');
  assert.equal(readSpawns.length, 2);
  assert.notEqual(readSpawns[0].pid, readSpawns[1].pid);

  // Writable delegate/execute with { reuse: true } falls back to normal one-shot write path.
  fx.setScenario({ turn1: { writeFile: 'new.txt', writeContent: 'hello' } });
  const writeTask = {
    mode: 'delegate', action: 'execute', cwd: fx.cwd, authorized: true,
    goal: 'Write new.txt', allowedPaths: ['new.txt'], baseline: snapshot(fx.cwd)
  };
  const written = await fx.drain(fx.start(writeTask, { reuse: true }));
  assert.equal(written.result.status, 'completed', JSON.stringify(written.result));
  assert.equal(written.result.processReused, undefined);
  assert.deepEqual(written.result.changedFiles, ['new.txt']);
  assert.equal(fs.readFileSync(path.join(fx.cwd, 'new.txt'), 'utf8'), 'hello');
});

test('desktop import graph avoids zod, runtime.mjs and bare process references', () => {
  const scriptsDir = path.dirname(desktopScript);
  const visited = new Set();
  const importRe = /^\s*(?:import|export)\s+(?:[^'"]*\s+from\s+)?['"]([^'"]+)['"]/gm;

  function walk(file) {
    const resolved = fs.realpathSync.native(file);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    const source = fs.readFileSync(resolved, 'utf8');
    if (path.basename(resolved) === 'desktop.mjs' || path.basename(resolved) === 'reuse-desktop.mjs') {
      assert.doesNotMatch(source, /(?<!globalThis\.)\bprocess\./, path.basename(resolved) + ' must not use bare process');
    }
    for (const match of source.matchAll(importRe)) {
      const spec = match[1];
      assert.notEqual(spec, 'node:process', 'desktop chain must not import node:process');
      if (spec.startsWith('node:')) continue;
      assert.ok(spec.startsWith('./'), 'desktop chain must not import external package: ' + spec);
      const next = path.resolve(path.dirname(resolved), spec);
      assert.equal(path.dirname(next), scriptsDir, 'desktop chain must stay within desktop scripts: ' + spec);
      assert.notEqual(path.basename(next), 'contracts.mjs', 'desktop chain must not import contracts.mjs');
      walk(next);
    }
  }

  walk(desktopScript);
  assert.ok(visited.size >= 4);
});

test('restricted Node REPL host without global process or zod runs desktop launch, hot reuse and close', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({
    turn1: { message: 'vm-answer-1' },
    turn2: { message: 'vm-answer-2' }
  });

  const runner = path.join(fx.tmp, 'restricted-repl.mjs');
  fs.writeFileSync(runner, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    "import vm from 'node:vm';",
    "const allowedBuiltins = new Set(['node:child_process', 'node:crypto', 'node:fs', 'node:os', 'node:path', 'node:readline', 'node:url']);",
    "const context = vm.createContext({",
    "  URL, setTimeout, clearTimeout, setInterval, clearInterval, structuredClone,",
    "  console, process: undefined",
    "});",
    "const cache = new Map();",
    "async function loadModule(specifier, referrer) {",
    "  if (specifier.startsWith('node:')) {",
    "    if (!allowedBuiltins.has(specifier)) throw new Error('Forbidden builtin: ' + specifier);",
    "    if (cache.has(specifier)) return cache.get(specifier);",
    "    const ns = await import(specifier);",
    "    const keys = Object.keys(ns);",
    "    const mod = new vm.SyntheticModule(keys, function() {",
    "      for (const k of keys) this.setExport(k, ns[k]);",
    "    }, { context, identifier: specifier });",
    "    cache.set(specifier, mod);",
    "    return mod;",
    "  }",
    "  if (!specifier.startsWith('.') && !specifier.startsWith('file:')) {",
    "    throw new Error('Module not found: ' + specifier);",
    "  }",
    "  const url = specifier.startsWith('file:') ? specifier : new URL(specifier, referrer).href;",
    "  if (cache.has(url)) return cache.get(url);",
    "  const source = fs.readFileSync(fileURLToPath(url), 'utf8');",
    "  const mod = new vm.SourceTextModule(source, {",
    "    context, identifier: url, initializeImportMeta(meta) { meta.url = url; }",
    "  });",
    "  cache.set(url, mod);",
    "  await mod.link((childSpec, ref) => loadModule(childSpec, ref.identifier));",
    "  return mod;",
    "}",
    "async function bounded(promise, ms, label, onTimeout) {",
    "  let timer;",
    "  try {",
    "    return await Promise.race([",
    "      promise,",
    "      new Promise((_, reject) => {",
    "        timer = setTimeout(() => {",
    "          try { onTimeout?.(); } catch {}",
    "          reject(new Error('Timed out after ' + ms + 'ms: ' + label));",
    "        }, ms);",
    "        timer.unref?.();",
    "      })",
    "    ]);",
    "  } finally {",
    "    clearTimeout(timer);",
    "  }",
    "}",
    "const entry = await loadModule(pathToFileURL(" + JSON.stringify(desktopScript) + ").href);",
    "await entry.evaluate();",
    "const desktop = entry.namespace;",
    "const { meta, task } = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "const run1 = desktop.launch(meta, task, { reuse: true });",
    "const r1 = (await bounded(run1.finished, 12000, 'vm run1', () => run1.cancel?.())).result;",
    "const run2 = desktop.launch(meta, { ...task, action: 'resume', resume: { ...r1.continuation, message: 'from restricted host' } }, { reuse: true });",
    "const r2 = (await bounded(run2.finished, 12000, 'vm run2', () => run2.cancel?.())).result;",
    "await bounded(run2.close(), 5000, 'vm close', () => run2.cancel?.());",
    "console.log(JSON.stringify({ r1, r2 }));"
  ].join('\n'));

  const childEnv = { ...process.env, ...fx.env };
  delete childEnv.CODEX_GEMINI_CHILD;
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Restricted host reuse check' };
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', runner], {
    cwd: fx.cwd,
    input: JSON.stringify({ meta: fx.meta(), task }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    env: childEnv
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { r1, r2 } = JSON.parse(result.stdout.trim());
  assert.equal(r1.status, 'completed');
  assert.equal(r1.message, 'vm-answer-1');
  assert.equal(r1.processReused, false);
  assert.equal(r2.status, 'completed');
  assert.equal(r2.message, 'vm-answer-2');
  assert.equal(r2.roundsUsed, 2);
  assert.equal(r2.sessionId, r1.sessionId);
  assert.equal(r2.processReused, true);

  const log = fx.readLog();
  const spawns = log.filter(e => e.type === 'spawn');
  const inputs = log.filter(e => e.type === 'input');
  assert.equal(spawns.length, 1, 'Expected 1 AGY spawn in restricted VM host');
  assert.equal(inputs.length, 2, 'Expected 2 user turns on same AGY in restricted VM host');
  await until(() => !alive(spawns[0].pid));
});

test('reusable desktop launch resolves real Node path past PATH shim before IPC spawn and fails closed on probe errors', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({
    turn1: { message: 'shim-answer-1' },
    turn2: { message: 'shim-answer-2' }
  });

  const runner = path.join(fx.tmp, 'restricted-shim-repl.mjs');
  fs.writeFileSync(runner, [
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    "import vm from 'node:vm';",
    "const allowedBuiltins = new Set(['node:child_process', 'node:crypto', 'node:fs', 'node:os', 'node:path', 'node:readline', 'node:url']);",
    "const context = vm.createContext({",
    "  URL, setTimeout, clearTimeout, setInterval, clearInterval, structuredClone,",
    "  console, process: undefined",
    "});",
    "const probeCalls = [];",
    "const spawnCalls = [];",
    "let probeMode = 'shim_ok';",
    "let lastProbedPath = null;",
    "const cache = new Map();",
    "async function loadModule(specifier, referrer) {",
    "  if (specifier.startsWith('node:')) {",
    "    if (!allowedBuiltins.has(specifier)) throw new Error('Forbidden builtin: ' + specifier);",
    "    if (cache.has(specifier)) return cache.get(specifier);",
    "    const ns = await import(specifier);",
    "    const keys = Object.keys(ns);",
    "    if (specifier === 'node:child_process') {",
    "      const realExecFileSync = ns.execFileSync;",
    "      const realSpawn = ns.spawn;",
    "      const wrappedExecFileSync = (file, args, opts) => {",
    "        probeCalls.push({",
    "          mode: probeMode, file, args: Array.isArray(args) ? [...args] : args,",
    "          timeout: opts?.timeout, shell: opts?.shell, windowsHide: opts?.windowsHide, encoding: opts?.encoding",
    "        });",
    "        if (probeMode === 'probe_throw') throw new Error('ETIMEDOUT simulated shim probe');",
    "        if (probeMode === 'probe_empty') return '   \\r\\n';",
    "        if (probeMode === 'probe_multiline') return process.execPath + '\\n' + process.execPath + '\\n';",
    "        if (probeMode === 'probe_relative') return 'node.exe\\r\\n';",
    "        if (probeMode === 'probe_missing') return path.join(task.cwd, 'missing-node.exe') + '\\r\\n';",
    "        if (probeMode === 'probe_directory') return task.cwd + '\\r\\n';",
    "        assert.equal(file, 'node', 'Probe must resolve PATH node');",
    "        const out = realExecFileSync(process.execPath, args, opts);",
    "        lastProbedPath = String(out).trim();",
    "        return lastProbedPath + '\\r\\n';",
    "      };",
    "      const wrappedSpawn = (file, args, opts) => {",
    "        const hasIpc = Array.isArray(opts?.stdio) && opts.stdio.includes('ipc');",
    "        spawnCalls.push({ mode: probeMode, file, args: Array.isArray(args) ? [...args] : args, hasIpc });",
    "        if (hasIpc && file === 'node') {",
    "          throw new Error('Shim regression: IPC spawn must never target PATH node');",
    "        }",
    "        return realSpawn(file, args, opts);",
    "      };",
    "      const wrappedDefault = { ...ns.default, execFileSync: wrappedExecFileSync, spawn: wrappedSpawn };",
    "      const overrides = { execFileSync: wrappedExecFileSync, spawn: wrappedSpawn, default: wrappedDefault };",
    "      const mod = new vm.SyntheticModule(keys, function() {",
    "        for (const k of keys) this.setExport(k, k in overrides ? overrides[k] : ns[k]);",
    "      }, { context, identifier: specifier });",
    "      cache.set(specifier, mod);",
    "      return mod;",
    "    }",
    "    const mod = new vm.SyntheticModule(keys, function() {",
    "      for (const k of keys) this.setExport(k, ns[k]);",
    "    }, { context, identifier: specifier });",
    "    cache.set(specifier, mod);",
    "    return mod;",
    "  }",
    "  if (!specifier.startsWith('.') && !specifier.startsWith('file:')) {",
    "    throw new Error('Module not found: ' + specifier);",
    "  }",
    "  const url = specifier.startsWith('file:') ? specifier : new URL(specifier, referrer).href;",
    "  if (cache.has(url)) return cache.get(url);",
    "  const source = fs.readFileSync(fileURLToPath(url), 'utf8');",
    "  const mod = new vm.SourceTextModule(source, {",
    "    context, identifier: url, initializeImportMeta(meta) { meta.url = url; }",
    "  });",
    "  cache.set(url, mod);",
    "  await mod.link((childSpec, ref) => loadModule(childSpec, ref.identifier));",
    "  return mod;",
    "}",
    "async function bounded(promise, ms, label, onTimeout) {",
    "  let timer;",
    "  try {",
    "    return await Promise.race([",
    "      promise,",
    "      new Promise((_, reject) => {",
    "        timer = setTimeout(() => {",
    "          try { onTimeout?.(); } catch {}",
    "          reject(new Error('Timed out after ' + ms + 'ms: ' + label));",
    "        }, ms);",
    "        timer.unref?.();",
    "      })",
    "    ]);",
    "  } finally {",
    "    clearTimeout(timer);",
    "  }",
    "}",
    "const { meta, task } = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "const entry = await loadModule(pathToFileURL(" + JSON.stringify(desktopScript) + ").href);",
    "await entry.evaluate();",
    "const desktop = entry.namespace;",
    "const run1 = desktop.launch(meta, task, { reuse: true });",
    "const r1 = (await bounded(run1.finished, 12000, 'shim run1', () => run1.cancel?.())).result;",
    "const run2 = desktop.launch(meta, { ...task, action: 'resume', resume: { ...r1.continuation, message: 'shim follow-up' } }, { reuse: true });",
    "const r2 = (await bounded(run2.finished, 12000, 'shim run2', () => run2.cancel?.())).result;",
    "await bounded(run2.close(), 5000, 'shim close', () => run2.cancel?.());",
    "const okProbeCount = probeCalls.length;",
    "const okSpawnCount = spawnCalls.length;",
    "const failureResults = [];",
    "for (const mode of ['probe_throw', 'probe_empty', 'probe_multiline', 'probe_relative', 'probe_missing', 'probe_directory']) {",
    "  probeMode = mode;",
    "  const probesBefore = probeCalls.length;",
    "  const spawnsBefore = spawnCalls.length;",
    "  let errorMessage = null;",
    "  try {",
    "    desktop.launch(meta, task, { reuse: true });",
    "  } catch (error) {",
    "    errorMessage = error.message;",
    "  }",
    "  failureResults.push({",
    "    mode,",
    "    errorMessage,",
    "    probeDelta: probeCalls.length - probesBefore,",
    "    spawnDelta: spawnCalls.length - spawnsBefore",
    "  });",
    "}",
    "console.log(JSON.stringify({ r1, r2, lastProbedPath, okProbeCount, okSpawnCount, probeCalls, spawnCalls, failureResults }));"
  ].join('\n'));

  const childEnv = { ...process.env, ...fx.env };
  delete childEnv.CODEX_GEMINI_CHILD;
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Shim resolution reuse check' };
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', runner], {
    cwd: fx.cwd,
    input: JSON.stringify({ meta: fx.meta(), task }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    env: childEnv
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const out = JSON.parse(result.stdout.trim());

  assert.equal(out.r1.status, 'completed');
  assert.equal(out.r1.message, 'shim-answer-1');
  assert.equal(out.r1.processReused, false);
  assert.equal(out.r2.status, 'completed');
  assert.equal(out.r2.message, 'shim-answer-2');
  assert.equal(out.r2.roundsUsed, 2);
  assert.equal(out.r2.sessionId, out.r1.sessionId);
  assert.equal(out.r2.processReused, true);

  assert.equal(out.okProbeCount, 1, 'Expected exactly 1 node probe across two reused turns');
  assert.equal(out.okSpawnCount, 1, 'Expected exactly 1 IPC spawn across two reused turns');
  const firstProbe = out.probeCalls[0];
  assert.equal(firstProbe.file, 'node');
  assert.deepEqual(firstProbe.args, ['-p', 'globalThis.process.execPath']);
  assert.equal(firstProbe.shell, false);
  assert.equal(firstProbe.windowsHide, true);
  assert.equal(firstProbe.encoding, 'utf8');
  assert.ok(Number.isInteger(firstProbe.timeout) && firstProbe.timeout > 0 && firstProbe.timeout <= 5000);

  const firstSpawn = out.spawnCalls[0];
  assert.equal(firstSpawn.hasIpc, true);
  assert.notEqual(firstSpawn.file, 'node');
  assert.ok(path.isAbsolute(firstSpawn.file));
  assert.equal(firstSpawn.file, out.lastProbedPath);

  for (const item of out.failureResults) {
    assert.match(item.errorMessage ?? '', /Failed to resolve real Node executable path/, item.mode);
    assert.equal(item.probeDelta, 1, item.mode + ' must not retry failed probe');
    assert.equal(item.spawnDelta, 0, item.mode + ' must never spawn IPC child');
  }

  const log = fx.readLog();
  const spawns = log.filter(e => e.type === 'spawn');
  const inputs = log.filter(e => e.type === 'input');
  assert.equal(spawns.length, 1, 'Expected 1 AGY spawn in shim VM host');
  assert.equal(inputs.length, 2, 'Expected 2 user turns on same AGY in shim VM host');
  await until(() => !alive(spawns[0].pid));
});

test('direct module import of runReadOnlyStream rejects unmanaged callers and child roles before taking slots', t => {
  const fx = createFixture(t);
  isolatedEnv(fx.env, () => {
    assert.throws(() => runReadOnlyStream(), /Internal Worker only/);
    assert.throws(() => runReadOnlyStream({ ipc: new EventEmitter() }), /Internal Worker only/);
    assert.throws(() => runReadOnlyStream({ spawnFn: () => { assert.fail('must not spawn'); } }), /Internal Worker only/);
  });

  for (const role of ['sdk', 'agy']) {
    isolatedEnv(fx.env, () => {
      process.env.CODEX_GEMINI_CHILD = role;
      assert.throws(() => runReadOnlyStream({
        spawnFn: () => { assert.fail('must not spawn'); },
        ipc: new EventEmitter()
      }), /cannot delegate/);
    });
  }

  // Confirm no concurrency slot was acquired or leaked by rejected calls.
  const verifySlots = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { acquireSlot } from " + JSON.stringify(stateModuleUrl) + ";",
    "const a = acquireSlot('gemini'); const b = acquireSlot('gemini'); a.release(); b.release();"
  ].join('\n')], { cwd: fx.tmp, windowsHide: true, encoding: 'utf8', env: { ...process.env, ...fx.env, NODE_OPTIONS: '' } });
  assert.equal(verifySlots.status, 0, verifySlots.stderr);
});

test('idle AGY self-exit evicts cached workflow so valid follow-up succeeds via cold one-shot without burning continuation', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({
    turn1: { message: 'first-before-exit', exitAfterMs: 120 }
  });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Idle self-exit recovery' };
  const run1 = fx.start(task, { reuse: true, idleTimeoutMs: 60000 });
  const first = await fx.drain(run1);
  assert.equal(first.result.status, 'completed');
  assert.equal(first.result.processReused, false);
  const firstPid = fx.readLog().find(e => e.type === 'spawn').pid;

  // Wait for AGY to self-exit and for the worker slot to be released without blocking desktop's event loop.
  await until(() => !alive(firstPid));
  const checkSlotsFreeAsync = () => new Promise(resolve => {
    const probe = spawn(process.execPath, ['--input-type=module', '-e', [
      "import { acquireSlot } from " + JSON.stringify(stateModuleUrl) + ";",
      "const a = acquireSlot('gemini'); const b = acquireSlot('gemini'); a.release(); b.release();"
    ].join('\n')], { cwd: fx.tmp, windowsHide: true, stdio: 'ignore', env: { ...process.env, ...fx.env, NODE_OPTIONS: '' } });
    t.after(() => {
      if (probe.exitCode === null && !probe.signalCode) {
        try { probe.kill(); } catch { /* ignore */ }
      }
    });
    probe.once('close', code => resolve(code === 0));
    probe.once('error', () => resolve(false));
  });
  for (let i = 0; i < 200; i++) {
    if (await checkSlotsFreeAsync()) break;
    if (i === 199) assert.fail('Timed out waiting for both worker slots to be released.');
    await wait(40);
  }

  // Dispatch Turn 2 immediately without fixed delay: whether idle_closed already
  // evicted the cache or is still in flight across IPC while workflow shuts down,
  // Turn 2 must safely fall back to cold one-shot with exactly one input per AGY.
  fx.setScenario({ turn1: { message: 'cold-fallback-success' } });
  const run2 = fx.start(
    { ...task, action: 'resume', resume: { ...first.result.continuation, message: 'Follow up after idle exit' } },
    { reuse: true, idleTimeoutMs: 60000 }
  );
  const second = await withTimeout(
    fx.drain(run2),
    15000,
    'idle AGY self-exit Turn 2 drain',
    () => { run2.cancel?.(); }
  );
  assert.equal(second.result.status, 'completed', JSON.stringify(second.result));
  assert.equal(second.result.message, 'cold-fallback-success');
  assert.equal(second.result.roundsUsed, 2);
  assert.equal(second.result.processReused, undefined);
  assert.equal(second.events.at(-1)?.type, 'completed');
  assert.equal(await run2.waitForEvent(), null);

  const log = fx.readLog();
  const spawns = log.filter(e => e.type === 'spawn');
  const inputs = log.filter(e => e.type === 'input');
  assert.equal(spawns.length, 2);
  assert.notEqual(spawns[1].pid, firstPid);
  assert.equal(inputs.length, 2);
  assert.equal(inputs.filter(e => e.pid === firstPid).length, 1);
  assert.equal(inputs.filter(e => e.pid === spawns[1].pid).length, 1);
});

test('closing managed worker stdin with live IPC terminates active and idle AGY and releases slots', windows, async t => {
  function assertTwoSlotsFree(fx) {
    const check = spawnSync(process.execPath, ['--input-type=module', '-e', [
      "import { acquireSlot } from " + JSON.stringify(stateModuleUrl) + ";",
      "const a = acquireSlot('gemini'); const b = acquireSlot('gemini'); a.release(); b.release();"
    ].join('\n')], { cwd: fx.tmp, windowsHide: true, encoding: 'utf8', env: { ...process.env, ...fx.env, NODE_OPTIONS: '' } });
    assert.equal(check.status, 0, check.stderr);
  }

  function makeWorkerRequest(cwd) {
    return {
      workflowMode: 'delegate', taskAction: 'analyze', mode: 'analyze',
      cwd, prompt: 'Check stdin disconnect', progress: true, readOnly: true,
      keepSkills: true, rawPrompt: false, capacityThreshold: 1,
      denyRules: ['command(regex:.*workflow\\.mjs.*)', 'command(regex:.*accept\\.mjs.*)']
    };
  }

  // Case 1: active hanging turn -> close ONLY stdin while keeping IPC open.
  {
    const fx = createFixture(t);
    fx.setScenario({ turn1: { mode: 'hang' } });
    const worker = spawn(process.execPath, [workerScript, '--codex-turn', fx.threadId, fx.turnId, '--reuse-readonly'], {
      cwd: fx.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, ...fx.env, CODEX_GEMINI_CHILD: 'worker' }
    });
    t.after(() => { try { worker.kill(); } catch {} });
    const messages = [];
    worker.on('message', msg => messages.push(msg));
    const closed = new Promise(resolve => worker.once('close', code => resolve(code)));
    worker.send({ type: 'run', requestId: 'req-hang', request: makeWorkerRequest(fx.cwd) });
    await until(() => fx.readLog().filter(e => e.type === 'input').length === 1);
    const agyPid = fx.readLog().find(e => e.type === 'spawn').pid;
    assert.ok(alive(agyPid));

    worker.stdin.end();
    const exitCode = await closed;
    assert.notEqual(exitCode, 0);
    await until(() => !alive(agyPid));
    const reply = messages.find(m => m.type === 'result' && m.requestId === 'req-hang');
    assert.ok(reply && reply.result.ok === false && reply.reusable === false, JSON.stringify(messages));
    assertTwoSlotsFree(fx);
  }

  // Case 2: idle after turn 1 -> close ONLY stdin while keeping IPC open.
  {
    const fx = createFixture(t);
    fx.setScenario({ turn1: { message: 'done-before-stdin-close' } });
    const worker = spawn(process.execPath, [workerScript, '--codex-turn', fx.threadId, fx.turnId, '--reuse-readonly'], {
      cwd: fx.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, ...fx.env, CODEX_GEMINI_CHILD: 'worker' }
    });
    t.after(() => { try { worker.kill(); } catch {} });
    const resultPromise = new Promise(resolve => {
      worker.on('message', msg => { if (msg.type === 'result') resolve(msg); });
    });
    const closed = new Promise(resolve => worker.once('close', code => resolve(code)));
    worker.send({ type: 'run', requestId: 'req-idle', request: makeWorkerRequest(fx.cwd) });
    const first = await resultPromise;
    assert.equal(first.reusable, true);
    const agyPid = fx.readLog().find(e => e.type === 'spawn').pid;
    assert.ok(alive(agyPid));

    worker.stdin.end();
    await closed;
    await until(() => !alive(agyPid));
    assertTwoSlotsFree(fx);
  }
});

test('missing result payload and non-capacity terminal error fail promptly without replay and release resources', windows, async t => {
  for (const mode of ['missing_result_payload', 'terminal_error']) {
    const fx = createFixture(t);
    fx.setScenario({ turn1: { mode } });
    const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Protocol error: ' + mode };
    const res = await fx.drain(fx.start(task, { reuse: true }));
    assert.equal(res.result.status, 'failed', mode + ': ' + JSON.stringify(res.result));
    assert.equal(res.result.continuation, undefined);
    const log = fx.readLog();
    const spawns = log.filter(e => e.type === 'spawn');
    const inputs = log.filter(e => e.type === 'input');
    assert.equal(spawns.length, 1);
    assert.equal(inputs.length, 1);
    await until(() => !alive(spawns[0].pid));
    const slots = spawnSync(process.execPath, ['--input-type=module', '-e', [
      "import { acquireSlot } from " + JSON.stringify(stateModuleUrl) + ";",
      "const a = acquireSlot('gemini'); const b = acquireSlot('gemini'); a.release(); b.release();"
    ].join('\n')], { cwd: fx.tmp, windowsHide: true, encoding: 'utf8', env: { ...process.env, ...fx.env, NODE_OPTIONS: '' } });
    assert.equal(slots.status, 0, slots.stderr);
  }
});

test('premature AGY stdout EOF while process remains alive fails promptly and cleans up process and slot', windows, async t => {
  const fx = createFixture(t);
  fx.setScenario({ turn1: { mode: 'stdout_eof_alive' } });
  const task = { mode: 'delegate', action: 'analyze', cwd: fx.cwd, goal: 'Premature stdout EOF' };
  const run = fx.start(task, { reuse: true });
  const res = await withTimeout(
    fx.drain(run),
    15000,
    'premature AGY stdout EOF drain',
    () => { run.cancel?.(); }
  );
  assert.equal(res.result.status, 'failed', JSON.stringify(res.result));
  assert.equal(res.result.continuation, undefined);
  assert.ok(
    Array.isArray(res.result.worker?.errors) &&
    res.result.worker.errors.includes('AGY stdout closed before completing the turn.'),
    JSON.stringify(res.result.worker)
  );
  const log = fx.readLog();
  const spawns = log.filter(e => e.type === 'spawn');
  const inputs = log.filter(e => e.type === 'input');
  const eofEvents = log.filter(e => e.type === 'stdout_eof_injected');
  assert.equal(spawns.length, 1);
  assert.equal(inputs.length, 1);
  assert.equal(eofEvents.length, 1, JSON.stringify(log));
  assert.equal(eofEvents[0].pid, spawns[0].pid);
  assert.equal(eofEvents[0].alive, true);
  assert.equal(eofEvents[0].exitCode, null);
  assert.equal(eofEvents[0].signalCode, null);
  assert.equal(eofEvents[0].stdinWritable, true);
  await until(() => !alive(spawns[0].pid));
  const slots = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { acquireSlot } from " + JSON.stringify(stateModuleUrl) + ";",
    "const a = acquireSlot('gemini'); const b = acquireSlot('gemini'); a.release(); b.release();"
  ].join('\n')], { cwd: fx.tmp, windowsHide: true, encoding: 'utf8', env: { ...process.env, ...fx.env, NODE_OPTIONS: '' } });
  assert.equal(slots.status, 0, slots.stderr);
});
