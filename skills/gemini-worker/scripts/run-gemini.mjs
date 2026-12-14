import { main, isMainEntry } from '../../../shared/worker/cli.mjs';
import { runWorker } from '../../../shared/worker/runtime.mjs';
import { geminiAdapter } from './gemini-adapter.mjs';
import { bindCodexTurn } from './codex-turn.mjs';

export * from '../../../shared/worker/prompt.mjs';
export * from './gemini-adapter.mjs';

export async function runGemini(options, env, dependencies) {
  return runWorker(geminiAdapter, options, env, dependencies);
}

if (isMainEntry(import.meta.url)) {
  if (process.argv[2] === '--stream') {
    const { runStream } = await import('./stream.mjs');
    let turn;
    try {
      turn = bindCodexTurn(process.argv.slice(3));
      process.exitCode = await runStream({ checkTurn: turn?.check });
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, outcome: 'failed', error: error.message }) + '\n');
      process.exitCode = 1;
    } finally {
      turn?.close();
    }
  } else {
    await main(options => runGemini(options, process.env, {
      bindTurn: () => bindCodexTurn(process.argv.slice(2))
    }));
  }
}
