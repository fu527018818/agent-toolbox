import { setImmediate } from 'node:timers/promises';
import { interrupt } from '@langchain/langgraph';
import { askCodex, createCodex } from './codex.mjs';
import { limit, parseOutput, reportSchema, session, validate, workerSchema } from './contracts.mjs';
import { runGemini, workerRequest } from './gemini.mjs';
import { initial, stop } from './state.mjs';
import { allowed, changes, digest, snapshot } from './workspace.mjs';

export const capacity = /model_at_capacity|at capacity|overloaded|resource_exhausted|rate.limit|quota|usage limit|too many requests|\b429\b/i;

function evidenceGaps(task, report, review, files) {
  const gaps = [];
  for (const file of files) if (!review.inspectedFiles.includes(file)) gaps.push('Unreviewed path: ' + file);
  for (const file of report.files) if (!files.includes(file)) gaps.push('Reported change missing from Git: ' + file);
  for (const criterion of task.acceptance) {
    if (!review.evidence.some(item => item.criterion === criterion &&
        !/^(ok|yes|pass(ed)?|done|true|n\/a|通过|完成|符合|已验证)[.!。！\s]*$/i.test(item.evidence.trim()))) {
      gaps.push('Missing evidence: ' + criterion);
    }
  }
  for (const command of task.checks) {
    if (!report.checks.some(check => check.command === command)) gaps.push('Missing check: ' + command);
  }
  for (const { command, exitCode } of report.checks) if (exitCode !== 0) gaps.push(command + ' exited ' + exitCode);
  return gaps;
}

function workerFailure(code, result) {
  const { outcome, abortedReason, error, errors = [], deniedActions = [] } = result;
  if (abortedReason === 'user_interrupt') return 'cancelled';
  if (outcome === 'model_at_capacity' || abortedReason === 'model_at_capacity' || result.capacityErrorCount ||
      capacity.test([error, ...errors, result.stderr].join(' '))) return 'model_at_capacity';
  if (code !== 0 || result.exitCode !== 0 || result.ok !== true || abortedReason || result.readOnly === true ||
      !['completed', 'needs_review'].includes(outcome)) return 'failed';
  if (outcome === 'needs_review' || error || errors.length || deniedActions.length) return 'needs_review';
}

export function inspectWorkspace(task) {
  const current = snapshot(task.cwd);
  const { files, conflicts } = changes(task, current);
  return { changedFiles: files, conflicts, expected: digest(current) };
}

// These are the only replayable nodes. No model calls or side effects before
// interrupt. All resume inputs have been verified and claimed by the caller.
export function waitForDesktop(kind) {
  return state => {
    const { task, action, feedback, changedFiles } = interrupt(kind);
    const resumed = { ...initial(task), stage: kind, changedFiles, roundsUsed: state.roundsUsed,
      sessionId: state.sessionId, feedback: feedback ?? [] };
    if (action === 'accept') return { ...resumed, ...stop('accepted', 'desktop_accepted') };
    if (action === 'cancel') return { ...resumed, ...stop('cancelled', 'user_interrupt') };
    return resumed;
  };
}

export function createNodes(runtime) {
  const { poll, progress, threadId, turnId, stderr, worker = runGemini } = runtime;
  let { codex } = runtime;

  // Keep the in-flight operation available for cleanup if LangGraph observes
  // abort first. Each node receives a fresh usage accumulator for this step.
  function node(stage, run) {
    return (state, config) => {
      const usage = { sdk: [...state.usage.sdk], gemini: [...state.usage.gemini] };
      const current = { ...state, stage, usage };
      runtime.last = current;
      runtime.active = (async () => {
        poll();
        if (stage !== 'execute') progress({ stage, round: current.roundsUsed });
        poll();
        const update = await run(current, config.signal);
        poll();
        return { stage, usage, ...update };
      })();
      return runtime.active;
    };
  }

  return {
    baseline: node('baseline', ({ task }) => {
      const { changedFiles, conflicts, expected } = inspectWorkspace(task);
      if (expected !== digest(task.baseline)) return { changedFiles, ...stop('blocked', 'baseline_changed', changedFiles) };
      if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      return { changedFiles, expected };
    }),

    plan: node('plan', async ({ task, usage }, signal) => {
      codex ??= await createCodex();
      const plan = await askCodex(codex, 'plan', { task }, signal, usage.sdk);
      if (plan.status === 'blocked') return stop('blocked', 'decision_required', plan.blockers);
      const outside = plan.paths.filter(file => !allowed(task, file));
      if (outside.length) return stop('blocked', 'scope_conflict', outside);
      return { implementationPlan: plan };
    }),

    execute: node('execute', async (state, signal) => {
      const { task, implementationPlan, feedback, sessionId, roundsUsed, usage } = state;
      if (roundsUsed >= limit) return stop('blocked', 'round_limit', feedback);
      if (roundsUsed && (!sessionId || !feedback.length)) throw new Error('Missing repair context.');
      const { changedFiles, expected, conflicts } = inspectWorkspace(task);
      if (expected !== state.expected) return { changedFiles, ...stop('blocked', 'workspace_changed', feedback) };
      if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      const request = workerRequest(task, implementationPlan, feedback, sessionId,
        [...changedFiles, ...(runtime.plannedPaths ?? [])]);
      const round = roundsUsed + 1;
      progress({ stage: 'execute', round });
      // Let pending IPC cancellation run after synchronous Git and skill discovery.
      await setImmediate();
      poll();
      const reset = { roundsUsed: round, report: null, assessment: null, workerResult: null };
      runtime.last = { ...state, ...reset };
      const response = await worker(request, { threadId, turnId, signal, stderr });
      poll();
      const workerResult = validate(response, workerSchema, 'worker');
      usage.gemini.push({ round, usage: workerResult.result.usage ?? null });
      return { ...reset, workerResult };
    }),

    inspect: node('inspect', state => {
      const { task, workerResult: { code, result }, roundsUsed } = state;
      const { sessionId, outcome, error, errors = [], deniedActions = [], abortedReason } = result;
      const { changedFiles, expected, conflicts } = inspectWorkspace(task);
      const valid = session.safeParse(sessionId).success;
      const update = { changedFiles, expected, sessionId: state.sessionId ?? (valid ? sessionId : null) };
      const failure = workerFailure(code, result);
      if (!failure || failure === 'needs_review') {
        if (!valid || update.sessionId !== sessionId) return { ...update, ...stop('failed', 'missing_or_changed_session') };
        if (conflicts.length) return { ...update, ...stop('blocked', 'scope_conflict', conflicts) };
      }
      if (failure) {
        const reason = abortedReason || (outcome === 'completed' ? 'worker_error' : outcome) || 'worker_error';
        const unresolved = [error, ...errors, ...deniedActions, ...conflicts].filter(Boolean);
        return { ...update, ...stop(failure, reason, unresolved) };
      }
      runtime.last = { ...state, ...update };
      const report = parseOutput(result.structuredOutput ?? result.lastMessage, reportSchema);
      const outside = report.files.filter(file => !allowed(task, file));
      if (outside.length) return { ...update, report, ...stop('blocked', 'scope_conflict', outside) };
      progress({ stage: 'checks', round: roundsUsed, files: changedFiles.length,
        checks: report.checks.length, failed: report.checks.filter(c => c.exitCode !== 0).length });
      if (report.blockers.length) return { ...update, report, ...stop('blocked', 'decision_required', report.blockers) };
      return { ...update, report };
    }),

    review: node('review', async (state, signal) => {
      const { task, report, changedFiles, feedback, roundsUsed, usage } = state;
      codex ??= await createCodex();
      const assessment = await askCodex(codex, 'review', {
        task, round: roundsUsed, report, previousFindings: feedback, changedFiles
      }, signal, usage.sdk);
      poll();
      const current = inspectWorkspace(task);
      if (state.expected !== current.expected) {
        return { changedFiles: current.changedFiles, ...stop('blocked', 'workspace_changed', feedback) };
      }
      if (assessment.status === 'blocked') return { assessment, ...stop('blocked', 'decision_required', assessment.blockers) };
      if (assessment.status === 'rework') {
        const feedback = assessment.findings;
        progress({ stage: 'rework', round: roundsUsed, findings: feedback.length });
        await setImmediate();
        if (roundsUsed >= limit) return { assessment, ...stop('blocked', 'round_limit', feedback) };
        return { assessment, feedback };
      }
      return { assessment };
    }),

    verify: node('verify', ({ task, report, assessment, changedFiles }) => {
      const gaps = evidenceGaps(task, report, assessment, changedFiles);
      if (gaps.length) return stop('blocked', 'incomplete_evidence', gaps);
      return stop('ready_for_acceptance', 'review_passed');
    })
  };
}
