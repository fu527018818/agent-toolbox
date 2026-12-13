import { main, isMainEntry } from '../../../shared/worker/cli.mjs';
import { runWorker } from '../../../shared/worker/runtime.mjs';
import { geminiAdapter } from './gemini-adapter.mjs';

export * from '../../../shared/worker/prompt.mjs';
export * from './gemini-adapter.mjs';

export async function runGemini(options, env, dependencies) {
  return runWorker(geminiAdapter, options, env, dependencies);
}

if (isMainEntry(import.meta.url)) await main(runGemini);
