import { StateSchema, UntrackedValue } from '@langchain/langgraph';
import { z } from 'zod';
import { findings, limit, planSchema, reportSchema, requestSchema, reviewSchema, session, strings, workerSchema } from './contracts.mjs';

// Only these three channels survive a process boundary. The desktop must
// resupply the authorized task. Reports, prompts and evidence stay in memory.
const temporary = schema => new UntrackedValue(schema);
export const workflowState = new StateSchema({
  roundsUsed: z.int().min(0).max(limit),
  sessionId: session.nullable(),
  expected: z.hash('sha256'),
  task: temporary(requestSchema),
  implementationPlan: temporary(planSchema),
  feedback: temporary(findings),
  workerResult: temporary(workerSchema.nullable()),
  report: temporary(reportSchema.nullable()),
  assessment: temporary(reviewSchema.nullable()),
  changedFiles: temporary(strings),
  usage: temporary(z.object({ sdk: z.array(z.unknown()), gemini: z.array(z.unknown()) })),
  stage: temporary(z.string()),
  status: temporary(z.enum(['ready_for_acceptance', 'needs_review', 'blocked', 'failed',
    'cancelled', 'model_at_capacity', 'accepted']).nullable()),
  reason: temporary(z.string().nullable()),
  unresolved: temporary(z.array(z.unknown()))
});

export function initial(task) {
  return { task, stage: 'baseline', roundsUsed: 0, sessionId: null, changedFiles: [],
    usage: { sdk: [], gemini: [] }, feedback: [], status: null, reason: null, unresolved: [] };
}

export function stop(status, reason, unresolved = []) {
  return { status, reason, unresolved };
}

export function resultOf(state) {
  const { stage, roundsUsed, sessionId, changedFiles, usage, status, reason, unresolved,
    workerResult, report, assessment } = state;
  const output = { stage, roundsUsed, sessionId, changedFiles, checks: report?.checks ?? [],
    evidence: assessment?.evidence ?? [], unresolved, usage, status, reason };
  if (report) output.selfReview = report.selfReview;
  if (workerResult) {
    const { code, result } = workerResult;
    const { exitCode, outcome, abortedReason, error, errors = [], deniedActions = [], stderr } = result;
    output.worker = { code, exitCode, outcome, abortedReason, error, errors, deniedActions };
    if (stderr && status !== 'ready_for_acceptance') output.worker.stderr = stderr;
  }
  if (status === 'cancelled') output.abortedReason = 'user_interrupt';
  return output;
}
