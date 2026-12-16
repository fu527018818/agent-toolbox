import { causes, operations } from './activity.mjs';

const actions = {
  read: '读取文件', edit: '修改文件', search: '搜索源码', steps: '更新任务计划', test: '运行测试',
  command: '运行终端命令', command_execution: '运行终端命令', mcp_tool_call: '调用 MCP 工具',
  web_search: '检索网页', other: '调用工具'
};
const impacts = {
  read: '未读取到所需内容', edit: '修改结果需核对', test: '本次测试未通过或未能执行',
  steps: '计划更新未确认', search: '未取得所需搜索结果', web_search: '未取得网页结果',
  command: '本次命令未成功执行', command_execution: '本次命令未成功执行'
};

export function describeTool(data) {
  const { tool, operation, file, exitCode, status, matches, planDone, planTotal } = data;
  let action = tool === 'steps' ? actions.steps : operations[operation] ?? actions[tool];
  if (file) action = tool === 'search' ? '在 ' + file + ' 中' + action :
    (tool === 'read' && !operation ? '读取' : tool === 'edit' ? '修改' : action) + ' ' + file;
  const exit = exitCode == null ? '' : '退出码 ' + exitCode;
  if (status === 'failed') {
    const reason = [causes[data.cause], exit].filter(Boolean).join('，') || '工具未提供失败原因';
    const impact = data.cause === 'noMatch' ? '本次搜索没有命中' : impacts[tool] ?? '本次操作结果不可用';
    return { action, text: action + '失败，' + reason, issue: { action, reason, impact } };
  }
  if (status === 'in_progress') return { action, text: '正在' + action };
  if (status !== 'completed') return { action, text: '已发起' + action };
  if (tool === 'steps') {
    const count = planTotal == null ? '' : planDone == null ? '共 ' + planTotal + ' 步' :
      '已完成 ' + planDone + '/' + planTotal + ' 步';
    const focus = data.focus ?? operations[operation];
    return { action, text: ['已更新计划', count, focus && '正在' + focus].filter(Boolean).join('，'),
      detail: [focus, count].filter(Boolean).join('，') };
  }
  if (matches != null) return { action, text: action + '，' + (matches ? '找到 ' + matches + ' 处匹配' : '没有匹配') };
  if (exit) return { action, text: '已' + action + '，' + exit };
  if (tool === 'search' && operation !== 'directory') return { action, text: '已' + action + '，未报告匹配数' };
  if (['test', 'command', 'command_execution'].includes(tool)) return { action, text: '已' + action + '，未报告退出码' };
  return { action, text: '已' + action };
}

const reasons = {
  decision_required: '等待用户决定', scope_conflict: '修改范围冲突', baseline_changed: '工作区基线已变化',
  workspace_changed: '工作区已变化', workspace_busy: '工作区有其他写入任务', round_limit: '已达返工轮次上限',
  incomplete_evidence: '验收证据不足', missing_or_changed_session: '会话缺失或已变化',
  delegate_failed: '委托任务未通过', incomplete: '未收到完整结果'
};

export function outcomeMessage(result, phase) {
  const { reason, status, stage } = result;
  if (status === 'ready_for_acceptance') return '等待 Codex 独立验收，无需你操作。';
  if (status === 'model_at_capacity') return '模型暂不可用，任务已停止。请稍后再试。';
  if (status === 'cancelled') return '任务已取消，已写入的修改会保留。';
  if (status === 'completed' || status === 'accepted') return '';
  if (reason === 'decision_required') return '需要你决定。请在对话中确认待解决的问题。';
  const detail = stage === 'shutdown' ? 'Gemini 退出异常' :
    result.worker?.deniedActions?.length ? '工具权限被拒绝' :
    Object.hasOwn(reasons, reason) ? reasons[reason] : phase;
  if (status === 'needs_review') return detail + '。自动执行已暂停，等待 Codex 复核。';
  return detail + '。任务已停止，请在对话中查看处理建议。';
}
