import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digest } from './workspace.mjs';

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
  const { workflowId, task, threadId, turnId, guardRun, directory, plannedPaths } = context;
  const data = { checkpoint, metadata, write, turnId, guardRun };
  const ticket = { workflowId, mode: task.mode, taskAction: task.action, roundsUsed, sessionId, plannedPaths,
    checkpoint: pauseDigest(context, threadId, task, data) };
  const file = checkpointFile(ticket, directory);
  const relative = path.relative(context.root, resolvedDirectory(path.dirname(file)));
  if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) {
    throw new Error('Checkpoint directory must be outside the Git workspace.');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
  return ticket;
}

function checkpointFile(ticket, directory = path.join(os.tmpdir(), 'agent-toolbox-workflows-' + digest(os.homedir()))) {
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
