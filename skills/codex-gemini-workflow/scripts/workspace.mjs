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

// A scope always carries its own snapshot. Only the desktop selects additional projects.
export function workspace(cwd, allowedPaths, excludedPaths = []) {
  if (!path.isAbsolute(cwd)) throw new Error('Expected absolute cwd.');
  cwd = fs.realpathSync.native(cwd);
  return { cwd, allowedPaths, excludedPaths, baseline: snapshot(cwd) };
}

export const workspaces = task => [task, ...(task.additionalWorkspaces ?? [])];
export const workspaceRoots = task => workspaces(task).map(scope => scope.baseline.root);
export const workspaceDigest = snapshots => digest(snapshots.length === 1 ? snapshots[0] : snapshots);
const portable = file => file.replaceAll('\\', '/');

export function validScopes(task) {
  const scopes = workspaces(task);
  if (!scopes.some(scope => scope.allowedPaths.length)) return false;
  for (const scope of scopes) {
    if (![...scope.allowedPaths, ...scope.excludedPaths].every(rule => rule === '.' || relativeFile(rule))) return false;
    if (scope !== task && (!path.isAbsolute(scope.cwd) ||
        key(portable(scope.cwd)) !== key(portable(scope.baseline.root)))) return false;
  }
  // Overlapping Git roots would give a file two possible permission rules and change identities.
  const roots = workspaceRoots(task).map(root => key(path.resolve(root)) + path.sep);
  return roots.every((root, index) => !roots.some((other, i) => i !== index && root.startsWith(other)));
}

// The primary repo keeps the legacy relative names. Only an explicitly listed downstream
// project may use absolute names. Check the unnormalised suffix so '..' cannot change scope.
export function projectPath(task, scope, file) {
  return scope === task ? file : portable(path.join(scope.cwd, file));
}

export function additionalContext(task) {
  return task.additionalWorkspaces?.map(({ cwd, allowedPaths, excludedPaths, baseline }) => ({
    cwd: portable(cwd), allowedPaths, excludedPaths, protectedFiles: baseline.files.map(item => item.path)
  }));
}

export const pathInstructions = 'Use forward slashes. For the main project report paths relative to cwd. ' +
  'For additionalWorkspaces use absolute paths in plans, file lists and review evidence. ' +
  'Each project has its own relative allowedPaths, excludedPaths and protectedFiles. Empty allowedPaths means read-only. ' +
  'Inspect Git changes and applicable AGENTS.md separately in each project.';

export function relativeFile(file) {
  return Boolean(file) && !/[\\:*?"<>|\0]/.test(file) &&
    file.split('/').every(part => part && !/[. ]$/.test(part) && key(part) !== '.git');
}

export function allowed(task, file) {
  if (path.isAbsolute(file)) {
    const name = portable(file);
    const scope = task.additionalWorkspaces?.find(item => key(name).startsWith(key(portable(item.cwd)) + '/'));
    if (!scope) return false;
    return allowedIn(scope, name.slice(scope.cwd.length + 1));
  }
  return allowedIn(task, file);
}

function allowedIn(task, file) {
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
  const scopes = workspaces(task);
  const snapshots = scopes.map(scope => snapshot(scope.cwd));
  const expected = workspaceDigest(snapshots);
  // Read-only tasks have no desktop-supplied baseline. Any delta conflicts.
  const changedFiles = [], conflicts = [];
  for (const [index, scope] of scopes.entries()) {
    const now = snapshots[index];
    const before = scope.baseline ?? (runtime.readBaseline ??= now);
    if (before === now) continue;
    const prior = new Map(before.files.map(item => [item.path, item.hash]));
    const current = new Map(now.files.map(item => [item.path, item.hash]));
    for (const file of new Set([...prior.keys(), ...current.keys()])) {
      if (prior.get(file) === current.get(file)) continue;
      const name = projectPath(task, scope, file);
      changedFiles.push(name);
      if (!scope.baseline || !allowedIn(scope, file)) conflicts.push(name);
    }
    if (before.root !== now.root || before.head !== now.head || before.branch !== now.branch) {
      conflicts.push(projectPath(task, scope, 'Git HEAD'));
    }
  }
  runtime.lastExpected = expected;
  runtime.retrieval?.boundary(expected);
  return { changedFiles, conflicts, expected };
}
