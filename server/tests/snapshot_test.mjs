import assert from 'node:assert/strict';
import processes from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = fs.mkdtempSync(join(tmpdir(), 'consult-snapshot-'));
process.env.HOME = process.env.USERPROFILE = home;
const { digest, home: runtimeHome, runtime, withProjectLock } = await import('../claude-consult/runtime.mjs');
const { materialize, offer, workspace } = await import('../claude-consult/snapshot.mjs');
const { execute } = await import('../claude-consult/remote_review.mjs');
const { register, historyRead } = await import('../claude-consult/history.mjs');
assert.equal(runtimeHome, home);
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

function snapshot() {
  const bytes = Buffer.from('テスト\r\n');
  const path = 'src/資料.txt', sha256 = digest(bytes);
  const files = [{ path, size: bytes.length, sha256 }];
  return { action: 'analyze', projectId: digest(randomUUID()), version: 3, workspaceId: randomUUID(),
    snapshotId: digest(JSON.stringify([[path, sha256]])), task: 'Check', files,
    uploads: { [sha256]: bytes.toString('base64') } };
}

test('reuse cached bytes, replace the view and forget only the selected project', async () => {
  const request = snapshot();
  const { projectId, files: [{ path, sha256 }] } = request;
  const inventory = { projectId, hashes: [sha256] };
  assert.deepEqual(offer(inventory).missing, [sha256]);
  const first = materialize(request);
  const source = join(first, 'project', path);
  assert.equal(fs.readFileSync(source, 'utf8'), 'テスト\r\n');
  if (process.platform === 'linux') assert.equal(fs.statSync(source).mode & 0o777, 0o400);
  const context = JSON.parse(fs.readFileSync(join(first, 'context.json')));
  assert.equal(context.task, request.task);
  assert.equal(context.uploads, undefined);
  assert.deepEqual(offer(inventory).missing, []);
  const next = { ...request, workspaceId: randomUUID(), uploads: {} };
  const second = materialize(next);
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(join(second, 'project', path), 'utf8'), 'テスト\r\n');
  assert.equal((await execute({ ...next, action: 'close' })).status, 'closed');
  assert.equal(fs.existsSync(second), false);
  assert.deepEqual(offer(inventory).missing, []);
  const other = materialize(snapshot());
  assert.equal((await execute({ projectId, action: 'forget' })).status, 'forgotten');
  assert.equal(fs.existsSync(workspace(projectId)), false);
  assert.equal(fs.existsSync(other), true);
});

test('reject invalid inventory, changed bytes and links', () => {
  const request = snapshot();
  const entry = request.files[0];
  for (const path of ['../other', 'd:/x', '/root', 'a\\b', 'a//b', './file']) {
    assert.throws(() => materialize({ ...request, files: [{ ...entry, path }] }), /relative file path/);
  }
  assert.throws(() => materialize({ ...request, files: [entry, entry] }), /inventory/);
  assert.throws(() => materialize({ ...request, files: [{ ...entry, size: 2097153 }] }), /2 MiB/);
  assert.throws(() => materialize({ ...request, snapshotId: digest('wrong') }), /checksum/);
  assert.throws(() => materialize({ ...request, uploads: { [entry.sha256]: 'YQ==' } }), /checksum/);
  assert.throws(() => materialize({ ...request, uploads: {} }), /cached content/);
  assert.throws(() => materialize({ ...request, workspaceId: '..' }), /UUID/);
  assert.throws(() => workspace('../other'), /identifier/);
  const root = workspace(request.projectId);
  fs.symlinkSync(home, join(root, 'tasks'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => materialize(request), /symbolic link/);
  fs.unlinkSync(join(root, 'tasks'));
  assert.throws(() => runtime('http://example.com:80'), /loopback/);
});

test('conversation binding, pause, release and project lock', async () => {
  const request = snapshot();
  const conversation = { key: randomUUID(), sessionId: randomUUID(), title: 'History fixture' };
  const record = register({ ...request, conversation }, materialize(request));
  assert.throws(() => register({ ...request, conversation: { ...conversation, sessionId: randomUUID() } }, home), /binding/);
  const file = join(home, '.cache/project-consult/conversations', record.key + '.json');
  fs.writeFileSync(file, JSON.stringify({ ...record, paused: true }));
  const release = { action: 'history_release', key: record.key };
  assert.equal((await execute({ ...request, conversation })).status, 'conversation_paused');
  if (process.platform === 'linux') {
    const busy = await withProjectLock(request.projectId, () => execute(release));
    assert.equal(busy.status, 'project_busy');
  }
  assert.equal((await execute(release)).status, 'released');
  assert.equal(historyRead(record.key).paused, false);
  assert.equal(historyRead(record.key).sessionId, conversation.sessionId);
});

test('bridge checks readiness, limits tools and resumes the original session', async t => {
  const request = snapshot();
  request.sessionId = randomUUID();
  request.conversation = { key: randomUUID(), sessionId: request.sessionId, title: 'Analysis', resume: false };
  const fake = join(home, 'claude');
  fs.writeFileSync(fake, '', { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = home;
  const spawn = processes.spawn;
  const calls = [];
  const mock = t.mock.method(processes, 'spawn', (binary, args, options) => {
    assert.equal(binary, fake);
    calls.push(args);
    let output;
    if (args[0] === '--version') output = 'fixture';
    else if (args[0] === '--help') output = '--restricted --safe-mode --tools --strict-mcp-config --json-schema';
    else if (args[0] === 'auth') output = 'ready';
    else output = JSON.stringify({ session_id: request.sessionId, structured_output: {
      decision: 'complete', summary: 'done', actions: [], acceptance: [], question: null
    } });
    return spawn(process.execPath, ['-e', 'process.stdin.resume(); console.log(process.argv[1])', '--', output], options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    process.env.PATH = originalPath;
  });
  const offer = await execute({ ...request, action: 'offer', hashes: [request.files[0].sha256] });
  assert.equal(offer.status, 'ready');
  assert.equal(offer.missing.length, 1);
  for (const resume of [false, true]) {
    request.conversation.resume = resume;
    const answer = await execute(request);
    assert.equal(answer.status, 'ok');
    assert.equal(answer.sessionId, request.sessionId);
    assert.equal(answer.guidance.decision, 'complete');
    assert.equal(historyRead(request.conversation.key).status, 'ready');
    const args = calls.at(-1);
    assert.deepEqual(args.slice(-2), [resume ? '--resume' : '--session-id', request.sessionId]);
    for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config']) assert.ok(args.includes(flag));
    for (const [flag, value] of [['--tools', 'Read,Grep,Glob'], ['--allowedTools', 'Read,Grep,Glob'],
      ['--disallowedTools', 'mcp__*'], ['--permission-mode', 'dontAsk'], ['--max-turns', '16']]) {
      assert.equal(args[args.indexOf(flag) + 1], value);
    }
    request.uploads = {};
  }
});
