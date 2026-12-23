import { StateSchema, UntrackedValue } from '@langchain/langgraph';
import { z } from 'zod';
import { terminalStatuses } from './events.mjs';
import { reportSchema, requestSchema, session, strings, workerSchema } from './contracts.mjs';

// Only these three channels survive a process boundary. The desktop must
// resupply the authorized task. Reports, prompts and evidence stay in memory.
const temporary = schema => new UntrackedValue(schema);
export const workflowState = new StateSchema({
  roundsUsed: z.int().nonnegative(),
  sessionId: session.nullable(),
  expected: z.hash('sha256'),
  task: temporary(requestSchema),
  message: temporary(z.string()),
  workerResult: temporary(workerSchema.nullable()),
  report: temporary(reportSchema.nullable()),
  changedFiles: temporary(strings),
  usage: temporary(z.object({ gemini: z.array(z.unknown()) })),
  stage: temporary(z.string()),
  status: temporary(z.enum(terminalStatuses).nullable()),
  reason: temporary(z.string().nullable()),
  unresolved: temporary(z.array(z.unknown()))
});

export function initial(task) {
  return { task, stage: 'baseline', roundsUsed: 0, sessionId: null, changedFiles: [],
    usage: { gemini: [] }, status: null, reason: null, unresolved: [] };
}

export function stop(status, reason, unresolved = []) {
  return { status, reason, unresolved };
}

export function resultOf(state, workerExit) {
  const { stage, roundsUsed, sessionId, changedFiles, usage, status, reason, unresolved,
    workerResult, report } = state;
  const output = { stage, roundsUsed, sessionId, changedFiles, checks: report?.checks ?? [],
    unresolved, usage, status, reason };
  if (report?.message) {
    output.message = report.message;
    output.questions = report.questions;
  }
  if (workerResult) {
    const { result } = workerResult;
    const { outcome, abortedReason, error, errors = [], deniedActions = [], stderr } = result;
    const { code, exitCode } = workerExit ?? { code: workerResult.code, exitCode: result.exitCode };
    output.worker = { code, exitCode, outcome, abortedReason, error, errors, deniedActions };
    if (stderr && !['planned', 'completed'].includes(status)) output.worker.stderr = stderr;
  }
  if (status === 'cancelled') output.abortedReason = 'user_interrupt';
  return output;
}
