import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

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
const stages = { baseline: '核对基线', plan: 'SDK 规划', execute: 'Gemini 执行', inspect: '检查工作区',
  review: 'SDK 审查', verify: '核对验收条件', shutdown: '等待 Gemini 退出' };
const outcomes = { accepted: '已签收', completed: '已完成', ready_for_acceptance: '待独立验收',
  needs_review: '需复核', blocked: '已阻塞', model_at_capacity: '额度受限', failed: '执行失败', cancelled: '已取消' };
const taskNames = { analyze: '只读分析', review: '代码点评', execute: '委托实现' };
const owners = { 'codex-sdk': 'SDK', gemini: 'Gemini', workflow: '工作流' };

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
    const relative = path.relative(fs.realpathSync.native(root), dir);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink()) return;
    const id = hash(thread + '/' + event.workflowId);
    file = path.join(dir, id + '.json');
    const previous = event.data.resuming && readProgress(id, dir);
    const now = Date.now();
    view = previous || { id, name: event.data.mode === 'collaborate' ? '协作开发' : taskNames[event.data.action],
      recent: [], calls: 0, failures: 0, files: null, checks: null, elapsed: 0 };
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
    const step = data.step;
    if (step != null) view.recent = view.recent.filter(item =>
      item.round !== round || item.owner !== owners[source] || item.step !== step);
    view.recent.unshift({ at: view.elapsed, owner: owners[source], label, text, round, step, failed });
    view.recent.length = Math.min(view.recent.length, 12);
    view.activity = view.updated;
  }
  function receive(event, result) {
    const { type, stage, round, data } = event;
    if (type === 'workflow_started') return open(event);
    if (!view) return;
    view.updated = Date.now();
    view.elapsed = Math.max(0, view.updated - view.started);
    view.round = round;
    if (type === 'stage_started') {
      priorCalls += calls;
      priorFailures += failures;
      calls = failures = 0;
      view.phase = stage === 'execute' && data.readOnly ? '调查中' : stages[stage];
      if (stage === 'execute') view.checks = null;
      record('开始', view.phase, event);
    }
    calls = data.toolCalls ?? calls;
    failures = data.toolFailures ?? failures;
    view.calls = priorCalls + calls;
    view.failures = priorFailures + failures;
    if (type === 'activity' && data.tool) {
      const failed = data.status === 'failed';
      const state = failed ? '失败' : data.status === 'completed' ? '结束' : data.status === 'in_progress' ? '进行中' : '已调用';
      record(tools[data.tool], [data.file, state].filter(Boolean).join(' · '), event, failed);
    } else if (type === 'checks_completed') {
      view.files = data.files;
      view.checks = { total: data.checks, failed: data.failed };
      record('检查', '报告 ' + data.checks + ' 项，失败 ' + data.failed + ' 项', event, data.failed > 0);
    } else if (type === 'stage_completed' && stage === 'review' && data.findings != null) {
      record('审查', '发现 ' + data.findings + ' 项', event);
    } else if (type === 'rework_required') {
      record('返工', data.remaining ? '剩余 ' + data.remaining + ' 轮' : '已达轮次上限', event);
    } else if (type === 'stage_failed') {
      record('异常', stages[stage] ?? '执行阶段', event, true);
    }
    if (result) {
      view.status = result.status;
      view.phase = outcomes[result.status];
      view.files = data.files === null ? null : result.changedFiles?.length ?? view.files;
      const reason = result.stage === 'shutdown' && result.status === 'failed' ? 'Gemini 退出异常' :
        result.reason === 'decision_required' ? '等待用户决定' : result.reason === 'scope_conflict' ? '修改范围冲突' :
        result.worker?.deniedActions?.length ? '工具权限被拒绝' : view.phase;
      record('结果', reason, event, ['failed', 'needs_review', 'blocked', 'model_at_capacity'].includes(result.status));
      flush();
    } else {
      timer ??= setTimeout(flush, 200);
      timer.unref();
    }
  }
  return {
    get id() { return disabled ? undefined : view?.id; },
    update(event, result) {
      if (disabled) return;
      try { receive(event, result); }
      catch { disabled = true; clearTimeout(timer); } // Never affect dispatch, cancellation or acceptance.
    }
  };
}
