import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tokens } from './events.mjs';
import { digest, workspaceRoots } from './workspace.mjs';

export const retentionMs = 30 * 86400000;
export const retrievalDirectory = () => path.join(os.tmpdir(), 'gemini-retrieval-' + digest(os.homedir()).slice(0, 16));
export const workflowPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const fingerprint = /^[a-f0-9]{32}$/;
const filePattern = /^([a-f0-9-]{36})\.(\d{13})\.([a-f0-9-]{36})\.json(\.tmp)?$/;
export function segmentName(name) {
  const match = filePattern.exec(name);
  if (match && workflowPattern.test(match[1]) && workflowPattern.test(match[3])) {
    return { workflowId: match[1], time: Number(match[2]), temporary: Boolean(match[4]) };
  }
}

function store(directory, roots, segment) {
  const dir = path.join(fs.realpathSync.native(path.dirname(directory)), path.basename(directory));
  if (roots.some(root => {
    const rel = path.relative(fs.realpathSync.native(root), dir);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
  })) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  // Each accepted launch publishes one immutable segment. A resume never
  // rewrites a prior sample or races a reader on a shared append position.
  const file = path.join(dir, [segment.workflowId, Date.now(), randomUUID(), 'json'].join('.'));
  const pending = file + '.tmp';
  try {
    fs.writeFileSync(pending, JSON.stringify(segment), { flag: 'wx', mode: 0o600 });
    fs.renameSync(pending, file);
  } catch {
    try { fs.unlinkSync(pending); } catch { /* optional telemetry */ }
    return;
  }
  const cutoff = Date.now() - retentionMs;
  for (const name of fs.readdirSync(dir)) {
    if (!(segmentName(name)?.time < cutoff)) continue;
    const target = path.join(dir, name);
    try { if (fs.lstatSync(target).isFile()) fs.unlinkSync(target); } catch { /* concurrent cleanup */ }
  }
}

// Nothing here is part of the checkpoint, provider prompt, progress projection
// or result. No Git queries: directory searches need matching existing snapshots.
export function createRetrieval({ task, threadId, workflowId, directory, expected }) {
  try {
    if (task.mode !== 'collaborate' || !threadId || !workflowPattern.test(workflowId) ||
        process.env.GEMINI_RETRIEVAL_STATS === '0') return;
    directory ??= retrievalDirectory();
    const key = createHmac('sha256', threadId).update('retrieval/' + workflowId).digest('hex');
    const started = Date.now(), roots = workspaceRoots(task);
    const phases = new Map();
    let pending = [], uncertain = false, disabled = false;
    function boundary(next) {
      try {
        if (!uncertain && expected && expected === next && pending.length) {
          const version = createHmac('sha256', key).update(next).digest('hex').slice(0, 32);
          for (const item of pending) item.version = version;
        }
        expected = next;
        pending = [];
        uncertain = false;
      } catch { disabled = true; }
    }
    function observe(stage, round, data) {
      if (disabled || !Number.isSafeInteger(data.step) || data.step < 0) return;
      try {
        const probe = data.retrieval;
        if (data.tool === 'edit' || (stage === 'execute' && !probe &&
            ['command', 'command_execution', 'other', 'mcp_tool_call'].includes(data.tool))) {
          uncertain = true;
        }
        const id = stage + '/' + round;
        if (!phases.has(id)) phases.set(id, new Map());
        const calls = phases.get(id), prior = calls.get(data.step);
        if (prior?.failed || (prior?.done && data.status !== 'failed')) return;
        const kind = probe?.kind ?? prior?.kind ?? data.tool;
        if (!['read', 'search', 'unknown'].includes(kind)) return;
        const workspace = Number.isInteger(probe?.workspace) && roots[probe.workspace] ? probe.workspace : prior?.workspace ?? null;
        const item = { kind, workspace, failed: data.status === 'failed', done: data.status === 'completed' };
        calls.set(data.step, item);
        if (!item.done || workspace == null || kind === 'unknown' || !fingerprint.test(probe?.targetId)) return;
        item.target = probe.targetId;
        if (fingerprint.test(probe.version)) item.version = probe.version;
        else if (kind === 'search' && probe.version === 'tree') pending.push(item);
      } catch { disabled = true; }
    }
    function save(result) {
      if (disabled) return;
      try {
        const stages = [];
        for (const metric of result.metrics.stages) {
          const { stage, round, elapsedMs, toolCalls } = metric;
          if (!['plan', 'execute', 'review'].includes(stage)) continue;
          const provider = stage === 'execute' ? 'gemini' : 'sdk';
          const usage = result.usage[provider].find(entry => entry.round === round && (provider === 'gemini' || entry.stage === stage));
          const groups = new Map();
          for (const item of phases.get(stage + '/' + round)?.values() ?? []) {
            const { kind, workspace, target, version } = item;
            const id = kind + '/' + workspace;
            if (!groups.has(id)) groups.set(id, { kind, workspace, failed: 0, unknown: 0, keys: [] });
            const group = groups.get(id);
            if (item.failed) group.failed++;
            else if (!version) group.unknown++;
            else {
              const last = group.keys.at(-1);
              if (last && last[0] === target && last[1] === version) last[2]++;
              else group.keys.push([target, version, 1]);
            }
          }
          stages.push({ stage, round, elapsedMs, toolCalls, usage: tokens(usage?.usage), groups: [...groups.values()] });
        }
        store(directory, roots, { schema: 1, workflowId, started, status: result.status, durationMs: result.durationMs, stages });
      } catch { /* Statistics must never affect delivery, cancellation or acceptance. */ }
    }
    return { key, observe, boundary, save };
  } catch { return; }
}
