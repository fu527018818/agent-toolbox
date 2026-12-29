import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defaultConnectionFile } from './skills/claude-consult/scripts/consult.mjs';

const sources = fileURLToPath(new URL('./skills/', import.meta.url));
const developmentSkills = ['audit-refactor-project', 'code-analysis', 'concise-plan-docs', 'decision-lock', 'java-backend', 'test-engineering', 'tidy-code', 'ui-style-audit', 'web-frontend'];
const codexSkills = [...developmentSkills, 'claude-consult', 'claude-web', 'codex-gemini-workflow'];
const antigravitySkills = [...developmentSkills, 'codex-worker'];
const codexHome = process.env.CODEX_HOME || path.join(homedir(), '.codex');
const profiles = {
  codex: { type: 'symlink', directory: path.join(codexHome, 'skills'), skills: codexSkills },
  cursor: { type: 'symlink', directory: path.join(homedir(), '.cursor', 'skills'), skills: developmentSkills },
  claude: { type: 'symlink', directory: path.join(homedir(), '.claude', 'skills'), skills: developmentSkills },
  antigravity: { type: 'skills-json', file: path.join(homedir(), '.gemini', 'config', 'skills.json'), skills: antigravitySkills }
};
const requested = process.argv.slice(2);
const selected = requested.length ? [...new Set(requested)] : ['codex', 'cursor'];
for (const name of selected) {
  if (!profiles[name]) throw new Error('Usage: node install.mjs [codex] [cursor] [claude] [antigravity]');
}
const stamp = new Date().toISOString().replaceAll(':', '-');

async function info(target) {
  try { return await fs.lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function installWorkerDependencies() {
  const root = fileURLToPath(new URL('./shared/worker/', import.meta.url));
  const modules = path.join(root, 'node_modules');
  const native = `@koromix/koffi-win32-${process.arch}`;
  const version = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).dependencies.koffi;
  async function installed() {
    try {
      for (const name of ['koffi', native]) {
        const manifest = JSON.parse(await fs.readFile(path.join(modules, name, 'package.json'), 'utf8'));
        if (manifest?.name !== name || manifest.version !== version) return false;
      }
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
      throw error;
    }
    // Check the pinned CommonJS load path without loading or locking the native DLL.
    for (const file of [
      'koffi/index.cjs', 'koffi/src/koffi/index.cjs', 'koffi/src/koffi/src/static.cjs',
      `${native}/index.js`, `${native}/win32_${process.arch}/koffi.node`
    ]) {
      const stat = await info(path.join(modules, file));
      if (!stat?.isFile() || stat.size === 0) return false;
    }
    return true;
  }
  await provision(root, installed, `Koffi ${version} (${native})`);
}

async function installLockedDependencies(root, native, files, probe) {
  const modules = path.join(root, 'node_modules');
  const { dependencies } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const { packages } = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
  async function installed() {
    try {
      for (const [dir, pinned] of Object.entries(packages)) {
        if (!dir || (pinned.optional && dir !== 'node_modules/' + native)) continue;
        const manifest = JSON.parse(await fs.readFile(path.join(root, dir, 'package.json'), 'utf8'));
        const name = dir.split('node_modules/').at(-1);
        if (manifest.name !== (pinned.name ?? name) || manifest.version !== pinned.version ||
            (dependencies[name] && manifest.version !== dependencies[name])) return false;
      }
      for (const file of files) {
        const stat = await info(path.join(modules, file));
        if (!stat?.isFile() || !stat.size) return false;
      }
      // Resolve the runtime import graph in the Skill, without starting either provider.
      try {
        execFileSync(process.execPath, ['--input-type=module', '--eval', probe.join('\n')],
          { cwd: root, windowsHide: true, stdio: 'pipe' });
        return true;
      } catch { return false; }
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
      throw error;
    }
  }
  await provision(root, installed, native);
}

async function installWorkflowDependencies() {
  const root = path.join(sources, 'codex-gemini-workflow');
  // The bundled CLI is used only for local MCP registration.
  const native = '@openai/codex-win32-' + process.arch;
  const triple = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
  const vendor = `${native}/vendor/${triple}`;
  const cli = `${vendor}/bin/codex.exe`;
  await installLockedDependencies(root, native, [cli, `${vendor}/codex-package.json`], [
    "import { StateGraph, StateSchema, UntrackedValue, MemorySaver, interrupt, Command } from '@langchain/langgraph';",
    "import { z } from 'zod';",
    "new StateGraph(new StateSchema({ text: z.string() }));"
  ]);
  const esbuild = '@esbuild/win32-' + process.arch;
  await installLockedDependencies(path.join(root, 'progress'), esbuild, [`${esbuild}/esbuild.exe`], [
    "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';",
    "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
    "import { registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';",
    "import { z } from 'zod';",
    "import { build } from 'esbuild';",
    "await build({ entryPoints: ['widget.mjs'], bundle: true, write: false });"
  ]);
  return path.join(root, 'node_modules', cli);
}

async function provision(root, installed, label) {
  if (await installed()) return;

  // A bundled Node may use npm from a different installation on PATH.
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH || '').split(path.delimiter)];
  for (const dir of dirs) {
    const cli = path.join(dir.replace(/^"(.*)"$/, '$1'), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!path.isAbsolute(cli) || !await info(cli)) continue;
    execFileSync(process.execPath, [cli, 'ci', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund'],
      { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    if (!await installed()) throw new Error(`Incomplete ${label} installation after npm ci in ${root}.`);
    return;
  }
  throw new Error(`Cannot find npm. Run npm ci --ignore-scripts --include=optional in ${root} and retry.`);
}

let codexCli;
if (process.platform === 'win32' && selected.some(name => name === 'codex' || name === 'antigravity')) {
  await installWorkerDependencies();
  if (selected.includes('codex')) codexCli = await installWorkflowDependencies();
}

// Keep machine configuration outside linked source directories.
const legacyConnection = path.join(codexHome, 'skills', 'claude-consult', 'connection.json');
if (selected.includes('codex') && !await info(defaultConnectionFile) && await info(legacyConnection)) {
  await fs.mkdir(path.dirname(defaultConnectionFile), { recursive: true });
  await fs.copyFile(legacyConnection, defaultConnectionFile, fs.constants.COPYFILE_EXCL);
  await fs.chmod(defaultConnectionFile, 0o600);
}

const installed = [];
const retired = [];
const configured = [];
const skipped = [];
const backups = {};

async function registerProgress(cli) {
  const name = 'gemini_progress';
  const home = path.resolve(codexHome);
  // Register the stable skill link, so moving the checkout only changes the junction.
  const entry = path.join(home, 'skills', 'codex-gemini-workflow', 'progress', 'server.mjs');
  const source = await fs.realpath(entry);
  const mcp = (...args) => execFileSync(cli, ['mcp', ...args], {
    cwd: home, env: { ...process.env, CODEX_HOME: home }, windowsHide: true, encoding: 'utf8', stdio: 'pipe'
  });
  const existing = JSON.parse(mcp('list', '--json')).find(server => server.name === name);
  if (existing) {
    const { command, args } = existing.transport;
    const matches = command && /^node(?:\.exe)?$/i.test(path.basename(command)) && args?.length === 1 &&
      path.isAbsolute(args[0]) && [entry, source].some(file => path.relative(file, args[0]) === '');
    if (!existing.enabled || !matches) {
      skipped.push({ agent: 'codex', server: name, reason: existing.enabled ? 'name_conflict' : 'disabled' });
    }
    return;
  }
  mcp('add', name, '--', process.execPath, entry);
  configured.push({ agent: 'codex', server: name, file: path.join(home, 'config.toml') });
}

async function installAntigravityStop(directory, sourceRoot) {
  const file = path.join(directory, 'hooks.json');
  const config = await info(file) ? JSON.parse(await fs.readFile(file, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected hook groups in ' + file);
  const key = 'agent-toolbox-codex-worker';
  const command = 'node "' + sourceRoot + '/codex-worker/scripts/antigravity-turn.mjs"';
  const current = config[key];
  if (current?.Stop?.some(hook => hook.command === command)) return;
  if (current && (current.Stop?.length !== 1 ||
      !current.Stop[0].command?.endsWith('/codex-worker/scripts/antigravity-turn.mjs"'))) {
    throw new Error('Cannot replace a custom hook group ' + key + ' in ' + file);
  }
  config[key] = { ...current, Stop: [{ type: 'command', timeout: 5, ...current?.Stop[0], command }] };
  await fs.writeFile(file, JSON.stringify(config, null, 2) + '\n', 'utf8');
  configured.push({ agent: 'antigravity', file, hook: key });
}

for (const agent of selected) {
  const profile = profiles[agent];
  if (profile.type === 'skills-json') {
    const sourceRoot = (await fs.realpath(sources)).replaceAll('\\', '/');
    const desired = { path: sourceRoot, include_only: profile.skills };
    await fs.mkdir(path.dirname(profile.file), { recursive: true });
    let config = {};
    const existing = await info(profile.file);
    if (existing) {
      config = JSON.parse(await fs.readFile(profile.file, 'utf8'));
    }
    const entries = Array.isArray(config.entries) ? [...config.entries] : [];
    const normalizePath = value => typeof value === 'string'
      ? path.resolve(value).replaceAll('\\', '/').toLowerCase()
      : '';
    const targetKey = normalizePath(sourceRoot);
    const index = entries.findIndex(entry => normalizePath(entry?.path) === targetKey);
    const same = index !== -1
      && entries[index].path === desired.path
      && JSON.stringify(entries[index].include_only) === JSON.stringify(desired.include_only)
      && entries[index].exclude === undefined;
    if (!same) {
      if (index === -1) entries.push(desired);
      else entries[index] = desired;
      await fs.writeFile(profile.file, `${JSON.stringify({ ...config, entries }, null, 2)}\n`, 'utf8');
      configured.push({ agent, file: profile.file, path: sourceRoot, skills: profile.skills });
    }
    if (process.platform === 'win32') await installAntigravityStop(path.dirname(profile.file), sourceRoot);
    continue;
  }
  await fs.mkdir(profile.directory, { recursive: true });
  const directory = await fs.realpath(profile.directory);
  const backup = path.join(path.dirname(directory), 'skill-backups', stamp);
  for (const name of profile.skills) {
    const source = await fs.realpath(path.join(sources, name));
    const target = path.resolve(directory, name);
    const current = await info(target);
    if (current?.isSymbolicLink()) {
      try { if (await fs.realpath(target) === source) continue; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (current) {
      const archived = path.join(backup, name);
      // Move only the selected skill entry, never its containing skills root.
      if (path.dirname(target) !== directory) throw new Error('Unexpected skill path.');
      await fs.mkdir(path.dirname(archived), { recursive: true });
      await fs.rename(target, archived);
      backups[agent] = backup;
    }
    await fs.symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
    installed.push({ agent, skill: name, target, source });
  }
  if (agent === 'codex') {
    // The retired directory no longer exists. Compare the link target itself
    // so a dangling junction from this checkout can still be removed.
    const legacy = path.join(directory, 'gemini-worker');
    if ((await info(legacy))?.isSymbolicLink()) {
      const target = path.resolve(directory, await fs.readlink(legacy));
      const former = path.join(await fs.realpath(sources), 'gemini-worker');
      if (path.relative(former, target) === '') {
        await fs.unlink(legacy);
        retired.push(legacy);
      }
    }
  }
}
if (codexCli) await registerProgress(codexCli);
console.log(JSON.stringify({
  linked: installed,
  ...(retired.length ? { retired } : {}),
  ...(configured.length ? { configured } : {}),
  ...(skipped.length ? { skipped } : {}),
  connectionFile: defaultConnectionFile,
  ...(Object.keys(backups).length ? { backups } : {})
}, null, 2));
