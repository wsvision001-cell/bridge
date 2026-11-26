// device-auth 的单测：自己问自己走 node:http 直连（不碰全局 fetch / 代理）、只发往本机、状态码映射、NO_AUTH 回环复核、本机地址缓存。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeDeviceAuth, makeLocalOrigin, loopbackOrigin, isLocalAddress, noAuthRequestOk } from './device-auth.mjs';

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
  const ifaces = { eth0: [{ address: '198.51.100.3' }, { address: 'fe80::1' }] };
  for (const h of ['localhost', '127.0.0.1', '127.9.9.9', '::1', '[::1]', '198.51.100.3', '[fe80::1]']) assert.equal(isLocalAddress(h, ifaces), true, h);
  for (const h of ['', '198.51.100.4', 'example.com', '127.0.0.1.example.com', '0.0.0.0']) assert.equal(isLocalAddress(h, ifaces), false, h);
});

test('noAuthRequestOk：与核心 NO_AUTH 守卫同一个标准', () => {
  const ok = (host, origin) => noAuthRequestOk({ headers: { host, ...(origin !== undefined ? { origin } : {}) } });
  for (const h of ['127.0.0.1', '127.0.0.1:8080', 'localhost:1', 'LOCALHOST', '[::1]:9', '[::1]']) assert.equal(ok(h), true, h);
  for (const h of ['', 'evil.example', '192.0.2.5:80', '127.0.0.1.evil.example', '127.0.0.2', 'localhost.evil']) assert.equal(ok(h), false, h);
  assert.equal(ok('127.0.0.1', 'http://localhost:5173'), true);
  assert.equal(ok('127.0.0.1', 'https://evil.example'), false);
  assert.equal(ok('127.0.0.1', 'null'), false);
});

test('makeLocalOrigin：监听地址 + 端口推出本机地址；每个闭包自己记、按端口记、reset 后重新读；不用 ctx.ops', async () => {
  let reads = 0;
  let host = '0.0.0.0';
  const ctx = { runtime: { port: 7001 }, ops: { call: async () => { throw new Error('不该调 ctx.ops.call'); } } };
  const listenHost = async () => { reads++; return host; };
  const a = makeLocalOrigin(ctx, { listenHost });
  assert.equal(await a(), 'http://127.0.0.1:7001');
  assert.equal(await a(), 'http://127.0.0.1:7001');
  assert.equal(reads, 1);
  const b = makeLocalOrigin(ctx, { listenHost });   // 另一次 setup：不共用
  await b();
  assert.equal(reads, 2);
  ctx.runtime.port = 7002;
  assert.equal(await a(), 'http://127.0.0.1:7002', '端口变了重新算');
  assert.equal(reads, 3);
  host = '127.0.0.1';
  a.reset();
  assert.equal(await a(), 'http://127.0.0.1:7002');
  assert.equal(reads, 4);
  // 读不到监听地址：退回回环 + 端口；没端口回空
  const d = makeLocalOrigin({ runtime: { port: 7003 } }, { listenHost: async () => { throw new Error('x'); } });
  assert.equal(await d(), 'http://127.0.0.1:7003');
  assert.equal(await makeLocalOrigin({ runtime: {} }, { listenHost })(), '');
});

test('loopbackOrigin：任意地址 / 回环 / 主机名用 127.0.0.1；只听某块网卡时用那个地址；v6 加方括号', () => {
  for (const h of ['', null, undefined, '0.0.0.0', '::', '[::]', 'localhost', 'LOCALHOST', 'bridge.example.com']) assert.equal(loopbackOrigin(h, 8787), 'http://127.0.0.1:8787', String(h));
  assert.equal(loopbackOrigin('127.0.0.1', 8787), 'http://127.0.0.1:8787');
  assert.equal(loopbackOrigin('::1', 8787), 'http://[::1]:8787');
  assert.equal(loopbackOrigin('192.0.2.20', 8787), 'http://192.0.2.20:8787');
  assert.equal(loopbackOrigin('2001:db8::5', 8787), 'http://[2001:db8::5]:8787');
  assert.equal(loopbackOrigin('0.0.0.0', 0), '');
});

test('只听某块网卡时 makeDeviceAuth 连的是那块网卡的地址（isLocalAddress 认得本机网卡）', async () => {
  const s = await stub(reply(200, { device: { id: 'd-1' } }));
  try {
    const ifaces = { eth0: [{ address: '127.0.0.1' }] };
    const origin = loopbackOrigin('127.0.0.1', new URL(s.origin).port);
    const auth = makeDeviceAuth({ localOrigin: async () => origin, ifaces });
    assert.equal((await auth(TOKEN)).ok, true);
  } finally { await s.close(); }
});
