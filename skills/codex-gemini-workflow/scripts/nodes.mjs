import { setImmediate } from 'node:timers/promises';
import { interrupt } from '@langchain/langgraph';
import { beginWrite, reserveWorkspace } from './checkpoints.mjs';
import { askCodex, createCodex } from './codex.mjs';
import { activityData, counters, stageMetrics, tokens } from './events.mjs';
import { delegateSchema, limit, parseOutput, reportSchema, session, validate, workerSchema } from './contracts.mjs';
import { workerRequest } from './gemini.mjs';
import { workerFailure } from './provider-status.mjs';
import { runWorkerOnce } from './worker-client.mjs';
import { initial, stop } from './state.mjs';
import { allowed, inspectWorkspace, workspaceDigest, workspaceRoots, workspaces } from './workspace.mjs';

function evidenceGaps(task, report, review, files) {
  const gaps = [];
  const inspected = new Set(review.inspectedFiles);
  const actual = new Set(files);
  for (const file of files) if (!inspected.has(file)) gaps.push('Unreviewed path: ' + file);
  for (const file of report.files) if (!actual.has(file)) gaps.push('Reported change missing from Git: ' + file);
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
  const { poll, emit, threadId, turnId } = runtime;
  const worker = runtime.worker ?? runtime.gemini?.run ?? runWorkerOnce;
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
        const data = {};
        const activity = value => {
          if (config.signal.aborted) return;
          runtime.retrieval?.observe(stage, round, value);
          Object.assign(data, counters(value));
          emit('activity', stage, round, activityData(value), source);
        };
        if (stage !== 'execute') {
          emit('stage_started', stage, round, {}, source);
          poll();
        }
        let update;
        try {
          update = await run(current, config.signal, activity);
          poll();
        } catch (error) {
          emit('stage_failed', stage, round, { elapsedMs: Date.now() - start, cancelled: config.signal.aborted }, source);
          throw error;
        } finally {
          Object.assign(data, counters(update?.workerResult?.result));
          data.elapsedMs = Date.now() - start;
          // A preflight stop or abort before dispatch is not a Gemini request.
          if (stage !== 'execute' || usage.gemini.length > state.usage.gemini.length) {
            runtime.stages.push(stageMetrics(stage, round, source, data));
          }
        }
        if (stage === 'execute' && !update.workerResult) return { stage, usage, ...update };
        if (sdk) {
          data.usage = usage.sdk.at(-1)?.usage;
          data.outcome = update.assessment?.status ?? update.implementationPlan?.status ?? update.status;
          if (update.implementationPlan) data.planTotal = update.implementationPlan.steps.length;
          if (update.assessment) data.findings = update.assessment.findings.length;
        }
        if (update.workerResult) {
          const result = update.workerResult.result;
          data.usage = usage.gemini.at(-1).usage;
          if (['completed', 'failed', 'incomplete', 'model_at_capacity', 'needs_review'].includes(result.outcome)) {
            data.outcome = result.outcome;
          }
        }
        if (stage === 'baseline') data.valid = !update.status;
        if (update.status) data.outcome ??= update.status;
        emit(stage === 'baseline' ? 'baseline_checked' : 'stage_completed', stage, round, data, source);
        return { stage, usage, ...update };
      })();
      return runtime.active;
    };
  }

  return {
    baseline: node('baseline', ({ task }) => {
      const { changedFiles, conflicts, expected } = inspectWorkspace(runtime);
      if (task.baseline && expected !== workspaceDigest(workspaces(task).map(scope => scope.baseline))) {
        return { changedFiles, ...stop('blocked', 'baseline_changed', changedFiles) };
      }
      if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      return { changedFiles, expected };
    }),

    plan: node('plan', async ({ task, usage }, signal, activity) => {
      codex ??= await createCodex(workspaceRoots(task));
      const plan = await askCodex(codex, 'plan', { task }, signal, usage.sdk, activity, runtime.retrieval?.key);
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
      if (task.action === 'execute') {
        const reason = reserveWorkspace(runtime);
        if (reason) return stop('blocked', reason);
        // Planning, review or lock acquisition may have changed the workspace.
        const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
        if (expected !== state.expected) return { changedFiles, ...stop('blocked', 'workspace_changed', feedback) };
        if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      }
      // Read-only delegation comes directly from baseline or a validated resume.
      const request = workerRequest(task, implementationPlan, feedback, sessionId,
        [...state.changedFiles, ...(runtime.plannedPaths ?? [])], state.message);
      const round = roundsUsed + 1;
      emit('stage_started', 'execute', round, { action: request.mode, readOnly: request.readOnly }, 'gemini');
      // Let pending IPC cancellation run after synchronous Git and skill discovery.
      await setImmediate();
      poll();
      const reset = { roundsUsed: round, report: null, assessment: null, workerResult: null };
      runtime.last = { ...state, ...reset };
      if (!request.readOnly) beginWrite(runtime);
      const entry = { round, usage: null };
      usage.gemini.push(entry);
      const response = await worker(request, { threadId, turnId, signal, activity, task, round, retrievalKey: runtime.retrieval?.key });
      poll();
      const workerResult = validate(response, workerSchema, 'worker');
      entry.usage = tokens(workerResult.result.usage);
      return { ...reset, workerResult };
    }),

    inspect: node('inspect', state => {
      const { task, workerResult, roundsUsed } = state;
      const { result } = workerResult;
      const { sessionId, outcome, error, errors = [], deniedActions = [], abortedReason } = result;
      const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
      const valid = session.safeParse(sessionId).success;
      const update = { changedFiles, expected, sessionId: state.sessionId ?? (valid ? sessionId : null) };
      const failure = workerFailure(workerResult, task.action !== 'execute', Boolean(runtime.gemini));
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
      codex ??= await createCodex(workspaceRoots(task));
      const assessment = await askCodex(codex, 'review', {
        task, round: roundsUsed, report, previousFindings: feedback, changedFiles
      }, signal, usage.sdk, activity, runtime.retrieval?.key);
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
