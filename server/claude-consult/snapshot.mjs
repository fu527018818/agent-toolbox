import fs from 'node:fs';
import { join } from 'node:path';
import { cache, checked, decode, digest, home, isHash, mkdir, readJson, uuid, writeFile, writeJson } from './runtime.mjs';

const MiB = 1024 * 1024;
export function workspace(projectId) {
  if (!isHash(projectId)) throw new Error('Invalid project identifier.');
  return checked(cache, 'projects', projectId);
}

export function analysisDirectory(root, workspaceId) {
  return checked(root, 'tasks', uuid(workspaceId));
}

function cached(objects, hash) {
  const file = join(objects, hash);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 2 * MiB) return null;
  const bytes = fs.readFileSync(file);
  return digest(bytes) === hash ? bytes : null;
}

export function offer({ projectId, hashes }) {
  const objects = checked(workspace(projectId), 'objects');
  if (!Array.isArray(hashes) || hashes.length > 512 || !hashes.every(isHash)) {
    throw new Error('Invalid content inventory.');
  }
  return { status: 'ready', missing: hashes.filter(hash => !cached(objects, hash)) };
}

export function materialize(request) {
  const { files, version, projectId, workspaceId, snapshotId, uploads } = request;
  if (version !== 3) throw new Error('Unsupported protocol.');
  if (!Array.isArray(files) || files.length > 512) throw new Error('Select at most 512 files.');
  const names = new Set(), hashes = new Set();
  let total = 0;
  for (const { path, sha256, size } of files) {
    if (typeof path !== 'string' || /[\\:\0]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) {
      throw new Error('Invalid relative file path.');
    }
    const folded = path.toUpperCase().toLowerCase();
    if (names.has(folded) || !isHash(sha256)) throw new Error('Invalid file inventory.');
    if (!Number.isInteger(size) || size < 0 || size > 2 * MiB) throw new Error('Invalid size or file exceeds 2 MiB.');
    names.add(folded);
    hashes.add(sha256);
    total += size;
  }
  if (total > 8 * MiB) throw new Error('Selected files exceed 8 MiB.');
  if (digest(JSON.stringify(files.map(f => [f.path, f.sha256]))) !== snapshotId) {
    throw new Error('Snapshot checksum mismatch.');
  }

  const root = workspace(projectId);
  const analysis = analysisDirectory(root, workspaceId);
  const objects = checked(root, 'objects');
  mkdir(objects);
  for (const [hash, encoded] of Object.entries(uploads)) {
    if (!hashes.has(hash)) throw new Error('Unselected content in upload.');
    const bytes = decode(encoded);
    if (bytes.length > 2 * MiB || digest(bytes) !== hash) throw new Error('Uploaded content checksum mismatch.');
    writeFile(checked(objects, hash), bytes, 0o400);
  }
  const contents = files.map(({ sha256, size }) => {
    const bytes = cached(objects, sha256);
    if (!bytes || bytes.length !== size) throw new Error('Missing or invalid cached content. No model request was started.');
    return bytes;
  });

  // Only the latest task needs a view. The project lock spans the whole turn.
  fs.rmSync(checked(root, 'tasks'), { recursive: true, force: true });
  const project = join(analysis, 'project');
  mkdir(project);
  files.forEach((file, i) => writeFile(join(project, file.path), contents[i], 0o400));
  for (const entry of fs.readdirSync(objects, { withFileTypes: true })) {
    if (entry.isFile() && !hashes.has(entry.name)) fs.unlinkSync(join(objects, entry.name));
  }
  writeJson(checked(root, 'manifest.json'), { snapshotId, files }, 0o400);
  const fields = ['snapshotId', 'task', 'environment', 'results', 'message', 'changes', 'baseRevision', 'responseLanguage'];
  const context = Object.fromEntries(fields.map(key => [key, request[key] ?? null]));
  writeJson(join(analysis, 'context.json'), context, 0o400);
  return analysis;
}

export function snapshotGuides(analysis, root = join(home, '.claude/skills')) {
  const file = checked(root, '.project-consult.json');
  const info = fs.statSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.size > 64 * 1024)) throw new Error('Invalid or oversized skill catalog.');
  const catalog = info ? readJson(file) : { version: 1, skills: [] };
  if (catalog?.version !== 1 || !Array.isArray(catalog.skills)) throw new Error('Unsupported shared-skill catalog.');
  const contents = new Map();
  let total = 0;
  const skills = catalog.skills.map(({ name, description, sha256 }) => {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) ||
        contents.has(name) || typeof description !== 'string') throw new Error('Invalid or duplicate shared skill.');
    const source = checked(root, name, 'SKILL.md');
    const stat = fs.statSync(source);
    if (!stat.isFile() || stat.size > 128 * 1024) throw new Error('Invalid or oversized shared skill.');
    const bytes = fs.readFileSync(source);
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    total += bytes.length;
    if (total > 512 * 1024) throw new Error('Shared skill collection exceeds 512 KiB.');
    if (digest(bytes) !== sha256) throw new Error('Shared skill changed. Synchronize the approved catalog: ' + name);
    contents.set(name, bytes);
    // Keep the sorted key order used by existing guideSetId values.
    return { description, name, path: 'guides/' + name + '/SKILL.md', sha256 };
  });
  const guides = join(analysis, 'guides');
  fs.mkdirSync(guides, { mode: 0o700 });
  for (const [name, bytes] of contents) writeFile(join(guides, name, 'SKILL.md'), bytes, 0o400);
  const guideSetId = digest(JSON.stringify(skills));
  writeJson(join(guides, 'index.json'), { skills, guideSetId }, 0o400);
  return { availableSkills: [...contents.keys()], guideSetId };
}
