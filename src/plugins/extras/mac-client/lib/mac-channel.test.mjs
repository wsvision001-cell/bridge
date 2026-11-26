// 设备通道三接口：起真的 node:http，deviceAuth 注入假的（照 setup.test.mjs 的写法）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMacChannel, CHANNEL_RE } from './mac-channel.mjs';

const TOKEN = 'T'.repeat(32);
const TOKEN2 = 'U'.repeat(32);
const HOST_DEV = { id: 'd-host01', name: 'MacBook', owner: 'admin', kind: 'mac' };
const OTHER_DEV = { id: 'd-host02', name: 'Mini', owner: 'admin', kind: 'mac' };
const MEMBER_DEV = { id: 'd-memb01', name: 'x', owner: 'u:abc', kind: 'mac' };

// 契约里的上报样例
const REPORT = {
  v: 1,
  client: { version: '1.0.0' },
  host: { names: ['Mac-mini', 'Mac-mini.local'], netbios: 'MACMINI', addrs: ['192.0.2.20', '2001:db8::20'] },
  fileSharing: { on: true },
  shares: [{ name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' }],
  mounts: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: ['192.0.2.6'] }],
  errors: [{ source: 'sharing', message: 'sharing -l 退出码 1' }],
};
const PROBE_ID = 'AbCdEfGhIjKlMnOpQrStUv';

function setup(opts = {}) {
  const warns = [];
  const ctx = {
    runtime: opts.runtime || {},
    warn: (...a) => warns.push(a.join(' ')),
    http: {
      json: (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); },
      text: (res, status, s) => { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(String(s)); },
      body: (req, max) => new Promise((resolve, reject) => {
        const chunks = []; let n = 0; let over = false;
        req.on('data', (c) => { n += c.length; if (n > max) { over = true; chunks.length = 0; } else if (!over) chunks.push(c); });
        req.on('end', () => {
          if (over) return reject(new Error('body too large'));
          const raw = Buffer.concat(chunks).toString('utf8');
          if (!raw) return resolve({});
          try { resolve(JSON.parse(raw)); } catch { reject(new Error('请求体不是合法 JSON')); }
        });
      }),
    },
  };
  const authCalls = [];
  const deviceAuth = opts.deviceAuth || (async (tok) => {
    authCalls.push(tok);
    if (tok === TOKEN) return { ok: true, device: HOST_DEV };
    if (tok === TOKEN2) return { ok: true, device: OTHER_DEV };
    if (tok === 'H'.repeat(32)) return { ok: true, device: { id: 'd-host03', name: 'Third', owner: 'admin', kind: 'mac' } };
    if (tok === 'M'.repeat(32)) return { ok: true, device: MEMBER_DEV };
    if (tok === 'X'.repeat(32)) return { ok: false, status: 403, body: { error: 'forbidden', reason: 'revoked' } };
    return { ok: false, status: 401, body: { error: '设备未登记或令牌已失效', reason: 'unknown' } };
  });
  const store = new Map();
  const channel = createMacChannel({ ctx, deviceAuth, store: { get: (k, d) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : d), set: (k, v) => store.set(k, v) }, now: opts.now, ...(opts.limits || {}) });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = CHANNEL_RE.exec(url.pathname);
    if (m && (await channel.handle(req, res, url, m)) === false) return;
    res.writeHead(410); res.end('core');
  });
  return { ctx, channel, server, store, warns, authCalls };
}

function httpReq(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(String(body), 'utf8');
    const hdrs = { Connection: 'close', ...(data !== null ? { 'Content-Length': String(data.length) } : {}), ...headers };
    const req = http.request(url, { method, headers: hdrs, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: { get: (k) => { const v = res.headers[String(k).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v ?? null); } },
          text: () => Promise.resolve(buf.toString('utf8')),
          json: () => Promise.resolve(JSON.parse(buf.toString('utf8'))),
        });
      });
    });
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

async function waitUntil(pred, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= end) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function withServer(opts, fn) {
  const s = setup(opts);
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${s.server.address().port}`;
  const call = (method, p, { token = TOKEN, body, raw, headers } = {}) => httpReq(`${base}/d/${token}/client/mac/${p}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  try { await fn({ ...s, base, call }); }
  finally { s.channel.dispose(); s.server.closeAllConnections?.(); await new Promise((r) => s.server.close(r)); }
}

test('鉴权：401 / 403 透传，成员的设备用 probe 回 403 not-host-device，未知令牌回 401', async () => {
  await withServer({}, async ({ call }) => {
    let r = await call('POST', 'report', { token: 'Z'.repeat(32), body: REPORT });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).reason, 'unknown');
    r = await call('POST', 'report', { token: 'X'.repeat(32), body: REPORT });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).reason, 'revoked');
    r = await call('POST', 'probe', { token: 'M'.repeat(32), body: {} });
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.code, 'not-host-device');
    assert.equal(j.v, 1);
  });
});

test('NO_AUTH 实例上非回环的 Host 回 403 forbidden，不去问 whoami', async () => {
  await withServer({ runtime: { noAuth: true } }, async ({ call, authCalls }) => {
    const r = await call('POST', 'report', { body: {}, headers: { Host: 'evil.example' } });
    assert.equal(r.status, 403);
    assert.equal(await r.text(), 'forbidden');
    assert.equal(authCalls.length, 0);
    assert.equal((await call('POST', 'report', { body: REPORT })).status, 200);   // 回环 Host 照常
  });
});

test('方法不对回 405', async () => {
  await withServer({}, async ({ call }) => {
    assert.equal((await call('POST', 'tasks', { body: {} })).status, 405);
    assert.equal((await call('GET', 'report')).status, 405);
    const r = await call('GET', 'probe');
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('allow'), 'POST');
  });
});

test('report：样例收下、存起来、回 nextReportSec；体超限回 413；坏 JSON / 坏版本回 400', async () => {
  await withServer({}, async ({ call, channel, store }) => {
    const r = await call('POST', 'report', { body: REPORT });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { v: 1, ok: true, nextReportSec: 1800 });
    const got = channel.getReport(HOST_DEV.id);
    assert.equal(got.deviceName, 'MacBook');
    assert.equal(got.report.mounts[0].mountPoint, '/Volumes/Projects');
    assert.ok(store.get('reports')[HOST_DEV.id]);
    assert.equal(channel.listReports().length, 1);
  });
  await withServer({ limits: { reportMinMs: 0 } }, async ({ call }) => {
    let r = await call('POST', 'report', { body: { ...REPORT, pad: 'x'.repeat(40 * 1024) } });
    assert.equal(r.status, 413);
    assert.equal((await r.json()).code, 'too-large');
    r = await call('POST', 'report', { raw: '{not json' });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'bad-report');
    r = await call('POST', 'report', { body: { ...REPORT, v: 2 } });
    assert.equal((await r.json()).code, 'bad-version');
    r = await call('POST', 'report', { body: [] });
    assert.equal(r.status, 400);
  });
});

test('report：5 秒内第二次回 429 带 retryAfterSec，过了就行', async () => {
  let t = 1_000_000;
  await withServer({ now: () => t }, async ({ call }) => {
    assert.equal((await call('POST', 'report', { body: REPORT })).status, 200);
    t += 2000;
    const r = await call('POST', 'report', { body: REPORT });
    assert.equal(r.status, 429);
    const j = await r.json();
    assert.equal(j.code, 'rate-limited');
    assert.equal(j.retryAfterSec, 3);
    t += 4000;
    assert.equal((await call('POST', 'report', { body: REPORT })).status, 200);
    // 别的设备不受影响
    assert.equal((await call('POST', 'report', { token: TOKEN2, body: REPORT })).status, 200);
  });
});

test('鉴权前按令牌限频：每分钟超过上限回 429', async () => {
  await withServer({ limits: { preAuthPerMin: 3 } }, async ({ call, authCalls }) => {
    for (let i = 0; i < 3; i++) await call('POST', 'probe', { body: {} });
    const r = await call('POST', 'probe', { body: {} });
    assert.equal(r.status, 429);
    assert.equal((await r.json()).code, 'rate-limited');
    assert.equal(authCalls.length, 3, '超限的没去问 whoami');
  });
});

test('tasks：等到超时回空列表', async () => {
  await withServer({}, async ({ call }) => {
    const t0 = Date.now();
    const r = await call('GET', 'tasks?wait=1&v=1');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { v: 1, tasks: [] });
    assert.ok(Date.now() - t0 >= 900);
  });
});

test('tasks：挂着时 requestReport 立刻返回；已排队的任务一来就给', async () => {
  await withServer({}, async ({ call, channel }) => {
    const p = call('GET', 'tasks?wait=20');
    await waitUntil(() => channel.stats().waiters === 1);
    const t0 = Date.now();
    channel.requestReport([HOST_DEV.id]);
    const r = await p;
    assert.ok(Date.now() - t0 < 1000);
    assert.deepEqual(await r.json(), { v: 1, tasks: [{ type: 'report', reason: 'admin' }] });
    // 没人挂着时先排队，重复的 report 任务只留一个
    channel.requestReport([HOST_DEV.id]);
    channel.requestReport([HOST_DEV.id]);
    const r2 = await call('GET', 'tasks?wait=5');
    assert.deepEqual((await r2.json()).tasks, [{ type: 'report', reason: 'admin' }]);
  });
});

test('tasks：第二条连接顶掉第一条（第一条立刻回空）', async () => {
  await withServer({}, async ({ call, channel }) => {
    const first = call('GET', 'tasks?wait=20');
    await waitUntil(() => channel.stats().waiters === 1);
    const second = call('GET', 'tasks?wait=20');
    const r1 = await first;
    assert.deepEqual(await r1.json(), { v: 1, tasks: [] });
    assert.equal(channel.stats().waiters, 1);
    channel.requestReport([HOST_DEV.id]);
    assert.equal((await (await second).json()).tasks.length, 1);
  });
});

test('tasks：dispose 时挂着的请求回 503 restarting；之后的请求也回 503', async () => {
  await withServer({}, async ({ call, channel }) => {
    const p = call('GET', 'tasks?wait=20');
    await waitUntil(() => channel.stats().waiters === 1);
    channel.dispose();
    const r = await p;
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'restarting');
    assert.equal((await call('GET', 'tasks?wait=1')).status, 503);
  });
});

test('tasks：全局挂着的上限，超了回 503 busy', async () => {
  await withServer({ limits: { maxWaiters: 1 } }, async ({ call, channel }) => {
    const first = call('GET', 'tasks?wait=20');
    await waitUntil(() => channel.stats().waiters === 1);
    const r = await call('GET', 'tasks?wait=1', { token: TOKEN2 });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'busy');
    channel.dispose();
    assert.equal((await first).status, 503);
  });
});

test('probe：派任务 → Mac 回传 → 结果交给等的人；一次性', async () => {
  await withServer({}, async ({ call, channel }) => {
    const done = channel.dispatchProbe(HOST_DEV.id, { id: PROBE_ID, dir: '/Volumes/Projects/p1', timeoutMs: 5000 });
    const polled = await (await call('GET', 'tasks?wait=5')).json();
    assert.equal(polled.tasks[0].type, 'probe');
    assert.equal(polled.tasks[0].id, PROBE_ID);
    assert.equal(polled.tasks[0].dir, '/Volumes/Projects/p1');
    assert.ok(Date.parse(polled.tasks[0].expiresAt) > Date.now());
    assert.equal(polled.tasks[0].secret, undefined);
    const body = { v: 1, id: PROBE_ID, ok: true, read: '0f1e2d3c4b5a69788796a5b4c3d2e1f0', nonce: '00112233445566778899aabbccddeeff' };
    const r = await call('POST', 'probe', { body });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { v: 1, ok: true });
    assert.deepEqual(await done, { ok: true, read: body.read, nonce: body.nonce });
    assert.equal((await call('POST', 'probe', { body })).status, 404, '用过就没了');
  });
});

test('probe：失败结果带 code、message', async () => {
  await withServer({}, async ({ call, channel }) => {
    const done = channel.dispatchProbe(HOST_DEV.id, { id: PROBE_ID, dir: '/x', timeoutMs: 5000 });
    const r = await call('POST', 'probe', { body: { v: 1, id: PROBE_ID, ok: false, code: 'outside', message: '目录不在本机上报的挂载或共享里', read: null } });
    assert.equal(r.status, 200);
    assert.deepEqual(await done, { ok: false, code: 'outside', message: '目录不在本机上报的挂载或共享里', read: null });
  });
});

test('probe：未知 id、别的设备的 id、过期都回 404；格式不对回 400', async () => {
  let t = 5_000_000;
  await withServer({ now: () => t }, async ({ call, channel }) => {
    const ok = { v: 1, id: PROBE_ID, ok: true, read: 'a', nonce: 'b' };
    assert.equal((await call('POST', 'probe', { body: ok })).status, 404);
    const pending = channel.dispatchProbe(HOST_DEV.id, { id: PROBE_ID, dir: '/x', timeoutMs: 10_000 });
    // 别的设备
    const r = await call('POST', 'probe', { token: TOKEN2, body: ok });
    assert.equal(r.status, 404);
    assert.equal((await r.json()).code, 'unknown-probe');
    // 过期
    t += 11_000;
    assert.equal((await call('POST', 'probe', { body: ok })).status, 404);
    channel.dispose();
    assert.deepEqual(await pending, { timeout: true });
  });
  await withServer({}, async ({ call }) => {
    for (const bad of [{ v: 1, id: 'short', ok: true }, { v: 1, id: PROBE_ID }, { v: 2, id: PROBE_ID, ok: true, read: 'a', nonce: 'b' }, { v: 1, id: PROBE_ID, ok: true, read: 'x'.repeat(200), nonce: 'b' }, { v: 1, id: PROBE_ID, ok: false }]) {
      const r = await call('POST', 'probe', { body: bad });
      assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 60));
      assert.equal((await r.json()).code, 'bad-probe');
    }
    const big = await call('POST', 'probe', { body: { v: 1, id: PROBE_ID, ok: false, code: 'x', message: 'm'.repeat(8000) } });
    assert.equal(big.status, 413);
  });
});

test('dispatchProbe：超时回 { timeout: true }；任务不合格直接回 bad-task', async () => {
  await withServer({}, async ({ channel }) => {
    assert.deepEqual(await channel.dispatchProbe(HOST_DEV.id, { id: PROBE_ID, dir: '/x', timeoutMs: 30 }), { timeout: true });
    assert.equal((await channel.dispatchProbe(HOST_DEV.id, { id: 'bad', dir: '/x' })).code, 'bad-task');
    assert.equal((await channel.dispatchProbe(HOST_DEV.id, { id: PROBE_ID, dir: 'relative' })).code, 'bad-task');
  });
});

test('waitReport：已有更新的上报立刻给；等新上报；超时回 null', async () => {
  await withServer({ limits: { reportMinMs: 0 } }, async ({ call, channel }) => {
    const t0 = Date.now();
    assert.equal(await channel.waitReport(HOST_DEV.id, t0, 50), null);
    const waiting = channel.waitReport(HOST_DEV.id, t0, 3000);
    await call('POST', 'report', { body: REPORT });
    assert.equal((await waiting).deviceId, HOST_DEV.id);
    assert.equal((await channel.waitReport(HOST_DEV.id, t0, 50)).deviceId, HOST_DEV.id);
    assert.equal(await channel.waitReport(HOST_DEV.id, Date.now() + 10_000, 30), null);
  });
});

test('onReport：上报到达时通知；设备数超过 20 台淘汰最旧的', async () => {
  const seen = [];
  await withServer({ limits: { reportMinMs: 0, maxDevices: 2 } }, async ({ call, channel }) => {
    channel.onReport((id, e) => seen.push([id, e.report.mounts.length]));
    await call('POST', 'report', { body: REPORT });
    await call('POST', 'report', { token: TOKEN2, body: REPORT });
    assert.deepEqual(seen, [[HOST_DEV.id, 1], [OTHER_DEV.id, 1]]);
    // 同一台设备重报不占新位置；第三台来了淘汰最旧的
    await call('POST', 'report', { token: 'H'.repeat(32), body: REPORT });
    assert.deepEqual(channel.listReports().map((e) => e.deviceId), [OTHER_DEV.id, 'd-host03']);
  });
});

test('重启后从 store 读回上一次的上报', async () => {
  const store = new Map([['reports', { [HOST_DEV.id]: { deviceId: HOST_DEV.id, deviceName: 'MacBook', receivedAt: 123, report: { host: { names: ['a'], addrs: [] }, shares: [], mounts: [], errors: [], fileSharing: { on: null }, client: { version: '' } } } }]]);
  const ch = createMacChannel({ ctx: { http: {}, warn() {} }, deviceAuth: async () => ({}), store: { get: (k, d) => store.get(k) ?? d, set: (k, v) => store.set(k, v) } });
  assert.equal(ch.getReport(HOST_DEV.id).receivedAt, 123);
  ch.dispose();
});

test('日志里没有令牌：出错只写固定文字', async () => {
  await withServer({ deviceAuth: async () => { throw new Error('boom ' + TOKEN); } }, async ({ call, warns }) => {
    const r = await call('POST', 'report', { body: REPORT });
    assert.equal(r.status, 503);
    assert.equal(warns.some((w) => w.includes(TOKEN)), false);
  });
});
