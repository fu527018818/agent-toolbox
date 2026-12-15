import { z } from 'zod';
import { relativeFile } from './workspace.mjs';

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
export const requestSchema = z.strictObject({
  authorized: z.literal(true), cwd: text, goal: text, decisions: strings,
  allowedPaths: strings.min(1), excludedPaths: strings, acceptance: strings.min(1), checks: strings,
  baseline: z.strictObject({ root: text, head: text, branch: text,
    files: z.array(z.strictObject({ path: text, status: text, hash: text })) })
}).refine(task => [...task.allowedPaths, ...task.excludedPaths].every(rule => rule === '.' || relativeFile(rule)));

const ticket = z.strictObject({
  workflowId: z.uuid(), checkpoint: z.hash('sha256'), roundsUsed: z.int().min(0).max(limit),
  sessionId: session.nullable(), plannedPaths: strings.optional()
});
const evidence = z.string().trim().min(8);
export const resumeSchema = z.union([
  ticket.extend({ action: z.literal('rework').optional(), feedback: findings.min(1) }),
  ticket.extend({ action: z.literal('decide'), decisions: strings.min(1), feedback: findings.min(1).optional() }),
  ticket.extend({ action: z.literal('accept'), diff: evidence, checks: evidence }),
  ticket.extend({ action: z.literal('cancel') })
]);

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
