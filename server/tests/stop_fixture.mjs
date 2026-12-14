// Exercise the production relay and supervisor with a disposable Node child.
import { readRequest } from '../claude-consult/remote_review.mjs';
import { run, supervise, superviseTurn } from '../claude-consult/run_control.mjs';
import { withProjectLock } from '../claude-consult/runtime.mjs';

const wait = 'setTimeout(() => {}, 35000)';
const descendant = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.HOME + '/ready', '1'); " + wait;
const scripts = new Map([
  ['wait', wait],
  ['complete', 'console.log("completed")'],
  ['delayed', 'setTimeout(() => console.log("completed"), 1000)'],
  ['descendant', "process.on('SIGTERM', () => {}); require('node:child_process').spawn(process.execPath, ['-e', " +
    JSON.stringify(descendant) + ']); ' + wait]
]);

if (process.send) {
  const result = await superviseTurn((request, lease) => withProjectLock(request.projectId, () =>
    run(process.execPath, ['-e', scripts.get(request.scenario)], { env: process.env, timeout: request.timeout, lease })));
  if (process.connected) process.send(result, () => { if (process.connected) process.disconnect(); });
} else {
  const { request, tail } = await readRequest(process.stdin);
  const result = await supervise(import.meta.filename, request, tail, process.stdin);
  process.stdin.destroy();
  console.log(JSON.stringify(result));
}
