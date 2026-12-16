import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createProgress, progressDirectory, readProgress } from '../scripts/progress.mjs';
import { activityData, eventStream } from '../scripts/events.mjs';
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
  const uri = tools.find(t => t.name === 'show_progress')._meta.ui.resourceUri;
  assert.deepEqual(tools.find(t => t.name === 'get_progress')._meta.ui.visibility, ['app']);
  const { contents: [widget] } = await client.readResource({ uri });
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app');
  assert.match(widget.text, /ui\/initialize/);
  assert.match(widget.text, /get_progress/);
  assert.doesNotMatch(widget.text, /<script[^>]+src=|模拟任务/);
  const cards = ['analyze', 'review'].map(action => {
    const card = createProgress('t', process.cwd(), data);
    card.update({ type: 'workflow_started', workflowId: randomUUID(), round: 0, data: { mode: 'delegate', action } });
    return card;
  });
  const get = (id, name = 'get_progress') => client.callTool({ name, arguments: { id } });
  const first = await get(cards[0].id, 'show_progress');
  assert.equal(first.structuredContent.name, '只读分析');
  assert.equal((await get(cards[1].id)).structuredContent.name, '代码点评');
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
  const paused = (await get(flow.id)).structuredContent;
  assert.equal(paused.status, 'ready_for_acceptance');
  assert.equal(paused.calls, 2);
  assert.equal(paused.recent.filter(row => row.label === '编辑').length, 1);
  assert.equal(paused.recent.filter(row => row.label === '命令').length, 1);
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
  assert.equal((await get('../')).isError, true);
});
