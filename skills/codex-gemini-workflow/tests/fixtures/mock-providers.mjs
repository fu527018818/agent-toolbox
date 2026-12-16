import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Codex } from '@openai/codex-sdk';

const provider = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url));
const spawn = cp.spawn;
cp.spawn = (bin, args, opts) => bin === 'fixture-agy' ?
  spawn(process.execPath, [provider, ...args], { ...opts, env: { ...opts.env, NODE_OPTIONS: '' } }) : spawn(bin, args, opts);
syncBuiltinESMExports();

const { DELEGATE, NO_MODELS, AGY_LOG, FAULT, REWORK, NO_REVIEW } = process.env;
const blocker = { question: 'Which greeting?', reason: 'multiple choices', impact: 'output' };
const finding = { location: 'hello.txt:1', problem: 'missing again', expected: 'Hello again', verify: 'read the text' };
Codex.prototype.startThread = options => {
  if (DELEGATE || NO_MODELS) throw new Error('Unexpected SDK thread');
  const extra = options.additionalDirectories?.[0]?.replaceAll('\\', '/');
  const target = extra ? extra + '/hello.txt' : 'hello.txt';
  return { run: async (prompt, { outputSchema, signal }) => {
    if (outputSchema.properties.steps) {
      const plan = { status: 'ready', steps: ['add text'], paths: [target], blockers: [] };
      if (FAULT === 'plan') Object.assign(plan, { status: 'blocked', blockers: [blocker] });
      return { finalResponse: JSON.stringify(plan) };
    }
    if (NO_REVIEW) throw new Error('review unavailable');
    const { round } = JSON.parse(prompt.split('\n').at(-1));
    const { agy, worker } = JSON.parse(fs.readFileSync(AGY_LOG, 'utf8').trim().split('\n').at(-1));
    process.kill(agy, 0);
    process.kill(worker, 0);
    const stuck = process.env.HOLD_SDK && spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      windowsHide: true, stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '' }
    });
    fs.appendFileSync(AGY_LOG, JSON.stringify({ kind: 'review', round, agy, worker, sdkChild: stuck?.pid }) + '\n');
    if (stuck) await new Promise(() => {});
    if (FAULT === 'review-wait') {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    const result = { status: 'pass', inspectedFiles: [target], findings: [], blockers: [],
      evidence: [{ criterion: 'greeting', evidence: 'read hello.txt' }] };
    if (round <= Number(REWORK)) Object.assign(result, { status: 'rework', findings: [finding], evidence: [] });
    if (FAULT === 'decision') Object.assign(result, { status: 'blocked', blockers: [blocker], evidence: [] });
    return { finalResponse: JSON.stringify(result) };
  } };
};
