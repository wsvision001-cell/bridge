// 设备通道里成员设备那一半：tasks / report（最小）/ mounts / credential 的九个条件
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createMacChannel, CHANNEL_RE } from './mac-channel.mjs';
import { createCredStore, createRateLimiter, openSealed } from './nas-cred.mjs';
import { buildPlan } from './mount-plan.mjs';

const PASSWORD = 'p a"s\\s中文SECRETPW';
const HOST_TOKEN = 'T'.repeat(32);
const MEMBER_TOKEN = 'M'.repeat(32);
const OTHER_TOKEN = 'N'.repeat(32);
const HOST_DEV = { id: 'd-host01', name: 'MacBook', owner: 'admin', kind: 'mac' };
const MEMBER_DEV = { id: 'd-memb01', name: 'Alice-Mac', owner: 'u:alice-7k3m', kind: 'mac' };
const OTHER_DEV = { id: 'd-memb02', name: 'Bob-Mac', owner: 'u:bob', kind: 'mac' };
const ITEM = { id: 'm-7d1e09aa', kind: 'member', hosts: ['nas', 'nas.local'], share: 'Projects', path: 'bridge-users/alice-7k3m', mountPoint: '/Volumes/alice-7k3m', method: 'volumes', auth: 'bridge', checkBridgeDir: true };
const ADMIN_ITEM = { id: 'm-0a1b2c3d', kind: 'admin', hosts: ['nas'], share: 'Projects', path: '', mountPoint: '/Volumes/Projects', method: 'volumes', auth: 'keychain', checkBridgeDir: false };

function build(over = {}) {
  const logs = [];
  const ctx = {
    runtime: {},
    warn: (...a) => logs.push(a.join(' ')), log: (...a) => logs.push(a.join(' ')),
    http: {
      json: (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json', ...(res.__h || {}) }); res.end(JSON.stringify(obj)); },
      text: (res, status, s) => { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(String(s)); },
      body: (req, max) => new Promise((resolve, reject) => {
        const chunks = []; let n = 0; let big = false;
        req.on('data', (c) => { n += c.length; if (n > max) { big = true; chunks.length = 0; } else if (!big) chunks.push(c); });
        req.on('end', () => {
          if (big) return reject(new Error('body too large'));
          const raw = Buffer.concat(chunks).toString('utf8');
          if (!raw) return resolve({});
          try { resolve(JSON.parse(raw)); } catch { reject(new Error('请求体不是合法 JSON')); }
        });
      }),
    },
  };
  const metaMap = new Map();
  const meta = { get: (k, d) => (metaMap.has(k) ? JSON.parse(JSON.stringify(metaMap.get(k))) : d), set: (k, v) => metaMap.set(k, JSON.parse(JSON.stringify(v))), delete: (k) => metaMap.delete(k) };
  const files = new Map();
  const secrets = { readSecrets: (d) => JSON.parse(files.get(d) || '{}'), writeSecrets: (d, m) => files.set(d, JSON.stringify(m)) };
  const creds = createCredStore({ dir: '/c', secrets, meta });
  if (over.setCred !== false) creds.set({ user: 'bridge-member', password: PASSWORD, domain: '' });
  const limiter = createRateLimiter(over.limits || {});
  const deliveries = [];
  const state = { items: [ITEM], accountOk: true, macOk: true, plans: new Map() };
  const mounts = {
    planOf: async (device) => {
      if (over.planThrows) throw new Error('boom');
      if (device.owner === 'admin') return buildPlan({ role: 'admin', items: [ADMIN_ITEM], credRev: '' });
      return buildPlan({ role: 'member', items: state.items, credRev: creds.info().rev || '' });
    },
    credentials: {
      check: async (device) => {
        const id = device.owner.slice(2);
        if (!state.accountOk) return { ok: false, status: 403, code: 'not-member-device', error: '账号不可用' };
        if (!state.macOk) return { ok: false, status: 403, code: 'not-mac-device', error: '设备不在线或不是 Mac' };
        if (!state.items.some((x) => x.auth === 'bridge')) return { ok: false, status: 409, code: 'not-needed', error: '用不上' };
        const info = creds.info();
        if (!info.set) return { ok: false, status: 404, code: 'no-credential', error: '管理员还没设置' };
        return { ok: true, accountId: id, rev: info.rev };
      },
      limit: (deviceId, accountId) => limiter.take(deviceId, accountId),
      seal: ({ clientPub, rev }) => creds.seal({ clientPub, rev }),
      delivered: ({ device, accountId, rev }) => deliveries.push({ deviceId: device.id, accountId, rev }),
    },
  };
  const deviceAuth = async (tok) => {
    if (tok === HOST_TOKEN) return { ok: true, device: HOST_DEV };
    if (tok === MEMBER_TOKEN) return { ok: true, device: MEMBER_DEV };
    if (tok === OTHER_TOKEN) return { ok: true, device: OTHER_DEV };
    return { ok: false, status: 401, body: { error: 'x', reason: 'unknown' } };
  };
  const store = new Map();
  const channel = createMacChannel({ ctx, deviceAuth, store: { get: (k, d) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : d), set: (k, v) => store.set(k, v) }, mounts, now: over.now, ...(over.chlimits || {}) });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = CHANNEL_RE.exec(url.pathname);
    if (m && (await channel.handle(req, res, url, m)) === false) return;
    res.writeHead(410); res.end('core');
  });
  return { ctx, channel, server, creds, logs, deliveries, state, store, meta };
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

async function withServer(over, fn) {
  const s = build(over);
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${s.server.address().port}`;
  const call = (method, p, { token = MEMBER_TOKEN, body, raw } = {}) => httpReq(`${base}/d/${token}/client/mac/${p}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  try { await fn({ ...s, base, call }); }
  finally { s.channel.dispose(); s.server.closeAllConnections?.(); await new Promise((r) => s.server.close(r)); }
}

const newKey = () => { const k = crypto.generateKeyPairSync('x25519'); return { priv: k.privateKey, pub: k.publicKey.export({ format: 'jwk' }).x }; };
const SAMPLE_REPORT = {
  v: 1, role: 'member', client: { version: '2026.11.26.1315' },
  automount: { planRev: '3f9c2a1b7d004e11', credRev: 'Hk2m9QxTzv0aB1cD', items: [{ id: 'm-7d1e09aa', state: 'ok', mountPoint: '/Volumes/alice-7k3m', how: 'mounted', bridgeDirVisible: false, at: '2026-11-26T09:00:00Z' }] },
  errors: [],
};

test('成员设备：tasks 200、probe 403 not-host-device、credential 对主机设备回 403 not-member-device', async () => {
  await withServer({}, async ({ call }) => {
    const t = await call('GET', 'tasks?wait=1');
    assert.equal(t.status, 200);
    assert.deepEqual(await t.json(), { v: 1, tasks: [] });
    const p = await call('POST', 'probe', { body: {} });
    assert.equal(p.status, 403);
    assert.equal((await p.json()).code, 'not-host-device');
    const c = await call('POST', 'credential', { token: HOST_TOKEN, body: { v: 1, rev: 'x', pub: newKey().pub } });
    assert.equal(c.status, 403);
    assert.equal((await c.json()).code, 'not-member-device');
  });
});

test('成员设备：report 200，只存最小形态（别的字段丢掉），不进主机的上报表', async () => {
  await withServer({}, async ({ call, channel, store }) => {
    const r = await call('POST', 'report', { body: { ...SAMPLE_REPORT, host: { names: ['SecretHost'], addrs: ['192.0.2.20'] }, shares: [{ name: 'x', path: '/x' }], mounts: [{ host: 'nas', share: 'a', mountPoint: '/Volumes/a' }], user: 'alice', password: PASSWORD } });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { v: 1, ok: true, nextReportSec: 1800 });
    const got = channel.getMemberReport(MEMBER_DEV.id);
    assert.deepEqual(Object.keys(got.report).sort(), ['automount', 'client', 'errors', 'role']);
    assert.equal(got.report.automount.items[0].state, 'ok');
    assert.equal(channel.listReports().length, 0);
    assert.doesNotMatch(JSON.stringify([...store]), /SecretHost|192\.0\.2\.20|SECRETPW/);
  });
});

test('成员设备的 report：只认当前计划里的项 id', async () => {
  await withServer({}, async ({ call, channel }) => {
    const body = { ...SAMPLE_REPORT, automount: { ...SAMPLE_REPORT.automount, items: [SAMPLE_REPORT.automount.items[0], { id: 'm-ffffffff', state: 'ok' }] } };
    assert.equal((await call('POST', 'report', { body })).status, 200);
    assert.deepEqual(channel.getMemberReport(MEMBER_DEV.id).report.automount.items.map((x) => x.id), ['m-7d1e09aa']);
  });
});

test('主机设备的 report：完整，带 automount；onAutomount 通知，成员的也通知', async () => {
  await withServer({ chlimits: { reportMinMs: 0 } }, async ({ call, channel }) => {
    const seen = [];
    channel.onAutomount((id, e, role) => seen.push([id, role, e.report.automount.items.length]));
    const full = { v: 1, client: { version: '1' }, host: { names: ['Mac'], addrs: [] }, fileSharing: { on: true }, shares: [], mounts: [], errors: [], automount: { planRev: 'a'.repeat(16), items: [{ id: 'm-0a1b2c3d', state: 'ok' }] } };
    assert.equal((await call('POST', 'report', { token: HOST_TOKEN, body: full })).status, 200);
    assert.equal(channel.getReport(HOST_DEV.id).report.automount.items[0].id, 'm-0a1b2c3d');
    await call('POST', 'report', { body: SAMPLE_REPORT });
    assert.deepEqual(seen, [[HOST_DEV.id, 'admin', 1], [MEMBER_DEV.id, 'member', 1]]);
  });
});

test('mounts：成员拿到自己的计划；have 命中回 changed:false；5 秒限频；不带密码', async () => {
  let t = 1_000_000;
  await withServer({ now: () => t }, async ({ call, creds }) => {
    const r = await call('GET', 'mounts?v=1');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const j = await r.json();
    assert.equal(j.v, 1);
    assert.equal(j.changed, true);
    assert.equal(j.role, 'member');
    assert.match(j.rev, /^[0-9a-f]{16}$/);
    assert.deepEqual(j.items, [ITEM]);
    assert.deepEqual(j.credential, { rev: creds.info().rev, host: 'nas' });
    assert.deepEqual(j.retry, { minSec: 15, maxSec: 600 });
    assert.doesNotMatch(JSON.stringify(j), /SECRETPW|bridge-member|password/);
    const again = await call('GET', `mounts?v=1&have=${j.rev}`);
    assert.equal(again.status, 429, '5 秒内再来');
    t += 6000;
    const same = await call('GET', `mounts?v=1&have=${j.rev}`);
    assert.deepEqual(await same.json(), { v: 1, changed: false, rev: j.rev });
    t += 6000;
    const stale = await call('GET', 'mounts?v=1&have=0000000000000000');
    assert.equal((await stale.json()).changed, true);
  });
});

test('mounts：服务端主动推 mounts 任务（pushMounts）以后，该设备的重拉不被自家的 5 秒限频挡回；别的设备不受影响', async () => {
  const t = 1_000_000;
  await withServer({ now: () => t }, async ({ call, channel }) => {
    assert.equal((await call('GET', 'mounts')).status, 200);
    assert.equal((await call('GET', 'mounts')).status, 429, '没推过：5 秒限频照旧');
    assert.equal((await call('GET', 'mounts', { token: HOST_TOKEN })).status, 200);
    channel.pushMounts([HOST_DEV.id], 'plan-changed');   // 推的是主机设备，成员设备的限频还在
    assert.equal((await call('GET', 'mounts')).status, 429);
    for (const reason of ['plan-changed', 'credential-changed', 'admin']) {
      channel.pushMounts([MEMBER_DEV.id], reason);
      assert.equal((await call('GET', 'mounts')).status, 200, reason + '：推了以后马上重拉能成');
      assert.equal((await call('GET', 'mounts')).status, 429, reason + '：重拉之后限频恢复');
    }
  });
});

test('mounts：主机的 Mac 拿到管理员清单（keychain，没有凭据）；计划后端出错回 503', async () => {
  await withServer({}, async ({ call }) => {
    const j = await (await call('GET', 'mounts', { token: HOST_TOKEN })).json();
    assert.equal(j.role, 'admin');
    assert.equal(j.items[0].auth, 'keychain');
    assert.equal(j.credential, null);
  });
  await withServer({ planThrows: true }, async ({ call }) => {
    const r = await call('GET', 'mounts');
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'busy');
  });
});

test('tasks：pushMounts 把 mounts 任务交给挂着的成员设备；成员设备永远收不到 report / probe 任务', async () => {
  await withServer({}, async ({ call, channel }) => {
    await call('GET', 'tasks?wait=1');   // 先登记角色
    const p = call('GET', 'tasks?wait=20');
    await waitUntil(() => channel.stats().waiters === 1);
    channel.requestReport([MEMBER_DEV.id]);
    channel.pushMounts([MEMBER_DEV.id], 'credential-changed');
    const j = await (await p).json();
    assert.deepEqual(j.tasks, [{ type: 'mounts', reason: 'credential-changed' }]);
    // 没人挂着时先排队，同类任务只留一个；不认识的 reason 当 plan-changed
    channel.pushMounts([MEMBER_DEV.id], 'bogus');
    channel.pushMounts([MEMBER_DEV.id], 'admin');
    assert.deepEqual((await (await call('GET', 'tasks?wait=1')).json()).tasks, [{ type: 'mounts', reason: 'plan-changed' }]);
    assert.deepEqual((await (await call('GET', 'tasks?wait=1')).json()).tasks, []);
  });
});

test('credential 条件 1：令牌无效回 401', async () => {
  await withServer({}, async ({ call }) => {
    assert.equal((await call('POST', 'credential', { token: 'Z'.repeat(32), body: { v: 1, rev: 'x', pub: newKey().pub } })).status, 401);
  });
});

test('credential 条件 3：账号不可用回 403 not-member-device；条件 4：设备不在线或不是 Mac 回 403 not-mac-device', async () => {
  await withServer({}, async ({ call, state, creds }) => {
    const body = { v: 1, rev: creds.info().rev, pub: newKey().pub };
    state.accountOk = false;
    let r = await call('POST', 'credential', { body });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, 'not-member-device');
    state.accountOk = true; state.macOk = false;
    r = await call('POST', 'credential', { body });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, 'not-mac-device');
  });
});

test('credential 条件 5：计划里没有 bridge 项回 409 not-needed；条件 6：没配凭据回 404 no-credential', async () => {
  await withServer({}, async ({ call, state, creds }) => {
    state.items = [];
    let r = await call('POST', 'credential', { body: { v: 1, rev: creds.info().rev, pub: newKey().pub } });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).code, 'not-needed');
  });
  await withServer({ setCred: false }, async ({ call }) => {
    const r = await call('POST', 'credential', { body: { v: 1, rev: 'x', pub: newKey().pub } });
    assert.equal(r.status, 404);
    assert.equal((await r.json()).code, 'no-credential');
  });
});

test('credential 条件 7：rev 对不上回 409 stale-rev 并带上当前 rev；条件 9：公钥不合法回 400', async () => {
  await withServer({}, async ({ call, creds }) => {
    let r = await call('POST', 'credential', { body: { v: 1, rev: 'stale', pub: newKey().pub } });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.code, 'stale-rev');
    assert.equal(j.rev, creds.info().rev);
    for (const pub of ['short', 'A'.repeat(44), '!'.repeat(43), 5, null, 'A'.repeat(43)]) {
      r = await call('POST', 'credential', { body: { v: 1, rev: creds.info().rev, pub } });
      assert.equal(r.status, 400, String(pub));
      assert.equal((await r.json()).code, 'bad-request');
    }
    r = await call('POST', 'credential', { body: { rev: creds.info().rev, pub: newKey().pub } });
    assert.equal(r.status, 400, '缺 v');
    r = await call('POST', 'credential', { raw: '{bad' });
    assert.equal(r.status, 400);
    r = await call('POST', 'credential', { body: { v: 1, rev: creds.info().rev, pub: newKey().pub, pad: 'x'.repeat(4000) } });
    assert.equal(r.status, 413);
  });
});

test('credential 条件 8：限频，超了回 429 带 retryAfterSec，被拒的不下发也不记录', async () => {
  await withServer({ limits: { perDevice: 2 } }, async ({ call, creds, deliveries }) => {
    const mk = () => ({ v: 1, rev: creds.info().rev, pub: newKey().pub });
    assert.equal((await call('POST', 'credential', { body: mk() })).status, 200);
    assert.equal((await call('POST', 'credential', { body: mk() })).status, 200);
    const r = await call('POST', 'credential', { body: mk() });
    assert.equal(r.status, 429);
    const j = await r.json();
    assert.equal(j.code, 'rate-limited');
    assert.ok(j.retryAfterSec > 0);
    assert.equal(deliveries.length, 2);
  });
});

test('credential 成功：no-store、加密体、客户端用自己的私钥解得开；记一笔下发', async () => {
  await withServer({}, async ({ call, creds, deliveries }) => {
    const k = newKey();
    const rev = creds.info().rev;
    const r = await call('POST', 'credential', { body: { v: 1, rev, pub: k.pub } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const text = await r.text();
    assert.doesNotMatch(text, /SECRETPW|bridge-member/, '线上没有明文');
    const body = JSON.parse(text);
    assert.equal(body.v, 1);
    assert.equal(body.alg, 'x25519-hkdf-sha256-aes256gcm');
    assert.deepEqual(openSealed({ body, clientPrivate: k.priv }), { user: 'bridge-member', password: PASSWORD, domain: '' });
    assert.deepEqual(deliveries, [{ deviceId: MEMBER_DEV.id, accountId: 'alice-7k3m', rev }]);
  });
});

test('密码不出现在任何响应、日志、错误文字里（成功、各种失败、出错都查）', async () => {
  const seen = [];
  await withServer({ limits: { perDevice: 3 } }, async ({ call, creds, logs, state, channel }) => {
    const rev = creds.info().rev;
    const k = newKey();
    const grab = async (r) => { seen.push(r.status + ' ' + (await r.text())); };
    await grab(await call('POST', 'credential', { body: { v: 1, rev, pub: k.pub } }));      // 成功（里面是密文）
    await grab(await call('POST', 'credential', { body: { v: 1, rev: 'stale', pub: k.pub } }));
    await grab(await call('POST', 'credential', { body: { v: 1, rev, pub: 'bad' } }));
    await grab(await call('POST', 'credential', { body: { v: 1, rev, pub: 'A'.repeat(43) } }));
    state.macOk = false;
    await grab(await call('POST', 'credential', { body: { v: 1, rev, pub: k.pub } }));
    await grab(await call('GET', 'mounts'));
    await grab(await call('POST', 'report', { body: { ...SAMPLE_REPORT, errors: [{ source: 'mount', message: 'x' }] } }));
    await grab(await call('POST', 'credential', { token: OTHER_TOKEN, body: { v: 1, rev, pub: k.pub } }));
    channel.dispose();
    await grab(await call('POST', 'credential', { body: { v: 1, rev, pub: k.pub } }));
    const all = seen.join('\n') + '\n' + logs.join('\n');
    // 响应里除了成功那条的密文，不应有明文；密码的任何片段都不应出现
    assert.doesNotMatch(all, /SECRETPW|p a"s|中文/);
    assert.doesNotMatch(all, /bridge-member/);
  });
});

test('同一账号不同设备各自限频；别的成员的设备也走同样的条件', async () => {
  await withServer({ limits: { perDevice: 1, perAccount: 10 } }, async ({ call, creds }) => {
    const mk = () => ({ v: 1, rev: creds.info().rev, pub: newKey().pub });
    assert.equal((await call('POST', 'credential', { body: mk() })).status, 200);
    assert.equal((await call('POST', 'credential', { body: mk() })).status, 429);
    assert.equal((await call('POST', 'credential', { token: OTHER_TOKEN, body: mk() })).status, 200);
  });
});
