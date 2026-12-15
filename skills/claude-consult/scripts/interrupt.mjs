import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

// The hook itself must run without looking up executables on PATH. Print
// definitions on request only, never write hooks.json or modify trust.
function windowsHooks() {
  const quote = value => "'" + value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&") + "'";
  const script = fs.realpathSync.native(fileURLToPath(import.meta.url));
  const command = [
    "if (($env:PATHEXT -split ';') -notcontains '.EXE') { $env:PATHEXT = if ($env:PATHEXT) { $env:PATHEXT + ';.EXE' } else { '.EXE' } }",
    '$global:LASTEXITCODE = $null',
    `& ${quote(process.execPath)} ${quote(script)}`,
    'if ($null -eq $LASTEXITCODE) { exit 1 }',
    'exit $LASTEXITCODE'
  ].join('; ');
  const group = [{ hooks: [{ type: 'command', command, timeout: 3 }] }];
  return { hooks: { Interrupt: group, SessionEnd: group } };
}

if (process.argv[2] === '--print-hooks') {
  console.log(JSON.stringify(windowsHooks(), null, 2));
} else {
  try {
    await interrupt(JSON.parse(fs.readFileSync(0, 'utf8')));
  } catch {
    console.log(JSON.stringify({ systemMessage: 'Could not record the stop notification. Worker exit is unconfirmed.' }));
  }
}
