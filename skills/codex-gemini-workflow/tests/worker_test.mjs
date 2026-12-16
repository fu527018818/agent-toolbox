import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import { windowsAgyEnv } from '../worker/spawn-agy.mjs';
import {
  WORKER_PREAMBLE,
  buildGeminiInvocation,
  parseStreamJsonOutput,
  runGemini
} from '../worker/run-gemini.mjs';

const cetFailure = { status: 2148734214, stderr: "Fatal error. Your Windows doesn't fully support CET." };
const systemShell = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0';

test('AGY probes absolute PATH entries silently and removes only CET failures from its own environment', () => {
  const env = Object.freeze({
    Path: 'C:\\Git;"C:\\Runtime Tools";C:/RUNTIME TOOLS/;;' + systemShell,
    SystemRoot: 'D:\\Windows', PathExt: '.EXE;.CMD', KEEP: 'yes'
  });
  const calls = [];
  const next = windowsAgyEnv(env, file => file.toLowerCase().includes('runtime tools'), (file, args, options) => {
    calls.push(file);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 3000);
    assert.deepEqual(args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0']);
    if (file.endsWith('pwsh.exe')) return cetFailure;
    assert.equal(options.env.Path, 'C:\\Git;;' + systemShell);
    return { status: 0 };
  });
  assert.deepEqual(calls, ['C:\\Runtime Tools\\pwsh.exe', systemShell + '\\powershell.exe']);
  assert.deepEqual(next, { ...env, Path: 'C:\\Git;;' + systemShell });
});

test('Windows PowerShell can resolve bare executable names when the parent omits PATHEXT', () => {
  const env = { PATH: 'C:\\PS;' + systemShell, SYSTEMROOT: 'D:\\Windows' };
  const next = windowsAgyEnv(env, file => file === 'C:\\PS\\pwsh.exe', file =>
    file.endsWith('pwsh.exe') ? cetFailure : { status: 0 });
  assert.equal(next.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal(env.PATHEXT, undefined);
});

test('AGY supplies missing PATHEXT without requiring a CET fallback', () => {
  const env = Object.freeze({ Path: 'C:\\Git;C:\\PS' });
  const expected = { ...env, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const unexpected = () => assert.fail('unexpected probe');
  assert.deepEqual(windowsAgyEnv({}, unexpected, unexpected), { PATHEXT: expected.PATHEXT });
  assert.deepEqual(windowsAgyEnv(env, () => false), expected);
  assert.deepEqual(windowsAgyEnv(env, () => true, () => ({ status: 0 })), expected);
  assert.deepEqual(windowsAgyEnv(env, () => true, () => ({ status: 1 })), expected);
  assert.equal(env.PATHEXT, undefined);
});

test('AGY keeps configured PathExt and PATH when no shell replacement succeeds or is needed', () => {
  const env = { PATH: '.;C:\\PS;' + systemShell, SYSTEMROOT: 'D:\\Windows', PathExt: '.EXE;.CUSTOM' };
  const unexpected = () => assert.fail('unexpected probe');
  assert.equal(windowsAgyEnv(env, () => false, unexpected), env);
  for (const result of [
    { status: 0 }, { status: 1, stderr: 'other error' }, { status: null, error: new Error('timeout') }
  ]) {
    const next = windowsAgyEnv(env, () => true, file => {
      assert.equal(file, 'C:\\PS\\pwsh.exe');
      return result;
    });
    assert.equal(next, env);
  }
  assert.equal(windowsAgyEnv(env, file => file === 'C:\\PS\\pwsh.exe',
    file => file.endsWith('pwsh.exe') ? cetFailure : { status: 1 }), env);
});

test('AGY keeps the next working pwsh and all later PATH entries', () => {
  const env = { PATH: 'C:\\broken;C:\\healthy;C:\\other' };
  const calls = [];
  const result = windowsAgyEnv(env, () => true, file => {
    calls.push(file);
    return calls.length === 1 ? cetFailure : { status: 0 };
  });
  assert.deepEqual(calls, ['C:\\broken\\pwsh.exe', 'C:\\healthy\\pwsh.exe']);
  assert.equal(result.PATH, 'C:\\healthy;C:\\other');
  assert.equal(result.PATHEXT, '.COM;.EXE;.BAT;.CMD');
});

test('buildGeminiInvocation builds isolated stream-json invocations across all four modes', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-worker-inv-'));
  try {
    const getSettings = (args) => {
      const idx = args.indexOf('--settings');
      assert.ok(idx !== -1, 'Expected --settings in args');
      return JSON.parse(args[idx + 1]);
    };

    const analyze = buildGeminiInvocation({ mode: 'analyze', cwd: tmp, prompt: 'Read README.' });
    assert.equal(analyze.command, 'agy');
    assert.equal(analyze.effort, 'medium');
    assert.equal(analyze.readOnly, true);
    assert.equal(analyze.capacityThreshold, 2);
    assert.equal(analyze.args.includes('--model'), false);
    assert.equal(analyze.args.includes('--mode'), false);
    assert.ok(analyze.args.includes('--sandbox'));
    assert.ok(analyze.args.includes('--disable-slash-commands'));
    assert.equal(analyze.args[analyze.args.indexOf('--effort') + 1], 'medium');
    const analyzeSettings = getSettings(analyze.args);
    assert.equal(analyzeSettings.notifications, false);
    assert.equal(analyzeSettings.disableSlashCommands, true);
    assert.equal(analyzeSettings.artifactReviewPolicy, 'always-proceed');
    assert.equal(analyzeSettings.allowNonWorkspaceAccess, false);
    assert.equal(analyzeSettings.enableTerminalSandbox, true);
    assert.equal(analyzeSettings.toolPermission, undefined);
    assert.ok(analyzeSettings.permissions.deny.includes('write_file(*)'));
    assert.ok(analyzeSettings.permissions.deny.includes('command(codex)'));
    assert.ok(analyzeSettings.permissions.deny.includes('command(agy)'));
    assert.ok(analyzeSettings.permissions.deny.includes('mcp(*)'));
    assert.deepEqual(analyzeSettings.permissions.allow, ['command(*)']);
    assert.match(analyze.stdinPrompt, /Priority order: \(1\) explicit goals, scope, constraints, and decisions in this prompt > \(2\) repository AGENTS\.md > \(3\) installed or repository skills/);
    assert.match(analyze.stdinPrompt, /Never invoke recursive delegation skills/);
    const analyzePayload = JSON.parse(analyze.stdinPayload.trim());
    assert.equal(analyzePayload.event, 'user');
    assert.equal(analyzePayload.message.content, analyze.stdinPrompt);

    const execute = buildGeminiInvocation({
      mode: 'execute',
      cwd: tmp,
      prompt: 'Edit src/a.js.',
      model: 'gemini-4-neon-high',
      addDir: [path.join(tmp, 'extra')],
      outputSchema: '{"type":"object"}',
      keepMcp: true,
      denyRules: ['command(rm -rf)']
    });
    assert.equal(execute.effort, null);
    assert.equal(execute.args.includes('--effort'), false);
    assert.equal(execute.readOnly, false);
    assert.doesNotMatch(execute.stdinPrompt, /cmd \/c/);
    assert.equal(execute.args[execute.args.indexOf('--mode') + 1], 'accept-edits');
    assert.equal(execute.args[execute.args.indexOf('--model') + 1], 'gemini-4-neon-high');
    assert.equal(execute.args[execute.args.indexOf('--json-schema') + 1], '{"type":"object"}');
    assert.ok(execute.args.includes('--add-dir'));
    const executeSettings = getSettings(execute.args);
    assert.equal(executeSettings.toolPermission, 'always-proceed');
    assert.equal(executeSettings.permissions.allow, undefined);
    assert.equal(executeSettings.permissions.deny.includes('write_file(*)'), false);
    assert.equal(executeSettings.permissions.deny.includes('mcp(*)'), false);
    assert.ok(executeSettings.permissions.deny.includes('command(codex)'));
    assert.ok(executeSettings.permissions.deny.includes('command(rm -rf)'));

    const reviewBase = buildGeminiInvocation({
      mode: 'review',
      cwd: tmp,
      review: { base: 'main', title: 'Auth refactor' },
      prompt: 'Check for regressions.'
    });
    assert.equal(reviewBase.effort, 'high');
    assert.equal(reviewBase.readOnly, true);
    assert.equal(reviewBase.args.includes('--mode'), false);
    assert.ok(getSettings(reviewBase.args).permissions.deny.includes('write_file(*)'));
    assert.match(reviewBase.stdinPrompt, /Review title: Auth refactor/);
    assert.match(reviewBase.stdinPrompt, /git diff main\.\.\.HEAD/);
    assert.match(reviewBase.stdinPrompt, /Review focus:\nCheck for regressions\./);

    const reviewDefault = buildGeminiInvocation({ mode: 'review', cwd: tmp });
    assert.match(reviewDefault.stdinPrompt, /uncommitted working-tree and staged changes/);
    assert.match(reviewDefault.stdinPrompt, /Run each Git command directly.*Do not wrap commands in `cmd \/c`/);

    const reviewCommit = buildGeminiInvocation({ mode: 'review', cwd: tmp, review: { commit: 'abc1234' } });
    assert.match(reviewCommit.stdinPrompt, /git show abc1234/);

    const resumeWrite = buildGeminiInvocation({
      readOnly: false,
      mode: 'resume',
      cwd: tmp,
      sessionId: '055a398f-db14-4c5f-abbb-1bf03f8120a7',
      prompt: 'Run tests.'
    });
    assert.equal(resumeWrite.effort, null);
    assert.equal(resumeWrite.args.includes('--effort'), false);
    assert.equal(resumeWrite.readOnly, false);
    assert.equal(getSettings(resumeWrite.args).permissions.allow, undefined);
    assert.equal(resumeWrite.args[resumeWrite.args.indexOf('--conversation') + 1], '055a398f-db14-4c5f-abbb-1bf03f8120a7');
    assert.equal(resumeWrite.args[resumeWrite.args.indexOf('--mode') + 1], 'accept-edits');

    const resumeReadOnly = buildGeminiInvocation({
      mode: 'resume',
      cwd: tmp,
      sessionId: '055a398f-db14-4c5f-abbb-1bf03f8120a7',
      readOnly: true,
      prompt: 'Check callers too.'
    });
    assert.equal(resumeReadOnly.readOnly, true);
    assert.equal(resumeReadOnly.args.includes('--mode'), false);
    assert.ok(getSettings(resumeReadOnly.args).permissions.deny.includes('write_file(*)'));

    const noSkills = buildGeminiInvocation({ mode: 'analyze', cwd: tmp, prompt: 'Mechanical sweep.', keepSkills: false });
    assert.match(noSkills.stdinPrompt, /Follow engineering rules in the repository AGENTS\.md, but never discover, read, load, or apply any skills/);

    const raw = buildGeminiInvocation({ mode: 'analyze', cwd: tmp, prompt: 'Raw task.', rawPrompt: true });
    assert.equal(raw.stdinPrompt, 'Raw task.');
    assert.equal(raw.stdinPrompt.includes(WORKER_PREAMBLE), false);

    assert.throws(() => buildGeminiInvocation({ mode: 'resume', cwd: tmp, prompt: 'hi' }), /explicit sessionId/);
    assert.throws(() => buildGeminiInvocation({ mode: 'resume', cwd: tmp, sessionId: '--continue', prompt: 'hi' }), /explicit sessionId/);
    assert.throws(() => buildGeminiInvocation({ mode: 'resume', cwd: tmp, sessionId: '-c', prompt: 'hi' }), /explicit sessionId/);
    assert.throws(() => buildGeminiInvocation({ mode: 'resume', cwd: tmp, sessionId: '--last', prompt: 'hi' }), /explicit sessionId/);
    assert.throws(() => buildGeminiInvocation({ mode: 'analyze', cwd: tmp, prompt: 'hi', dangerouslyBypass: true }), /disabled/);
    assert.throws(() => buildGeminiInvocation({ mode: 'review', cwd: tmp, review: { uncommitted: true, base: 'main' } }), /at most one/);
    assert.throws(() => buildGeminiInvocation({ mode: 'invalid', cwd: tmp, prompt: 'hi' }), /Invalid mode/);
    assert.throws(() => buildGeminiInvocation({ mode: 'analyze', cwd: tmp, effort: 'turbo', prompt: 'hi' }), /Invalid effort/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('read-only analysis, review and resume auto-approve the terminal and keep explicit denials', () => {
  for (const mode of ['analyze', 'review', 'resume']) {
    const { args, stdinPrompt } = buildGeminiInvocation({
      mode, workflowMode: 'delegate', prompt: 'Find the common ancestor.',
      ...(mode === 'resume' && { sessionId: 'test-session', readOnly: true })
    });
    assert.match(stdinPrompt, /This task is read-only.*Use Git only for inspection/, mode);
    assert.match(stdinPrompt, /Run each Git command directly/, mode);
    const { permissions, toolPermission, enableTerminalSandbox, allowNonWorkspaceAccess } =
      JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(toolPermission, undefined);
    assert.equal(enableTerminalSandbox, true);
    assert.equal(allowNonWorkspaceAccess, false);
    assert.ok(args.includes('--sandbox') && !args.includes('--dangerously-skip-permissions'));
    assert.deepEqual(permissions.allow, ['command(*)']);
    for (const rule of ['write_file(*)', 'edit_file(*)', 'mcp(*)', 'command(agy)', 'command(codex)']) {
      assert.ok(permissions.deny.includes(rule), mode + ' should deny ' + rule);
    }
    const blocked = permissions.deny.filter(rule => rule.startsWith('command(regex:'))
      .map(rule => new RegExp(rule.slice('command(regex:'.length, -1)));
    for (const command of [
      'git --no-pager log', 'git diff --stat', 'git grep -n FSelect -- packages',
      'Get-ChildItem -Recurse -File packages\\components\\src | Select-Object -ExpandProperty FullName',
      'Get-Content "文档 目录\\示例.md" | Select-Object -Skip 10 -First 20',
      'rg -n -C 5 -g "*.vue" "FSelect|FInput" packages', 'rg --files -g "*.ts"'
    ]) {
      assert.ok(!blocked.some(rule => rule.test(command)), mode + ' should allow ' + command);
    }
    for (const command of [
      'git diff --output=x', 'git diff --ext-diff', 'codex exec task', 'agy.exe -p task',
      'node worker/run-gemini.mjs', 'node worker/run-codex.mjs'
    ]) {
      assert.ok(blocked.some(rule => rule.test(command)), mode + ' should deny ' + command);
    }
    assert.match(stdinPrompt, /rg.*PowerShell/);
  }
});

test('execute and resume follow AGY unless a supported effort is explicitly requested', async () => {
  for (const mode of ['execute', 'resume']) {
    const request = { mode, sessionId: 'test-session', prompt: 'Check.', dryRun: true };
    const auto = await runGemini(request);
    assert.equal(auto.effort, null);
    assert.equal(auto.args.includes('--effort'), false);
    assert.equal(auto.args.includes('--model'), false);
    const explicit = await runGemini({ ...request, effort: 'xhigh' });
    assert.equal(explicit.args[explicit.args.indexOf('--effort') + 1], 'xhigh');
    await assert.rejects(runGemini({ ...request, effort: 'max' }), /Invalid effort/);
  }
});

test('parseStreamJsonOutput extracts conversation_id, response, usage, structured_output, deniedActions, and errors', () => {
  const sample = [
    JSON.stringify({ event: 'init', conversation_id: 'cid-123', init: { cwd: '/tmp' } }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'cid-123',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { error: { type: 'TOOL_ERROR', message: 'permission denied' } }
      }
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'cid-123',
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: 'partial '
      }
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'cid-123',
        status: 'SUCCESS',
        response: '{"ok":true}\n',
        structured_output: { ok: true },
        num_turns: 1,
        usage: { input_tokens: 1000, output_tokens: 42, total_tokens: 1042 },
        denied_actions: [{ action: 'command', display_name: 'Bash' }]
      }
    })
  ].join('\n');

  const parsed = parseStreamJsonOutput(sample);
  assert.equal(parsed.sessionId, 'cid-123');
  assert.equal(parsed.toolCalls, 1);
  assert.equal(parsed.status, 'SUCCESS');
  assert.equal(parsed.lastMessage, '{"ok":true}');
  assert.deepEqual(parsed.structuredOutput, { ok: true });
  assert.equal(parsed.numTurns, 1);
  assert.deepEqual(parsed.usage, { input_tokens: 1000, output_tokens: 42, total_tokens: 1042 });
  assert.deepEqual(parsed.deniedActions, [{ action: 'command', display_name: 'Bash' }]);
  assert.deepEqual(parsed.errors, ['permission denied']);
});

test('runGemini aborts immediately on repeated capacity errors and ignores quoted text in agent_response', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-worker-cap-'));
  try {
    const mockScript = path.join(tmp, 'mock-agy.mjs');
    await fs.writeFile(mockScript, [
      'console.log(JSON.stringify({ event: "init", conversation_id: "cid-cap", init: {} }));',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Quoting Selected model is at capacity should not count." } }));',
      'console.log(JSON.stringify({ event: "error", message: "Selected model is at capacity. Please try again later." }));',
      'console.log(JSON.stringify({ event: "error", message: "Selected model is at capacity. Please try again later." }));',
      'setTimeout(() => {}, 60000);'
    ].join('\n'));

    const started = Date.now();
    const res = await runGemini(
      { mode: 'analyze', cwd: tmp, prompt: 'Test capacity abort.' },
      process.env,
      {
        spawnFn: (_cmd, _args, spawnOpts) => {
          assert.equal(spawnOpts.windowsHide, true);
          return spawn(process.execPath, [mockScript], spawnOpts);
        }
      }
    );
    const elapsed = Date.now() - started;
    assert.equal(res.ok, false);
    assert.equal(res.abortedReason, 'model_at_capacity');
    assert.equal(res.capacityErrorCount, 2);
    assert.equal(res.sessionId, 'cid-cap');
    assert.ok(elapsed < 10000, `Expected immediate abort, took ${elapsed} ms`);
    assert.ok(res.errors.some(e => /capacity/i.test(e)));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
