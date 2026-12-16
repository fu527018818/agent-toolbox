// Stderr can contain ordinary paths, timings and remaining quota. Only
// explicit provider diagnostics should interrupt a running request.
const capacityNotice = /\b(?:model_at_capacity|at capacity|overloaded|resource_exhausted|too many requests|rate[ _-]limited)\b/i;
const limitNotice = /\b(?:rate[ _-]limit|quota|usage[ _-]limit)(?: is| has been)?[ _-](?:exceeded|exhausted|reached)\b/i;
const http429 = /^\s*429\s*$|\b(?:http(?:\/[\d.]+)?|status(?: code)?|error)[ :=]+429\b/i;

export function isModelAtCapacityText(text) {
  return typeof text === 'string' && (capacityNotice.test(text) || limitNotice.test(text) || http429.test(text));
}

// Provider exceptions and structured Worker errors can also be short error codes.
export function isCapacityError(message) {
  return isModelAtCapacityText(message) || /(?:^|[\s:(])(?:quota|rate[ _-]limit|usage limit|429)(?=$|[\s:).,!])/i.test(message);
}

export function workerFailure({ code, result }, readOnly, live) {
  const { outcome, abortedReason, error, errors = [], deniedActions = [] } = result;
  if (abortedReason === 'user_interrupt') return 'cancelled';
  if (outcome === 'model_at_capacity' || abortedReason === 'model_at_capacity' || result.capacityErrorCount ||
      [error, ...errors].some(isCapacityError) || isModelAtCapacityText(result.stderr)) return 'model_at_capacity';
  // Live rounds have no process exit status. Shutdown is checked before handoff.
  const badExit = live ? code !== null || result.exitCode !== undefined : code !== 0 || result.exitCode !== 0;
  if (badExit || result.ok !== true || abortedReason || (result.readOnly ?? false) !== readOnly ||
      !['completed', 'needs_review'].includes(outcome)) return 'failed';
  if (outcome === 'needs_review' || error || errors.length || deniedActions.length) return 'needs_review';
}
