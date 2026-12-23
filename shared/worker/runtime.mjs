import { spawn, spawnSync } from 'node:child_process';
import { workerProxyEnv, proxyRedactor } from './windows-proxy.mjs';
import { acquireSlot, rememberSession } from './state.mjs';
import { createTranscript, summarize } from './result.mjs';

export function killProcessTree(child) {
  if (!child || child.pid == null || child.exitCode != null || child.signalCode != null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      stdio: 'ignore'
    });
  } else {
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 2000).unref();
  }
}

export async function runWorker(adapter, options = {}, env = process.env, { spawnFn = spawn, bindTurn } = {}) {
  const invocation = adapter.build(options, env);
  const { command, args, cwd, mode, effort, readOnly, persist, settings, stdinPrompt } = invocation;
  if (options.dryRun) {
    return { ok: true, dryRun: true, mode, effort, readOnly, cwd, command, args,
      ...(persist !== undefined ? { persisted: persist } : {}),
      ...(settings ? { settings } : {}), stdinPrompt };
  }

  const { owner, release } = acquireSlot(adapter.provider);
  let turn;
  try {
    turn = bindTurn?.(owner);
    // An explicit downgrade must survive a failed or interrupted continuation.
    if (invocation.sessionId && readOnly) rememberSession(adapter.provider, invocation, invocation.sessionId);
    turn?.check();
    const result = await execute(adapter, invocation, workerProxyEnv(env), spawnFn, options.progress);
    turn?.check();
    if (result.ok) rememberSession(adapter.provider, invocation, result.sessionId);
    return result;
  } finally {
    turn?.close();
    release();
  }
}

function execute(adapter, invocation, env, spawnFn, progress) {
  const started = Date.now();
  const redact = proxyRedactor(env);
  const child = spawnFn(invocation.command, invocation.args, {
    cwd: invocation.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  return new Promise(resolve => {
    const transcript = createTranscript(adapter.consume, redact);
    let stderr = '';
    let aborted = false;
    let error;
    let lastActivity = started;
    const timer = progress && setInterval(() => {
      const now = Date.now();
      process.stderr.write(JSON.stringify({
        provider: adapter.provider, mode: invocation.mode, events: transcript.events,
        toolCalls: transcript.toolCalls, toolFailures: transcript.toolFailures,
        elapsedMs: now - started, idleMs: now - lastActivity
      }) + '\n');
    }, 60000);

    // Some clients echo the same error on both channels. Count each channel separately.
    const hits = [0, 0];
    const tails = ['', ''];
    function checkLine(line, channel, closing = false) {
      // A provider with a finalizer matches structured evidence before masking.
      if (channel === 1 || !adapter.finalize) line = redact(line);
      if (channel === 1 && stderr.length < 4000) stderr = (stderr + line + '\n').slice(0, 4000);
      const message = channel === 0 ? transcript.push(line) : line;
      if (aborted || !adapter.isModelAtCapacityText(message)) return;
      if (++hits[channel] >= invocation.capacityThreshold) {
        aborted = true;
        if (!closing) killProcessTree(child);
      }
    }
    for (const [channel, stream] of [child.stdout, child.stderr].entries()) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        lastActivity = Date.now();
        const lines = (tails[channel] + chunk).split(/\r?\n/);
        tails[channel] = lines.pop();
        for (const line of lines) checkLine(line, channel);
      });
    }

    child.on('error', cause => { error = cause; });
    child.stdin.on('error', cause => { error ??= cause; });
    child.once('close', exitCode => {
      clearInterval(timer);
      for (const [index, tail] of tails.entries()) checkLine(tail, index, true);
      const parsed = transcript.finish();
      if (invocation.workflowMode) {
        parsed.events = transcript.events;
        parsed.idleMs = Date.now() - lastActivity;
      }
      const result = summarize(invocation, parsed, {
        exitCode, durationMs: Date.now() - started, stderr, error: error && { message: redact(error.message) },
        hits: Math.max(...hits), aborted
      });
      resolve(adapter.finalize ? adapter.finalize(result, invocation, redact) : result);
    });
    child.stdin.end(invocation.stdinPayload ?? invocation.stdinPrompt ?? '', 'utf8');
  });
}
