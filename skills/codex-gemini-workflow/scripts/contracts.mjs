import path from 'node:path';
import { z } from 'zod';
import { validScopes } from './workspace.mjs';

export const limit = 5;
const text = z.string().refine(value => Boolean(value.trim()));
export const strings = z.array(text);
export const session = text.refine(id => !/^-|\s/.test(id));
const blockers = z.array(z.strictObject({ question: text, reason: text, impact: text }));
export const findings = z.array(z.strictObject({ location: text, problem: text, expected: text, verify: text }));

export const planSchema = z.strictObject({
  status: z.enum(['ready', 'blocked']), steps: strings, paths: strings, blockers
});
export const reviewSchema = z.strictObject({
  status: z.enum(['pass', 'rework', 'blocked']), inspectedFiles: strings,
  evidence: z.array(z.strictObject({ criterion: text, evidence: text })), findings, blockers
});
export const reportSchema = z.strictObject({
  files: strings, selfReview: text, checks: z.array(z.strictObject({ command: text, exitCode: z.int() })), blockers
});
export const workerSchema = z.object({
  code: z.int().nullable(),
  result: z.looseObject({ errors: z.array(z.unknown()).optional(), deniedActions: z.array(z.unknown()).optional() })
});
const baseline = z.strictObject({ root: text, head: text, branch: text,
  files: z.array(z.strictObject({ path: text, status: text, hash: text })) });
const downstream = z.strictObject({ cwd: text, allowedPaths: strings.min(1), excludedPaths: strings.default([]), baseline });
const implementation = z.strictObject({
  authorized: z.literal(true), cwd: text, goal: text, decisions: strings,
  allowedPaths: strings, excludedPaths: strings, acceptance: strings.min(1), checks: strings,
  baseline, additionalWorkspaces: z.array(downstream).min(1).optional()
});
const readTask = z.strictObject({
  mode: z.literal('delegate'), action: z.literal('analyze'), cwd: text, goal: text
});
const ref = text.refine(value => !/^-|[\s\x00-\x1f]/.test(value));
const reviewTarget = z.strictObject({
  commit: ref.optional(), base: ref.optional(), uncommitted: z.literal(true).optional(), title: text.optional()
}).refine(value => [value.commit, value.base, value.uncommitted].filter(Boolean).length <= 1);
export const requestSchema = z.union([
  implementation.extend({ mode: z.literal('collaborate'), action: z.literal('execute') }).refine(validScopes),
  implementation.extend({ mode: z.literal('delegate'), action: z.literal('execute'),
    acceptance: strings.default([]), checks: strings.default([]), decisions: strings.default([]),
    excludedPaths: strings.default([]) }).refine(validScopes),
  readTask.extend({ effort: z.enum(['low', 'medium', 'high']).optional() }),
  readTask.extend({ action: z.literal('review'), review: reviewTarget.optional() })
]).refine(task => path.isAbsolute(task.cwd));

export const delegateSchema = z.strictObject({
  status: z.enum(['completed', 'blocked', 'failed']), message: text, questions: strings,
  checks: reportSchema.shape.checks
}).refine(report => (report.status === 'blocked') === Boolean(report.questions.length));

const ticket = z.strictObject({
  workflowId: z.uuid(), checkpoint: z.hash('sha256'), roundsUsed: z.int().min(0).max(limit),
  mode: z.literal('collaborate').optional(), taskAction: z.literal('execute').optional(),
  sessionId: session.nullable(), plannedPaths: strings.optional()
});
const delegated = ticket.extend({
  mode: z.literal('delegate'), taskAction: z.enum(['analyze', 'review', 'execute']),
  roundsUsed: z.int().positive(), sessionId: session, plannedPaths: z.never().optional()
});
const evidence = z.string().trim().min(8);
const resumeSchema = z.union([
  delegated.extend({ message: text }),
  delegated.extend({ action: z.literal('cancel') }),
  ticket.extend({ action: z.literal('rework').optional(), feedback: findings.min(1) }),
  ticket.extend({ action: z.literal('decide'), decisions: strings.min(1), feedback: findings.min(1).optional() }),
  ticket.extend({ action: z.literal('accept'), diff: evidence, checks: evidence }),
  ticket.extend({ action: z.literal('cancel') })
]);

// Legacy full implementation requests default to collaboration. A Gemini
// session can only be continued with its original, single-use workflow ticket.
export function parseRequest(input) {
  const { resume: raw, ...request } = input;
  const resume = raw === undefined ? null : validate(raw, resumeSchema, 'resume');
  if (request.action === 'resume') {
    if (!resume) throw new Error('A continuation is required.');
    request.action = resume.taskAction ?? 'execute';
  }
  if (request.mode === undefined) request.mode = resume?.mode ?? 'collaborate';
  if (request.action === undefined) {
    request.action = resume?.taskAction ?? (request.mode === 'collaborate' ? 'execute' : undefined);
  }
  const task = validate(request, requestSchema, 'task');
  if (resume && (task.mode !== (resume.mode ?? 'collaborate') || task.action !== (resume.taskAction ?? 'execute'))) {
    throw new Error('Continuation mode or action changed.');
  }
  return { task, resume };
}

// Keep provider schemas within the strict JSON subset supported by both CLIs.
export function outputSchema(schema) {
  const { $schema, ...json } = z.toJSONSchema(schema, { override({ jsonSchema }) {
    delete jsonSchema.minimum;
    delete jsonSchema.maximum;
  } });
  return json;
}

export function validate(value, schema, field = 'response') {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid ' + [field, ...parsed.error.issues[0].path].join('.'));
  return parsed.data;
}

export function parseOutput(raw, schema) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); }
    catch { throw new Error('Expected a single JSON result.'); }
  }
  return validate(raw, schema);
}
