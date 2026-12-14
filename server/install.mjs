// Self-contained so the SSH installer can run before any modules are present.
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const programs = ['history.mjs', 'remote_review.mjs', 'run_control.mjs', 'runtime.mjs', 'snapshot.mjs'];

function decode(value) {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new Error('Invalid Base64.');
  return bytes;
}

function write(target, body, mode = 0o600) {
  fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, body, { flag: 'wx', mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function install(bundle, home = homedir()) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22+ required.');
  if (JSON.stringify(Object.keys(bundle.programs).sort()) !== JSON.stringify(programs)) {
    throw new Error('Unexpected server program set.');
  }
  const runtime = join(home, '.local/lib/project-consult');
  const root = join(home, '.claude/skills');
  const skills = new Map();
  const catalog = { version: 1, skills: [] };
  for (const { name, description, body } of bundle.skills) {
    if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
        name.length > 64 || skills.has(name) || typeof description !== 'string') throw new Error('Invalid skill.');
    const bytes = decode(body);
    skills.set(name, bytes);
    catalog.skills.push({ name, description, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  // Preflight every module before replacing any installed file.
  const files = programs.map(name => {
    const bytes = decode(bundle.programs[name]);
    const result = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: bytes });
    if (result.status !== 0) throw new SyntaxError(name + ': ' + (result.error || result.stderr));
    return [name, bytes];
  });
  for (const [name, bytes] of files) write(join(runtime, name), bytes);
  write(join(runtime, 'history-config.json'), JSON.stringify({ proxy: bundle.proxy ?? null }) + '\n');
  for (const [name, bytes] of skills) write(join(root, name, 'SKILL.md'), bytes);
  write(join(root, '.project-consult.json'), JSON.stringify(catalog, null, 2) + '\n');
  write(join(home, '.local/bin/claude-history'),
    '#!/bin/sh\nexec node "$HOME/.local/lib/project-consult/history.mjs" "$@"\n', 0o755);
  return { status: 'installed', programs, skills: [...skills.keys()] };
}

export function main() {
  if (process.geteuid?.() === 0) throw new Error('Install as the non-root account that runs Claude.');
  process.umask(0o077);
  console.log(JSON.stringify(install(JSON.parse(fs.readFileSync(0, 'utf8')))));
}
