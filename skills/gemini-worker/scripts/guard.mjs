import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');

function write(file, data) {
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function evidence(value) {
  if (typeof value !== 'string' || value.trim().length < 8) throw new Error('Provide specific evidence.');
  return hash(value.trim());
}

export function matchesAcceptance(decision, { diff, checks }) {
  return decision?.diff === evidence(diff) && decision.checks === evidence(checks);
}

// The prompt hook only registers this turn. No inference of user intent.
// Each write owns a separate record so late completions cannot replace a newer run.
export function turnGuard(thread, turn) {
  if (!thread || !turn) throw new Error('Missing Codex turn.');
  const key = hash(JSON.stringify([os.homedir(), thread.toLowerCase(), turn.toLowerCase()]));
  const dir = path.join(os.tmpdir(), 'agent-toolbox-gemini', key);
  const latest = path.join(dir, 'latest');
  const verdict = path.join(dir, 'verdict');
  const reviewed = path.join(dir, 'reviewed');
  const cancelled = () => fs.existsSync(path.join(dir, 'cancelled'));
  const enabled = () => fs.existsSync(dir);
  function state() {
    const id = read(latest);
    if (!id) return null;
    const runs = fs.readdirSync(dir).filter(name => name.endsWith('.run')).map(name => read(path.join(dir, name)));
    const last = runs.find(run => run.id === id);
    const decision = read(verdict);
    return { last, running: runs.some(run => !run.outcome && alive(run.pid)),
      decision: decision?.id === id ? decision : null };
  }
  function begin(invocation) {
    if (invocation.readOnly || !enabled()) return;
    if (cancelled()) throw new Error('Turn cancelled.');
    const id = randomUUID();
    const file = path.join(dir, id + '.run');
    write(file, { id, pid: process.pid });
    write(latest, id);
    const workflow = process.ppid;
    return result => write(file, { id, workflow, outcome: result.outcome, sessionId: result.sessionId });
  }
  function markReviewed(sessionId) {
    const last = state()?.last;
    if (last?.workflow !== process.pid || last.sessionId !== sessionId || last.outcome !== 'completed') {
      throw new Error('A different write superseded this workflow.');
    }
    write(reviewed, last.id);
  }
  function decide({ sessionId, diff, checks, reason }) {
    const current = state();
    if (!current?.last || cancelled() || current.running) throw new Error('No stopped write in an active turn.');
    const { last } = current;
    if (reason !== undefined) {
      write(verdict, { id: last.id, blocker: evidence(reason) });
      return { blocked: true };
    }
    if (last.outcome !== 'completed' || !last.sessionId || sessionId !== last.sessionId) {
      throw new Error('Acceptance requires the latest completed Gemini session.');
    }
    if (read(reviewed) !== last.id) throw new Error('Workflow review has not passed.');
    write(verdict, { id: last.id, diff: evidence(diff), checks: evidence(checks) });
    return { accepted: true };
  }
  function hook(event, stopActive) {
    if (event === 'UserPromptSubmit') fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (event === 'Interrupt' && enabled()) write(path.join(dir, 'cancelled'), true);
    if (event !== 'Stop' || stopActive || cancelled() || !enabled()) return {};
    const current = state();
    if (!current) {
      try { fs.rmdirSync(dir); } catch { /* concurrent launch */ }
      return {};
    }
    if (current.decision || current.last?.outcome === 'model_at_capacity') return {};
    return { decision: 'block', reason: current.running
      ? 'Wait for the Gemini write to exit. Do not start another run.'
      : 'Independently verify the latest Gemini changes and checks, then use accept.mjs. If blocked, record the reason. Do not automatically retry.' };
  }
  return { enabled, cancelled, begin, markReviewed, decide, hook, state };
}
