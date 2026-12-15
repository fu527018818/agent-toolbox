import fs from 'node:fs';
import { turnGuard } from './guard.mjs';
import { interruptMarker } from './codex-turn.mjs';

const { hook_event_name: event, session_id: thread, turn_id: turn, stop_hook_active: active } =
  JSON.parse(fs.readFileSync(0, 'utf8'));
let reply = {};
if (thread && turn && !process.env.CODEX_GEMINI_CHILD && ['UserPromptSubmit', 'Interrupt', 'Stop'].includes(event)) {
  const guard = turnGuard(thread, turn);
  if (event !== 'Stop' || !fs.existsSync(interruptMarker(thread, turn))) reply = guard.hook(event, active);
}
console.log(JSON.stringify(reply));
