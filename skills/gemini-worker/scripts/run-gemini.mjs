import { main, isMainEntry } from '../../../shared/worker/cli.mjs';
import { runWorker } from '../../../shared/worker/runtime.mjs';
import { geminiAdapter } from './gemini-adapter.mjs';
import { bindCodexTurn } from './codex-turn.mjs';
import { spawnAgy } from './spawn-agy.mjs';

export * from '../../../shared/worker/prompt.mjs';
export * from './gemini-adapter.mjs';

export async function runGemini(options, env, { spawnFn = spawnAgy, bindTurn } = {}) {
  if (['sdk', 'agy'].includes(process.env.CODEX_GEMINI_CHILD)) throw new Error('Workflow children cannot delegate.');
  return runWorker(geminiAdapter, options, env, { spawnFn, bindTurn });
}

if (isMainEntry(import.meta.url)) {
  if (process.env.CODEX_GEMINI_CHILD !== 'worker' || process.argv[2] !== '--codex-turn') {
    console.log(JSON.stringify({ ok: false, outcome: 'failed',
      error: 'Internal Worker only. Use @gemini in Codex App. SDK children cannot delegate.' }));
    process.exitCode = 1;
  } else {
    await main(options => {
      if (!['execute', 'resume'].includes(options.mode) || options.readOnly !== false ||
          options.keepSkills !== true || options.rawPrompt !== false) {
        throw new Error('Expected a writable workflow request with project skills enabled.');
      }
      return runGemini(options, { ...process.env, CODEX_GEMINI_CHILD: 'agy' }, {
        bindTurn: () => bindCodexTurn(process.argv.slice(2))
      });
    });
  }
}
