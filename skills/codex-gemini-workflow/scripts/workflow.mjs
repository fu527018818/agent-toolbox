import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { bindCodexTurn } from '../../gemini-worker/scripts/codex-turn.mjs';
import { askCodex, createCodex } from './codex.mjs';
import { findings, parseOutput, reportSchema, requestSchema, validate } from './contracts.mjs';
import { runGemini, workerRequest } from './gemini.mjs';
import { allowed, changes, digest, relativeFile, snapshot } from './workspace.mjs';

const limit = 5;
const validSession = id => typeof id === 'string' && id.length > 0 && !/^-|\s/.test(id);
const capacity = /model_at_capacity|at capacity|overloaded|resource_exhausted|rate.limit|quota|usage limit|too many requests|\b429\b/i;

// A continuation is single-use even when a repair happened to leave identical
// bytes. Only a digest is stored, and competing launches cannot both unlink it.
function checkpointFile(checkpoint) {
  return path.join(os.tmpdir(), 'agent-toolbox-resume-' + digest([os.homedir(), checkpoint]));
}
function consume(checkpoint) {
  try { fs.unlinkSync(checkpointFile(checkpoint)); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function validateTask(task) {
  validate(task, requestSchema, 'task');
  if (!task.authorized) throw new Error('Explicit implementation authorization required.');
  if (!task.acceptance.length || !task.allowedPaths.length) throw new Error('Missing acceptance criteria or scope.');
  for (const rule of [...task.allowedPaths, ...task.excludedPaths]) {
    if (rule !== '.' && !relativeFile(rule)) {
      throw new Error('Expected literal relative file or directory paths.');
    }
  }
}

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

export async function runWorkflow(input, {
  threadId, turnId, signal = new AbortController().signal, check, codex, worker = runGemini, consumeCheckpoint,
  stderr = process.stderr, progress = event => stderr.write(JSON.stringify(event) + '\n')
} = {}) {
  const start = Date.now();
  const result = { stage: 'baseline', roundsUsed: 0, sessionId: null, changedFiles: [],
    checks: [], evidence: [], unresolved: [], usage: { sdk: [], gemini: [] } };
  let task, expected, current, plan, feedback = [];
  function poll() {
    check?.();
    signal.throwIfAborted();
  }
  function enter(stage) {
    result.stage = stage;
    progress({ stage, round: result.roundsUsed });
    poll();
  }
  function inspect() {
    current = snapshot(task.cwd);
    const delta = changes(task, current);
    result.changedFiles = delta.files;
    return delta.conflicts;
  }
  function checkpoint() {
    return digest([task, current, result.sessionId, result.roundsUsed]);
  }
  function stop(status, reason, unresolved = []) {
    check?.();
    if (signal.aborted || status === 'cancelled') {
      status = 'cancelled';
      reason = 'user_interrupt';
      result.abortedReason = reason;
    }
    if (['ready_for_acceptance', 'needs_review'].includes(status) && result.sessionId && result.roundsUsed < limit) {
      result.continuation = { sessionId: result.sessionId, roundsUsed: result.roundsUsed, checkpoint: checkpoint() };
    }
    progress({ stage: result.stage, round: result.roundsUsed, status });
    return { ...result, status, reason, unresolved, durationMs: Date.now() - start };
  }

  try {
    const { resume, ...request } = input;
    validateTask(request);
    task = request;
    enter('baseline');
    const conflicts = inspect();
    if (resume !== undefined) {
      if (!validSession(resume?.sessionId) || !Number.isInteger(resume.roundsUsed) ||
          resume.roundsUsed < 1 || resume.roundsUsed > limit) throw new Error('Invalid continuation identity or round count.');
      result.roundsUsed = resume.roundsUsed;
      result.sessionId = resume.sessionId;
      feedback = validate(resume.feedback, findings, 'feedback');
      if (!feedback.length) throw new Error('Desktop feedback required.');
      if (result.roundsUsed === limit) return stop('blocked', 'round_limit', feedback);
      if (resume.checkpoint !== checkpoint() || (consumeCheckpoint && !consumeCheckpoint(resume.checkpoint))) {
        return stop('blocked', 'stale_continuation', feedback);
      }
    } else if (digest(task.baseline) !== digest(current)) {
      return stop('blocked', 'baseline_changed', result.changedFiles);
    }
    if (conflicts.length) return stop('blocked', 'scope_conflict', conflicts);
    expected = digest(current);
    if (!resume) {
      enter('plan');
      codex ??= await createCodex();
      plan = await askCodex(codex, 'plan', { task }, signal, result.usage.sdk);
      poll();
      if (plan.status === 'blocked') return stop('blocked', 'decision_required', plan.blockers);
      const outside = plan.paths.filter(file => !allowed(task, file));
      if (outside.length) return stop('blocked', 'scope_conflict', outside);
    }

    while (result.roundsUsed < limit) {
      poll();
      inspect();
      if (expected !== digest(current)) return stop('blocked', 'workspace_changed', feedback);
      const request = workerRequest(task, plan, feedback, result.sessionId);
      poll();
      result.roundsUsed++;
      enter('execute');
      const { code, result: response } = await worker(request, { threadId, turnId, signal, stderr });
      poll();
      const { sessionId, outcome, errors = [], deniedActions = [], error, usage, exitCode, abortedReason } = response;
      result.usage.gemini.push({ round: result.roundsUsed, usage: usage ?? null });
      result.worker = { code, exitCode, outcome, abortedReason, error, errors, deniedActions };
      const failure = workerFailure(code, response);
      if (validSession(sessionId) && !result.sessionId) result.sessionId = sessionId;
      const outside = inspect();
      if (!failure || failure === 'needs_review') {
        if (!validSession(sessionId) || result.sessionId !== sessionId) return stop('failed', 'missing_or_changed_session');
        if (outside.length) return stop('blocked', 'scope_conflict', outside);
      }
      if (failure) {
        if (response.stderr) result.worker.stderr = response.stderr;
        const reason = abortedReason || (outcome === 'completed' ? 'worker_error' : outcome) || 'worker_error';
        return stop(failure, reason, [error, ...errors, ...deniedActions, ...outside].filter(Boolean));
      }
      const report = parseOutput(response.structuredOutput ?? response.lastMessage, reportSchema);
      result.checks = report.checks;
      result.selfReview = report.selfReview;
      const outOfScope = report.files.filter(file => !allowed(task, file));
      if (outOfScope.length) return stop('blocked', 'scope_conflict', outOfScope);
      progress({ stage: 'checks', round: result.roundsUsed, files: result.changedFiles.length,
        checks: report.checks.length, failed: report.checks.filter(c => c.exitCode !== 0).length });
      poll();
      if (report.blockers.length) return stop('blocked', 'decision_required', report.blockers);

      expected = digest(current);
      enter('review');
      codex ??= await createCodex();
      const review = await askCodex(codex, 'review', {
        task, round: result.roundsUsed, report, previousFindings: feedback, changedFiles: result.changedFiles
      }, signal, result.usage.sdk);
      poll();
      inspect();
      if (expected !== digest(current)) return stop('blocked', 'workspace_changed', feedback);
      result.evidence = review.evidence;
      if (review.status === 'blocked') return stop('blocked', 'decision_required', review.blockers);
      if (review.status === 'pass') {
        const gaps = evidenceGaps(task, report, review, result.changedFiles);
        if (gaps.length) return stop('blocked', 'incomplete_evidence', gaps);
        return stop('ready_for_acceptance', 'review_passed');
      }
      feedback = review.findings;
      progress({ stage: 'rework', round: result.roundsUsed, findings: feedback.length });
      // Give IPC cancellation queued during a synchronous Git inspection a turn.
      await new Promise(resolve => setImmediate(resolve));
    }
    return stop('blocked', 'round_limit', feedback);
  } catch (error) {
    if (task) {
      try { inspect(); } catch (failure) { result.inspectionError = failure.message; }
    }
    return stop(capacity.test(error.message) ? 'model_at_capacity' : 'failed', error.message, feedback);
  }
}

if (isMainEntry(import.meta.url)) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  process.on('message', message => { if (message === 'cancel') cancel(); });
  process.once('disconnect', cancel);
  process.channel?.unref();
  let turn;
  try {
    if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
    const args = process.argv.slice(2);
    if (!args.length) throw new Error('Pass --codex-turn <thread_id> <turn_id>.');
    turn = bindCodexTurn(args, cancel);
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    const result = await runWorkflow(JSON.parse(raw), {
      threadId: args[1], turnId: args[2], check: turn.check, signal: controller.signal, consumeCheckpoint: consume
    });
    const guardActive = turn.guard.enabled();
    if (guardActive && result.status === 'cancelled') turn.guard.hook('Interrupt');
    if (guardActive && result.status === 'ready_for_acceptance') {
      try { turn.guard.markReviewed(result.sessionId); }
      catch (error) {
        result.status = 'blocked';
        result.reason = error.message;
        delete result.continuation;
      }
    }
    if (result.continuation) {
      try { fs.writeFileSync(checkpointFile(result.continuation.checkpoint), '', { mode: 0o600 }); }
      catch (error) {
        delete result.continuation;
        result.continuationError = error.message;
      }
    }
    const output = JSON.stringify({ ...result, guardActive }) + '\n';
    if (result.status === 'cancelled') {
      // Exit closes the last kill-on-close Job handle even if inherited pipes remain open.
      process.stdout.write(output, () => process.exit(1));
    } else process.stdout.write(output);
    if (result.status !== 'ready_for_acceptance') process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ stage: 'input', status: 'failed', reason: error.message, roundsUsed: 0 }));
    process.exitCode = 1;
  } finally {
    turn?.close();
    if (process.connected) process.disconnect();
  }
}
