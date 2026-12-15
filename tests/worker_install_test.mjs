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
      for (const file of ['install.mjs', 'shared/worker', 'hooks/skill-gate.mjs', 'skills/claude-consult/scripts',
        'skills/codex-gemini-workflow']) {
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
      const workflow = path.join(repo, 'skills/codex-gemini-workflow');
      const sdk = path.join(workflow, 'node_modules/@openai/codex-sdk/dist/index.js');
      install('antigravity');
      await assert.rejects(fs.stat(sdk), { code: 'ENOENT' });
      install('codex');
      const linked = path.join(env.CODEX_HOME, 'skills/codex-gemini-workflow');
      const probe = path.join(tmp, 'resolve.mjs');
      await fs.writeFile(probe, [
        "import {pathToFileURL} from 'node:url';",
        "const root = pathToFileURL(process.argv[2]).href;",
        "const { createCodex } = await import(root + '/scripts/codex.mjs');",
        "const { workerCli } = await import(root + '/scripts/worker-client.mjs');",
        "await import(root + '/scripts/workflow.mjs');",
        "await import(root + '/worker/task-stream.mjs');",
        "console.log(JSON.stringify([typeof (await createCodex()).startThread, workerCli]));"
      ].join('\n'));
      const resolve = () => JSON.parse(execFileSync(process.execPath, [probe, linked], opts));
      assert.deepEqual(resolve(), ['function', await fs.realpath(path.join(workflow, 'worker/run-gemini.mjs'))]);
      const keepSdk = path.join(workflow, 'node_modules/keep');
      await fs.writeFile(keepSdk, 'unchanged');
      install('codex');
      assert.equal(await fs.readFile(keepSdk, 'utf8'), 'unchanged');
      await fs.unlink(sdk);
      install('codex');
      assert.equal(resolve()[0], 'function');
      for (const file of ['@langchain/langgraph/dist/index.js', '@langchain/langgraph-checkpoint/package.json',
        'zod/index.js']) {
        await t.test('repairs workflow dependency ' + file, async () => {
          const target = path.join(workflow, 'node_modules', file);
          const original = await fs.readFile(target);
          await fs.writeFile(target, file.endsWith('.json') ? '{"version":"0.0.0"}' : '');
          install('codex');
          assert.ok((await fs.readFile(target)).equals(original));
          assert.equal(resolve()[0], 'function');
        });
      }
      const native = path.join(modules, '@koromix', 'koffi-win32-' + process.arch);
      const binary = path.join(native, 'win32_' + process.arch, 'koffi.node');
      assert.ok((await fs.stat(binary)).size > 0);
      const sentinel = path.join(modules, 'keep');
      await fs.writeFile(sentinel, 'same');
      install('antigravity');
      assert.deepEqual(install('codex').linked, []);
      assert.equal(await fs.readFile(sentinel, 'utf8'), 'same');

      await assert.rejects(fs.lstat(path.join(env.CODEX_HOME, 'skills/gemini-worker')), { code: 'ENOENT' });
      const [, cli] = resolve();
      const thread = randomUUID();
      const run = dryRun => {
        const result = spawnSync(process.execPath, [cli, '--codex-turn', thread, randomUUID()], {
          ...opts, env: { ...env, CODEX_GEMINI_CHILD: 'worker', CODEX_THREAD_ID: thread, AGY_BIN: path.join(tmp, 'missing-agy.exe') },
          input: JSON.stringify({ mode: 'execute', readOnly: false, keepSkills: true, rawPrompt: false, prompt: 'test', dryRun })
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
