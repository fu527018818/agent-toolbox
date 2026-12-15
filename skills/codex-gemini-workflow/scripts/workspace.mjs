import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fingerprint(file, record) {
  const hash = createHash('sha256').update(record);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!stat) return hash.update('\0missing').digest('hex');
  if (stat.isSymbolicLink()) return hash.update('\0link').update(fs.readlinkSync(file)).digest('hex');
  if (!stat.isFile()) throw new Error('Cannot distinguish changes to ' + file);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(65536);
    let size;
    while ((size = fs.readSync(fd, buffer))) hash.update(buffer.subarray(0, size));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

// Porcelain v2 includes staged blob IDs and modes. Hash worktree bytes as well,
// even for files already dirty at the start. Never persist file contents.
export function snapshot(cwd) {
  if (!path.isAbsolute(cwd)) throw new Error('Expected absolute cwd.');
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  // Git expands Windows 8.3 names (e.g. the system temp directory).
  const root = fs.realpathSync.native(git('rev-parse', '--show-toplevel').trimEnd());
  const base = fs.realpathSync.native(cwd);
  const records = git('status', '--porcelain=v2', '-z', '--branch', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=none').split('\0');
  const files = [];
  let head, branch;
  for (const record of records) {
    if (record.startsWith('# branch.oid ')) head = record.slice(13);
    if (record.startsWith('# branch.head ')) branch = record.slice(14);
    if (!record || record.startsWith('# ')) continue;
    const match = /^(?:1 (..) N\.\.\. (?:\S+ ){5}|\? )([\s\S]+)$/.exec(record);
    if (!match) throw new Error('Resolve unmerged files or dirty submodules before delegation.');
    const file = path.join(root, match[2]);
    files.push({ path: path.relative(base, file).replaceAll('\\', '/'), status: match[1] || '??',
      hash: fingerprint(file, record) });
  }
  if (!head) throw new Error('Cannot determine Git HEAD.');
  return { root, head, branch, files };
}

const key = file => process.platform === 'win32' ? file.toLowerCase() : file;

export function relativeFile(file) {
  return Boolean(file) && !/[\\:*?"<>|\0]/.test(file) &&
    file.split('/').every(part => part && !/[. ]$/.test(part) && key(part) !== '.git');
}

export function allowed(task, file) {
  if (!relativeFile(file)) return false;
  const name = key(file);
  const contains = rule => rule === '.' || name === key(rule) || name.startsWith(key(rule) + '/');
  if (!task.allowedPaths.some(contains) || task.excludedPaths.some(contains) ||
      task.baseline.files.some(item => key(item.path) === name)) return false;
  // A planned path through a junction may write outside Git's view entirely.
  let dir = task.cwd;
  for (const part of file.split('/')) {
    dir = path.join(dir, part);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  return true;
}

export function inspectWorkspace(runtime) {
  const { task } = runtime;
  const now = snapshot(task.cwd);
  const expected = digest(now);
  // Read-only tasks have no desktop-supplied baseline. Any delta conflicts.
  const before = task.baseline ?? (runtime.readBaseline ??= now);
  if (before === now) return { changedFiles: [], conflicts: [], expected };
  const prior = new Map(before.files.map(item => [item.path, item.hash]));
  const current = new Map(now.files.map(item => [item.path, item.hash]));
  const changedFiles = [...new Set([...prior.keys(), ...current.keys()])].filter(file => prior.get(file) !== current.get(file));
  const conflicts = changedFiles.filter(file => !task.baseline || !allowed(task, file));
  if (before.root !== now.root || before.head !== now.head || before.branch !== now.branch) conflicts.push('Git HEAD');
  return { changedFiles, conflicts, expected };
}
