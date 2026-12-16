import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';

// The terminal owns the child and its IPC channel. This separate local pipe
// carries the desktop request, explicit cancellation and the private result.
function pipeName(thread, id) {
  if (!/^[\da-f-]{36}$/i.test(thread) || !/^[\da-f-]{36}$/i.test(id)) throw new Error('Invalid desktop connection.');
  return '\\\\.\\pipe\\codex-gemini-' + thread + '-' + id;
}

function lines(socket, receive) {
  const input = createInterface({ input: socket });
  input.on('error', () => socket.destroy());
  input.on('line', line => {
    try { receive(JSON.parse(line)); }
    catch { socket.destroy(); }
  });
}

// Resolves on handoff. No MCP call remains open while the workflow runs.
export async function connect(requestMeta, id, task, options) {
  if (globalThis.process?.env?.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
  const { thread_id: thread, turn_id: turn } = requestMeta?.['x-codex-turn-metadata'] ?? {};
  if (!thread || !turn) throw new Error('Current desktop turn metadata required.');
  const request = JSON.stringify({ thread, turn, task, options });
  const socket = createConnection(pipeName(thread, id));
  const ready = Promise.withResolvers(), done = Promise.withResolvers();
  done.promise.catch(() => {});
  let accepted = false;
  function failed(error) {
    ready.reject(error);
    done.reject(error);
  }
  socket.on('error', failed);
  socket.once('close', () => failed(new Error('Desktop pipe closed. Check the original terminal session.')));
  lines(socket, message => {
    if (!accepted) {
      if (!message.connected) return socket.destroy();
      accepted = true;
      ready.resolve(message.task ?? task);
    } else {
      done.resolve(message);
      socket.end('"received"\n');
    }
  });
  socket.write(request + '\n');
  return {
    task: await ready.promise, finished: done.promise,
    cancel() { if (socket.writable) socket.write('"cancel"\n'); },
    disconnect() { socket.destroy(); }
  };
}

export async function serveTerminal(launch, summary) {
  if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
  const thread = process.env.CODEX_THREAD_ID, id = randomUUID();
  const output = value => console.log(JSON.stringify(value));
  let run, task, client, connected = false, received = false;
  const started = Promise.withResolvers();
  const server = createServer(socket => {
    // Track the live pipe before the request arrives so an abandoned handshake
    // cannot outlive the launcher or keep a finished task open.
    client = socket;
    connected = false;
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { if (client === socket) client = undefined; });
    lines(socket, request => {
      if (client !== socket) return;
      if (connected) {
        if (request === 'cancel') run.cancel();
        if (request === 'received' && socket.writableEnded) received = true;
        return;
      }
      if (request.thread !== thread) return socket.destroy();
      if (run) {
        // An attachment can recover the original request but never dispatch it again.
        if (request.task !== undefined) return socket.destroy();
        socket.write(JSON.stringify({ connected: true, task }) + '\n');
      } else {
        if (!request.task || !request.turn) return socket.destroy();
        task = request.task;
        try {
          run = launch({ 'x-codex-turn-metadata': { thread_id: thread, turn_id: request.turn } }, task, request.options);
        } catch (error) {
          started.reject(error);
          return socket.destroy();
        }
        started.resolve();
        socket.write('{"connected":true}\n');
      }
      connected = true;
    });
  });
  server.maxConnections = 1;
  server.listen(pipeName(thread, id));
  await once(server, 'listening');
  output({ id });
  // Only an empty launcher expires. A submitted task has no deadline.
  const idle = setTimeout(() => started.reject(new Error('No desktop request received.')), 600_000);
  const cancel = () => run ? run.cancel() : started.reject(new Error('Desktop launch cancelled.'));
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    await started.promise;
    clearTimeout(idle);
    const first = await run.waitForEvent();
    if (first.type === 'workflow_started') output(first);
    const completed = await run.finished;
    const view = summary(completed.result);
    server.close();
    if (client?.writable && connected) {
      // An open pipe alone does not prove that the desktop received a ticket.
      const closed = new Promise(resolve => client.once('close', resolve));
      client.setTimeout(10000, client.destroy.bind(client));
      client.end(JSON.stringify(completed) + '\n');
      await closed;
    }
    if (!received) {
      delete view.canContinue;
      view.localResultLost = true;
    }
    output(view);
    process.exitCode = completed.code;
  } finally {
    clearTimeout(idle);
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (server.listening) server.close();
    client?.destroy();
  }
}
