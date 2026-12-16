import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createProbe } from '../scripts/retrieval-probe.mjs';
import { createRetrieval, retentionMs } from '../scripts/retrieval.mjs';
import { report, formatReport } from '../scripts/retrieval-report.mjs';
import { activityData } from '../scripts/events.mjs';

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-retrieval-test-'));
  t.after(() => {
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const roots = ['first', 'second'].map(name => {
    const root = path.join(tmp, name);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'PRIVATE.ts'), 'PRIVATE CODE');
    return root;
  });
  const task = { mode: 'collaborate', baseline: { root: roots[0] }, additionalWorkspaces: [{ baseline: { root: roots[1] } }] };
  const threadId = randomUUID(), workflowId = randomUUID(), directory = path.join(tmp, 'stats');
  const options = { task, threadId, workflowId, directory, expected: 'clean' };
  const open = (opts = {}) => {
    const stats = createRetrieval({ ...options, ...opts });
    const probe = createProbe(stats.key, roots);
    const stages = new Map();
    function emit(stage, round, step, raw, status = 'completed', exitCode = 0) {
      const data = { step, status, exitCode, tool: raw.command ? 'command_execution' : 'read' };
      data.retrieval = probe(data, raw);
      assert.doesNotMatch(JSON.stringify(activityData(data)), /retrieval|PRIVATE|targetId/);
      stats.observe(stage, round, data);
      stages.set(stage + round, { stage, round, elapsedMs: 7, toolCalls: step });
      return data.retrieval;
    }
    const save = (status = 'completed') => stats.save({
      status, durationMs: 101, metrics: { stages: [...stages.values()] }, usage: { gemini: [] }
    });
    return { stats, emit, save };
  };
  return { tmp, roots, options, directory, open, workflowId };
}
const read = (params = {}) => ({ tool_info: { name: 'read_file', parameters: { Path: 'PRIVATE.ts', ...params } } });
const cmd = command => ({ command });
const run = command => ({ tool_info: { name: 'run_command', parameters: { CommandLine: command } } });

test('file versions, exact ranges, cross-tool reads, scope boundaries, failed and partial updates', t => {
  const { roots, directory, open } = fixture(t);
  const { emit, save } = open();
  const plan = emit('plan', 0, 1, cmd('cmd.exe /c "type PRIVATE.ts"'));
  const sliced = emit('plan', 0, 2, cmd('Get-Content -LiteralPath PRIVATE.ts -TotalCount 4'));
  assert.ok(plan.targetId && sliced.targetId && plan.targetId !== sliced.targetId);
  emit('execute', 1, 1, read(), 'in_progress');
  assert.deepEqual(emit('execute', 1, 1, {}), plan);
  emit('execute', 1, 1, read()); // duplicate delivery of the same logical call
  assert.deepEqual(emit('execute', 1, 2, read({ StartLine: 1, EndLine: 4 })), sliced);
  emit('execute', 1, 3, read({ StartLine: 2, EndLine: 4 }));
  emit('execute', 1, 4, read({ Path: path.join(roots[1], 'PRIVATE.ts') }));
  emit('execute', 1, 5, read(), 'completed');
  emit('execute', 1, 5, read(), 'failed');
  emit('execute', 1, 5, read(), 'completed');
  emit('execute', 1, 6, read({ Path: '../PRIVATE.ts' }));
  emit('execute', 1, 7, read({ Unsupported: 'x' }));
  emit('execute', 1, 8, run('type PRIVATE.ts'), 'completed', null);
  emit('execute', 1, 9, read(), 'in_progress');
  fs.appendFileSync(path.join(roots[0], 'PRIVATE.ts'), ' more');
  emit('execute', 1, 9, {});
  emit('execute', 1, 10, read());
  emit('execute', 1, 11, run('cat PRIVATE.ts'));
  emit('execute', 1, 12, read(), 'in_progress');
  emit('review', 1, 1, cmd('type PRIVATE.ts'));
  save();
  const data = report({ directory });
  const first = data.total.execution;
  assert.deepEqual([first.attempts, first.comparable, first.unknown, first.failed], [12, 6, 5, 1]);
  assert.deepEqual([data.overlap, data.overlapRate, first.repeated, first.changedReads], [0, null, 3, 1]);
  assert.equal(first.coverage, 0.5);
  assert.ok(data.tasks[0].stages.every(s => s.source === 'gemini'));
  assert.doesNotMatch(formatReport(data), /SDK|首轮重合率/);
  assert.ok(data.tasks[0].stages[1].details.some(x => x.workspace === 1 && !x.overlap));
  assert.doesNotMatch(JSON.stringify(data), /targetId|PRIVATE|cmd\.exe|[a-f0-9]{32}/);
  assert.doesNotMatch(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8'), /PRIVATE|CODE|cmd\.exe|first|second/);
});

test('only equivalent explicit single-file literal searches match across tools', t => {
  const { open, directory } = fixture(t);
  const { emit, save } = open();
  emit('plan', 0, 1, cmd('cmd.exe /c "chcp 65001>nul & rg -F PRIVATE PRIVATE.ts"'));
  const native = fields => ({ tool_info: { name: 'grep_search',
    parameters: { Query: 'PRIVATE', SearchPath: 'PRIVATE.ts', IsRegex: false, ...fields } } });
  emit('execute', 1, 1, native({ CaseInsensitive: false }));
  emit('execute', 1, 2, native({ CaseInsensitive: true }));
  emit('execute', 1, 3, native({}));
  emit('execute', 1, 4, native({ CaseInsensitive: false, IsRegex: true }));
  emit('execute', 1, 5, native({ CaseInsensitive: false, Includes: ['*.ts'] }));
  save();
  const data = report({ directory });
  assert.deepEqual([data.overlap, data.comparable, data.total.execution.repeated], [0, 0, 1]);
});

test('search query, parameters, target and existing workspace version all participate', t => {
  const { directory, open } = fixture(t);
  const { emit, save, stats } = open();
  emit('plan', 0, 1, cmd('rg -n "PRIVATE query" .'));
  stats.boundary('clean');
  emit('execute', 1, 1, run('rg -n "PRIVATE query" .'));
  emit('execute', 1, 2, run('rg -i "PRIVATE query" .'));
  emit('execute', 1, 3, run('rg -n "OTHER" .'));
  emit('execute', 1, 4, run('rg -n "PRIVATE query" PRIVATE.ts'));
  const search = { tool_info: { name: 'grep_search', parameters: { Query: 'keyword', SearchPath: '.', IsRegex: true } } };
  emit('execute', 1, 5, search);
  emit('execute', 1, 6, search);
  stats.boundary('clean');
  emit('execute', 2, 1, search);
  stats.boundary('changed');
  emit('execute', 3, 1, search);
  stats.boundary('changed');
  emit('execute', 4, 1, run('rg -n "PRIVATE query" .'));
  stats.observe('execute', 4, { step: 2, tool: 'edit', status: 'completed' });
  stats.boundary('changed');
  emit('execute', 5, 1, search); // interrupted before another workspace check
  save();
  const data = report({ directory });
  assert.deepEqual([data.overlap, data.comparable, data.total.execution.repeated], [0, 0, 2]);
  assert.deepEqual([data.total.execution.comparable, data.total.execution.unknown], [7, 3]);
  assert.doesNotMatch(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8'), /PRIVATE|keyword|OTHER|clean|query/);
});

test('concurrent workflows stay isolated, resumes reuse only their own task keys, filters select whole tasks', t => {
  const { directory, open, workflowId } = fixture(t);
  const other = randomUUID();
  const a = open(), b = open({ workflowId: other });
  const one = a.emit('plan', 0, 1, cmd('type PRIVATE.ts'));
  const two = b.emit('plan', 0, 1, cmd('type PRIVATE.ts'));
  assert.notEqual(one.targetId, two.targetId);
  a.save('blocked');
  b.emit('execute', 1, 1, read({ StartLine: 1, EndLine: 2 }));
  b.save();
  const backdate = (name, age) => fs.renameSync(path.join(directory, name),
    path.join(directory, name.replace(/\.\d{13}\./, '.' + (Date.now() - age) + '.')));
  for (const name of fs.readdirSync(directory)) backdate(name, 3 * 86400000);
  const resume = open();
  assert.equal(resume.emit('execute', 1, 1, read()).targetId, one.targetId);
  resume.save();
  const again = open();
  again.emit('execute', 2, 1, read());
  again.save('completed');
  const data = report({ directory, days: 1 });
  assert.equal(data.tasks.length, 1);
  assert.equal(data.tasks[0].launches, 3);
  assert.equal(data.total.execution.repeated, 2);
  assert.equal(data.overlapRate, null);
  assert.equal(report({ directory, last: 1 }).tasks[0].workflowId, workflowId);
  assert.equal(report({ directory, workflowId: other }).total.execution.repeated, 0);
  assert.equal(report({ directory }).overlapRate, null);
  assert.equal(report({ directory, workflowId: randomUUID() }).overlapRate, null);
});

test('opt out, invalid storage, corrupt and expired segments never affect the task or unrelated files', t => {
  const { directory, open, options, roots, tmp } = fixture(t);
  const before = process.env.GEMINI_RETRIEVAL_STATS;
  try {
    process.env.GEMINI_RETRIEVAL_STATS = '0';
    assert.equal(createRetrieval(options), undefined);
  } finally {
    if (before == null) delete process.env.GEMINI_RETRIEVAL_STATS;
    else process.env.GEMINI_RETRIEVAL_STATS = before;
  }
  assert.equal(createRetrieval({ ...options, task: { mode: 'delegate' } }), undefined);
  const inside = path.join(roots[0], 'stats');
  open({ directory: inside }).save();
  assert.equal(fs.existsSync(inside), false);
  const file = path.join(tmp, 'unwritable');
  fs.writeFileSync(file, 'keep');
  assert.doesNotThrow(() => open({ directory: file }).save());
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  open().save();
  const old = path.join(directory, [randomUUID(), Date.now() - retentionMs - 1000, randomUUID(), 'json'].join('.'));
  const bad = path.join(directory, [randomUUID(), Date.now(), randomUUID(), 'json'].join('.'));
  const untouched = path.join(directory, 'unrelated.json');
  for (const name of [old, bad, untouched]) fs.writeFileSync(name, '{');
  open().save();
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(untouched));
  const data = report({ directory });
  assert.equal(data.skipped, 1);
  assert.equal(data.tasks.length, 1);
  assert.match(formatReport(data), /无可比数据/);
});

test('report CLI stays local, accepts explicit selectors and rejects invalid combinations', t => {
  const { tmp, workflowId } = fixture(t);
  const cli = fileURLToPath(new URL('../scripts/retrieval-report.mjs', import.meta.url));
  const call = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp }
  });
  assert.equal(call('--last', '1', '--days', '10').status, 1);
  assert.equal(call('--last', '-2').status, 1);
  assert.equal(call('--workflow-id', '../bad').status, 1);
  assert.equal(JSON.parse(call('--workflow-id', workflowId, '--json').stdout).samples, 0);
  assert.match(call('--days', '7').stdout, /无可比数据/);
});

test('historical SDK segments retain their original attribution and ratios', t => {
  const { directory, open } = fixture(t);
  const { emit, save } = open();
  emit('plan', 0, 1, cmd('type PRIVATE.ts'));
  emit('execute', 1, 1, read());
  save();
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.schema = 1;
  data.status = 'accepted';
  fs.writeFileSync(file, JSON.stringify(data));
  const history = report({ directory });
  assert.equal(history.overlapRate, 1);
  assert.equal(history.total.execution.comparable, 0);
  assert.match(formatReport(history), /历史 SDK 规划/);
});
