import { main, isMainEntry } from '../../../shared/worker/cli.mjs';
import { runWorker } from '../../../shared/worker/runtime.mjs';
import { codexAdapter } from './codex-adapter.mjs';
import { bindAntigravityTurn } from './antigravity-turn.mjs';

export * from '../../../shared/worker/prompt.mjs';
export * from './codex-adapter.mjs';

export async function runCodex(options, env, dependencies) {
  return runWorker(codexAdapter, options, env, dependencies);
}

if (isMainEntry(import.meta.url)) {
  await main(options => runCodex(options, process.env, { bindTurn: bindAntigravityTurn }));
}
