import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export { snapshot } from './workspace.mjs';

const cli = fileURLToPath(new URL('./workflow.mjs', import.meta.url));

// Only the desktop caller has live request metadata. Never cache it in a task.
export function launch(requestMeta, task) {
  const { thread_id, turn_id } = requestMeta?.['x-codex-turn-metadata'] ?? {};
  if (!thread_id || !turn_id) throw new Error('Current desktop turn metadata required.');
  const child = spawn('node', [cli, '--codex-turn', thread_id, turn_id], {
    cwd: task.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc']
  });
  let stdout = '', progress = '', error;
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { progress = (progress + chunk).slice(-16000); });
  const finished = new Promise((resolve, reject) => {
    child.on('error', cause => { error = cause; });
    child.stdin.on('error', cause => { error ??= cause; });
    child.once('close', code => {
      if (error) return reject(error);
      try { resolve({ code, result: JSON.parse(stdout) }); }
      catch { reject(new Error('Workflow stopped without a result (exit ' + code + '). Inspect partial edits.')); }
    });
  });
  child.stdin.end(JSON.stringify(task), 'utf8');
  return {
    finished,
    progress() { const text = progress; progress = ''; return text; },
    cancel() { if (child.connected) child.send('cancel'); }
  };
}
