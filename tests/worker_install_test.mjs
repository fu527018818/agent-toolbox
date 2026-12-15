import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Run separately: this exercises a real npm ci in an isolated checkout.
test('Windows installs one local Koffi, reuses it across targets and repairs damaged dependencies',
  { skip: process.platform !== 'win32' }, async t => {
    const source = fileURLToPath(new URL('../', import.meta.url));
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'worker install '));
    const repo = path.join(tmp, 'toolbox');
    const modules = path.join(repo, 'shared/worker/node_modules');
    const env = { ...process.env, USERPROFILE: tmp, HOME: tmp, CODEX_HOME: path.join(tmp, 'codex'),
      TMP: tmp, TEMP: tmp, TMPDIR: tmp, npm_config_prefer_offline: 'true' };
    const opts = { cwd: tmp, env, encoding: 'utf8', windowsHide: true };
    const install = target => JSON.parse(execFileSync(process.execPath, [path.join(repo, 'install.mjs'), target], opts));
    try {
      for (const file of ['install.mjs', 'shared/worker', 'skills/claude-consult/scripts', 'skills/gemini-worker/scripts']) {
        await fs.cp(path.join(source, file), path.join(repo, file), {
          recursive: true, filter: file => path.basename(file) !== 'node_modules'
        });
      }
      for (const name of await fs.readdir(path.join(source, 'skills'))) {
        await fs.mkdir(path.join(repo, 'skills', name), { recursive: true });
      }
      install('cursor');
      install('claude');
      await assert.rejects(fs.stat(modules), { code: 'ENOENT' });
      install('codex');
      const native = path.join(modules, '@koromix', 'koffi-win32-' + process.arch);
      const binary = path.join(native, 'win32_' + process.arch, 'koffi.node');
      assert.ok((await fs.stat(binary)).size > 0);
      const sentinel = path.join(modules, 'keep');
      await fs.writeFile(sentinel, 'same');
      install('antigravity');
      assert.deepEqual(install('codex').linked, []);
      assert.equal(await fs.readFile(sentinel, 'utf8'), 'same');

      const cli = path.join(env.CODEX_HOME, 'skills/gemini-worker/scripts/run-gemini.mjs');
      const thread = randomUUID();
      const run = dryRun => {
        const result = spawnSync(process.execPath, [cli, '--codex-turn', thread, randomUUID()], {
          ...opts, env: { ...env, CODEX_THREAD_ID: thread, AGY_BIN: path.join(tmp, 'missing-agy.exe') },
          input: JSON.stringify({ prompt: 'test', dryRun })
        });
        return JSON.parse(result.stdout);
      };
      // ENOENT for the dummy provider proves the linked CLI got past job binding.
      assert.match(run(false).errors.join(' '), /missing-agy.*ENOENT/);
      await fs.unlink(binary);
      assert.equal(run(true).dryRun, true);
      assert.match(run(false).error, /Koffi.*npm ci --prefix shared\/worker/);
      await assert.rejects(fs.stat(binary), { code: 'ENOENT' });
      install('antigravity');
      assert.match(run(false).errors.join(' '), /missing-agy.*ENOENT/);
      await fs.rename(path.join(modules, 'koffi'), path.join(tmp, 'removed-koffi'));
      assert.equal(run(true).dryRun, true);
      assert.match(run(false).error, /Koffi.*npm ci --prefix shared\/worker/);
      install('codex');
      assert.match(run(false).errors.join(' '), /missing-agy.*ENOENT/);

      for (const [target, file, damage] of [
        ['antigravity', path.join(modules, 'koffi/src/koffi/index.cjs'), null],
        ['codex', path.join(modules, 'koffi/src/koffi/src/static.cjs'), ''],
        ['codex', path.join(modules, 'koffi/package.json'), '{"version":'],
        ['antigravity', path.join(native, 'package.json'), '{"version":']
      ]) {
        await t.test('repairs ' + path.relative(modules, file), async () => {
          const original = await fs.readFile(file);
          if (damage === null) await fs.unlink(file);
          else await fs.writeFile(file, damage);
          install(target);
          assert.ok((await fs.readFile(file)).equals(original));
          assert.match(run(false).errors.join(' '), /missing-agy.*ENOENT/);
        });
      }
      await fs.writeFile(sentinel, 'repaired');
      install('codex');
      assert.equal(await fs.readFile(sentinel, 'utf8'), 'repaired');
      await assert.rejects(fs.stat(path.join(tmp, 'node_modules')), { code: 'ENOENT' });
    } finally {
      if (path.dirname(tmp) !== path.resolve(os.tmpdir())) throw new Error('Unexpected fixture path.');
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
