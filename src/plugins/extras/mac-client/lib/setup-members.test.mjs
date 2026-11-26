// 插件接线：成员工作空间、围栏、自动挂载、凭据（从应用动作一路到设备通道，用假的 ctx，不起 bridge）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setup } from './setup.mjs';
import { openSealed } from './nas-cred.mjs';

const ROOT = 'D:\\bridge\\users';
const SYS = ROOT + '\\_system';
const PASSWORD = 'p a"s\\s中文SECRETPW';
const ALICE = 'alice-7k3m';
const MAC_A = { id: 'd-alice', name: 'Alice-Mac', online: true, os: 'Darwin 24.1.0', caps: ['shell'], tier: 'control' };
const MAC_B = { id: 'd-bob', name: 'Bob-Mac', online: true, os: 'Darwin 24.1.0', caps: ['shell'] };
const HOST_MAC = { id: 'd-host', name: 'MacBook', online: true, os: 'Darwin 24.1.0', caps: ['shell'] };
const ACCOUNTS = [
  { id: ALICE, name: 'alice', disabled: false, tier: 'pro', service: false },
  { id: 'bob', name: 'bob', disabled: false, tier: 'pro', service: false },
];
const UL = (host, share, segs = []) => ({ kind: 'unc', unc: { host, share, segs }, uncText: `\\\\${host}\\${share}`, via: 'symlink', reachable: true, hostAddrs: ['192.0.2.6'] });
const LOCS = {
  [ROOT]: UL('nas', 's', ['users']), [SYS]: UL('nas', 's', ['users', '_system']),
  [ROOT + '\\' + ALICE]: UL('nas', 's', ['users', ALICE]), [ROOT + '\\bob']: UL('nas', 's', ['users', 'bob']),
};

function fakeCtx(dataDir, over = {}) {
  const reg = { options: [], tools: [], routes: new Map(), middleware: [], status: null, logs: [], onConfig: [], apps: [], disposers: [], statusRefresh: 0 };
  const store = new Map();
  const ctx = {
    id: 'mac-client', dataDir, runtime: {}, has: () => true,
    log: (...a) => reg.logs.push(a.join(' ')), warn: (...a) => reg.logs.push(a.join(' ')),
    ops: { call: async (name, args, opts) => { assert.equal(name, 'devices.list'); return { devices: over.devices ? over.devices(opts?.who) : [] }; } },
    claude: { options: (fn, opts) => reg.options.push({ fn, opts }) },
    tools: { add: (spec) => reg.tools.push(spec) },
    route: (method, p, handler) => { for (const m of [].concat(method)) reg.routes.set(m + ' ' + p, handler); },
    router: { use: (fn, opts) => reg.middleware.push({ fn, opts }) },
    status: Object.assign((fn) => { reg.status = fn; }, { refresh: () => { reg.statusRefresh++; } }),
    onConfig: (fn) => reg.onConfig.push(fn),
    onDispose: (fn) => reg.disposers.push(fn),
    ui: { app: (spec) => reg.apps.push(spec), refresh: () => {} },
    action: () => {}, notify: () => {},
    setConfig: async (patch) => { reg.lastPatch = patch; },
    store: { get: (k, d) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : d), set: (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), delete: (k) => store.delete(k) },
    http: {
      user: () => ({ kind: 'user' }), host: (req) => (req.headers.authorization === 'Bearer host' ? { kind: 'admin' } : null),
      json: (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); },
      text: (res, status, s) => { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(String(s)); },
      body: (req) => new Promise((resolve) => { let t = ''; req.on('data', (c) => { t += c; }); req.on('end', () => resolve(t ? JSON.parse(t) : {})); }),
    },
  };
  return { ctx, reg, store };
}

const files = () => { const m = new Map(); return { readSecrets: (d) => JSON.parse(m.get(d) || '{}'), writeSecrets: (d, v) => m.set(d, JSON.stringify(v)), m }; };
const cfg = (over = {}) => ({
  mappings: [], hint: true, members: true, packageDir: '', automount: true,
  memberRule: { enabled: true, mac: '/Volumes/{账号}', wide: false }, ...over,
});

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

async function boot(over = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-members-'));
  const { ctx, reg, store } = fakeCtx(dataDir, { devices: over.devices || ((who) => (who?.user === ALICE ? [MAC_A] : who?.user === 'bob' ? [MAC_B] : [HOST_MAC])) });
  const secrets = over.secrets === undefined ? files() : over.secrets;
  const core = over.core || { usersRootInfo: async () => ({ root: ROOT, system: SYS }), listAccounts: async () => over.accounts || ACCOUNTS };
  const deviceAuth = over.deviceAuth || (async (tok) => ({
    ['A'.repeat(32)]: { ok: true, device: { id: MAC_A.id, name: MAC_A.name, owner: 'u:' + ALICE } },
    ['B'.repeat(32)]: { ok: true, device: { id: MAC_B.id, name: MAC_B.name, owner: 'u:bob' } },
    ['H'.repeat(32)]: { ok: true, device: { id: HOST_MAC.id, name: HOST_MAC.name, owner: 'admin' } },
  })[tok] || { ok: false, status: 401, body: { error: 'x' } });
  setup(ctx, over.config || cfg(), {
    sessionLink: async () => over.link, healthIntervalMs: 0, probe: over.probe || (async () => 'ok'), isHost: async (w) => w?.kind === 'admin', core, secrets, plannerIntervalMs: 0, deviceAuth,
    locate: async (p) => over.locs?.[p] ?? LOCS[p] ?? { kind: 'invalid', code: 'not-found' },
    serverIdentity: () => ({ names: ['SRV'], addrs: ['192.0.2.5'] }),
  });
  const tool = reg.tools[0];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    for (const { fn } of reg.middleware) { if ((await fn(req, res, url)) === false) return; }
    res.writeHead(410); res.end('core');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (token, method, p, body) => httpReq(`${base}/d/${token}/client/mac/${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const done = async () => { reg.disposers.forEach((f) => f()); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); rmSync(dataDir, { recursive: true, force: true }); };
  const app = reg.apps[0];
  return { ctx, reg, tool, call, done, app, secrets };
}
const turnOf = (user) => ({ ctx: { kind: 'user', user }, sessionId: 's-' + user });
const ADMIN_TURN = { ctx: { kind: 'admin' }, sessionId: 's-a' };
const TA = 'A'.repeat(32);
const TB = 'B'.repeat(32);
const TH = 'H'.repeat(32);

test('成员会话：只拿自己的规则；管理员写的整个 usersRoot 共享规则对成员也换不出 _system 和别人的目录', async () => {
  const t = await boot({ config: cfg({ mappings: [{ server: ROOT, mac: '/Volumes/users' }, { server: 'D:\\work', mac: '/Volumes/work' }] }) });
  try {
    const list = (await t.tool.handler({}, turnOf(ALICE))).rules.map((r) => r.rule);
    assert.ok(list.includes(`${ROOT}\\${ALICE} ↔ /Volumes/${ALICE}`));
    assert.ok(list.includes('D:\\work ↔ /Volumes/work'));
    assert.ok(!list.some((x) => x.startsWith(ROOT + ' ')), 'usersRoot 整体的规则不列');
    assert.ok(!list.some((x) => /bob/.test(x)));
    assert.equal((await t.tool.handler({ path: `${ROOT}\\${ALICE}\\a.txt` }, turnOf(ALICE))).result, `/Volumes/${ALICE}/a.txt`);
    for (const p of [`${ROOT}\\bob\\a.txt`, SYS + '\\users.json', ROOT, `${ROOT}\\${ALICE}\\.bridge\\routines.json`, '\\\\nas\\s\\users\\_system\\x']) {
      const r = await t.tool.handler({ path: p, to: 'mac' }, turnOf(ALICE));
      assert.equal(r.ok, false, p);
    }
    for (const p of ['/Volumes/users/bob/a.txt', '/Volumes/users/_system/users.json', '/Volumes/bob/x']) {
      const r = await t.tool.handler({ path: p, to: 'server' }, turnOf(ALICE));
      assert.equal(r.ok, false, p);
    }
    assert.equal((await t.tool.handler({ path: `${ROOT}\\bob\\a.txt`, to: 'mac' }, turnOf(ALICE))).reason, 'denied');
    // bob 的会话拿到的是他自己的，和 alice 不一样
    assert.equal((await t.tool.handler({ path: `${ROOT}\\bob\\a.txt` }, turnOf('bob'))).result, '/Volumes/bob/a.txt');
    assert.equal((await t.tool.handler({ path: `${ROOT}\\${ALICE}\\a.txt` }, turnOf('bob'))).ok, false);
    // 主机会话：什么都不拦，也没有成员的规则
    const host = (await t.tool.handler({}, ADMIN_TURN)).rules.map((r) => r.rule);
    assert.ok(host.some((x) => x.startsWith(ROOT + ' ')));
    assert.ok(!host.some((x) => /alice/.test(x)));
    assert.equal((await t.tool.handler({ path: `${ROOT}\\bob\\a.txt` }, ADMIN_TURN)).result, '/Volumes/users/bob/a.txt');
  } finally { await t.done(); }
});

test('成员会话能不能用换算工具：when 按每个会话判断；「成员也给」关着时只有成员总规则生效才有', async () => {
  const on = await boot({ config: cfg({ members: false }) });
  try {
    assert.equal(on.tool.who, 'members');
    await on.reg.options[0].fn(turnOf(ALICE));   // 等计划器就绪
    assert.equal(on.tool.when(turnOf(ALICE)), true, '成员总规则生效：成员有');
    const mine = (await on.tool.handler({}, turnOf(ALICE))).rules.map((r) => r.rule);
    assert.deepEqual(mine, [`${ROOT}\\${ALICE} ↔ /Volumes/${ALICE}`, `\\\\nas\\s\\users\\${ALICE} ↔ /Volumes/${ALICE}`], '「成员也给」关着：没有管理员的规则');
  } finally { await on.done(); }
  const off = await boot({ config: cfg({ members: false, memberRule: { enabled: false, mac: '', wide: false }, mappings: [{ server: 'D:\\work', mac: '/Volumes/work' }] }) });
  try {
    await off.reg.options[0].fn(ADMIN_TURN);
    assert.equal(off.tool.when(turnOf(ALICE)), false);
    assert.equal(off.tool.when(ADMIN_TURN), true);
    assert.equal(await off.reg.options[0].fn(turnOf(ALICE)), undefined);
  } finally { await off.done(); }
});

test('成员的提示：有自己的工作目录那一行，没有别人的目录；换算结果带 macMounted', async () => {
  const t = await boot({ config: cfg({ mappings: [{ server: ROOT + '\\bob', mac: '/Volumes/bobs' }, { server: 'D:\\work', mac: '/Volumes/work' }] }) });
  try {
    const h = (await t.reg.options[0].fn({ ctx: { kind: 'user', user: ALICE }, sessionId: 's' })).append;
    assert.match(h, new RegExp(`你的工作目录 D:\\\\bridge\\\\users\\\\${ALICE} 在你的 Mac 上是 /Volumes/${ALICE}（\\.bridge 不在 Mac 上用）`));
    assert.match(h, /D:\\work ↔ \/Volumes\/work/);
    assert.doesNotMatch(h, /bob/);
    const r = await t.tool.handler({ path: `${ROOT}\\${ALICE}\\a` }, turnOf(ALICE));
    assert.equal(r.macMounted, null, '还没有他的 Mac 的上报');
    const w = await t.tool.handler({ path: 'D:\\work\\a' }, turnOf(ALICE));
    assert.equal(w.macMounted, undefined, '别的规则不带这个字段');
    // 主机的提示照旧：全部规则，没有成员那一行
    const hh = (await t.reg.options[0].fn({ ctx: { kind: 'admin' }, sessionId: 's' })).append;
    assert.match(hh, /bob ↔ \/Volumes\/bobs/);
    assert.doesNotMatch(hh, /你的工作目录/);
  } finally { await t.done(); }
});

test('读不到 usersRoot：成员会话一条规则都换不出，状态块报 error', async () => {
  const t = await boot({ core: { usersRootInfo: async () => null, listAccounts: async () => ACCOUNTS }, config: cfg({ mappings: [{ server: 'D:\\work', mac: '/Volumes/work' }] }) });
  try {
    await t.reg.options[0].fn(turnOf(ALICE));
    assert.equal((await t.tool.handler({ path: 'D:\\work\\a' }, turnOf(ALICE))).reason, 'denied');
    assert.deepEqual((await t.tool.handler({}, turnOf(ALICE))).rules, []);
    const h = (await t.reg.options[0].fn(turnOf(ALICE)))?.append || '';
    assert.doesNotMatch(h, /你的工作目录/);
    assert.equal((await t.tool.handler({ path: 'D:\\work\\a' }, ADMIN_TURN)).result, '/Volumes/work/a', '主机不受影响');
    const st = await t.reg.status();
    assert.equal(st.tone, 'error');
    assert.match(JSON.stringify(st), /读不到成员目录的位置/);
    const p = await (await t.call(TA, 'GET', 'mounts')).json();
    assert.deepEqual(p.items, []);
  } finally { await t.done(); }
});

test('配置热更新：memberRule / automount 原地生效；members / hint / packageDir 仍然整个重启', async () => {
  const t = await boot();
  try {
    const cur = cfg();
    const up = t.reg.onConfig[0];
    assert.equal(up({ ...cur, memberRule: { enabled: true, mac: '/Volumes/x/{账号}', wide: false } }, cur), true);
    assert.equal(up({ ...cur, automount: false }, cur), true);
    assert.equal(up({ ...cur, members: false }, cur), false);
    assert.equal(up({ ...cur, hint: false }, cur), false);
    assert.equal(up({ ...cur, packageDir: 'D:\\pk' }, cur), false);
    // 热更新之后计划跟着变：automount 关了，成员清单为空
    up({ ...cur, automount: false }, cur);
    assert.deepEqual((await (await t.call(TA, 'GET', 'mounts')).json()).items, []);
  } finally { await t.done(); }
});

test('设备通道：成员的 Mac 拿自己的清单，管理员的 Mac 拿管理员清单；计划变了对取过清单的设备推 mounts 任务', async () => {
  const t = await boot({ config: cfg({ mappings: [{ server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1' }] }), locs: { '\\\\nas\\Projects\\p1': UL('nas', 'Projects', ['p1']) } });
  try {
    await t.reg.options[0].fn(turnOf(ALICE));
    const mine = await (await t.call(TA, 'GET', 'mounts')).json();
    assert.equal(mine.role, 'member');
    assert.equal(mine.items[0].mountPoint, `/Volumes/${ALICE}`);
    assert.equal(mine.items[0].auth, 'bridge');
    assert.equal(mine.credential, null, '管理员还没配凭据');
    const bob = await (await t.call(TB, 'GET', 'mounts')).json();
    assert.equal(bob.items[0].mountPoint, '/Volumes/bob');
    const adm = await (await t.call(TH, 'GET', 'mounts')).json();
    assert.equal(adm.role, 'admin');
    assert.equal(adm.items[0].mountPoint, '/Volumes/Projects');
    assert.equal(adm.items[0].auth, 'keychain');
    // 管理员配了凭据：长轮询等防抖刷新后收到 credential-changed 任务，不靠死等固定毫秒数
    await t.app.actions.setCred({ kind: 'admin' }, { args: { values: { user: 'bridge-member', password: PASSWORD, domain: '' } }, state: {} });
    const tasks = await (await t.call(TA, 'GET', 'tasks?wait=5')).json();
    assert.deepEqual(tasks.tasks, [{ type: 'mounts', reason: 'credential-changed' }]);
  } finally { await t.done(); }
});

test('凭据全链路：管理员在应用里存 → 成员的 Mac 取清单拿到 rev → 加密取凭据 → 解得开；线上、日志、状态块、应用页面里都没有密码', async () => {
  const t = await boot();
  try {
    await t.reg.options[0].fn(turnOf(ALICE));
    const set = await t.app.actions.setCred({ kind: 'admin' }, { args: { values: { user: 'bridge-member', password: PASSWORD, domain: '' } }, state: {} });
    assert.equal(set.toast, '凭据已保存');
    const plan = await (await t.call(TA, 'GET', 'mounts')).json();
    assert.equal(plan.credential.host, 'nas');
    const k = crypto.generateKeyPairSync('x25519');
    const pub = k.publicKey.export({ format: 'jwk' }).x;
    const r = await t.call(TA, 'POST', 'credential', { v: 1, rev: plan.credential.rev, pub });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const text = await r.text();
    assert.deepEqual(openSealed({ body: JSON.parse(text), clientPrivate: k.privateKey }), { user: 'bridge-member', password: PASSWORD, domain: '' });
    // 主机的 Mac 不能取；停用的账号取不到
    assert.equal((await t.call(TH, 'POST', 'credential', { v: 1, rev: plan.credential.rev, pub })).status, 403);
    // 各处都没有密码
    const st = await t.reg.status();
    const view = await t.app.view({ kind: 'admin' }, { state: { tab: 'members' } });
    const all = [text.replace(/"data":"[^"]*"/, ''), JSON.stringify(st), JSON.stringify(view), t.reg.logs.join('\n'), JSON.stringify(plan), JSON.stringify(set)].join('\n');
    assert.doesNotMatch(all, /SECRETPW|p a"s|中文/);
    assert.match(t.reg.logs.join('\n'), /已向成员 alice-7k3m 的设备 Alice-Mac 下发 NAS 凭据/);
    // 下发记录进了状态表的「凭据」列
    assert.match(JSON.stringify(view), /刚刚下发过/);
  } finally { await t.done(); }
});

test('凭据：不支持加密存储时拒绝保存，不退回明文', async () => {
  const t = await boot({ secrets: null });
  try {
    const r = await t.app.actions.setCred({ kind: 'admin' }, { args: { values: { user: 'u', password: PASSWORD } }, state: {} });
    assert.match(r.toast, /不支持加密保存/);
    assert.equal(JSON.stringify(r).includes('SECRETPW'), false);
    assert.equal(t.ctx.store.get('cred', null), null);
  } finally { await t.done(); }
});

test('停用的账号取不到凭据（即使设备令牌还有效）；设备不在线也取不到', async () => {
  const t = await boot({ accounts: [{ ...ACCOUNTS[0], disabled: true }, ACCOUNTS[1]] });
  try {
    await t.app.actions.setCred({ kind: 'admin' }, { args: { values: { user: 'u', password: 'pw' } }, state: {} });
    const rev = t.ctx.store.get('cred').rev;
    const k = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
    const r = await t.call(TA, 'POST', 'credential', { v: 1, rev, pub: k });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, 'not-member-device');
  } finally { await t.done(); }
  const off = await boot({ devices: (who) => (who?.user === ALICE ? [{ ...MAC_A, online: false }] : []) });
  try {
    await off.app.actions.setCred({ kind: 'admin' }, { args: { values: { user: 'u', password: 'pw' } }, state: {} });
    const rev = off.ctx.store.get('cred').rev;
    const k = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
    const r = await off.call(TA, 'POST', 'credential', { v: 1, rev, pub: k });
    assert.equal((await r.json()).code, 'not-mac-device');
  } finally { await off.done(); }
});

test('状态块：成员工作空间、NAS 凭据两行；wide 开着时 warn；完全信任档看得到 .bridge 只是提示', async () => {
  const t = await boot();
  try {
    await t.reg.options[0].fn(turnOf(ALICE));
    let st = await t.reg.status();
    assert.match(st.items.find((i) => i.label === '成员工作空间').value, /已启用，0 人已挂上，2 人有问题/);
    assert.equal(st.items.find((i) => i.label === 'NAS 凭据').value, '还没有设置');
    await t.app.actions.setCred({ kind: 'admin' }, { args: { values: { user: 'u', password: 'pw' } }, state: {} });
    st = await t.reg.status();
    assert.equal(st.items.find((i) => i.label === 'NAS 凭据').value, '已设置（不显示内容）');
    // alice 的 Mac 报来已挂上、看得到 .bridge
    const plan = await (await t.call(TA, 'GET', 'mounts')).json();
    await t.call(TA, 'POST', 'report', { v: 1, role: 'member', client: { version: '1' }, automount: { planRev: plan.rev, credRev: plan.credential.rev, items: [{ id: plan.items[0].id, state: 'ok', how: 'mounted', bridgeDirVisible: true }] }, errors: [] });
    st = await t.reg.status();
    assert.equal(st.tone, 'ok', '完全信任档看得到 .bridge 不再是警告');
    assert.doesNotMatch(st.text, /\.bridge/);
    const view = JSON.stringify(await t.app.view({ kind: 'admin' }, { state: { tab: 'members' } }));
    assert.doesNotMatch(view, /绕过档位和额度/);
    assert.match(view, /不用处理/);
    // wide
    const w = await boot({ config: cfg({ memberRule: { enabled: true, mac: '/Volumes/s/users/{账号}', wide: true } }) });
    try {
      await w.reg.options[0].fn(turnOf(ALICE));
      const ws = await w.reg.status();
      assert.equal(ws.tone, 'warn');
      assert.match(ws.text, /允许成员的 Mac 挂上整个共享/);
    } finally { await w.done(); }
  } finally { await t.done(); }
});

test('translate?as=<账号 id>：管理员预览某个成员会话的规则和换算（只有主机能调）', async () => {
  const t = await boot({ config: cfg({ mappings: [{ server: ROOT, mac: '/Volumes/users' }] }) });
  try {
    await t.reg.options[0].fn(turnOf(ALICE));
    const route = t.reg.routes.get('GET /api/plugin/mac-client/translate');
    const run = async (qs, auth = 'Bearer host') => {
      let status = 0; let body = '';
      const res = { writeHead: (s) => { status = s; }, end: (b) => { body = b; } };
      await route({ headers: { authorization: auth } }, res, new URL('http://x/?' + qs));
      return { status, json: body ? JSON.parse(body) : null };
    };
    const own = await run(`as=${ALICE}&path=${encodeURIComponent(ROOT + '\\' + ALICE + '\\x')}`);
    assert.equal(own.json.result, `/Volumes/${ALICE}/x`);
    assert.equal(own.json.as, ALICE);
    const other = await run(`as=${ALICE}&path=${encodeURIComponent(ROOT + '\\bob\\x')}`);
    assert.equal(other.json.reason, 'denied');
    const list = await run(`as=${ALICE}`);
    assert.ok(list.json.rules.every((r) => !/bob/.test(r.rule)));
    assert.equal((await run(`as=${ALICE}`, 'Bearer nope')).status, 0, '不是主机：ctx.http.host 已经回了 403');
    assert.equal((await run('as=../x')).status, 400);
    // 不带 as：主机自己的视角，没有围栏
    assert.equal((await run('path=' + encodeURIComponent(ROOT + '\\bob\\x'))).json.result, '/Volumes/users/bob/x');
  } finally { await t.done(); }
});

test('translate?as=：普通档、待确认（trustPending）的账号预览不出成员规则（他们的 Mac 不挂 NAS）；账号表里没有的 id 也不给', async () => {
  const accounts = [...ACCOUNTS,
    { id: 'carol-9x', name: 'carol', disabled: false, tier: 'user', service: false },
    { id: 'pend-1x', name: 'pend', disabled: false, tier: 'pro', service: false, trustPending: true }];
  const t = await boot({ accounts });
  try {
    await t.reg.options[0].fn(turnOf(ALICE));
    const route = t.reg.routes.get('GET /api/plugin/mac-client/translate');
    const run = async (qs) => {
      let body = '';
      const res = { writeHead: () => {}, end: (b) => { body = b; } };
      await route({ headers: { authorization: 'Bearer host' } }, res, new URL('http://x/?' + qs));
      return JSON.parse(body);
    };
    assert.ok((await run(`as=${ALICE}`)).rules.length >= 1, '完全信任档有');
    for (const id of ['carol-9x', 'pend-1x', 'nobody-1x']) assert.deepEqual((await run(`as=${id}`)).rules, [], id);
  } finally { await t.done(); }
});

test('成员的上报只存最小形态；管理员的 Mac 报来的挂载状态进「已保存的对照」的小标签', async () => {
  const t = await boot({
    config: cfg({ mappings: [{ server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1', device: HOST_MAC.id }] }),
    locs: { '\\\\nas\\Projects\\p1': UL('nas', 'Projects', ['p1']) },
  });
  try {
    await t.reg.options[0].fn(ADMIN_TURN);
    const adm = await (await t.call(TH, 'GET', 'mounts')).json();
    const rep = { v: 1, client: { version: '1' }, host: { names: ['Mac-mini'], addrs: [] }, fileSharing: { on: true }, shares: [], mounts: [], errors: [], automount: { planRev: adm.rev, credRev: '', items: [{ id: adm.items[0].id, state: 'auth-needed' }] } };
    assert.equal((await t.call(TH, 'POST', 'report', rep)).status, 200);
    const tree = JSON.stringify(await t.app.view({ kind: 'admin' }, { state: {} }));
    assert.match(tree, /自动挂载：MacBook 需要先在访达里连一次并记住密码/);
    const m = await t.call(TA, 'POST', 'report', { v: 1, role: 'member', client: { version: '1' }, host: { names: ['SecretHost'] }, automount: { planRev: 'a'.repeat(16), items: [] }, errors: [] });
    assert.equal(m.status, 200);
    assert.doesNotMatch(JSON.stringify([...t.ctx.store.get('mreports', {}) ? Object.values(t.ctx.store.get('mreports')) : []]), /SecretHost/);
  } finally { await t.done(); }
});
