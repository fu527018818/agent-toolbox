import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKER_PREAMBLE,
  buildGeminiInvocation,
  parseStreamJsonOutput,
  runGemini
} from '../scripts/run-gemini.mjs';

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
    assert.ok(analyzeSettings.permissions.allow.some(r => r.includes('git')));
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
    assert.equal(execute.effort, 'max');
    assert.equal(execute.readOnly, false);
    assert.equal(execute.args[execute.args.indexOf('--mode') + 1], 'accept-edits');
    assert.equal(execute.args[execute.args.indexOf('--model') + 1], 'gemini-4-neon-high');
    assert.equal(execute.args[execute.args.indexOf('--json-schema') + 1], '{"type":"object"}');
    assert.ok(execute.args.includes('--add-dir'));
    const executeSettings = getSettings(execute.args);
    assert.equal(executeSettings.toolPermission, 'always-proceed');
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

    const reviewCommit = buildGeminiInvocation({ mode: 'review', cwd: tmp, review: { commit: 'abc1234' } });
    assert.match(reviewCommit.stdinPrompt, /git show abc1234/);

    const resumeWrite = buildGeminiInvocation({
      mode: 'resume',
      cwd: tmp,
      sessionId: '055a398f-db14-4c5f-abbb-1bf03f8120a7',
      prompt: 'Run tests.'
    });
    assert.equal(resumeWrite.effort, 'max');
    assert.equal(resumeWrite.readOnly, false);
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
        spawnFn: (_cmd, _args, spawnOpts) => spawn(process.execPath, [mockScript], spawnOpts)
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

test('runGemini dryRun returns resolved invocation without spawning agy', async () => {
  const res = await runGemini({ mode: 'analyze', prompt: 'Inspect files.', dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.mode, 'analyze');
  assert.equal(res.readOnly, true);
  assert.ok(Array.isArray(res.args));
});

test('CLI executes main() when invoked through a directory junction/symlink', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-worker-link-'));
  const skillDir = fileURLToPath(new URL('../', import.meta.url));
  const linkedDir = path.join(tmp, 'gemini-worker');
  try {
    await fs.symlink(skillDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    const out = execFileSync(process.execPath, [path.join(linkedDir, 'scripts', 'run-gemini.mjs')], {
      input: JSON.stringify({ mode: 'analyze', prompt: 'Ping', dryRun: true }),
      encoding: 'utf8',
      windowsHide: true
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
