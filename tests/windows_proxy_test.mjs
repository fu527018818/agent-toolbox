import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { workerProxyEnv, proxyRedactor } from '../shared/worker/windows-proxy.mjs';

const system = { AGENT_TOOLBOX_PROXY_MODE: 'system' };
function registry(server, bypass = '', enabled = '0x1') {
  const stdout = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    ' + enabled,
    '    ProxyServer    REG_SZ    ' + server,
    '    ProxyOverride    REG_SZ    ' + bypass,
    'End of search'
  ].join('\r\n');
  return { status: 0, stdout };
}
function apply(env, output) {
  return workerProxyEnv(Object.freeze(env), { platform: 'win32', probe: () => output });
}

test('auto preserves any explicit proxy and inherit skips discovery on every launch', () => {
  let calls = 0;
  const options = { platform: 'win32', probe() { calls++; return registry('unexpected:81'); } };
  for (const env of [
    { http_proxy: 'custom' }, { HtTpS_pRoXy: 'custom' }, { ALL_PROXY: 'custom' },
    { agent_toolbox_proxy_mode: ' INHERIT ', NO_PROXY: 'local' }
  ]) assert.equal(workerProxyEnv(env, options), env);
  assert.equal(workerProxyEnv(system, { ...options, platform: 'linux' }), system);
  assert.throws(() => workerProxyEnv({ AGENT_TOOLBOX_PROXY_MODE: 'wrong' }, options), /auto, system or inherit/);
  assert.equal(calls, 0);
});

test('auto reads one bounded registry snapshot and merges representable bypass rules', () => {
  const env = Object.freeze({ No_Proxy: 'LOCALHOST,internal', no_proxy: 'internal,example.org',
    Http_Proxy: '  ', KEEP: 'untouched' });
  const queries = [];
  const result = workerProxyEnv(env, { platform: 'win32', probe(...args) {
    queries.push(args);
    return registry('127.0.0.1:7777',
      'Internal; *.example.com;db:8443;10.2.3.4;[::1]:99;<local>;bad*;10.*;http://invalid/path');
  } });
  assert.equal(queries.length, 1);
  const [bin, args, options] = queries[0];
  assert.ok(path.win32.isAbsolute(bin));
  assert.equal(path.win32.basename(bin), 'reg.exe');
  assert.equal(args[0], 'query');
  assert.match(args[1], /^HKCU\\.*Internet Settings$/);
  assert.ok(options.windowsHide && options.timeout > 0 && !options.shell);
  assert.deepEqual(result, {
    KEEP: 'untouched', HTTP_PROXY: 'http://127.0.0.1:7777', HTTPS_PROXY: 'http://127.0.0.1:7777',
    NO_PROXY: 'LOCALHOST,internal,example.org,.example.com,db:8443,10.2.3.4,[::1]:99,127.0.0.1,::1'
  });
});

test('system follows port changes and removes stale proxy keys only when explicitly disabled', () => {
  const env = Object.freeze({ ...system, HTTP_PROXY: 'old', http_proxy: 'old', Https_Proxy: 'old',
    ALL_proxy: 'old', NO_PROXY: 'internal' });
  let port = 4000;
  const options = { platform: 'win32', probe: () => registry('localhost:' + port++) };
  for (const expected of [4000, 4001]) {
    const url = 'http://localhost:' + expected;
    assert.deepEqual(workerProxyEnv(env, options), { ...system, HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: 'internal' });
  }
  assert.deepEqual(apply(env, registry('stale:88', 'unused', '0x0')), { ...system, NO_PROXY: 'internal' });
  const empty = { NO_PROXY: 'internal' };
  assert.equal(apply(empty, registry('unused:88', '', '0')), empty);
});

test('proxy mappings preserve protocol boundaries, credentials, IPv6 and SOCKS fallback', () => {
  const http = 'http://user:pass=word@proxy.local:8080';
  const https = 'https://[::1]:444';
  const socks = 'socks5h://localhost:1080';
  const resolve = server => apply({}, registry(server));
  assert.deepEqual(resolve(http), { HTTP_PROXY: http, HTTPS_PROXY: http });
  assert.deepEqual(resolve('http=' + http), { HTTP_PROXY: http });
  assert.deepEqual(resolve('https=' + https), { HTTPS_PROXY: https });
  assert.deepEqual(resolve('HTTP = ' + http + '; https=' + https + ';ftp=ignored:80;'),
    { HTTP_PROXY: http, HTTPS_PROXY: https });
  assert.deepEqual(resolve('socks=localhost:1080'), { HTTP_PROXY: socks, HTTPS_PROXY: socks, ALL_PROXY: socks });
  assert.deepEqual(resolve('http=proxy.local:80;socks=' + socks),
    { HTTP_PROXY: 'http://proxy.local:80', HTTPS_PROXY: socks, ALL_PROXY: socks });
});

test('registry errors, timeouts and malformed settings preserve inherited values', () => {
  const env = { ...system, HTTPS_PROXY: 'http://working:443' };
  for (const result of [
    { status: 1 }, { status: null, error: new Error('timeout') }, { status: 0, stdout: 'unrecognized' },
    registry('unused:88', '', '0x2'), registry(''), registry('ftp=unsupported:1'),
    registry('https://'), registry('http=broken name'), registry('localhost:99999'), registry('http://host/path'),
    registry('http=valid:80;https=broken:port'), registry('file:///tmp/test')
  ]) assert.equal(apply(env, result), env);
  assert.equal(workerProxyEnv(env, { platform: 'win32', probe() { throw new Error('unavailable'); } }), env);
});

test('redaction hides the configured URL and its authority without suppressing unrelated diagnostics', () => {
  const redact = proxyRedactor({ hTTp_proxy: 'https://user:p%40ss@proxy.invalid:8443/', ALL_PROXY: 'local:123' });
  assert.equal(redact('https://user:p%40ss@proxy.invalid:8443 and user:p%40ss@proxy.invalid:8443 or local:123 failed'),
    '[proxy] and [proxy] or [proxy] failed');
  assert.equal(redact('http://public.example.com/status'), 'http://public.example.com/status');
  const local = proxyRedactor({ HTTP_PROXY: 'http://localhost:80', HTTPS_PROXY: 'https://proxy.invalid' });
  const command = 'node test --url=http://localhost:8080 --host=https://proxy.invalid.example.org';
  assert.equal(local(command), command);
  assert.equal(local('http://localhost:80 or https://proxy.invalid.'), '[proxy] or [proxy].');
});

test('credential-bearing proxy URLs stay masked after a port change or opt-out', () => {
  for (const env of [{}, { HTTPS_PROXY: 'http://proxy.invalid:8123' }]) {
    const redact = proxyRedactor(env);
    const command = 'npm test --proxy=http://user:old%40pw@proxy.invalid:8124 --url=https://public.invalid/status';
    assert.equal(redact(command), 'npm test --proxy=[proxy] --url=https://public.invalid/status');
    assert.equal(redact('socks5h://user:pw@[::1]:9000'), '[proxy]');
  }
});
