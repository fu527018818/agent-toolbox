import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const home = homedir();
export const cache = join(home, '.cache/project-consult');
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const isMain = url => process.argv[1] && url === pathToFileURL(process.argv[1]).href;
export const mkdir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

export function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    throw new Error('Invalid UUID.');
  }
  return value.toLowerCase();
}

export function decode(value) {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new Error('Invalid Base64.');
  return bytes;
}

// Components supplied by callers have already been validated as individual names.
export function checked(root, ...parts) {
  let target = root;
  for (const part of ['', ...parts]) {
    target = join(target, part);
    if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unexpected symbolic link.');
  }
  return target;
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function writeFile(file, bytes, mode = 0o600) {
  mkdir(dirname(file));
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode });
    // Windows cannot replace an existing read-only snapshot by rename.
    if (process.platform === 'win32' && mode === 0o400 && fs.existsSync(file)) fs.chmodSync(file, 0o600);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writeJson(file, value, mode) {
  writeFile(file, JSON.stringify(value, null, 2), mode);
}

// Linux abstract sockets are released by the kernel if their owner dies.
// The process that supervises Claude holds this socket through group cleanup.
export async function withProjectLock(projectId, fn) {
  if (!isHash(projectId)) throw new Error('Invalid project identifier.');
  const name = 'project-consult-' + digest(join(cache, projectId));
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name;
  const server = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, resolve);
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE') return { status: 'project_busy' };
    throw error;
  }
  try { return await fn(); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

export const readOnlyArgs = ['--restricted', '--safe-mode', '--tools', 'Read,Grep,Glob',
  '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'mcp__*', '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}', '--permission-mode', 'dontAsk'];

export function runtime(proxy) {
  const env = { ...process.env };
  if (proxy) {
    if (typeof proxy !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}\/?$/.test(proxy)) {
      throw new Error('Use the configured loopback HTTP proxy.');
    }
    for (const key of ['http_proxy', 'https_proxy', 'all_proxy']) env[key] = env[key.toUpperCase()] = proxy;
    env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1';
  }
  const dirs = [...(process.env.PATH || '').split(delimiter).filter(Boolean), join(home, '.local/bin'), '/usr/local/bin'];
  const binary = dirs.map(dir => join(dir, 'claude')).find(file => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  });
  return { binary, env };
}
