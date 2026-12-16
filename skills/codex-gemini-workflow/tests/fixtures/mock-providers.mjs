import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const provider = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url));
if (process.env.WORKFLOW_PID_FILE && process.argv[1] === fileURLToPath(new URL('../../scripts/workflow.mjs', import.meta.url))) {
  fs.writeFileSync(process.env.WORKFLOW_PID_FILE, String(process.pid));
}
const spawn = cp.spawn;
cp.spawn = (bin, args, opts) => bin === 'fixture-agy' ?
  spawn(process.execPath, [provider, ...args], { ...opts, env: { ...opts.env, NODE_OPTIONS: '' } }) : spawn(bin, args, opts);
syncBuiltinESMExports();
