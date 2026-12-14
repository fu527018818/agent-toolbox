import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { cache, checked, digest, home, isHash, isMain, mkdir, readJson, readOnlyArgs,
  runtime, uuid, withProjectLock, writeJson } from './runtime.mjs';

const historyPath = key => checked(cache, 'conversations', uuid(key) + '.json');
export const historyRead = key => readJson(historyPath(key));

function save(record) {
  record.updatedAt = new Date().toISOString();
  writeJson(historyPath(record.key), record);
}

function records() {
  const dir = checked(cache, 'conversations');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.json'))
    .map(name => historyRead(name.slice(0, -5))).filter(Boolean)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function transcript(sessionId) {
  const file = uuid(sessionId) + '.jsonl';
  const projects = join(home, '.claude/projects');
  if (!fs.existsSync(projects)) return;
  for (const item of fs.readdirSync(projects, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const target = checked(projects, item.name, file);
    if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return target;
  }
}

export function register({ conversation, projectId }, workingDirectory, status = 'ready') {
  const key = uuid(conversation.key), sessionId = uuid(conversation.sessionId);
  const old = historyRead(key);
  if (old && old.sessionId !== sessionId) throw new Error('Conversation binding cannot change.');
  const { title } = conversation;
  if (typeof title !== 'string' || !title || [...title].length > 120 || /[\x00-\x1f]/.test(title)) {
    throw new Error('Invalid conversation title.');
  }
  const record = { ...old, key, sessionId, title, status, projectId, workingDirectory };
  save(record);
  return record;
}

function desktopEnvironment() {
  const env = { ...process.env };
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const root = join('/proc', pid);
      if (fs.statSync(root).uid !== process.getuid() ||
          fs.readFileSync(join(root, 'comm'), 'utf8').trim() !== 'xfce4-session') continue;
      for (const item of fs.readFileSync(join(root, 'environ'), 'utf8').split('\0')) {
        const key = item.split('=', 1)[0];
        if (['DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XAUTHORITY'].includes(key)) {
          env[key] = item.slice(key.length + 1);
        }
      }
      break;
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  if (!env.DISPLAY) throw new Error('No desktop session is available.');
  return env;
}

export async function historyAction(request) {
  const { action, key } = request;
  if (action === 'history_list') return { status: 'ok', conversations: records() };
  if (action === 'history_register') {
    const file = transcript(request.conversation.sessionId);
    if (!file) return { status: 'session_missing' };
    let cwd = home;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line) cwd = JSON.parse(line).cwd || cwd;
    }
    register({ ...request, projectId: cwd.split(sep).find(isHash) || digest(cwd) }, cwd);
    return { status: 'registered' };
  }
  if (!['history_open', 'history_release'].includes(action)) throw new Error('Unknown conversation action.');
  const current = historyRead(key);
  if (!current) return action === 'history_release'
    ? { status: 'released', sessionExists: !!transcript(request.sessionId) }
    : { status: 'conversation_missing' };
  return withProjectLock(current.projectId, async () => {
    const record = historyRead(key);
    if (action === 'history_release') {
      record.paused = false;
      save(record);
      return { status: 'released', sessionExists: !!transcript(record.sessionId) };
    }
    if (!transcript(record.sessionId)) return { status: 'session_missing' };
    const env = desktopEnvironment();
    record.paused = true;
    save(record);
    try {
      const child = spawn('xfce4-terminal', ['--disable-server', '--title', record.title, '--execute',
        process.execPath, join(import.meta.dirname, 'history.mjs'), '--key', uuid(record.key)],
      { env, detached: true, stdio: 'ignore' });
      await once(child, 'spawn');
      child.unref();
      return { status: 'opening', pid: child.pid, sessionId: record.sessionId };
    } catch (error) {
      record.paused = false;
      save(record);
      throw error;
    }
  });
}

async function openSession(key) {
  const current = historyRead(key);
  if (!current || !transcript(current.sessionId)) {
    console.log('保存された会話が見つかりません。');
    return 1;
  }
  const result = await withProjectLock(current.projectId, async () => {
    const record = historyRead(key);
    record.paused = true;
    save(record);
    let cwd = record.workingDirectory;
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      cwd = checked(cache, 'history', uuid(key));
      mkdir(cwd);
      console.log('作業用ファイルは整理済みです。履歴を開きます。次の分析前に資料の再同期が必要です。');
    }
    console.log('自動処理は一時停止中です。終了後、元のチャットで続行を依頼してください。');
    const config = readJson(join(import.meta.dirname, 'history-config.json'));
    const { binary, env } = runtime(config.proxy);
    if (!binary) {
      console.log('Claude Code が見つかりません。');
      return 1;
    }
    const child = spawn(binary, ['--resume', uuid(record.sessionId), ...readOnlyArgs], { cwd, env, stdio: 'inherit' });
    const [code] = await once(child, 'close');
    return code ?? 1;
  });
  if (result.status !== 'project_busy') return result;
  console.log('このプロジェクトは実行中です。完了後に開いてください。');
  return 2;
}

async function main() {
  const { values } = parseArgs({ options: { key: { type: 'string' }, 'list-json': { type: 'boolean' } } });
  if (values['list-json']) {
    console.log(JSON.stringify(records()));
    return 0;
  }
  if (values.key) return openSession(values.key);
  const items = records();
  console.log('\n会話履歴\n');
  const input = createInterface({ input: process.stdin, output: process.stdout });
  let choice;
  try {
    if (!items.length) {
      console.log('まだ保存された会話はありません。');
      await input.question('\nEnter で閉じる');
      return 0;
    }
    items.forEach((item, i) => console.log((i + 1) + '. ' + item.title + '  ' + item.updatedAt.slice(0, 16)));
    choice = (await input.question('\n開く番号（空欄で終了）: ')).trim();
  } finally { input.close(); }
  if (!choice) return 0;
  if (!/^\d+$/.test(choice) || !items[Number(choice) - 1]) {
    console.log('一覧の番号を入力してください。');
    return 1;
  }
  return openSession(items[Number(choice) - 1].key);
}

if (isMain(import.meta.url)) {
  process.umask(0o077);
  process.exitCode = await main();
}
