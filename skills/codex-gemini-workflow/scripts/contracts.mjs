const string = { type: 'string' };
const list = items => ({ type: 'array', items });
const strings = list(string);
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const status = (...values) => ({ type: 'string', enum: values });
const blockers = list(object({ question: string, reason: string, impact: string }));
export const findings = list(object({ location: string, problem: string, expected: string, verify: string }));

export const planSchema = object({ status: status('ready', 'blocked'), steps: strings, paths: strings, blockers });
export const reviewSchema = object({
  status: status('pass', 'rework', 'blocked'), inspectedFiles: strings,
  evidence: list(object({ criterion: string, evidence: string })), findings, blockers
});
export const reportSchema = object({
  files: strings, selfReview: string, checks: list(object({ command: string, exitCode: { type: 'integer' } })), blockers
});
export const requestSchema = object({
  authorized: { type: 'boolean' }, cwd: string, goal: string, decisions: strings,
  allowedPaths: strings, excludedPaths: strings, acceptance: strings, checks: strings,
  baseline: object({ root: string, head: string, branch: string,
    files: list(object({ path: string, status: string, hash: string })) })
});

// Validate the small schema subset above locally as well as at the model boundary.
export function validate(value, schema, field = 'response') {
  const invalid = () => { throw new Error('Invalid ' + field); };
  switch (schema.type) {
    case 'array':
      if (!Array.isArray(value)) invalid();
      value.forEach((item, index) => validate(item, schema.items, field + '[' + index + ']'));
      break;
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.keys(value).some(key => !Object.hasOwn(schema.properties, key))) invalid();
      for (const [key, property] of Object.entries(schema.properties)) validate(value[key], property, field + '.' + key);
      break;
    case 'string':
      if (typeof value !== 'string' || !value.trim() || (schema.enum && !schema.enum.includes(value))) invalid();
      break;
    case 'boolean':
      if (typeof value !== 'boolean') invalid();
      break;
    case 'integer':
      if (!Number.isSafeInteger(value)) invalid();
      break;
  }
  return value;
}

export function parseOutput(raw, schema) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); }
    catch { throw new Error('Expected a single JSON result.'); }
  }
  return validate(raw, schema);
}
