import { main, isMainEntry } from '../../../shared/worker/cli.mjs';
import { runWorker } from '../../../shared/worker/runtime.mjs';
import { geminiAdapter } from './gemini-adapter.mjs';

export * from '../../../shared/worker/prompt.mjs';
export * from './gemini-adapter.mjs';

export async function runGemini(options, env, dependencies) {
  return runWorker(geminiAdapter, options, env, dependencies);
}

if (isMainEntry(import.meta.url)) {
  if (process.argv[2] === '--stream') {
    const { runStream } = await import('./stream.mjs');
    process.exitCode = await runStream();
  } else {
    await main(runGemini);
  }
}
