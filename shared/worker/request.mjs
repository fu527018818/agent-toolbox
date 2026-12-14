import path from 'node:path';
import { sessionReadOnly } from './state.mjs';

const MODES = new Set(['analyze', 'review', 'execute', 'resume']);

export function reviewTarget(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('review must be an object.');
  }
  const { uncommitted, base, commit, title } = value;
  if (uncommitted !== undefined && typeof uncommitted !== 'boolean') {
    throw new Error('review.uncommitted must be boolean.');
  }
  for (const ref of [base, commit]) {
    if (ref !== undefined && (typeof ref !== 'string' || !ref.trim() || ref.trim().startsWith('-'))) {
      throw new Error('Expected a non-empty review ref.');
    }
  }
  if ([uncommitted, base, commit].filter(Boolean).length > 1) {
    throw new Error('review accepts at most one of uncommitted, base, or commit.');
  }
  return { uncommitted: !base && !commit, base: base?.trim(), commit: commit?.trim(), title };
}

export function normalizeRequest(options, provider, efforts, executionEffort, { inheritEffort = false } = {}) {
  const mode = options.mode ?? 'analyze';
  if (!MODES.has(mode)) throw new Error(`Invalid mode "${mode}".`);
  if (options.dangerouslyBypass) throw new Error(`dangerouslyBypass is disabled in ${provider}-worker.`);
  const defaultEffort = inheritEffort
    ? null
    : (mode === 'analyze' ? 'medium' : mode === 'review' ? 'high' : executionEffort);
  const effort = options.effort ?? defaultEffort;
  if (effort !== null && !efforts.has(effort)) throw new Error(`Invalid effort "${effort}".`);
  const cwd = path.resolve(options.cwd || process.cwd());
  const capacityThreshold = options.capacityThreshold ?? 2;
  if (!Number.isInteger(capacityThreshold) || capacityThreshold < 1) {
    throw new Error('capacityThreshold must be a positive integer.');
  }
  const sessionId = mode === 'resume' && typeof options.sessionId === 'string'
    ? options.sessionId.trim() : null;
  if (mode === 'resume' && (!sessionId || sessionId.startsWith('-') || /\s/.test(sessionId))) {
    throw new Error('resume mode requires an explicit sessionId.');
  }
  if (options.readOnly !== undefined && typeof options.readOnly !== 'boolean') {
    throw new Error('readOnly must be boolean.');
  }
  const readOnly = mode === 'resume'
    ? options.readOnly ?? sessionReadOnly(provider, cwd, sessionId)
    : mode !== 'execute';
  return {
    mode, cwd, effort, capacityThreshold, readOnly, sessionId,
    keepSkills: options.keepSkills !== false,
    rawPrompt: Boolean(options.rawPrompt),
    review: mode === 'review' ? reviewTarget(options.review) : null
  };
}
