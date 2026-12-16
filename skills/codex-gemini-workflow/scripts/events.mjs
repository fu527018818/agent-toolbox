// Keep only public activity fields. File labels originate in the Worker's workspace filter.
function numbers(value, keys) {
  return Object.fromEntries(keys.filter(key => Number.isSafeInteger(value?.[key]) && value[key] >= 0)
    .map(key => [key, value[key]]));
}

export const counters = value => numbers(value,
  ['elapsedMs', 'idleMs', 'events', 'toolCalls', 'toolFailures', 'agyStarts', 'agyReuses']);

export function tokens(value) {
  const usage = numbers(value, ['input_tokens', 'cached_input_tokens', 'cache_read_tokens',
    'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'thinking_tokens', 'total_tokens']);
  return Object.keys(usage).length ? usage : null;
}

// Heartbeats carry snapshots, not increments. Persist only the last observed
// counts in the result. Token usage is already keyed by provider and round.
export function stageMetrics(stage, round, source, data) {
  const row = { stage, round, source, elapsedMs: data.elapsedMs };
  if (source !== 'workflow') {
    row.toolCalls = data.toolCalls ?? null;
    row.toolFailures = data.toolFailures ?? null;
  }
  if (source === 'gemini') {
    row.agyStarts = data.agyStarts ?? null;
    row.agyReuses = data.agyReuses ?? null;
  }
  return row;
}

export function summarizeStages(stages, mode) {
  const requests = stages.filter(row => row.source === 'gemini');
  const count = field => requests.every(row => row[field] != null)
    ? requests.reduce((sum, row) => sum + row[field], 0) : null;
  return {
    stages, agyStarts: count('agyStarts'), agyReuses: count('agyReuses'),
    implementationRounds: mode === 'collaborate' ? requests.filter(row => row.round === 1).length : 0,
    reworkRounds: mode === 'collaborate' ? requests.filter(row => row.round > 1).length : 0
  };
}

export function activityData(value) {
  const data = counters(value);
  if (['command_execution', 'mcp_tool_call', 'web_search', 'read', 'edit', 'search',
    'command', 'test', 'steps', 'other'].includes(value.tool)) data.tool = value.tool;
  if (['read', 'edit'].includes(data.tool) && typeof value.file === 'string' &&
      /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,83}$/u.test(value.file)) data.file = value.file;
  if (Number.isSafeInteger(value.step) && value.step >= 0) data.step = value.step;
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
