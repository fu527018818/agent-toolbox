import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { describeTool, outcomeMessage } from './progress-text.mjs';
import { operations } from './activity.mjs';

const ttl = 24 * 60 * 60 * 1000;
const fileId = /^[a-f0-9]{64}$/;
const hash = text => createHash('sha256').update(text).digest('hex');
export const progressDirectory = () => path.join(os.tmpdir(), 'gemini-progress-' + hash(os.homedir()).slice(0, 16));

export function readProgress(id, directory = progressDirectory()) {
  if (!fileId.test(id)) return;
  const file = path.join(directory, id + '.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || Date.now() - stat.mtimeMs > ttl || stat.size > 32768) return;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data.id === id) return data;
}

const tools = { read: '阅读', edit: '编辑', search: '搜索', command: '命令', test: '测试', steps: '更新计划',
  command_execution: '命令', mcp_tool_call: '工具', web_search: '检索', other: '工具' };
const stages = { baseline: '核对工作区基线', plan: 'Gemini 只读调查与建议', brief: 'Codex App 定稿',
  execute: '执行任务', checks: '指定测试', inspect: '核对工作区与结果', shutdown: '等待 Gemini 退出' };
const outcomes = { completed: '已完成', planned: '方案已返回',
  needs_review: '需复核', blocked: '已阻塞', model_at_capacity: '额度受限', failed: '执行失败', cancelled: '已取消' };
const taskNames = { analyze: '只读分析', review: '代码点评', execute: '委托实现' };
const owners = { gemini: 'Gemini', workflow: '工作流' };

function checklist({ action, resuming, planned, gates }, previous) {
  const planning = action === 'plan';
  const joint = planning || planned || previous?.steps?.some(step => step.key === 'plan');
  const keys = ['baseline', ...(joint ? ['plan', 'brief'] : []), 'execute', ...(gates ? ['checks'] : [])];
  if (!planning) keys.push('inspect');
  const titles = { analyze: '分析源码与调用链', review: '审查代码差异' };
  return keys.map(key => ({
    key, state: (key === 'baseline' && resuming) || (['plan', 'brief'].includes(key) && !planning) ? 'done' : 'pending',
    title: (key === 'execute' && titles[action]) || stages[key]
  }));
}

function sameStep(item, row) {
  return row.step != null && item.round === row.round && item.owner === row.owner && item.step === row.step;
}

function prepend(list, row, limit, visible = true) {
  const index = list.findIndex(item => sameStep(item, row));
  if (index >= 0) list.splice(index, 1);
  // A diagnostic-only result also retires its earlier "in progress" activity.
  if (!visible) return;
  list.unshift(row);
  list.length = Math.min(list.length, limit);
}

// This is a disposable projection, never a resume ticket or a source of task state.
export function createProgress(thread, root, directory = progressDirectory()) {
  let view, timer, file, disabled = false;
  let priorCalls = 0, priorFailures = 0, calls = 0, failures = 0;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const next = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(next, JSON.stringify(view), { flag: 'wx', mode: 0o600 });
      fs.renameSync(next, file);
    } catch {
      try { fs.unlinkSync(next); } catch { /* optional output */ }
      disabled = true;
    }
  }

  function open(event) {
    const dir = path.join(fs.realpathSync.native(path.dirname(directory)), path.basename(directory));
    for (const workspace of [root].flat()) {
      const relative = path.relative(fs.realpathSync.native(workspace), dir);
      if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) return;
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink()) return;
    const id = hash(thread + '/' + event.workflowId);
    file = path.join(dir, id + '.json');
    const previous = event.data.resuming && readProgress(id, dir);
    const now = Date.now();
    view = previous || { id, name: event.data.mode === 'collaborate' ? '协作开发' : taskNames[event.data.action],
      recent: [], calls: 0, failures: 0, files: null, checks: null, elapsed: 0 };
    view.steps = checklist(event.data, previous);
    if (event.data.mode === 'collaborate') view.name = view.steps.some(s => s.key === 'plan') ? '联合规划与执行' : '直接执行';
    view.log ??= [];
    view.issues ??= [];
    view.notice = '';
    priorCalls = view.calls;
    priorFailures = view.failures;
    view.started = now - view.elapsed;
    view.updated = now;
    view.activity = now;
    view.status = 'running';
    view.phase = event.data.resuming ? '继续任务' : '准备中';
    view.round = event.round;
    flush();
    // Only our own expired snapshots are eligible for cleanup.
    fs.readdir(dir, (error, entries) => {
      if (error) return;
      for (const name of entries) {
        if (!/^[a-f0-9]{64}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(name)) continue;
        const target = path.join(dir, name);
        fs.lstat(target, (err, stat) => {
          if (!err && stat.isFile() && Date.now() - stat.mtimeMs > ttl) fs.unlink(target, () => {});
        });
      }
    });
  }
  function record(label, text, event, failed = false) {
    const { round, source, data } = event;
    const row = { at: view.elapsed, owner: owners[source], label, text, round, step: data.step, failed };
    prepend(view.recent, row, 12, Boolean(text));
    view.activity = view.updated;
    return row;
  }
  function toolEvent(event, current) {
    const { data } = event;
    const { action, text, detail, issue } = describeTool(data);
    const generic = !data.operation && ['other', 'mcp_tool_call', 'command', 'command_execution'].includes(data.tool);
    const visible = !issue && !generic && data.matches !== 0 && (data.tool !== 'steps' || detail);
    const row = record(tools[data.tool], visible ? text : undefined, event, Boolean(issue));
    prepend(view.log, { ...row, status: data.status, exitCode: data.exitCode, text: action }, 12);
    if (issue) {
      prepend(view.issues, { at: row.at, owner: row.owner, round: row.round, step: row.step, ...issue, recovered: false }, 8);
    }
    if (data.status === 'completed' && data.recovered?.length) {
      for (const item of view.issues) {
        if (item.owner === row.owner && item.round === row.round && data.recovered.includes(item.step)) item.recovered = true;
      }
    }
    if (current) {
      if (detail != null) {
        current.detail = detail;
        current.plan = data.plan?.map(({ state, title, operation }) => ({ state, title: title ?? operations[operation] }));
      }
      if (visible && data.status === 'in_progress') current.active = action;
      else if (current.active === action) delete current.active;
    }
  }
  function finish(result, event) {
    const { status } = result;
    view.status = status;
    view.phase = outcomes[status];
    view.files = event.data.files === null ? null : result.changedFiles?.length ?? view.files;
    view.notice = outcomeMessage(result, view.phase);
    const failed = ['failed', 'needs_review', 'blocked', 'model_at_capacity'].includes(status);
    const brief = view.steps.find(item => item.key === 'brief');
    const target = view.steps.find(item => item.key === (result.reason === 'checks_not_passed' ? 'checks' : result.stage)) ??
      view.steps.find(item => item.key === 'plan') ??
      view.steps.find(item => item.state === 'active');
    for (const item of view.steps) {
      delete item.active;
      delete item.plan;
      if (item.state === 'active' || item.state === 'waiting') item.state = 'pending';
    }
    if (status === 'completed') {
      for (const item of view.steps) item.state = 'done';
    } else if (status === 'planned' && brief) {
      brief.state = 'waiting';
    } else if (target) {
      const blocked = view.steps.find(item => item.state === 'blocked');
      (blocked ?? target).state = failed ? 'blocked' : 'stopped';
    }
    const reason = view.notice.split('。')[0] || view.phase;
    record('结果', reason, event, failed);
    flush();
  }
  function receive(event, result) {
    const { type, stage, round, data } = event;
    if (type === 'workflow_started') return open(event);
    if (!view) return;
    view.updated = Date.now();
    view.elapsed = Math.max(0, view.updated - view.started);
    view.round = round;
    const current = view.steps.find(item => item.key === stage);
    if (type === 'stage_started') {
      priorCalls += calls;
      priorFailures += failures;
      calls = failures = 0;
      view.phase = current?.title ?? stages[stage];
      if (current) {
        for (const item of view.steps.slice(view.steps.indexOf(current))) {
          item.state = 'pending';
          delete item.active;
          delete item.detail;
          delete item.plan;
        }
        current.state = 'active';
      }
      if (stage === 'execute') view.checks = null;
      record('开始', view.phase, event);
    }
    calls = data.toolCalls ?? calls;
    failures = data.toolFailures ?? failures;
    view.calls = priorCalls + calls;
    view.failures = priorFailures + failures;
    if (type === 'activity' && data.tool) {
      toolEvent(event, current);
    } else if (type === 'baseline_checked') {
      current.state = data.valid ? 'done' : 'blocked';
    } else if (type === 'stage_completed' && current) {
      delete current.active;
      if (stage === 'execute') {
        delete current.plan;
        delete current.detail;
      }
      const stopped = ['failed', 'blocked', 'needs_review', 'incomplete', 'model_at_capacity'].includes(data.outcome);
      current.state = !stopped ? 'done' : view.steps.some(item => item.state === 'blocked') ? 'pending' : 'blocked';
    } else if (type === 'checks_completed') {
      view.files = data.files;
      if (current) current.state = data.gaps ? 'blocked' : 'done';
      view.checks = data.checks ? { total: data.checks, failed: data.failed, ...(data.gaps && { gaps: data.gaps }) } : null;
      if (data.checks) record('检查', '报告 ' + data.checks + ' 项检查，' +
        (data.gaps ? '门禁未通过' : data.failed ? data.failed + ' 项失败' : '全部通过'), event, data.gaps > 0 || data.failed > 0);
    } else if (type === 'stage_failed') {
      if (current) current.state = data.cancelled ? 'stopped' : 'blocked';
      record('异常', stages[stage] ?? '执行阶段', event, true);
    }
    if (result) finish(result, event);
    else {
      timer ??= setTimeout(flush, 200);
      timer.unref();
    }
  }
  return {
    get id() { return disabled ? undefined : view?.id; },
    update(event, result) {
      if (disabled) return;
      try { receive(event, result); }
      catch { disabled = true; clearTimeout(timer); } // Never affect dispatch or cancellation.
    }
  };
}
