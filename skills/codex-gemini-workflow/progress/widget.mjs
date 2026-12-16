import { App, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-with-deps';

const app = new App({ name: 'gemini-progress', version: '1.0.0' }, {}, { autoResize: true });
const find = selector => document.querySelector(selector);
const card = find('#card');
const clock = ms => [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
  .map(n => String(n).padStart(2, '0')).join(':');
let taskId, inputId, view, timer, request;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const states = { active: '进行中', done: '已完成', pending: '待处理', waiting: '等待中', blocked: '暂停', stopped: '已停止' };
function visibleSteps(steps) {
  const list = [];
  for (const step of steps) {
    const previous = list.at(-1);
    if (step.key === 'plan' && step.state === 'done' && previous?.state === 'done') {
      list[list.length - 1] = { title: '核对基线并制定方案', state: 'done' };
    } else if (step.key === 'acceptance' && step.state === 'pending' && previous?.state === 'pending') {
      list[list.length - 1] = { title: '核对验收条件并签收', state: 'pending' };
    } else if (step.state === 'active' && step.plan?.length) {
      list.push(...step.plan);
    } else list.push(step);
  }
  return list;
}

function showStep(step) {
  const item = element('li', '', step.state);
  const marker = element('i');
  marker.setAttribute('aria-hidden', 'true');
  const active = step.state === 'active';
  if (active) item.setAttribute('aria-current', 'step');
  const title = !active ? step.title : step.key === 'review' ? 'Codex 正在独立审查' : '正在' + step.title;
  const suffix = ['blocked', 'waiting', 'stopped'].includes(step.state) ? states[step.state] :
    step.detail || (active && step.active);
  item.setAttribute('aria-label', [step.title, states[step.state], step.active, step.detail].filter(Boolean).join('，'));
  item.append(marker, title);
  if (suffix) item.append(element('small', suffix));
  return item;
}

function showActivity(row) {
  const item = element('li', '', row.failed ? 'failed' : '');
  item.append(element('time', clock(row.at)), element('span', row.text));
  return item;
}

function paint(updateList = true) {
  const { status, phase, recent, checks, updated, started, elapsed, round, activity, files, steps = [] } = view;
  const now = Date.now();
  const running = status === 'running';
  const quiet = running && now - updated > 125000;
  card.classList.toggle('done', ['completed', 'accepted'].includes(status));
  card.classList.toggle('warning', quiet || ['blocked', 'failed', 'model_at_capacity', 'needs_review'].includes(status));
  find('#name').textContent = view.name;
  const list = visibleSteps(steps);
  const current = list.find(step => step.state === 'active');
  find('.state').textContent = quiet ? '进度未更新' : running && current ?
    (card.open ? '进行中' : current.title) : phase;
  find('.elapsed time').textContent = clock(running && !quiet ? Math.max(elapsed, now - started) : elapsed);
  find('#round').textContent = round ? '第 ' + round + ' 轮' : '';
  const seconds = Math.max(0, Math.floor((now - activity) / 1000));
  find('#fresh').textContent = running ? (seconds < 3 ? '刚刚更新' :
    seconds < 60 ? seconds + ' 秒前更新' : Math.floor(seconds / 60) + ' 分钟前更新') : '';
  find('#message').textContent = quiet ? '超过两分钟未收到工作流事件，请查看原任务状态。' : '';
  find('#notice').textContent = view.notice || '';
  if (!updateList) return;

  find('#steps').replaceChildren(...list.map(showStep));
  const metrics = find('#metrics');
  metrics.replaceChildren();
  if (files != null) metrics.append(element('span', '变更 ' + files + ' 个文件'));
  if (checks) metrics.append(element('span', checks.total ?
    '报告 ' + checks.total + ' 项检查，' + (checks.failed ? checks.failed + ' 项失败' : '全部通过') :
    '未报告检查结果', checks.failed ? 'failed' : ''));

  const rows = recent.filter((row, i) => (i === 0 || row.label !== '开始') && !(view.notice && row.label === '结果') &&
    recent.findIndex(other => other.text === row.text) === i).slice(0, 4);
  find('#recent').replaceChildren(...rows.map(showActivity));
  if (!rows.length) find('#recent').append(element('li', running ? '等待首条活动…' : '暂无活动记录'));
}

async function refresh() {
  clearTimeout(timer);
  if (request || !taskId || !card.open || document.hidden) return;
  const current = request = taskId;
  try {
    const { structuredContent: next } = await app.callServerTool(
      { name: 'get_progress', arguments: { id: current } }, { timeout: 6000 });
    if (taskId !== current) return;
    if (next?.id !== current) throw Error('Missing progress');
    const changed = !view || next.updated !== view.updated || next.status !== view.status;
    view = next;
    paint(changed);
    find('#note').textContent = '';
    card.hidden = false;
    const interval = view.status === 'running' ? 2000 : view.status === 'ready_for_acceptance' ? 5000 : 0;
    if (interval && card.open && !document.hidden) timer = setTimeout(refresh, interval);
  } catch {
    if (taskId !== current) return;
    find('#note').textContent = '';
    card.hidden = false;
    card.classList.add('warning');
    find('.state').textContent = '读取暂停';
    find('#message').textContent = view ? '进度暂不可用或已过期。已保留上次结果，可点击刷新。' :
      '暂时无法读取进度，请点击刷新。';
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
app.addEventListener('toolinput', input => { inputId = input.arguments?.id; });
app.addEventListener('toolresult', result => {
  // Some hosts omit result metadata. The original tool input contains the same opaque id.
  const id = result._meta?.progressId ?? inputId ?? result.structuredContent?.id;
  if (result.isError || !/^[a-f0-9]{64}$/.test(id) || (inputId && id !== inputId)) {
    find('#note').textContent = '进度不可用，请查看工作流结果。';
    return;
  }
  if (taskId === id) return;
  clearTimeout(timer);
  taskId = id;
  view = undefined;
  request = undefined;
  card.hidden = true;
  find('#note').textContent = '正在读取进度…';
  refresh();
});
app.onteardown = async () => {
  clearTimeout(timer);
  taskId = inputId = view = undefined;
  document.removeEventListener('visibilitychange', refresh);
  return {};
};
// Codex can serialize missing optional fields as null. Normalize the desktop
// notification before the Apps SDK validates it, without relaxing its origin checks.
const transport = new PostMessageTransport(window.parent, window.parent);
transport.onmessage = message => {
  if (message.method !== 'ui/notifications/tool-result') return;
  for (const key of ['structuredContent', '_meta']) {
    if (message.params?.[key] === null) delete message.params[key];
  }
};
app.connect(transport).then(() => theme(app.getHostContext())).catch(() => {
  find('#note').textContent = '无法连接到进度服务。';
});
