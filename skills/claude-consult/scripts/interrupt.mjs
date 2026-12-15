import fs from 'node:fs';
import path from 'node:path';
import { location, uuid, writeRecord } from './local_control.mjs';

async function interrupt({ hook_event_name: event, session_id: thread, turn_id: turn }) {
  if (!['Interrupt', 'SessionEnd'].includes(event) || !uuid.test(thread)) return;
  const dir = location(thread);
  if (!fs.existsSync(dir)) return;
  if (event === 'SessionEnd') {
    const active = path.join(dir, 'active-run.json');
    if (!fs.existsSync(active)) return;
    turn = JSON.parse(fs.readFileSync(active, 'utf8')).turnId;
  }
  if (!uuid.test(turn)) return;
  await writeRecord(path.join(dir, 'cancelled-turns', turn + '.json'), {
    reason: 'user_interrupt', turnId: turn, requestedAt: new Date().toISOString()
  });
}

try {
  await interrupt(JSON.parse(fs.readFileSync(0, 'utf8')));
} catch {
  console.log(JSON.stringify({ systemMessage: 'Could not record the stop notification. Worker exit is unconfirmed.' }));
}
