import { spawnSync } from 'node:child_process';
import { win32 as path } from 'node:path';

const settingsKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const proxyKey = /^(?:http|https|all)_proxy$/i;

function readSettings(env, probe) {
  const reg = path.join(env.SystemRoot || process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  // One read per launch. Limit the query to value names containing "Proxy".
  let result;
  try {
    result = probe(reg, ['query', settingsKey, '/f', 'Proxy', '/v'],
      { env, windowsHide: true, encoding: 'utf8', timeout: 1500 });
  } catch { return; }
  if (result.status !== 0 || !result.stdout) return;
  const enabled = result.stdout.match(/^[ \t]*ProxyEnable\s+REG_DWORD[ \t]+(0x[a-f\d]+|\d+)[ \t]*$/im);
  if (!enabled) return;
  if (Number(enabled[1]) === 0) return { enabled: false };
  if (Number(enabled[1]) !== 1) return;
  const server = result.stdout.match(/^[ \t]*ProxyServer\s+REG_SZ[ \t]+(.+)$/im)?.[1];
  const bypass = result.stdout.match(/^[ \t]*ProxyOverride\s+REG_SZ[ \t]+(.+)$/im)?.[1];
  return { enabled: true, server, bypass };
}

function endpoint(raw, scheme = 'http') {
  const value = raw.includes('://') ? raw : scheme + '://' + raw;
  if (!/^(?:https?|socks4a?|socks5h?|socks):\/\/[^\s\\/?#\uFFFD]+\/?$/i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.hostname && url.port !== '0') return value;
  } catch {} // Never include the registry value in an error or a result.
}

function parseServer(raw) {
  const value = raw?.trim();
  if (!value) return;
  if (!/^\w+\s*=/.test(value)) {
    const url = endpoint(value);
    if (url && !value.includes(';')) return { HTTP_PROXY: url, HTTPS_PROXY: url };
    return;
  }
  const proxies = {};
  for (const entry of value.split(';')) {
    const match = entry.trim().match(/^(http|https|socks)\s*=\s*(.*)$/i);
    if (!match) continue;
    const protocol = match[1].toUpperCase();
    const socks = protocol === 'SOCKS';
    const url = endpoint(match[2], socks ? 'socks5h' : 'http');
    if (!url) return;
    proxies[socks ? 'ALL_PROXY' : protocol + '_PROXY'] = url;
  }
  if (proxies.ALL_PROXY) {
    proxies.HTTP_PROXY ??= proxies.ALL_PROXY;
    proxies.HTTPS_PROXY ??= proxies.ALL_PROXY;
  }
  if (Object.keys(proxies).length) return proxies;
}

function mergeBypass(inherited, bypass = '') {
  const hosts = new Map();
  function add(value) {
    if (value && !hosts.has(value.toLowerCase())) hosts.set(value.toLowerCase(), value);
  }
  for (const list of inherited) for (const item of list.split(',')) add(item.trim());
  for (const item of bypass.split(';')) {
    const host = item.trim();
    if (/^<local>$/i.test(host)) {
      // NO_PROXY has no portable equivalent for every single-label hostname.
      for (const loopback of ['localhost', '127.0.0.1', '::1']) add(loopback);
    } else if (/^(?:(?:\*\.)?[\w-]+(?:\.[\w-]+)*|\[[a-f\d:]+\])(?::\d+)?$/i.test(host)) {
      add(host.replace(/^\*\./, '.'));
    }
  }
  return [...hosts.values()].join(',');
}

export function workerProxyEnv(env, { platform = process.platform, probe = spawnSync } = {}) {
  if (platform !== 'win32') return env;
  const keys = Object.keys(env);
  const setting = keys.find(key => key.toUpperCase() === 'AGENT_TOOLBOX_PROXY_MODE');
  const mode = (setting && env[setting]?.trim().toLowerCase()) || 'auto';
  if (mode === 'inherit') return env;
  if (mode !== 'auto' && mode !== 'system') {
    throw new Error('AGENT_TOOLBOX_PROXY_MODE must be auto, system or inherit.');
  }
  const existing = keys.filter(key => proxyKey.test(key));
  if (mode === 'auto' && existing.some(key => env[key]?.trim())) return env;
  const settings = readSettings(env, probe);
  // Lookup failure and malformed settings must not clear a working proxy.
  if (!settings || (!settings.enabled && mode === 'auto')) return env;
  const proxies = settings.enabled ? parseServer(settings.server) : {};
  if (!proxies) return env;
  const child = { ...env };
  for (const key of existing) delete child[key];
  if (settings.enabled) {
    const bypassKeys = keys.filter(key => key.toUpperCase() === 'NO_PROXY');
    const merged = mergeBypass(bypassKeys.map(key => env[key] || ''), settings.bypass);
    for (const key of bypassKeys) delete child[key];
    if (merged) child.NO_PROXY = merged;
  }
  return Object.assign(child, proxies);
}

// Providers sometimes echo a failed proxy URL in JSON events or diagnostics.
// Match complete configured endpoints before truncating or forwarding a line.
export function proxyRedactor(env) {
  const values = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (!proxyKey.test(key) || !value) continue;
    const url = value.trim().replace(/\/$/, '');
    if (!url.includes('://') && !url.includes('@') && !/:\d+$/.test(url)) continue;
    values.add(url);
    const authority = url.replace(/^[\w+.-]+:\/\//, '');
    if (authority.includes('@') || /:\d+$/.test(authority)) values.add(authority);
  }
  // A resumed brief can still contain a prior proxy after the port changed.
  const credentials = /\b(?:https?|socks(?:4a?|5h?)?):\/\/[^/\s"'\\?#]+@(?:\[[a-f\d:]+\]|[\w.-]+)(?::\d+)?/gi;
  if (!values.size) return line => line.replace(credentials, '[proxy]');
  const patterns = [...values].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // A different port or a longer hostname may be part of a test command.
  const exact = new RegExp('(?<![\\w.-])(?:' + patterns.join('|') + ')(?![\\w-]|[.:]\\w)', 'g');
  return line => line.replace(credentials, '[proxy]').replace(exact, '[proxy]');
}
