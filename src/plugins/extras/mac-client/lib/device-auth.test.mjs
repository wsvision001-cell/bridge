// device-auth 的单测：自己问自己走 node:http 直连（不碰全局 fetch / 代理）、只发往本机、状态码映射、NO_AUTH 回环复核、本机地址缓存。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeDeviceAuth, makeLocalOrigin, isLocalAddress, noAuthRequestOk } from './device-auth.mjs';

const TOKEN = 'A'.repeat(32);

async function stub(handler) {
  const seen = [];
  const s = http.createServer((req, res) => { seen.push({ url: req.url, auth: req.headers.authorization }); handler(req, res); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${s.address().port}`, seen, close: () => new Promise((r) => { s.closeAllConnections?.(); s.close(r); }) };
}

const reply = (status, body) => (req, res) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

test('核验走 node:http 直连：不调全局 fetch（全局 fetch 可能被装成走代理）', async () => {
  const srv = await stub(reply(200, { device: { id: 'd-1', name: 'mac' } }));
  const orig = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('不该走全局 fetch'); };
  try {
    const auth = makeDeviceAuth({ localOrigin: async () => srv.origin });
    const r = await auth(TOKEN);
    assert.equal(r.ok, true);
    assert.equal(r.device.id, 'd-1');
    assert.equal(fetchCalls, 0);
    assert.equal(srv.seen[0].url, '/api/device/whoami');
    assert.equal(srv.seen[0].auth, 'Bearer ' + TOKEN);
  } finally { globalThis.fetch = orig; await srv.close(); }
});

test('状态码映射：401 带原因原样转、403 原样、404 = 没开设备通道、其他 = 503', async () => {
  const cases = [
    [401, { error: 'revoked', reason: 'revoked' }, 401, 'revoked'],
    [403, { error: 'disabled' }, 403, undefined],
    [404, { error: 'nope' }, 404, undefined],
    [500, { error: 'boom' }, 503, undefined],
    [200, { nothing: true }, 503, undefined],
  ];
  for (const [status, body, want, reason] of cases) {
    const srv = await stub(reply(status, body));
    try {
      const r = await makeDeviceAuth({ localOrigin: async () => srv.origin })(TOKEN);
      assert.equal(r.ok, false, String(status));
      assert.equal(r.status, want, String(status));
      if (reason) assert.equal(r.body.reason, reason);
    } finally { await srv.close(); }
  }
});

test('令牌样子不对：不发请求，直接 401 unknown', async () => {
  let asked = 0;
  const r = await makeDeviceAuth({ localOrigin: async () => { asked++; return 'http://127.0.0.1:1'; } })('短');
  assert.equal(r.status, 401);
  assert.equal(r.body.reason, 'unknown');
  assert.equal(asked, 0);
});

test('只发往本机：外部主机、https、带账号密码的地址都不发，回 503', async () => {
  const srv = await stub(reply(200, { device: { id: 'd-1' } }));
  try {
    const port = new URL(srv.origin).port;
    for (const origin of ['http://bridge.example.com', 'https://127.0.0.1:' + port, `http://u:p@127.0.0.1:${port}`, 'not a url', '']) {
      const r = await makeDeviceAuth({ localOrigin: async () => origin, ifaces: {} })(TOKEN);
      assert.equal(r.status, 503, origin);
    }
    assert.equal(srv.seen.length, 0);
  } finally { await srv.close(); }
});

test('超时、连不上：回 503，并通知调用方丢掉记住的地址', async () => {
  const hang = await stub(() => {});   // 不回
  let dropped = 0;
  try {
    const t0 = Date.now();
    const r = await makeDeviceAuth({ localOrigin: async () => hang.origin, onUnreachable: () => { dropped++; }, timeoutMs: 150 })(TOKEN);
    assert.equal(r.status, 503);
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(dropped, 1);
  } finally { await hang.close(); }
  const gone = await stub(reply(200, {}));
  const origin = gone.origin;
  await gone.close();
  const r = await makeDeviceAuth({ localOrigin: async () => origin, onUnreachable: () => { dropped++; } })(TOKEN);
  assert.equal(r.status, 503);
  assert.equal(dropped, 2);
});

test('isLocalAddress：回环与本机网卡地址算，别的不算', () => {
  const ifaces = { eth0: [{ address: '10.1.2.3' }, { address: 'fe80::1' }] };
  for (const h of ['localhost', '127.0.0.1', '127.9.9.9', '::1', '[::1]', '10.1.2.3', '[fe80::1]']) assert.equal(isLocalAddress(h, ifaces), true, h);
  for (const h of ['', '10.1.2.4', 'example.com', '127.0.0.1.example.com', '0.0.0.0']) assert.equal(isLocalAddress(h, ifaces), false, h);
});

test('noAuthRequestOk：与核心 NO_AUTH 守卫同一个标准', () => {
  const ok = (host, origin) => noAuthRequestOk({ headers: { host, ...(origin !== undefined ? { origin } : {}) } });
  for (const h of ['127.0.0.1', '127.0.0.1:8080', 'localhost:1', 'LOCALHOST', '[::1]:9', '[::1]']) assert.equal(ok(h), true, h);
  for (const h of ['', 'evil.example', '192.168.1.5:80', '127.0.0.1.evil.example', '127.0.0.2', 'localhost.evil']) assert.equal(ok(h), false, h);
  assert.equal(ok('127.0.0.1', 'http://localhost:5173'), true);
  assert.equal(ok('127.0.0.1', 'https://evil.example'), false);
  assert.equal(ok('127.0.0.1', 'null'), false);
});

test('makeLocalOrigin：每个闭包自己记、按端口记、reset 后重新问；不认非本机的 server.local', async () => {
  let calls = 0;
  let local = 'http://127.0.0.1:7001';
  const ctx = { runtime: { port: 7001 }, ops: { call: async (name) => { assert.equal(name, 'whoami'); calls++; return { server: { local } }; } } };
  const a = makeLocalOrigin(ctx);
  assert.equal(await a(), 'http://127.0.0.1:7001');
  assert.equal(await a(), 'http://127.0.0.1:7001');
  assert.equal(calls, 1);
  const b = makeLocalOrigin(ctx);   // 另一次 setup：不共用
  await b();
  assert.equal(calls, 2);
  ctx.runtime.port = 7002;
  local = 'http://127.0.0.1:7002';
  assert.equal(await a(), 'http://127.0.0.1:7002');
  assert.equal(calls, 3);
  a.reset();
  await a();
  assert.equal(calls, 4);
  // 回来的地址不是本机：不用它，退回回环 + 端口
  local = 'http://bridge.example.com:7002';
  const c = makeLocalOrigin(ctx);
  assert.equal(await c(), 'http://127.0.0.1:7002');
  // whoami 不可用
  const d = makeLocalOrigin({ runtime: { port: 7003 }, ops: { call: async () => { throw new Error('x'); } } });
  assert.equal(await d(), 'http://127.0.0.1:7003');
});
