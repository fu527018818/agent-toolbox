import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setImmediate as nextTurn } from 'node:timers/promises';

// Run the actual bundled Apps SDK with a local message channel and a tiny DOM.
// Only UI transport messages may leave the card, even across prolonged refreshes.
export async function exerciseWidget(html, initial, snapshot) {
  const nodes = new Map(), timers = new Map(), outbound = [], win = new EventTarget();
  const element = () => ({ open: true, classList: { toggle() {}, add() {} },
    setAttribute() {}, replaceChildren() {}, append() {}, style: {}, getBoundingClientRect: () => ({ width: 400, height: 300 }) });
  const find = key => {
    if (!nodes.has(key)) nodes.set(key, element());
    return nodes.get(key);
  };
  const doc = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {}, style: {} },
    body: element(), querySelector: find, createElement: element });
  const send = message => win.dispatchEvent(Object.assign(new Event('message'), {
    source: win.parent, data: { jsonrpc: '2.0', ...message }
  }));
  let current = { ...snapshot, status: 'running' };
  win.parent = { postMessage(message) {
    const { method, params, id } = message;
    outbound.push(method === 'tools/call' ? params.name : method);
    if (method === 'ui/initialize') queueMicrotask(() => send({ id, result: {
      protocolVersion: params.protocolVersion, hostInfo: { name: 'test', version: '1' },
      hostCapabilities: { serverTools: {} }, hostContext: {}
    } }));
    if (method === 'tools/call') {
      assert.equal(params.arguments.id, current.id);
      queueMicrotask(() => send({ id, result: { content: [], structuredContent: current } }));
    }
  } };
  const context = { window: win, document: doc, URL, TextEncoder, TextDecoder, AbortController, AbortSignal,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    queueMicrotask, requestAnimationFrame() {}, ResizeObserver: class { observe() {} disconnect() {} } };
  vm.runInNewContext(html.split('<script>')[1].split('</script>')[0], context);
  await nextTurn();
  const show = params => send({ method: 'ui/notifications/tool-result', params });
  // Replay the desktop's null placeholder rather than an idealized MCP response.
  show({ ...initial, structuredContent: null });
  await nextTurn();
  const reads = () => outbound.filter(name => name === 'get_progress').length;
  assert.equal(reads(), 1);
  assert.equal(find('#name').textContent, snapshot.name);
  for (let i = 0; i < 120; i++) {
    const timer = [...timers].find(([, ms]) => ms === 2000)?.[0];
    assert.ok(timer);
    timers.delete(timer);
    timer();
    await nextTurn();
  }
  assert.equal(reads(), 121);
  const card = find('#card');
  card.open = false;
  card.ontoggle();
  assert.equal(timers.size, 0);
  doc.hidden = true;
  card.open = true;
  card.ontoggle();
  assert.equal(reads(), 121);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  await nextTurn();
  assert.equal(reads(), 122);
  current = { ...snapshot, status: 'ready_for_acceptance' };
  await find('button').onclick();
  assert.ok([...timers.values()].includes(5000));
  current = { ...snapshot, status: 'accepted', phase: '已签收' };
  await find('button').onclick();
  assert.equal(find('.state').textContent, '已签收');
  assert.equal(timers.size, 0);
  show(initial);
  await nextTurn();
  assert.equal(reads(), 124);
  // If metadata is omitted, the same id is available in the original tool arguments.
  const other = '2'.repeat(64);
  send({ method: 'ui/notifications/tool-input', params: { arguments: { id: other } } });
  current = { ...current, id: other, name: '新任务' };
  show({ content: initial.content, structuredContent: null });
  await nextTurn();
  assert.equal(find('#name').textContent, '新任务');
  assert.equal(reads(), 125);
  assert.ok(outbound.every(name => ['ui/initialize', 'ui/notifications/initialized',
    'ui/notifications/size-changed', 'get_progress'].includes(name)));
}
