import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

export async function main(run) {
  if (process.argv[2] === '--protocol') {
    process.stdout.write(fs.readFileSync(new URL('./protocol.md', import.meta.url), 'utf8'));
    return;
  }
  try {
    const raw = await readStdin();
    if (!raw) throw new Error('Expected a JSON request object on stdin. See references/usage.md.');
    const request = JSON.parse(raw);
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new Error('Expected a JSON request object.');
    }
    const result = await run(request);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, outcome: 'failed', error: error.message }) + '\n');
    process.exitCode = 1;
  }
}

export function isMainEntry(url) {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(url));
    return process.platform === 'win32'
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return url === pathToFileURL(process.argv[1]).href;
  }
}
