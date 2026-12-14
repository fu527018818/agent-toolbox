import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { buildDeployment } from '../deploy.mjs';
import { install } from '../install.mjs';
import { digest } from '../claude-consult/runtime.mjs';
import { snapshotGuides } from '../claude-consult/snapshot.mjs';
import { readRequest } from '../claude-consult/remote_review.mjs';
import { controlReader } from '../claude-consult/run_control.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'consult-install-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}

const encode = value => Buffer.from(value).toString('base64');
const frame = request => encode(gzipSync(JSON.stringify(request))) + '\n';
const proxy = 'http://127.0.0.1:8118';

function invoke(home, args, input, exe = process.execPath) {
  const result = spawnSync(exe, args, { input, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, HOME: home, USERPROFILE: home }, windowsHide: true });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  return JSON.parse(result.stdout);
}

test('install, update, approved guide bytes, history and unrelated skills', async t => {
  const home = fixture(t);
  const { bundle } = await buildDeployment(proxy);
  const root = join(home, '.claude/skills');
  const unrelated = join(root, 'personal/SKILL.md');
  fs.mkdirSync(join(root, 'personal'), { recursive: true });
  fs.writeFileSync(unrelated, 'Keep this personal skill.');
  const name = 'fixture-guide', description = 'A test guide.';
  const body = '---\r\nname: fixture-guide\r\ndescription: A test guide.\r\n---\r\nKeep scope.\r\n';
  bundle.skills = [{ name, description, body: encode(body) }];
  assert.equal(install(bundle, home).status, 'installed');
  const dir = join(home, '.local/lib/project-consult');
  for (const [file, bytes] of Object.entries(bundle.programs)) {
    const target = join(dir, file);
    assert.equal(fs.readFileSync(target).toString('base64'), bytes);
    if (process.platform === 'linux') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, 'history-config.json'))), { proxy });
  assert.deepEqual(invoke(home, [join(dir, 'history.mjs'), '--list-json']), []);
  if (process.platform === 'linux') {
    assert.deepEqual(invoke(home, ['--list-json'], undefined, join(home, '.local/bin/claude-history')), []);
  }
  const snapshot = (turn, expected) => {
    const analysis = join(home, turn);
    fs.mkdirSync(analysis);
    const info = snapshotGuides(analysis, root);
    assert.deepEqual(info.availableSkills, [name]);
    assert.equal(fs.readFileSync(join(analysis, 'guides/fixture-guide/SKILL.md'), 'utf8'), expected);
    assert.equal(info.guideSetId, digest(JSON.stringify([{ description, name,
      path: 'guides/fixture-guide/SKILL.md', sha256: digest(expected) }])));
    return info.guideSetId;
  };
  const first = snapshot('first', body);
  const updated = body + 'Updated rule.\r\n';
  bundle.skills[0].body = encode(updated);
  install(bundle, home);
  assert.notEqual(snapshot('next', updated), first);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'Keep this personal skill.');
  fs.appendFileSync(join(root, name, 'SKILL.md'), 'changed');
  assert.throws(() => snapshot('changed', updated), /Shared skill changed/);
});

test('invalid program sets, bytes and syntax fail before writing', async t => {
  const home = fixture(t);
  const { bundle } = await buildDeployment();
  bundle.programs['remote_review.mjs'] = encode('const invalid = ');
  assert.throws(() => install(bundle, home), SyntaxError);
  bundle.programs['remote_review.mjs'] = '!!!!';
  assert.throws(() => install(bundle, home), /Base64/);
  delete bundle.programs['remote_review.mjs'];
  assert.throws(() => install(bundle, home), /program set/);
  assert.equal(fs.existsSync(join(home, '.local')), false);
});

test('deployment script, installed bridge and existing transcripts', { skip: process.geteuid?.() === 0 }, async t => {
  const home = fixture(t);
  const { bundle, script } = await buildDeployment(proxy);
  const result = invoke(home, ['--input-type=module', '-e', script], JSON.stringify(bundle));
  assert.deepEqual(result.skills, bundle.skills.map(skill => skill.name));
  const dir = join(home, '.local/lib/project-consult');
  const remote = payload => invoke(home, [join(dir, 'remote_review.mjs')], frame(payload));
  const conversation = { key: randomUUID(), sessionId: randomUUID(), title: '既存の会話' };
  const projectId = digest('fixture'), cwd = join(home, projectId);
  const project = join(home, '.claude/projects/fixture');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(join(project, conversation.sessionId + '.jsonl'), JSON.stringify({ cwd }) + '\n');
  assert.equal(remote({ action: 'history_register', conversation }).status, 'registered');
  const [record] = remote({ action: 'history_list' }).conversations;
  assert.equal(record.projectId, projectId);
  assert.equal(record.sessionId, conversation.sessionId);
  assert.deepEqual(invoke(home, [join(dir, 'history.mjs'), '--list-json']), [record]);
  assert.deepEqual(remote({ action: 'history_release', key: conversation.key }), { status: 'released', sessionExists: true });
  const control = { key: conversation.key, runId: randomUUID() };
  const stop = invoke(home, [join(dir, 'remote_review.mjs')], frame({ action: 'analyze', projectId, control }) + 'ping\ncancel\n');
  assert.equal(stop.status, 'cancelled');
  assert.equal(stop.remoteExited, true);
});

test('frame preserves coalesced and split controls and bounds payloads', async () => {
  const request = { message: 'A request with an embedded\nnewline.' };
  const wire = frame(request);
  const { request: decoded, tail } = await readRequest(Readable.from([Buffer.from(wire.slice(0, 5)),
    Buffer.from(wire.slice(5) + 'ping\ncan')]));
  assert.deepEqual(decoded, request);
  const frames = [], receive = controlReader(line => frames.push(line));
  receive(tail);
  receive(Buffer.from('cel\nping\n'));
  assert.deepEqual(frames, ['ping', 'cancelled']);
  controlReader(line => frames.push(line))(Buffer.alloc(257));
  assert.equal(frames.at(-1), 'connection_lost');
  await assert.rejects(readRequest(Readable.from([Buffer.from('!!!!\n')])), /Base64/);
  await assert.rejects(readRequest(Readable.from([Buffer.from(wire.trim())])), /frame/);
  const large = encode(gzipSync(Buffer.alloc(14 * 1024 * 1024 + 1))) + '\n';
  await assert.rejects(readRequest(Readable.from([Buffer.from(large)])), { code: 'ERR_BUFFER_TOO_LARGE' });
});
