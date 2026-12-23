import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { terminalStatuses, tokens } from './events.mjs';
import { retentionMs, retrievalDirectory, segmentName, workflowPattern } from './retrieval.mjs';

const count = z.int().nonnegative();
const hash = z.string().regex(/^[0-9a-f]{32}$/);
const segment = z.object({
  schema: z.union([z.literal(1), z.literal(2)]), workflowId: z.string().regex(workflowPattern), started: count,
  status: z.enum([...terminalStatuses, 'ready_for_acceptance', 'accepted']), durationMs: count,
  stages: z.array(z.object({
    stage: z.enum(['plan', 'execute', 'review']), round: count, elapsedMs: count, toolCalls: count.nullable(),
    usage: z.record(z.string(), count).nullable(),
    groups: z.array(z.object({
      kind: z.enum(['read', 'search', 'unknown']), workspace: count.nullable(), failed: count, unknown: count,
      keys: z.array(z.tuple([hash, hash, z.int().positive()]))
    }))
  }))
});
const empty = () => ({ comparable: 0, failed: 0, unknown: 0, overlap: 0, repeated: 0, changedReads: 0 });
const ratio = (a, b) => b ? a / b : null;
function rates(row) {
  row.attempts = row.comparable + row.failed + row.unknown;
  row.coverage = ratio(row.comparable, row.attempts);
  return row;
}
function add(to, row) {
  for (const key of Object.keys(empty())) to[key] += row[key];
}

const emptyGroups = () => ({ planning: empty(), execution: empty(),
  plan: empty(), first: empty(), rework: empty(), review: empty() });

function summarize(segments) {
  const planned = new Set(), gemini = new Set(), seen = new Set(), latest = new Map();
  const stages = [], groups = emptyGroups();
  let durationMs = 0, hasPlan = false;
  for (const part of segments) {
    durationMs += part.durationMs;
    for (const item of part.stages) {
      const { stage, round, toolCalls, elapsedMs } = item;
      const legacy = part.schema === 1;
      const category = legacy ? (stage === 'execute' ? (round === 1 ? 'first' : 'rework') : stage) :
        (stage === 'plan' ? 'planning' : 'execution');
      const details = [];
      if (legacy && stage === 'plan' && toolCalls != null) hasPlan = true;
      for (const group of item.groups) {
        const { workspace, kind, unknown, failed } = group;
        const row = { ...empty(), workspace, kind, failed, unknown };
        for (const [target, version, n] of group.keys) {
          const key = target + version;
          row.comparable += n;
          if (kind === 'read' && latest.has(target) && latest.get(target) !== version) row.changedReads++;
          latest.set(target, version);
          if (legacy && stage === 'plan') planned.add(key);
          if (!legacy || stage === 'execute') {
            if (legacy && planned.has(key)) row.overlap += n;
            row.repeated += gemini.has(key) ? n : n - 1;
            gemini.add(key);
          }
          if (legacy && stage === 'review') row.overlap += seen.has(key) ? n : n - 1;
          seen.add(key);
        }
        add(groups[category], row);
        details.push(rates(row));
      }
      stages.push({ source: !legacy || stage === 'execute' ? 'gemini' : 'codex-sdk', stage, round, toolCalls, elapsedMs,
        usage: tokens(item.usage), details });
    }
  }
  for (const row of Object.values(groups)) rates(row);
  return { workflowId: segments[0].workflowId, status: segments.at(-1).status, launches: segments.length,
    durationMs, hasPlan, groups, stages,
    overlapRate: hasPlan ? ratio(groups.first.overlap, groups.first.comparable) : null };
}

export function report({ directory = retrievalDirectory(), last, days, workflowId, now = Date.now() } = {}) {
  const byId = new Map(), tasks = [];
  let skipped = 0;
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('统计目录不可用。');
  for (const name of stat ? fs.readdirSync(directory) : []) {
    const entry = segmentName(name);
    if (!entry || entry.temporary || entry.time < now - retentionMs || (workflowId && entry.workflowId !== workflowId)) continue;
    if (!byId.has(entry.workflowId)) byId.set(entry.workflowId, []);
    byId.get(entry.workflowId).push({ name, time: entry.time });
  }
  // Select whole workflows by most recent activity, including earlier retained
  // planning segments even when the last resume crossed the date cutoff.
  const sorted = [...byId.entries()].map(([id, files]) => ({ id, files: files.sort((a, b) => a.time - b.time) }))
    .sort((a, b) => b.files.at(-1).time - a.files.at(-1).time);
  for (const { id, files } of sorted) {
    if (tasks.length >= (last ?? (days || workflowId ? Infinity : 10))) break;
    if (days && files.at(-1).time < now - days * 86400000) break;
    const parts = [];
    for (const { name } of files) {
      try {
        const file = path.join(directory, name);
        const info = fs.lstatSync(file);
        if (!info.isFile() || info.size > 8 * 1024 * 1024) throw Error();
        const data = segment.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
        if (data.workflowId !== id) throw Error();
        parts.push(data);
      } catch { skipped++; }
    }
    if (parts.length) tasks.push(summarize(parts.sort((a, b) => a.started - b.started)));
  }
  const total = emptyGroups();
  let overlap = 0, comparable = 0, samples = 0;
  for (const task of tasks) {
    for (const key of Object.keys(total)) add(total[key], task.groups[key]);
    if (task.overlapRate == null) continue;
    samples++;
    comparable += task.groups.first.comparable;
    overlap += task.groups.first.overlap;
  }
  for (const row of Object.values(total)) rates(row);
  return { samples, overlap, comparable, overlapRate: ratio(overlap, comparable), total, skipped, tasks };
}

const pct = value => value == null ? '无可比数据' : (100 * value).toFixed(1) + '%';
export function formatReport(data) {
  if (!data.tasks.length && !data.skipped) return '没有符合条件的协作任务，暂无可比数据。';
  const lines = ['共 ' + data.tasks.length + ' 个协作任务。'];
  const labels = { planning: 'Gemini 联合规划', execution: 'Gemini 执行' };
  if (data.tasks.some(task => task.stages.some(row => row.source === 'codex-sdk'))) {
    lines.push('历史任务中 Gemini 首轮与 SDK 规划重合 ' + data.overlap + '/' + data.comparable + '（' + pct(data.overlapRate) + '）');
    Object.assign(labels, { plan: '历史 SDK 规划', first: '历史 Gemini 首轮', rework: '历史 Gemini 返工', review: '历史 SDK 独立审查' });
  }
  for (const [key, label] of Object.entries(labels)) {
    const r = data.total[key];
    lines.push(label + '  可比 ' + r.comparable + '/' + r.attempts + '（覆盖率 ' + pct(r.coverage) +
      '）  失败 ' + r.failed + '  未确认 ' + r.unknown + '  版本变化后重读 ' + r.changedReads +
      (key === 'review' ? '  与此前检索重合 ' + r.overlap : key === 'plan' ? '' : '  Gemini 自身重复 ' + r.repeated));
  }
  for (const task of data.tasks) {
    lines.push(task.workflowId + '  ' + task.status + '  ' + task.durationMs + ' ms' +
      (task.hasPlan ? '  历史首轮重合率 ' + pct(task.overlapRate) : ''));
    for (const stage of task.stages) {
      const u = stage.usage;
      lines.push('  ' + stage.source + ' ' + stage.stage + ' #' + stage.round + '  ' + stage.elapsedMs + ' ms  ' +
        '工具 ' + (stage.toolCalls ?? '未知') + '  Token ' + (u?.total_tokens ?? '未知') +
        '（输入 ' + (u?.input_tokens ?? '未知') + '，输出 ' + (u?.output_tokens ?? '未知') + '）');
    }
  }
  if (data.skipped) lines.push('已跳过 ' + data.skipped + ' 份无法验证的记录。');
  lines.push('重复检索可能来自必要复核，不能据此推算可节省的 Token。');
  return lines.join('\n');
}

if (isMainEntry(import.meta.url)) {
  const help = 'node scripts/retrieval-report.mjs [--last N | --days N | --workflow-id UUID] [--json]';
  try {
    const { values } = parseArgs({ options: { last: { type: 'string' }, days: { type: 'string' },
      'workflow-id': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } } });
    if (values.help) console.log(help);
    else {
      const { last, days, 'workflow-id': workflowId } = values;
      if ([last, days, workflowId].filter(x => x != null).length > 1 ||
          [last, days].some(x => x != null && (!/^[1-9]\d*$/.test(x) || !Number.isSafeInteger(Number(x)))) ||
          (workflowId != null && !workflowPattern.test(workflowId))) throw Error();
      const data = report({ last: last && Number(last), days: days && Number(days), workflowId });
      console.log(values.json ? JSON.stringify(data) : formatReport(data));
    }
  } catch {
    console.error('请检查统计目录或查询参数。\n' + help);
    process.exitCode = 1;
  }
}
