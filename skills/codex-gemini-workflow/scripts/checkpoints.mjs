import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tryAcquireSlot } from '../../../shared/worker/state.mjs';
import { digest, workspaceRoots } from './workspace.mjs';

const defaultDirectory = path.join(os.tmpdir(), 'agent-toolbox-workflows-' + digest(os.homedir()));

// Git expands Windows short names and the temp directory may be a junction.
// Resolve the existing ancestor before creating any checkpoint directory.
function resolvedDirectory(directory) {
  let parent = path.resolve(directory);
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) throw new Error('Checkpoint directory is unavailable.');
    parent = next;
  }
  return path.join(fs.realpathSync.native(parent), path.relative(parent, directory));
}

function ensureDirectory(roots, directory = defaultDirectory) {
  const dir = resolvedDirectory(directory);
  for (const root of roots) {
    const relative = path.relative(root, dir);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
      throw new Error('Checkpoint directory must be outside the Git workspace.');
    }
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// Only write-capable work and desktop acceptance take this lock. Hold it
// through inspection and handoff. A later write invalidates earlier tickets
// even if the Worker fails or the final Git bytes happen to be identical.
export function reserveWorkspace(runtime, previousId) {
  if (runtime.leases) return;
  const roots = workspaceRoots(runtime.task);
  const dir = ensureDirectory(roots, runtime.directory);
  runtime.writeFiles = roots.map(root => {
    const key = digest(process.platform === 'win32' ? root.toLowerCase() : root);
    return path.join(dir, key + '.write');
  }).sort();
  // The workflow's finally block also releases a partially acquired set.
  runtime.leases = [];
  for (const file of runtime.writeFiles) {
    const lease = tryAcquireSlot(file + '.lock');
    if (!lease) return 'workspace_busy';
    runtime.leases.push(lease);
    if (previousId) {
      try {
        if (fs.readFileSync(file, 'utf8') !== previousId) return 'superseded_write';
      } catch (error) {
        if (error.code === 'ENOENT') return 'superseded_write';
        throw error;
      }
    }
  }
}

export function beginWrite(runtime) {
  runtime.writeId = randomUUID();
  for (const file of runtime.writeFiles) fs.writeFileSync(file, runtime.writeId, { mode: 0o600, flush: true });
}

// Bind the desktop's planned paths without storing them on disk. Tickets
// issued before this field was added keep their original digest.
function pauseDigest({ workflowId, plannedPaths = [] }, threadId, task, data) {
  return digest([workflowId, threadId, task, data, ...plannedPaths]);
}

// MemorySaver owns all supersteps. Persist only an interrupted frontier, never
// previous inputs, arbitrary pending writes, or a task that might start a write.
export async function savePause(saver, config, kind, context) {
  const { checkpoint, metadata, pendingWrites } = await saver.getTuple(config);
  const { roundsUsed, sessionId, expected, ...routing } = checkpoint.channel_values;
  const [write] = pendingWrites;
  if (!expected || pendingWrites.length !== 1 || write[1] !== '__interrupt__' || write[2].length !== 1 ||
      write[2][0].value !== kind || !['acceptance', 'decision', 'needs_review', 'followup'].includes(kind) ||
      Object.keys(routing).some(key => routing[key] !== undefined && key !== '__pregel_tasks' && key !== 'branch:to:' + kind) ||
      routing.__pregel_tasks?.length || !['plan', 'inspect', 'review', 'verify'].includes(routing['branch:to:' + kind])) {
    throw new Error('Unexpected checkpoint frontier. Inspect the workspace.');
  }
  const { workflowId, task, threadId, turnId, writeId = null, directory, plannedPaths } = context;
  if (task.action === 'execute' && roundsUsed && !writeId) throw new Error('Missing workspace write ID.');
  const data = { checkpoint, metadata, write, turnId, writeId };
  const ticket = { workflowId, mode: task.mode, taskAction: task.action, roundsUsed, sessionId, plannedPaths,
    checkpoint: pauseDigest(context, threadId, task, data) };
  const file = checkpointFile(ticket, directory);
  ensureDirectory(task.baseline ? workspaceRoots(task) : [context.root], directory);
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
  return ticket;
}

function checkpointFile(ticket, directory = defaultDirectory) {
  return path.join(directory, ticket.checkpoint + '.json');
}

export function readPause(ticket, { task, threadId, directory }) {
  let data;
  try { data = JSON.parse(fs.readFileSync(checkpointFile(ticket, directory), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
  if (pauseDigest(ticket, threadId, task, data) !== ticket.checkpoint) {
    const { mode, action, ...legacy } = task;
    if (ticket.mode || mode !== 'collaborate' || action !== 'execute' ||
        pauseDigest(ticket, threadId, legacy, data) !== ticket.checkpoint) return;
  }
  const { roundsUsed, sessionId } = data.checkpoint.channel_values;
  if (roundsUsed !== ticket.roundsUsed || sessionId !== ticket.sessionId) return;
  return { ...data, kind: data.write[2][0].value };
}

// The file is the only authority to resume. Unlink *after* validation but
// *before* Command, so a crash or competing process can never replay a write.
export function consume(ticket, directory) {
  try { fs.unlinkSync(checkpointFile(ticket, directory)); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function restorePause(saver, config, { checkpoint, metadata, write: [id, channel, value] }) {
  const target = await saver.put(config, checkpoint, metadata, checkpoint.channel_versions);
  await saver.putWrites(target, [[channel, value]], id);
}
