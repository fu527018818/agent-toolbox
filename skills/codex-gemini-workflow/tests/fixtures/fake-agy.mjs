import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const { DELEGATE: delegated, AGY_LOG, FAULT, FAULT_SEQ, DELAY_MS, SESSION = 'gemini-id' } = process.env;
const args = process.argv.slice(2);
const resumed = args.includes('--conversation');
const effort = args.includes('--effort') ? args[args.indexOf('--effort') + 1] : null;
if (resumed) assert.equal(args[args.indexOf('--conversation') + 1], SESSION);
assert.equal(process.env.CODEX_GEMINI_CHILD, 'agy');
assert.ok(!process.env.NO_MODELS);
assert.ok(args.includes('--sandbox') && args.includes('--json-schema'));
assert.equal(args.includes('accept-edits'), !delegated || delegated === 'execute');
const send = event => console.log(JSON.stringify(event));
const record = data => fs.appendFileSync(AGY_LOG, JSON.stringify(data) + '\n');
let seq = 0, descendant;
if (process.env.DESCENDANT) {
  descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
  descendant.unref();
}

for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  assert.equal(input.event, 'user');
  const prompt = input.message.content;
  const second = resumed || seq > 0;
  if (delegated) {
    assert.match(prompt, /You own technical decisions/);
    assert.doesNotMatch(prompt, /to the lead/);
    if (delegated === 'review' && !second) assert.match(prompt, /git show HEAD/);
  } else if (second) {
    const context = JSON.parse(prompt.split('\n').at(-1));
    assert.ok(context.feedback.length && context.allowedPaths[0] === 'hello.txt');
  }
  if (args.includes('accept-edits')) fs.writeFileSync(delegated ? 'other.txt' : 'hello.txt', second ? 'Hello again' : 'Hello');
  record({ kind: 'input', seq: ++seq, resumed, effort, agy: process.pid, worker: process.ppid, child: descendant?.pid });
  const activeFault = !FAULT_SEQ || Number(FAULT_SEQ) === seq ? FAULT : '';
  if (DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(DELAY_MS)));
  if (activeFault === 'partial') process.exit(8);
  if (activeFault === 'capacity') { console.error('quota exceeded'); continue; }
  if (activeFault === 'http429') { console.error('HTTP 429 Too Many Requests'); continue; }
  if (activeFault === 'diagnostic') console.error('Read C:/work/quota/config in 429 ms');
  if (activeFault === 'broken') { console.log('{incomplete'); continue; }
  if (activeFault === 'busy') continue;
  if (seq === 1) send({ event: 'init', conversation_id: SESSION });
  send({ event: 'step_update', step_update: { step_index: 1, tool_info: { name: 'private tool' } } });
  const structured_output = delegated ? {
    status: 'completed', message: second ? 'continued' : 'done', questions: [], checks: []
  } : { files: ['hello.txt'], selfReview: 'read the greeting', checks: [{ command: 'node test.mjs', exitCode: 0 }], blockers: [] };
  let conversation_id = SESSION;
  if (seq > 1 && activeFault === 'changed') conversation_id = 'another';
  if (seq > 1 && activeFault === 'missing') conversation_id = undefined;
  const response = { event: 'result', result: { status: 'SUCCESS', conversation_id, num_turns: activeFault === 'stale' ? 1 : seq,
    usage: { total_tokens: 10 * seq, input_tokens: 7 * seq }, denied_actions: process.env.DENIED ? ['test'] : [],
    structured_output } };
  send(response);
  if (activeFault === 'duplicate') send(response);
}
if (FAULT === 'late-write') fs.writeFileSync('hello.txt', 'late edit');
if (FAULT === 'shutdown') process.exitCode = 7;
if (FAULT === 'stuck') setInterval(() => {}, 60000);
