import { main, isMainEntry } from '../../../shared/worker/cli.mjs';
import { runWorker } from '../../../shared/worker/runtime.mjs';
import { geminiAdapter } from './gemini-adapter.mjs';
import { bindCodexTurn } from './codex-turn.mjs';
import { runReadOnlyStream } from './readonly-stream.mjs';
import { spawnAgy } from './spawn-agy.mjs';

export * from '../../../shared/worker/prompt.mjs';
export * from './gemini-adapter.mjs';

export async function runGemini(options, env, { spawnFn = spawnAgy, bindTurn } = {}) {
  if (['sdk', 'agy'].includes(process.env.CODEX_GEMINI_CHILD)) throw new Error('Workflow children cannot delegate.');
  if (!options.dryRun && spawnFn === spawnAgy && !isMainEntry(import.meta.url)) {
    throw new Error('Internal Worker only. Use @gemini in Codex App.');
  }
  return runWorker(geminiAdapter, options, env, { spawnFn, bindTurn });
}

if (isMainEntry(import.meta.url)) {
  if (process.env.CODEX_GEMINI_CHILD !== 'worker' || process.argv[2] !== '--codex-turn') {
    console.log(JSON.stringify({ ok: false, outcome: 'failed',
      error: 'Internal Worker only. Use @gemini in Codex App. SDK children cannot delegate.' }));
    process.exitCode = 1;
  } else if (process.argv[5] === '--reuse-readonly') {
    if (process.argv.length !== 6 || !process.connected || process.platform !== 'win32') {
      console.log(JSON.stringify({ ok: false, outcome: 'failed',
        error: 'Reusable read-only worker requires a managed Windows IPC session.' }));
      process.exitCode = 1;
    } else {
      const code = await runReadOnlyStream({
        env: { ...process.env, CODEX_GEMINI_CHILD: 'agy' },
        bindTurn: onInterrupt => bindCodexTurn(process.argv.slice(2, 5), onInterrupt)
      });
      if (code !== 0) process.exitCode = code;
    }
  } else {
    await main(options => {
      const { workflowMode = 'collaborate', taskAction = 'execute', mode, readOnly } = options;
      const writable = taskAction === 'execute';
      if (!['delegate', 'collaborate'].includes(workflowMode) ||
          !(writable || (workflowMode === 'delegate' && ['analyze', 'review'].includes(taskAction))) ||
          ![taskAction, 'resume'].includes(mode) || readOnly !== !writable ||
          options.keepSkills !== true || options.rawPrompt !== false || options.sandbox === false ||
          options.keepMcp || options.addDir || options.allowCommands) {
        throw new Error('Invalid read-only or writable workflow request.');
      }
      return runGemini(options, { ...process.env, CODEX_GEMINI_CHILD: 'agy' }, {
        bindTurn: () => bindCodexTurn(process.argv.slice(2))
      });
    });
  }
}
