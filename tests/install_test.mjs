import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

test('link selected skills, preserve local data, and repeat without replacing links', async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-toolbox-install-'));
  const repository = fileURLToPath(new URL('../', import.meta.url));
  const codexHome = path.join(fixture, 'codex');
  const codexSkills = path.join(codexHome, 'skills');
  const cursorSkills = path.join(fixture, '.cursor', 'skills');
  const antigravitySkillsJson = path.join(fixture, '.gemini', 'config', 'skills.json');
  const hooksFile = path.join(path.dirname(antigravitySkillsJson), 'hooks.json');
  const existingHook = { Stop: [{ type: 'command', command: 'echo existing' }] };
  const legacy = path.join(codexSkills, 'claude-consult');
  const config = { host: 'fixture.invalid', user: 'fixture', port: 22 };
  const environment = { ...process.env, HOME: fixture, USERPROFILE: fixture, CODEX_HOME: codexHome };
  try {
    await fs.mkdir(legacy, { recursive: true });
    const codexConfig = path.join(codexHome, 'config.toml');
    const personal = '# keep this comment\n[mcp_servers.personal]\ncommand = "personal-tool"\nenabled = false\n';
    await fs.writeFile(codexConfig, personal);
    await fs.writeFile(path.join(legacy, 'connection.json'), JSON.stringify(config));
    await fs.mkdir(path.join(codexSkills, '.system'), { recursive: true });
    const former = path.join(codexSkills, 'gemini-worker');
    const oldPath = path.join(repository, 'skills/gemini-worker');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(oldPath, former, linkType);
    await assert.rejects(fs.stat(former), { code: 'ENOENT' });
    await fs.writeFile(path.join(codexSkills, '.system', 'keep'), 'system data');
    await fs.mkdir(path.join(cursorSkills, 'personal'), { recursive: true });
    await fs.writeFile(path.join(cursorSkills, 'personal', 'SKILL.md'), 'personal skill');
    await fs.mkdir(path.dirname(antigravitySkillsJson), { recursive: true });
    await fs.writeFile(hooksFile, JSON.stringify({ personal: existingHook }));
    await fs.writeFile(antigravitySkillsJson, JSON.stringify({ entries: [{ path: '~/personal-skills' }] }, null, 2));
    const invoke = () => JSON.parse(execFileSync(process.execPath,
      [path.join(repository, 'install.mjs'), 'codex', 'cursor', 'claude', 'antigravity'],
      { env: environment, windowsHide: true, encoding: 'utf8' }));
    const first = invoke();
    assert.equal(first.linked.filter(x => x.agent === 'codex').length, 9);
    assert.deepEqual(first.linked.filter(x => x.skill === 'codex-gemini-workflow').map(x => x.agent), ['codex']);
    assert.equal(first.linked.filter(x => x.agent === 'cursor').length, 6);
    assert.equal(first.linked.filter(x => x.agent === 'claude').length, 6);
    assert.equal(first.configured.length, process.platform === 'win32' ? 3 : 1);
    const configText = await fs.readFile(codexConfig, 'utf8');
    assert.ok(configText.includes(personal));
    if (process.platform === 'win32') {
      assert.deepEqual(first.configured.find(item => item.agent === 'codex'),
        { agent: 'codex', server: 'gemini_progress', file: codexConfig });
      assert.equal(configText.match(/\[mcp_servers\.gemini_progress\]/g)?.length, 1);
    } else assert.equal(configText, personal);
    assert.equal(first.configured[0].agent, 'antigravity');
    assert.equal(first.configured[0].skills.length, 7);
    for (const item of first.linked) {
      assert.equal(await fs.realpath(item.target), await fs.realpath(item.source));
      assert.equal((await fs.lstat(item.target)).isSymbolicLink(), true);
    }
    assert.equal(await fs.readFile(path.join(codexSkills, '.system', 'keep'), 'utf8'), 'system data');
    assert.equal(await fs.readFile(path.join(cursorSkills, 'personal', 'SKILL.md'), 'utf8'), 'personal skill');
    assert.equal(await fs.lstat(path.join(codexSkills, 'codex-worker')).catch(e => e.code), 'ENOENT');
    assert.deepEqual(first.retired, [path.join(await fs.realpath(codexSkills), 'gemini-worker')]);
    await assert.rejects(fs.lstat(former), { code: 'ENOENT' });
    const entry = path.join(codexSkills, 'codex-gemini-workflow');
    assert.ok((await fs.stat(path.join(entry, 'worker/run-gemini.mjs'))).isFile());
    assert.match(await fs.readFile(path.join(entry, 'SKILL.md'), 'utf8'), /@gemini/);
    assert.ok((await fs.stat(path.join(entry, 'scripts/workflow.mjs'))).isFile());
    assert.equal(await fs.lstat(path.join(cursorSkills, 'claude-consult')).catch(e => e.code), 'ENOENT');
    assert.equal(await fs.lstat(path.join(cursorSkills, 'claude-web')).catch(e => e.code), 'ENOENT');
    assert.equal(await fs.lstat(path.join(cursorSkills, 'codex-worker')).catch(e => e.code), 'ENOENT');
    assert.equal(await fs.lstat(path.join(cursorSkills, 'gemini-worker')).catch(e => e.code), 'ENOENT');
    const agyConfig = JSON.parse(await fs.readFile(antigravitySkillsJson, 'utf8'));
    const hooks = JSON.parse(await fs.readFile(hooksFile, 'utf8'));
    assert.deepEqual(hooks.personal, existingHook);
    if (process.platform === 'win32') {
      const [stop] = hooks['agent-toolbox-codex-worker'].Stop;
      assert.equal(stop.command, 'node "' + agyConfig.entries[1].path + '/codex-worker/scripts/antigravity-turn.mjs"');
    }
    assert.equal(agyConfig.entries.length, 2);
    assert.deepEqual(agyConfig.entries[0], { path: '~/personal-skills' });
    assert.equal(agyConfig.entries[1].include_only.includes('codex-worker'), true);
    assert.equal(agyConfig.entries[1].include_only.includes('gemini-worker'), false);
    assert.equal(agyConfig.entries[1].include_only.includes('codex-gemini-workflow'), false);
    assert.equal(agyConfig.entries[1].include_only.includes('claude-consult'), false);
    assert.equal(agyConfig.entries[1].include_only.includes('claude-web'), false);

    // The remote catalog includes only the shared SKILL.md files. Exercise the
    // same sources through every local entry point, including directory links.
    const catalog = JSON.parse(await fs.readFile(path.join(repository, 'server', 'skills.json'), 'utf8'));
    assert.ok(catalog.includes('test-engineering'));
    const sharedFiles = new Set(catalog.map(name => name + '/SKILL.md'));
    const roots = [codexSkills, cursorSkills, path.join(fixture, '.claude', 'skills'), agyConfig.entries[1].path];
    for (const name of catalog) {
      assert.ok(agyConfig.entries[1].include_only.includes(name), name);
      const relative = name + '/SKILL.md';
      const source = await fs.readFile(path.join(repository, 'skills', relative));
      for (const root of roots) {
        assert.deepEqual(await fs.readFile(path.join(root, relative)), source);
      }
      for (const [, link] of source.toString('utf8').matchAll(/\]\((\.\.?\/[^)#]+)(?:#[^)]*)?\)/g)) {
        assert.ok(sharedFiles.has(path.posix.join(name, link)), `${relative} references an unpackaged file: ${link}`);
      }
    }

    const protocol = await fs.readFile(path.join(repository, 'shared', 'worker', 'protocol.md'), 'utf8');
    {
      const entry = path.join(agyConfig.entries[1].path, 'codex-worker/scripts/run-codex.mjs');
      const options = { env: environment, windowsHide: true, encoding: 'utf8', cwd: fixture };
      assert.equal(execFileSync(process.execPath, [entry, '--protocol'], options), protocol);
      const result = execFileSync(process.execPath, [entry], {
        ...options, input: JSON.stringify({ mode: 'analyze', prompt: '检查 "a"\\n第二行', dryRun: true })
      });
      const preview = JSON.parse(result);
      assert.equal(preview.ok, true);
      assert.equal(preview.dryRun, true);
      assert.equal(preview.readOnly, true);
      assert.ok(preview.stdinPrompt.includes('检查 "a"\\n第二行'));
    }
    assert.deepEqual(JSON.parse(await fs.readFile(first.connectionFile, 'utf8')), config);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(first.backups.codex, 'claude-consult', 'connection.json'), 'utf8')), config);
    config.host = 'updated.invalid';
    await fs.writeFile(first.connectionFile, JSON.stringify(config));
    const repeated = invoke();
    assert.deepEqual(repeated.linked, []);
    assert.equal(repeated.configured, undefined);
    assert.equal(repeated.skipped, undefined);
    assert.equal(await fs.readFile(codexConfig, 'utf8'), configText);
    assert.deepEqual(JSON.parse(await fs.readFile(hooksFile, 'utf8')), hooks);
    assert.equal(repeated.backups, undefined);
    assert.equal(repeated.retired, undefined);
    const other = path.join(fixture, 'another-checkout', 'skills', 'gemini-worker');
    await fs.mkdir(other, { recursive: true });
    await fs.symlink(other, former, linkType);
    assert.equal(invoke().retired, undefined);
    assert.equal(await fs.realpath(former), await fs.realpath(other));
    await fs.rmdir(other);
    assert.equal(invoke().retired, undefined);
    assert.ok((await fs.lstat(former)).isSymbolicLink());
    await fs.unlink(former);
    await fs.mkdir(former);
    await fs.writeFile(path.join(former, 'personal'), 'unrelated');
    assert.equal(invoke().retired, undefined);
    assert.equal(await fs.readFile(path.join(former, 'personal'), 'utf8'), 'unrelated');
    assert.deepEqual(JSON.parse(await fs.readFile(first.connectionFile, 'utf8')), config);
    if (process.platform === 'win32') {
      const server = 'gemini_progress';
      const direct = path.join(repository, 'skills/codex-gemini-workflow/progress/server.mjs').replaceAll('\\', '/');
      const manual = personal + '\n[mcp_servers."gemini_progress"]\ncommand = "node"\nargs = [' + JSON.stringify(direct) + ']\n';
      for (const [text, reason] of [
        [manual, undefined],
        [manual + 'enabled = false\n', 'disabled'],
        [personal + '\n[mcp_servers.gemini_progress]\ncommand = "my-private-server"\n', 'name_conflict']
      ]) {
        await fs.writeFile(codexConfig, text);
        const result = invoke();
        assert.equal(result.configured, undefined);
        assert.deepEqual(result.skipped, reason ? [{ agent: 'codex', server, reason }] : undefined);
        assert.equal(await fs.readFile(codexConfig, 'utf8'), text);
      }
    }
  } finally {
    if (path.dirname(fixture) !== path.resolve(os.tmpdir())) throw new Error('Unexpected fixture cleanup path.');
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
