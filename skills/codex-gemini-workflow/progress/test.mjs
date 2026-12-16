import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { exerciseWidget } from './test-widget.mjs';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createProgress, progressDirectory, readProgress } from '../scripts/progress.mjs';
import { activityData, eventStream } from '../scripts/events.mjs';
import { commandOperation } from '../scripts/activity.mjs';
import { describeTool } from '../scripts/progress-text.mjs';
import { geminiAdapter } from '../worker/gemini-adapter.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-progress-test-'));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('one summary per step, no raw command, workspace escape, secrets or late success', () => {
  const events = [];
  const result = {};
  function step(index, name, parameters, state = 'DONE', more = {}) {
    const step_update = { step_index: index, state, tool_info: { name, parameters, output: 'PRIVATE', ...more } };
    geminiAdapter.consume(result, { event: 'step_update', step_update }, v => events.push(activityData(v)), process.cwd());
  }
  step(1, 'read_file', { Path: path.join(process.cwd(), 'src', 'entry.ts') }, 'ACTIVE');
  step(1, 'read_file', { Path: 'src/entry.ts' }, 'ACTIVE');
  step(1, 'read_file', {});
  step(1, 'read_file', { Path: 'src/entry.ts' });
  step(2, 'edit_file', { TargetFile: 'src/Dialog.vue', content: 'PRIVATE' });
  step(3, 'view_file', { AbsolutePath: '../PRIVATE.ts' });
  step(4, 'read_file', { Path: '.env' });
  step(5, 'read_file', { Path: 'credentials.ts' });
  step(6, 'run_command', { CommandLine: 'rg PRIVATE' });
  step(7, 'run_command', { CommandLine: 'node --test PRIVATE' }, 'DONE', { exit_code: 1 });
  step(7, 'run_command', { CommandLine: 'node --test PRIVATE' });
  step(8, 'PRIVATE', { Path: 'PRIVATE.ts' });
  assert.deepEqual(events.map(e => e.tool), ['read', 'read', 'edit', 'read', 'read', 'read', 'search', 'test', 'other']);
  assert.deepEqual(events.flatMap(e => e.file ?? []), ['entry.ts', 'entry.ts', 'Dialog.vue']);
  assert.equal(events[7].status, 'failed');
  assert.equal(result.toolCalls, 8);
  assert.equal(result.toolFailures, 1);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|credentials|\.env|CommandLine|output/);
});

test('operations, plan changes and outcomes use fixed labels without copying arguments or output', () => {
  const events = [], result = {};
  const tool = (step_index, name, parameters, info = {}, state = 'DONE') => {
    const step_update = { step_index, state, tool_info: { name, parameters, ...info } };
    geminiAdapter.consume(result, { event: 'step_update', step_update },
      data => events.push(activityData(data)), process.cwd());
    return describeTool(events.at(-1)).text;
  };
  assert.equal(commandOperation('cmd.exe /c "git diff -- PRIVATE"'), 'diff');
  assert.equal(commandOperation('npm run typecheck'), 'typecheck');
  assert.equal(commandOperation('pnpm exec vitest run'), 'vitest');
  assert.equal(commandOperation('some PRIVATE'), undefined);
  assert.match(tool(1, 'grep_search', { Query: 'defaultPRIVATE', SearchPath: 'src/Line.ts' },
    { output: { match_count: 0, text: 'PRIVATE' } }), /Line.ts.*默认值.*没有匹配/);
  assert.match(tool(2, 'find_by_name', { query: 'PRIVATE' }, { match_count: 4 }), /查找文件.*4 处匹配/);
  assert.equal(tool(3, 'run_command', { CommandLine: 'node --test PRIVATE' }), '已运行 Node.js 测试');
  assert.equal(tool(4, 'run_command', { CommandLine: 'npm run typecheck' }, { exit_code: 0 }), '已运行类型检查');
  assert.match(tool(5, 'run_command', { CommandLine: 'rg PRIVATE' }, { exit_code: 1 }), /没有匹配结果/);
  const parameters = { steps: [
    { step: '排查 PRIVATE', status: 'completed' }, { step: '编写回归测试 PRIVATE', status: 'in_progress' },
    { step: '修复 PRIVATE', status: 'pending' }
  ] };
  tool(6, 'update_steps', JSON.stringify(parameters), {}, 'ACTIVE');
  assert.match(tool(6, 'update_steps', {}), /已完成 1\/3 步.*编写回归测试/);
  assert.deepEqual(events.at(-1).plan, [
    { state: 'done', operation: 'investigate' }, { state: 'active', operation: 'regression' },
    { state: 'pending', operation: 'fix' }
  ]);
  assert.match(tool(7, 'update_steps', { Steps: ['PRIVATE'] }), /共 1 步/);
  assert.ok(!events.at(-1).plan);
  const command = { CommandLine: 'npm test PRIVATE' };
  tool(8, 'run_command', command, { exit_code: 2 });
  tool(9, 'run_command', command);
  assert.equal(events.at(-1).recovered, undefined);
  tool(10, 'run_command', command, { exit_code: 0 });
  assert.deepEqual(events.at(-1).recovered, [8]);
  assert.equal(commandOperation('rg -n defaultValue src'), 'defaults');
  events.push(activityData({ tool: 'steps', operation: ['diff', 'PRIVATE'], cause: 'PRIVATE', plan: [
    { state: 'done', operation: 'review', description: 'PRIVATE' }] }));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|CommandLine|description|output/);
});

test('AGY titles retain specific wording, redact unsafe text and label downstream sources', t => {
  const dir = temp(t), result = {}, events = [];
  const report = value => events.push(activityData(value));
  const steps = [
    { status: 'done', title: '分析颜色读取路径' },
    { status: 'in_progress', title: '修复 Line 默认颜色的更新逻辑' },
    { status: 'pending', title: '验证 C:/PRIVATE/config.ts' }
  ];
  const step_update = { step_index: 1, state: 'DONE', tool_info: { name: 'update_steps', parameters: { steps } } };
  geminiAdapter.consume(result, { event: 'step_update', step_update }, report, process.cwd());
  assert.equal(events[0].plan[1].title, steps[1].title);
  assert.equal(events[0].plan[2].operation, 'verify');
  assert.match(describeTool(events[0]).text, /已完成 1\/3 步，正在修复 Line 默认颜色的更新逻辑/);
  for (const focus of ['git diff --private', 'token ABC', 'abc\nmore', 'a'.repeat(100), 'key=value', 'user@mail.com']) {
    assert.equal(activityData({ tool: 'steps', focus }).focus, undefined);
  }
  geminiAdapter.consume(result, { event: 'step_update', step_update: { step_index: 2, state: 'DONE',
    tool_info: { name: 'read_file', parameters: { Path: path.join(dir, 'Line.ts') } } } }, report, process.cwd(), [dir]);
  assert.equal(events[1].file, 'Line.ts');
  geminiAdapter.consume(result, { event: 'step_update', step_update: { step_index: 3, state: 'ERROR',
    tool_info: { name: 'read_file', parameters: { Path: 'AGENTS.md' }, error: { message: 'file does not exist' } } } },
    report, process.cwd());
  assert.equal(describeTool(events[2]).issue.reason, '找不到文件或目录');
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|config.ts/);
});

test('issues survive log eviction and recover only on a later identical call in the same turn', t => {
  const dir = temp(t), card = createProgress('t', process.cwd(), dir);
  const emit = eventStream(randomUUID(), event => card.update(event));
  emit('workflow_started', 'workflow', 0, { mode: 'delegate', action: 'analyze' });
  emit('stage_started', 'execute', 1, { readOnly: true }, 'gemini');
  const result = {};
  function read(step_index, file, error, state = error ? 'ERROR' : 'DONE') {
    const step_update = { step_index, state, tool_info: { name: 'read_file', parameters: { Path: file }, error } };
    geminiAdapter.consume(result, { event: 'step_update', step_update }, value =>
      emit('activity', 'execute', 1, activityData(value), 'gemini'), process.cwd());
  }
  read(0, 'src/index.ts', { message: 'ENOENT PRIVATE' });
  read(0, 'src/index.ts');
  read(1, 'other/index.ts');
  read(2, 'src/view.ts', { code: 'EACCES', message: 'PRIVATE' });
  read(3, 'src/view.ts', null, 'ACTIVE');
  read(3, 'src/view.ts');
  for (let i = 4; i < 23; i++) read(i, 'src/next.ts');
  card.update({ type: 'needs_review', stage: 'inspect', source: 'workflow', round: 1, data: {} },
    { status: 'needs_review', reason: 'PRIVATE', worker: { deniedActions: ['PRIVATE'] } });
  const view = readProgress(card.id, dir);
  assert.equal(view.failures, 2);
  assert.equal(view.log.length, 12);
  assert.equal(view.log.some(row => row.failed), false);
  assert.deepEqual(view.issues.map(issue => [issue.reason, issue.recovered]), [
    ['访问被拒绝', true], ['找不到文件或目录', false]
  ]);
  assert.ok(view.issues.every(item => item.impact));
  assert.match(view.notice, /权限被拒绝.*复核/);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE|other\/|src\//);
});

test('diagnostic calls do not displace useful activity or leave a failed operation running', t => {
  const dir = temp(t), card = createProgress('t', process.cwd(), dir);
  const emit = eventStream(randomUUID(), event => card.update(event));
  emit('workflow_started', 'workflow', 0, { mode: 'delegate', action: 'execute' });
  emit('stage_started', 'execute', 1, {}, 'gemini');
  const activity = data => emit('activity', 'execute', 1, data, 'gemini');
  activity({ step: 1, tool: 'edit', file: 'palette.ts', status: 'completed' });
  for (let step = 2; step < 16; step++) activity({ step, tool: 'command', status: 'completed' });
  activity({ step: 16, tool: 'search', matches: 0, status: 'completed' });
  activity({ step: 17, tool: 'read', file: 'AGENTS.md', status: 'in_progress' });
  activity({ step: 17, tool: 'read', file: 'AGENTS.md', status: 'failed', cause: 'missing' });
  emit('checks_completed', 'checks', 1, { files: 1, checks: 2, failed: 1 }, 'gemini');
  card.update({ type: 'needs_review', source: 'workflow', round: 1, data: {} },
    { status: 'needs_review', stage: 'execute', changedFiles: ['palette.ts'] });
  const view = readProgress(card.id, dir);
  assert.deepEqual(view.recent.map(row => row.label), ['结果', '检查', '编辑', '开始']);
  assert.match(view.recent[1].text, /1 项失败/);
  assert.match(view.recent[2].text, /palette.ts/);
  assert.match(view.notice, /等待 Codex 复核/);
  assert.equal(view.log[0].failed, true);
  assert.equal(view.issues[0].reason, '找不到文件或目录');
});

test('rework resets later steps and a user decision is distinct from a tool failure', async t => {
  const dir = temp(t), card = createProgress('t', process.cwd(), dir);
  const emit = eventStream(randomUUID(), event => card.update(event));
  emit('workflow_started', 'workflow', 0, { mode: 'collaborate', action: 'execute' });
  emit('baseline_checked', 'baseline', 0, { valid: true });
  emit('stage_completed', 'plan', 0, { outcome: 'ready', planTotal: 3 }, 'codex-sdk');
  emit('stage_completed', 'execute', 1, { outcome: 'completed' }, 'gemini');
  emit('checks_completed', 'checks', 1, { files: 1, checks: 2, failed: 1 }, 'gemini');
  emit('stage_completed', 'inspect', 1);
  emit('rework_required', 'rework', 1, { remaining: 4, findings: 1 }, 'codex-sdk');
  emit('stage_completed', 'review', 1, { outcome: 'rework', findings: 1 }, 'codex-sdk');
  emit('stage_started', 'execute', 2, {}, 'gemini');
  await new Promise(resolve => setTimeout(resolve, 250));
  const active = readProgress(card.id, dir);
  assert.equal(active.checks, null);
  assert.deepEqual(active.steps.map(item => item.state), ['done', 'done', 'active', 'pending', 'pending', 'pending', 'pending']);
  assert.match(active.phase, /反馈/);
  assert.ok(active.recent.some(row => row.text.includes('1 项失败')));
  emit('stage_completed', 'execute', 2, { outcome: 'completed' }, 'gemini');
  emit('stage_started', 'inspect', 2);
  card.update({ type: 'decision_required', stage: 'inspect', source: 'workflow', round: 2, data: {} },
    { status: 'blocked', reason: 'decision_required', stage: 'inspect', unresolved: ['PRIVATE'] });
  const blocked = readProgress(card.id, dir);
  assert.equal(blocked.steps.filter(item => item.state === 'blocked').length, 1);
  assert.match(blocked.notice, /需要你决定/);
  assert.equal(blocked.failures, 0);
  assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE/);
});

test('card storage is optional, outside the workspace, and terminal state beats pending writes', async t => {
  const dir = temp(t);
  const inside = createProgress('t', dir, path.join(dir, 'card'));
  const disabled = createProgress('t', process.cwd(), path.join(dir, 'missing', 'card'));
  const card = createProgress('t', process.cwd(), dir);
  const emit = eventStream(randomUUID(), e => {
    for (const c of [inside, disabled, card]) c.update(e);
  });
  emit('workflow_started', 'workflow', 0, { mode: 'delegate', action: 'analyze' });
  assert.equal(disabled.id, undefined);
  assert.equal(inside.id, undefined);
  assert.equal(fs.existsSync(path.join(dir, 'card')), false);
  emit('stage_started', 'execute', 1, { readOnly: true }, 'gemini');
  for (let i = 1; i <= 155; i++) {
    emit('activity', 'execute', 1, { step: i, tool: 'read', toolCalls: i, status: 'completed' }, 'gemini');
  }
  emit('activity', 'execute', 1, { toolCalls: 155, toolFailures: 1 }, 'gemini');
  card.update({ source: 'workflow', type: 'cancelled', stage: 'execute', round: 1, data: {} },
    { status: 'cancelled', changedFiles: ['PRIVATE'], sessionId: 'PRIVATE' });
  const final = readProgress(card.id, dir);
  assert.equal(final.recent.length, 12);
  assert.equal(final.calls, 155);
  assert.equal(final.failures, 1);
  assert.equal(final.files, 1);
  assert.equal(final.status, 'cancelled');
  assert.doesNotMatch(JSON.stringify(final), /PRIVATE/);
  await new Promise(resolve => setTimeout(resolve, 260));
  assert.deepEqual(readProgress(card.id, dir), final);
  assert.equal(readProgress('../' + card.id, dir), undefined);
});

test('registered stdio tools read only their task, expose an inline resource and handle expiry', async t => {
  const dir = temp(t);
  const data = path.join(dir, path.basename(progressDirectory()));
  const client = new Client({ name: 'progress-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('server.mjs', import.meta.url))],
    env: { TMP: dir, TEMP: dir, TMPDIR: dir, USERPROFILE: os.homedir(), HOME: os.homedir() } });
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  assert.deepEqual(tools.map(t => t.name).sort(), ['get_progress', 'show_progress']);
  const show = tools.find(t => t.name === 'show_progress');
  assert.equal(show.outputSchema, undefined);
  const uri = show._meta.ui.resourceUri;
  assert.deepEqual(tools.find(t => t.name === 'get_progress')._meta.ui.visibility, ['app']);
  const { contents: [widget] } = await client.readResource({ uri });
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app');
  assert.match(widget.text, /ui\/initialize/);
  assert.match(widget.text, /get_progress/);
  assert.match(widget.text, /<details id="card" open hidden>/);
  assert.equal(widget.text.match(/<details\b/g)?.length, 1);
  assert.doesNotMatch(widget.text, /#issues|#log|原始工具日志|工具异常|次调用|暂无可用的工具记录/);
  assert.doesNotMatch(widget.text, /<script[^>]+src=|模拟任务/);
  const cards = ['analyze', 'review'].map(action => {
    const card = createProgress('t', process.cwd(), data);
    card.update({ type: 'workflow_started', workflowId: randomUUID(), round: 0, data: { mode: 'delegate', action } });
    return card;
  });
  const get = (id, name = 'get_progress') => client.callTool({ name, arguments: { id } });
  const first = await get(cards[0].id, 'show_progress');
  assert.deepEqual(first.content, [{ type: 'text', text: 'Gemini 进度卡片已创建。' }]);
  assert.equal(first.structuredContent, undefined);
  assert.deepEqual(first._meta, { progressId: cards[0].id });
  const initial = await get(first._meta.progressId);
  assert.deepEqual(initial.content, []);
  assert.equal(initial.structuredContent.name, '只读分析');
  await exerciseWidget(widget.text, first, initial.structuredContent);
  assert.deepEqual(initial.structuredContent.steps.map(item => item.key), ['baseline', 'execute', 'inspect']);
  assert.equal((await get(cards[1].id)).structuredContent.name, '代码点评');
  // A previous server could provide counters without any corresponding tool records.
  const old = readProgress(cards[1].id, data);
  delete old.log;
  delete old.issues;
  old.calls = 9;
  old.failures = 2;
  old.steps[1].active = '运行终端命令';
  old.recent = [
    { at: 4, label: '阅读', text: '读取 AGENTS.md失败，找不到文件或目录', failed: true },
    { at: 3, label: '命令', text: '已运行终端命令，未报告退出码', failed: false },
    { at: 2, label: '检查', text: '报告 2 项检查，1 项失败', failed: true },
    { at: 1, label: '编辑', text: '已修改 palette.ts', failed: false }
  ];
  fs.writeFileSync(path.join(data, old.id + '.json'), JSON.stringify(old));
  const legacy = (await get(old.id)).structuredContent;
  assert.deepEqual(legacy.recent.map(row => row.label), ['检查', '编辑']);
  assert.equal(legacy.steps[1].active, undefined);
  assert.equal('calls' in legacy || 'failures' in legacy, false);
  const flow = createProgress('t', process.cwd(), data);
  const emit = eventStream(randomUUID(), event => flow.update(event));
  emit('workflow_started', 'workflow', 0, { mode: 'collaborate', action: 'execute' });
  emit('stage_started', 'execute', 1, { readOnly: false }, 'gemini');
  emit('activity', 'execute', 1, { step: 1, tool: 'edit', status: 'completed', toolCalls: 1 }, 'gemini');
  emit('stage_started', 'inspect', 1);
  emit('checks_completed', 'checks', 1, { files: 1, checks: 2, failed: 0 }, 'gemini');
  emit('stage_started', 'review', 1, {}, 'codex-sdk');
  for (const status of ['in_progress', 'completed']) {
    emit('activity', 'review', 1, { step: 1, tool: 'command_execution', status, toolCalls: 1 }, 'codex-sdk');
  }
  emit('stage_completed', 'review', 1, { findings: 0 }, 'codex-sdk');
  emit('stage_started', 'verify', 1);
  flow.update({ source: 'workflow', type: 'ready_for_acceptance', round: 1, data: {} },
    { status: 'ready_for_acceptance', changedFiles: ['PRIVATE'] });
  const opened = await get(flow.id, 'show_progress');
  assert.deepEqual(opened.content, first.content);
  assert.equal(opened.structuredContent, undefined);
  assert.deepEqual(opened._meta, { progressId: flow.id });
  assert.equal(JSON.stringify(opened).length, JSON.stringify(first).length);
  const paused = (await get(opened._meta.progressId)).structuredContent;
  assert.equal(paused.status, 'ready_for_acceptance');
  for (const key of ['calls', 'failures', 'log', 'issues']) assert.ok(!(key in paused));
  assert.equal(readProgress(flow.id, data).log.length, 2);
  assert.equal(paused.steps.at(-1).state, 'waiting');
  assert.match(paused.notice, /无需你操作/);
  assert.equal(paused.recent.filter(row => row.label === '编辑').length, 1);
  assert.equal(paused.recent.some(row => row.label === '命令'), false);
  assert.ok(paused.recent.some(row => row.text === '核对验收条件'));
  flow.update({ type: 'cancelled', source: 'workflow', round: 1, data: { files: null } },
    { status: 'cancelled', changedFiles: [] });
  assert.equal((await get(flow.id)).structuredContent.files, null);
  cards[0].update({ type: 'failed', source: 'workflow', round: 1, data: {} },
    { status: 'failed', stage: 'shutdown', changedFiles: ['PRIVATE'] });
  assert.equal((await get(cards[0].id)).structuredContent.recent[0].text, 'Gemini 退出异常');
  assert.equal((await get(cards[1].id)).structuredContent.status, 'running');
  const file = path.join(data, cards[0].id + '.json');
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.equal((await get(cards[0].id)).isError, true);
  const expired = await get(cards[0].id, 'show_progress');
  assert.equal(expired.isError, true);
  assert.equal(expired.structuredContent, undefined);
  assert.equal(expired._meta, undefined);
  assert.equal((await get('../')).isError, true);
});
