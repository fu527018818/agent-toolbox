import { setImmediate } from 'node:timers/promises';
import { interrupt } from '@langchain/langgraph';
import { askCodex, createCodex } from './codex.mjs';
import { activityData, counters, tokens } from './events.mjs';
import { delegateSchema, limit, parseOutput, reportSchema, session, validate, workerSchema } from './contracts.mjs';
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

function workerFailure(code, result, readOnly) {
  const { outcome, abortedReason, error, errors = [], deniedActions = [] } = result;
  if (abortedReason === 'user_interrupt') return 'cancelled';
  if (outcome === 'model_at_capacity' || abortedReason === 'model_at_capacity' || result.capacityErrorCount ||
      capacity.test([error, ...errors, result.stderr].join(' '))) return 'model_at_capacity';
  if (code !== 0 || result.exitCode !== 0 || result.ok !== true || abortedReason || (result.readOnly ?? false) !== readOnly ||
      !['completed', 'needs_review'].includes(outcome)) return 'failed';
  if (outcome === 'needs_review' || error || errors.length || deniedActions.length) return 'needs_review';
}

export function inspectWorkspace(runtime) {
  const { task } = runtime;
  const current = snapshot(task.cwd);
  const baseline = task.baseline ?? (runtime.readBaseline ??= current);
  const { files, conflicts } = changes(task.baseline ? task : {
    ...task, baseline, allowedPaths: [], excludedPaths: []
  }, current);
  return { changedFiles: files, conflicts, expected: digest(current) };
}

// These are the only replayable nodes. No model calls or side effects before
// interrupt. All resume inputs have been verified and claimed by the caller.
export function waitForDesktop(kind) {
  return state => {
    const { task, action, feedback, changedFiles, message } = interrupt(kind);
    const resumed = { ...initial(task), stage: kind, changedFiles, message: message ?? '', roundsUsed: state.roundsUsed,
      sessionId: state.sessionId, feedback: feedback ?? [] };
    if (action === 'accept') return { ...resumed, ...stop('accepted', 'desktop_accepted') };
    if (action === 'cancel') return { ...resumed, ...stop('cancelled', 'user_interrupt') };
    return resumed;
  };
}

export function createNodes(runtime) {
  const { poll, emit, threadId, turnId, worker = runGemini } = runtime;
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
        const round = current.roundsUsed + Number(stage === 'execute');
        const sdk = stage === 'plan' || stage === 'review';
        const source = sdk ? 'codex-sdk' : stage === 'execute' ? 'gemini' : 'workflow';
        const start = Date.now();
        const activity = data => {
          if (!config.signal.aborted) emit('activity', stage, round, activityData(data), source);
        };
        if (stage !== 'execute') emit('stage_started', stage, round, {}, source);
        poll();
        let update;
        try { update = await run(current, config.signal, activity); }
        catch (error) {
          emit('stage_failed', stage, round, { elapsedMs: Date.now() - start, cancelled: config.signal.aborted }, source);
          throw error;
        }
        poll();
        // A preflight stop has no Gemini activity to report.
        if (stage === 'execute' && !update.workerResult) return { stage, usage, ...update };
        const data = { elapsedMs: Date.now() - start };
        if (sdk) {
          data.usage = tokens(usage.sdk.at(-1)?.usage);
          data.outcome = update.assessment?.status ?? update.implementationPlan?.status ?? update.status;
          if (update.assessment) data.findings = update.assessment.findings.length;
        }
        if (update.workerResult) {
          const result = update.workerResult.result;
          Object.assign(data, counters(result), { usage: tokens(result.usage) });
          if (typeof result.processReused === 'boolean') data.processReused = result.processReused;
          if (result.usageScope) data.usageScope = result.usageScope;
          if (['completed', 'failed', 'incomplete', 'model_at_capacity', 'needs_review'].includes(result.outcome)) {
            data.outcome = result.outcome;
          }
        }
        if (stage === 'baseline') data.valid = !update.status;
        emit(stage === 'baseline' ? 'baseline_checked' : 'stage_completed', stage, round, data, source);
        return { stage, usage, ...update };
      })();
      return runtime.active;
    };
  }

  return {
    baseline: node('baseline', ({ task }) => {
      const { changedFiles, conflicts, expected } = inspectWorkspace(runtime);
      if (task.baseline && expected !== digest(task.baseline)) return { changedFiles, ...stop('blocked', 'baseline_changed', changedFiles) };
      if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      return { changedFiles, expected };
    }),

    plan: node('plan', async ({ task, usage }, signal, activity) => {
      codex ??= await createCodex();
      const plan = await askCodex(codex, 'plan', { task }, signal, usage.sdk, activity);
      if (plan.status === 'blocked') return stop('blocked', 'decision_required', plan.blockers);
      const outside = plan.paths.filter(file => !allowed(task, file));
      if (outside.length) return stop('blocked', 'scope_conflict', outside);
      return { implementationPlan: plan };
    }),

    execute: node('execute', async (state, signal, activity) => {
      const { task, implementationPlan, feedback, sessionId, roundsUsed, usage } = state;
      const delegated = task.mode === 'delegate';
      if (!delegated && roundsUsed >= limit) return stop('blocked', 'round_limit', feedback);
      if (roundsUsed && (!sessionId || (delegated ? !state.message : !feedback.length))) throw new Error('Missing repair context.');
      const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
      if (expected !== state.expected) return { changedFiles, ...stop('blocked', 'workspace_changed', feedback) };
      if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      const request = workerRequest(task, implementationPlan, feedback, sessionId,
        [...changedFiles, ...(runtime.plannedPaths ?? [])], state.message);
      const round = roundsUsed + 1;
      emit('stage_started', 'execute', round, { action: request.mode, readOnly: request.readOnly }, 'gemini');
      // Let pending IPC cancellation run after synchronous Git and skill discovery.
      await setImmediate();
      poll();
      const reset = { roundsUsed: round, report: null, assessment: null, workerResult: null };
      runtime.last = { ...state, ...reset };
      const response = await worker(request, { threadId, turnId, signal, activity });
      poll();
      const workerResult = validate(response, workerSchema, 'worker');
      const geminiUsage = { round, usage: workerResult.result.usage ?? null };
      if (workerResult.result.usageScope) geminiUsage.scope = workerResult.result.usageScope;
      if (workerResult.result.numTurns != null && workerResult.result.numTurnsScope) {
        geminiUsage.numTurns = workerResult.result.numTurns;
        geminiUsage.numTurnsScope = workerResult.result.numTurnsScope;
      }
      usage.gemini.push(geminiUsage);
      return { ...reset, workerResult };
    }),

    inspect: node('inspect', state => {
      const { task, workerResult: { code, result }, roundsUsed } = state;
      const { sessionId, outcome, error, errors = [], deniedActions = [], abortedReason } = result;
      const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
      const valid = session.safeParse(sessionId).success;
      const update = { changedFiles, expected, sessionId: state.sessionId ?? (valid ? sessionId : null) };
      const failure = workerFailure(code, result, task.action !== 'execute');
      if (!failure || failure === 'needs_review') {
        if (!valid || update.sessionId !== sessionId) return { ...update, ...stop('failed', 'missing_or_changed_session') };
        if (conflicts.length) return { ...update, ...stop('blocked', 'scope_conflict', conflicts) };
      }
      if (failure) {
        const reason = abortedReason || (outcome === 'completed' ? 'worker_error' : outcome) || 'worker_error';
        const unresolved = [error, ...errors, ...deniedActions, ...conflicts].filter(Boolean);
        if (task.mode === 'delegate' && failure === 'needs_review') {
          try { update.report = parseOutput(result.structuredOutput ?? result.lastMessage, delegateSchema); }
          catch { /* Keep the transport failure and denials authoritative. */ }
        }
        return { ...update, ...stop(failure, reason, unresolved) };
      }
      runtime.last = { ...state, ...update };
      const delegated = task.mode === 'delegate';
      const report = parseOutput(result.structuredOutput ?? result.lastMessage, delegated ? delegateSchema : reportSchema);
      const failed = report.checks.filter(c => c.exitCode !== 0).length;
      if (task.action === 'execute') emit('checks_completed', 'checks', roundsUsed,
        { files: changedFiles.length, checks: report.checks.length, failed }, 'gemini');
      if (delegated) {
        if (report.status === 'blocked') return { ...update, report, ...stop('blocked', 'decision_required', report.questions) };
        if (report.status === 'failed' || failed) return { ...update, report, ...stop('failed', 'delegate_failed') };
        return { ...update, report, ...stop('completed', 'gemini_completed') };
      }
      const outside = report.files.filter(file => !allowed(task, file));
      if (outside.length) return { ...update, report, ...stop('blocked', 'scope_conflict', outside) };
      if (report.blockers.length) return { ...update, report, ...stop('blocked', 'decision_required', report.blockers) };
      return { ...update, report };
    }),

    review: node('review', async (state, signal, activity) => {
      const { task, report, changedFiles, feedback, roundsUsed, usage } = state;
      codex ??= await createCodex();
      const assessment = await askCodex(codex, 'review', {
        task, round: roundsUsed, report, previousFindings: feedback, changedFiles
      }, signal, usage.sdk, activity);
      poll();
      const current = inspectWorkspace(runtime);
      if (state.expected !== current.expected) {
        return { changedFiles: current.changedFiles, ...stop('blocked', 'workspace_changed', feedback) };
      }
      if (assessment.status === 'blocked') return { assessment, ...stop('blocked', 'decision_required', assessment.blockers) };
      if (assessment.status === 'rework') {
        const feedback = assessment.findings;
        emit('rework_required', 'rework', roundsUsed, { findings: feedback.length, remaining: limit - roundsUsed }, 'codex-sdk');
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
