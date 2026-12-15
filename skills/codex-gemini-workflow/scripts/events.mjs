// Only aggregate counters and fixed labels belong on the progress channel.
function numbers(value, keys) {
  return Object.fromEntries(keys.filter(key => Number.isSafeInteger(value?.[key]) && value[key] >= 0)
    .map(key => [key, value[key]]));
}

export const counters = value => numbers(value, ['elapsedMs', 'idleMs', 'events', 'toolCalls']);
export const tokens = value => numbers(value, ['input_tokens', 'cached_input_tokens', 'cache_read_tokens',
  'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'thinking_tokens', 'total_tokens']);

export function activityData(value) {
  const data = counters(value);
  if (['command_execution', 'mcp_tool_call', 'web_search'].includes(value.tool)) data.tool = value.tool;
  if (['in_progress', 'completed', 'failed'].includes(value.status)) data.status = value.status;
  return data;
}

export function eventStream(workflowId, send) {
  let sequence = 0;
  return (type, stage, round, data = {}, source = 'workflow') => {
    send({ workflowId, sequence: ++sequence, source, type, stage, round, timestamp: new Date().toISOString(), data });
  };
}

const cleanExits = ['ready_for_acceptance', 'accepted', 'completed'];
export const terminalStatuses = [...cleanExits, 'needs_review', 'blocked', 'failed', 'cancelled', 'model_at_capacity'];
export const expectsCleanExit = status => cleanExits.includes(status);

export function terminalType({ status, reason }) {
  if (status === 'blocked' && reason === 'decision_required') return 'decision_required';
  return status === 'accepted' ? 'completed' : status;
}

export function important({ type, stage }) {
  if (type === 'stage_started') return ['execute', 'plan', 'review'].includes(stage);
  return ['checks_completed', 'rework_required'].includes(type);
}
