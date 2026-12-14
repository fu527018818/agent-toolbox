import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { alive, cancelled, started, until, windows, workerFixture } from '../../../tests/windows-worker-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/run-codex.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../scripts/antigravity-turn.mjs', import.meta.url));

test('AGY cancellation stops only attached Codex trees and isolates later turns', windows, async t => {
  const { env, root, exe, start } = workerFixture(t, cli);
  const conversation = randomUUID(), other = randomUUID();
  function launch(id, mode = 'analyze') {
    const request = mode === 'resume' ? { mode, sessionId: randomUUID() } : { mode };
    return start({ ANTIGRAVITY_CONVERSATION_ID: id, CODEX_BIN: exe }, { request });
  }
  function stop(conversationId, terminationReason = 'USER_CANCELED', hookEventName = 'Stop') {
    const input = JSON.stringify({ hookEventName, terminationReason, conversationId, fullyIdle: false });
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [hook], { input, env, windowsHide: true })), {});
  }
  const one = launch(conversation), two = launch(other, 'review');
  const a = await started(one), b = await started(two);
  stop(undefined);
  stop(other, 'USER_CANCELED', 'PostInvocation');
  stop(conversation);
  await cancelled(one, a);
  assert.ok(b.every(alive));
  stop(other);
  await cancelled(two, b);

  const first = launch(conversation), second = launch(conversation, 'execute');
  const x = await started(first), y = await started(second);
  stop(conversation);
  stop(conversation, 'NO_TOOL_CALL');
  await Promise.all([cancelled(first, x), cancelled(second, y)]);
  assert.equal(fs.readdirSync(root, { recursive: true }).some(f => f.endsWith('.lock')), false);

  const old = launch(conversation);
  const oldIds = await started(old);
  stop(conversation, 'NO_TOOL_CALL');
  const next = launch(conversation, 'resume');
  const nextIds = await started(next);
  stop(conversation);
  await cancelled(next, nextIds);
  assert.ok(oldIds.every(alive));

  // AGY can terminate the command directly without ever delivering Stop.
  old.child.kill();
  await old.closed;
  await until(() => oldIds.every(pid => !alive(pid)));
  const replacement = launch(other);
  const ids = await started(replacement);
  stop(other);
  await cancelled(replacement, ids);
});
