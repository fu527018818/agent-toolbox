import fs from 'node:fs';
import { turnGuard } from './guard.mjs';
import { interruptMarker } from './codex-turn.mjs';

try {
  const { threadId, turnId, ...evidence } = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (process.env.CODEX_GEMINI_CHILD || (process.env.CODEX_THREAD_ID &&
      process.env.CODEX_THREAD_ID.toLowerCase() !== threadId.toLowerCase())) throw new Error('Wrong Codex thread.');
  if (fs.existsSync(interruptMarker(threadId, turnId))) throw new Error('Turn cancelled.');
  console.log(JSON.stringify(turnGuard(threadId, turnId).decide(evidence)));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
}
