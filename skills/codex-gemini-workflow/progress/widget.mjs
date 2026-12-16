import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';

const app = new App({ name: 'gemini-progress', version: '1.0.0' }, {}, { autoResize: true });
const find = selector => document.querySelector(selector);
const card = find('details');
const clock = ms => [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
  .map(n => String(n).padStart(2, '0')).join(':');
let view, timer, request;

function paint(updateList = true) {
  const { status, phase, recent, checks, updated, started, elapsed, round, activity } = view;
  const now = Date.now();
  const running = status === 'running';
  const quiet = running && now - updated > 125000;
  card.classList.toggle('done', ['completed', 'accepted'].includes(status));
  card.classList.toggle('warning', quiet || ['blocked', 'failed', 'model_at_capacity', 'needs_review'].includes(status));
  find('.name').textContent = view.name;
  find('.state').textContent = !card.open && (running || status === 'ready_for_acceptance') ? '展开查看' :
    quiet ? '进度未更新' : phase;
  find('summary time').textContent = clock(running && !quiet ? Math.max(elapsed, now - started) : elapsed);
  find('#round').textContent = round ? '第 ' + round + ' 轮' : view.name;
  const seconds = Math.max(0, Math.floor((now - activity) / 1000));
  find('#fresh').textContent = running ? (seconds < 3 ? '刚刚更新' :
    seconds < 60 ? seconds + ' 秒前' : Math.floor(seconds / 60) + ' 分钟前') : phase;
  find('#calls').textContent = view.calls;
  find('#failures').textContent = view.failures;
  find('#failures').classList.toggle('error', view.failures > 0);
  find('#files').textContent = view.files ?? (running ? '待核对' : '未核实');
  find('#checks').textContent = checks ? '报告检查 ' + checks.total + ' 项，失败 ' + checks.failed + ' 项' : '';
  find('#message').textContent = quiet ? '超过两分钟未收到工作流事件，请查看原任务状态。' : '';
  if (!updateList) return;
  const list = find('ol');
  const position = list.scrollTop;
  list.replaceChildren(...recent.map(row => {
    const item = document.createElement('li');
    item.classList.toggle('failed', row.failed);
    item.innerHTML = '<time></time><i></i><b></b><span></span>';
    item.children[0].textContent = clock(row.at);
    item.children[2].textContent = row.label;
    item.children[3].textContent = row.text;
    const detail = [!row.text.startsWith(row.owner) && row.owner,
      row.round && row.round !== round && '第 ' + row.round + ' 轮'].filter(Boolean).join(' · ');
    if (detail) {
      const owner = document.createElement('small');
      owner.textContent = detail;
      item.children[3].append(owner);
    }
    return item;
  }));
  list.scrollTop = position;
}

async function refresh() {
  clearTimeout(timer);
  if (request || !view || !card.open || document.hidden) return;
  const current = view;
  request = current;
  try {
    const { structuredContent: next } = await app.callServerTool(
      { name: 'get_progress', arguments: { id: current.id } }, { timeout: 6000 });
    if (view !== current) return;
    if (next?.id !== current.id) throw Error('Missing progress');
    view = next;
    paint(next.updated !== current.updated || next.status !== current.status);
    const interval = view.status === 'running' ? 2000 : view.status === 'ready_for_acceptance' ? 5000 : 0;
    if (interval && card.open && !document.hidden) timer = setTimeout(refresh, interval);
  } catch {
    if (view !== current) return;
    card.classList.add('warning');
    find('.state').textContent = '读取暂停';
    find('#message').textContent = '进度暂不可用或已过期。已保留上次结果，可点击刷新。';
  } finally {
    if (request === current) request = undefined;
  }
}

function theme(context) {
  if (context?.theme) document.documentElement.dataset.theme = context.theme;
}
card.ontoggle = () => {
  if (view) paint(false);
  refresh();
};
find('button').onclick = refresh;
document.addEventListener('visibilitychange', refresh);
app.addEventListener('hostcontextchanged', theme);
app.addEventListener('toolresult', result => {
  clearTimeout(timer);
  request = undefined;
  view = result.structuredContent;
  card.hidden = !view?.id;
  find('#note').textContent = card.hidden ? '进度不可用，请查看工作流结果。' : '';
  if (!card.hidden) { paint(); refresh(); }
});
app.onteardown = async () => {
  clearTimeout(timer);
  view = undefined;
  document.removeEventListener('visibilitychange', refresh);
  return {};
};
app.connect().then(() => theme(app.getHostContext())).catch(() => {
  find('#note').textContent = '无法连接到进度服务。';
});
