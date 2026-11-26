// 插件接线：NAS 连不上 / Mac 没挂上时拦下会话、换算工具拒绝给路径、普通档不挂载、通知与标红（用假的 ctx，不起 bridge）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setup } from './setup.mjs';

const ROOT = 'D:\\bridge\\users';
const SYS = ROOT + '\\_system';
const ALICE = 'alice-7k3m';
const HOST_MAC = { id: 'd-host', name: 'MacBook', online: true, os: 'Darwin 24.1.0', caps: ['shell'] };
const MAC_A = { id: 'd-alice', name: 'Alice-Mac', online: true, os: 'Darwin 24.1.0', caps: ['shell'] };
const ACCOUNTS = [
  { id: ALICE, name: 'alice', disabled: false, tier: 'pro', service: false },
  { id: 'carol-9x', name: 'carol', disabled: false, tier: 'user', service: false },
];
const UL = (host, share, segs = []) => ({ kind: 'unc', unc: { host, share, segs }, uncText: `\\\\${host}\\${share}`, via: 'symlink', reachable: true, hostAddrs: ['192.0.2.6'] });
const LOCS = {
  [ROOT]: UL('nas', 's', ['users']), [SYS]: UL('nas', 's', ['users', '_system']),
  [ROOT + '\\' + ALICE]: UL('nas', 's', ['users', ALICE]), [ROOT + '\\carol-9x']: UL('nas', 's', ['users', 'carol-9x']),
  '\\\\nas\\Projects\\p1': UL('nas', 'Projects', ['p1']),
};
const MAP = [{ server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1' }];
const TA = 'A'.repeat(32);
const TC = 'C'.repeat(32);
const TH = 'H'.repeat(32);
const ADMIN = { kind: 'admin', sandbox: false, tier: 'admin', shell: true };
const ALICE_CTX = { kind: 'user', user: ALICE, tier: 'pro', shell: true };
const CAROL_CTX = { kind: 'user', user: 'carol-9x', tier: 'user', shell: false };
const NAS_TEXT = '工作空间所在的 NAS 无法访问，请管理员检查';

function fakeCtx(dataDir, over = {}) {
  const reg = { options: [], tools: [], hooks: [], routes: new Map(), middleware: [], status: null, logs: [], onConfig: [], apps: [], disposers: [], notes: [], opsCalls: [], setConfigs: [] };
  const store = new Map();
  const ctx = {
    id: 'mac-client', dataDir, runtime: {}, has: () => true,
    log: (...a) => reg.logs.push(a.join(' ')), warn: (...a) => reg.logs.push(a.join(' ')),
    ops: {
      call: async (name, args, opts) => {
        reg.opsCalls.push(name);
        // 与核心 ops-call.mjs 的 NAME_RE 一致：操作名要带点（单字的 whoami 在真实核心上恒抛 bad_args）
        if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(name)) throw Object.assign(new Error('bad_args'), { code: 'bad_args' });
        if (name === 'devices.list') return { devices: over.devices ? over.devices(opts?.who) : [] };
        throw new Error('unexpected op ' + name);
      },
    },
    claude: { options: (fn, opts) => reg.options.push({ fn, opts }), ...(over.noHook ? {} : { hook: (event, fn, opts) => reg.hooks.push({ event, fn, opts }) }) },
    tools: { add: (spec) => reg.tools.push(spec) },
    route: (method, p, handler) => { for (const m of [].concat(method)) reg.routes.set(m + ' ' + p, handler); },
    router: { use: (fn, opts) => reg.middleware.push({ fn, opts }) },
    status: Object.assign((fn) => { reg.status = fn; }, { refresh: () => {} }),
    onConfig: (fn) => reg.onConfig.push(fn),
    onDispose: (fn) => reg.disposers.push(fn),
    ui: { app: (spec) => reg.apps.push(spec), refresh: () => {} },
    action: () => {}, notify: (n) => { reg.notes.push(n); return { sent: true }; },
    setConfig: async (p) => { reg.setConfigs.push(p); },
    store: { get: (k, d) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : d), set: (k, v) => store.set(k, JSON.parse(JSON.stringify(v))), delete: (k) => store.delete(k) },
    http: {
      user: () => ({ kind: 'user' }), host: () => ({ kind: 'admin' }),
      json: (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); },
      text: (res, status, s) => { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(String(s)); },
      body: (req) => new Promise((resolve) => { let t = ''; req.on('data', (c) => { t += c; }); req.on('end', () => resolve(t ? JSON.parse(t) : {})); }),
    },
  };
  return { ctx, reg };
}

const files = () => { const m = new Map(); return { readSecrets: (d) => JSON.parse(m.get(d) || '{}'), writeSecrets: (d, v) => m.set(d, JSON.stringify(v)) }; };
const cfg = (over = {}) => ({ mappings: MAP, hint: true, members: false, packageDir: '', automount: true, memberRule: { enabled: true, mac: '/Volumes/{账号}', wide: false }, ...over });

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
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-guard-'));
  const { ctx, reg } = fakeCtx(dataDir, { devices: (who) => (who?.user === ALICE ? [MAC_A] : who?.user ? [] : [HOST_MAC]), ...over });
  const down = new Set(over.down || []);
  const core = { usersRootInfo: async () => ({ root: ROOT, system: SYS }), listAccounts: async () => (over.accounts || ACCOUNTS).map((a) => ({ ...a, tier: (over.tiers && over.tiers[a.id]) || a.tier })) };
  const deviceAuth = async (tok) => ({
    [TA]: { ok: true, device: { id: MAC_A.id, name: MAC_A.name, owner: 'u:' + ALICE } },
    [TC]: { ok: true, device: { id: 'd-carol', name: 'Carol-Mac', owner: 'u:carol-9x' } },
    [TH]: { ok: true, device: { id: HOST_MAC.id, name: HOST_MAC.name, owner: 'admin' } },
  })[tok] || { ok: false, status: 401, body: { error: 'x' } };
  const secrets = files();
  const api = setup(ctx, over.config || cfg(), {
    sessionLink: async () => over.link, healthIntervalMs: 0, probe: async (scope) => (down.has(scope.share) || down.has('*') ? 'down' : 'ok'),
    isHost: async (w) => w?.kind === 'admin', core, secrets, plannerIntervalMs: 0, deviceAuth,
    locate: async (p) => LOCS[p] ?? { kind: 'invalid', code: 'not-found' }, serverIdentity: () => ({ names: ['SRV'], addrs: ['192.0.2.5'] }),
  });
  await api.planner.ready;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    for (const { fn } of reg.middleware) { if ((await fn(req, res, url)) === false) return; }
    res.writeHead(410); res.end('core');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (token, method, p, body) => httpReq(`${base}/d/${token}/client/mac/${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const done = async () => { reg.disposers.forEach((f) => f()); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); rmSync(dataDir, { recursive: true, force: true }); };
  const hook = reg.hooks.find((h) => h.event === 'UserPromptSubmit');
  const tool = reg.tools[0];
  const submit = (identity, cwd) => hook.fn({ hook_event_name: 'UserPromptSubmit', cwd, prompt: 'hi' }, { ctx: identity, cwd: identity.cwd || '', sessionId: 's-1' });
  return { ...api, ctx, reg, call, done, down, hook, tool, submit, app: reg.apps[0] };
}

test('钩子只登记一个：UserPromptSubmit，成员的会话也过（who: members）；没有钩子能力时不报错，只记一句日志', async () => {
  const t = await boot();
  try {
    assert.equal(t.reg.hooks.length, 1);
    assert.equal(t.hook.opts.who, 'members');
    assert.ok(t.hook.opts.timeout <= 10_000);
  } finally { await t.done(); }
  const n = await boot({ noHook: true });
  try {
    assert.equal(n.hook, undefined);
    assert.match(n.reg.logs.join('\n'), /没有钩子能力/);
    assert.match(JSON.stringify(await n.reg.status()), /不可用：这台 bridge 没有钩子能力/);
  } finally { await n.done(); }
});

test('NAS 通：不拦；工作目录不在网络位置上：不拦', async () => {
  const t = await boot();
  try {
    assert.equal(await t.submit(ADMIN, '\\\\nas\\Projects\\p1\\sub'), undefined);
    assert.equal(await t.submit(ALICE_CTX, ROOT + '\\' + ALICE), undefined);
    t.down.add('*');
    assert.equal(await t.submit(ADMIN, 'E:\\local\\work'), undefined, '本机盘的目录不归 NAS 管');
  } finally { await t.done(); }
});

test('NAS 连不上：管理员的项目在不通的规则前缀下、成员目录在不通的 usersRoot 下，都拦，回约定的中文；别的位置照常', async () => {
  const t = await boot({ down: ['\\\\nas\\Projects'] });
  try {
    const a = await t.submit(ADMIN, '\\\\nas\\Projects\\p1\\sub');
    assert.deepEqual(a, { block: true, reason: NAS_TEXT });
    assert.equal(await t.submit(ALICE_CTX, ROOT + '\\' + ALICE), undefined, '成员目录在另一个共享上，通');
  } finally { await t.done(); }
});

test('NAS 连不上（成员目录所在的共享）：成员的会话被拦，普通档也一样；NAS 恢复后（缓存过期）放行', async () => {
  const t = await boot();
  try {
    t.down.add('\\\\nas\\s');
    await t.health.tick();   // 后台一轮探测，刷新缓存
    assert.deepEqual(await t.submit(ALICE_CTX, ROOT + '\\' + ALICE + '\\proj'), { block: true, reason: NAS_TEXT });
    assert.deepEqual(await t.submit(CAROL_CTX, ROOT + '\\carol-9x'), { block: true, reason: NAS_TEXT });
    assert.equal(await t.submit(ADMIN, '\\\\nas\\Projects\\p1'), undefined);
    t.down.clear();
    await t.health.tick();
    assert.equal(await t.submit(ALICE_CTX, ROOT + '\\' + ALICE), undefined);
  } finally { await t.done(); }
});

test('配置里 guard 关掉（热更新）：不拦；打开又拦', async () => {
  const t = await boot({ down: ['*'] });
  try {
    const cur = cfg();
    assert.deepEqual(await t.submit(ADMIN, '\\\\nas\\Projects\\p1'), { block: true, reason: NAS_TEXT });
    assert.equal(t.reg.onConfig[0]({ ...cur, guard: false }, cur), true);
    assert.equal(await t.submit(ADMIN, '\\\\nas\\Projects\\p1'), undefined);
    assert.equal(t.reg.onConfig[0]({ ...cur, guard: true }, { ...cur, guard: false }), true);
    assert.deepEqual(await t.submit(ADMIN, '\\\\nas\\Projects\\p1'), { block: true, reason: NAS_TEXT });
  } finally { await t.done(); }
});

test('探测自己出错：不拦', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-guard-'));
  const { ctx, reg } = fakeCtx(dataDir, { devices: () => [] });
  const api = setup(ctx, cfg(), {
    sessionLink: async () => undefined, healthIntervalMs: 0, probe: async () => { throw new Error('探测坏了'); }, isHost: async () => true,
    core: { usersRootInfo: async () => ({ root: ROOT, system: SYS }), listAccounts: async () => ACCOUNTS }, secrets: files(), plannerIntervalMs: 0,
    locate: async (p) => LOCS[p] ?? { kind: 'invalid', code: 'not-found' }, serverIdentity: () => ({ names: [], addrs: [] }),
  });
  try {
    await api.planner.ready;
    const hook = reg.hooks[0];
    assert.equal(await hook.fn({ cwd: '\\\\nas\\Projects\\p1' }, { ctx: ADMIN, sessionId: 's' }), undefined);
  } finally { reg.disposers.forEach((f) => f()); rmSync(dataDir, { recursive: true, force: true }); }
});

// ── Mac 上该挂的盘没挂上 ──
async function mountedState(t, token, state) {
  const plan = await (await t.call(token, 'GET', 'mounts')).json();
  const id = plan.items[0].id;
  const body = token === TH
    ? { v: 1, client: { version: '1' }, host: { names: ['m'], addrs: [] }, fileSharing: { on: true }, shares: [], mounts: [], errors: [], automount: { planRev: plan.rev, credRev: '', items: [{ id, state }] } }
    : { v: 1, role: 'member', client: { version: '1' }, errors: [], automount: { planRev: plan.rev, credRev: plan.credential?.rev || '', items: [{ id, state }] } };
  const r = await t.call(token, 'POST', 'report', body);
  assert.equal(r.status, 200);
}

test('Mac 没挂上（管理员）：会话连着这台 Mac、工作目录对应的盘报 host-unreachable → 拦，点名共享；挂着就放行', async () => {
  const t = await boot({ link: HOST_MAC.id });
  try {
    assert.equal(await t.submit(ADMIN, '\\\\nas\\Projects\\p1\\a'), undefined, '还没有上报：没证据，不拦');
    await mountedState(t, TH, 'host-unreachable');
    assert.deepEqual(await t.submit(ADMIN, '\\\\nas\\Projects\\p1\\a'), { block: true, reason: '这台 Mac 上 Projects 未挂载，请检查 NAS 或联系管理员' });
    assert.equal(await t.submit(ADMIN, 'E:\\local'), undefined, '不在规则里的目录不受影响');
  } finally { await t.done(); }
  const ok = await boot({ link: HOST_MAC.id });
  try {
    await mountedState(ok, TH, 'ok');
    assert.equal(await ok.submit(ADMIN, '\\\\nas\\Projects\\p1\\a'), undefined);
  } finally { await ok.done(); }
  const none = await boot({ link: 'none' });
  try {
    await mountedState(none, TH, 'pending');
    assert.equal(await none.submit(ADMIN, '\\\\nas\\Projects\\p1\\a'), undefined, '会话没连 Mac');
  } finally { await none.done(); }
});

test('换算工具：目标在 Mac 上、而上报说没挂上 → 拒绝给路径，回「NAS 未挂载」，不带 result；挂着或没证据照常给；换回服务端路径不受影响', async () => {
  const t = await boot();
  try {
    const p = '\\\\nas\\Projects\\p1\\a.txt';
    assert.equal((await t.tool.handler({ path: p, to: 'mac' }, { ctx: ADMIN, sessionId: 's' })).result, '/Volumes/Projects/p1/a.txt', '没证据：照常给');
    await mountedState(t, TH, 'auth-failed');
    const r = await t.tool.handler({ path: p, to: 'mac' }, { ctx: ADMIN, sessionId: 's' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'not-mounted');
    assert.equal(r.mounted, false);
    assert.match(r.message, /^NAS 未挂载，请管理员检查/);
    assert.match(r.message, /不要改用别的目录/);
    assert.equal(r.result, undefined);
    assert.equal(JSON.stringify(r).includes('/Volumes/Projects'), false, '不给任何 Mac 路径');
    const back = await t.tool.handler({ path: '/Volumes/Projects/p1/a.txt', to: 'server' }, { ctx: ADMIN, sessionId: 's' });
    assert.equal(back.ok, true);
  } finally { await t.done(); }
});

test('换算工具（成员，完全信任档）：自己的目录对应的盘没挂上 → 拒绝；挂着时带 macMounted: true', async () => {
  const t = await boot({ link: MAC_A.id, config: cfg({ mappings: [] }) });
  try {
    const turn = { ctx: ALICE_CTX, sessionId: 's' };
    const p = ROOT + '\\' + ALICE + '\\a';
    assert.equal((await t.tool.handler({ path: p, to: 'mac' }, turn)).macMounted, null);
    await mountedState(t, TA, 'host-unreachable');
    const r = await t.tool.handler({ path: p, to: 'mac' }, turn);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'not-mounted');
    assert.equal(r.result, undefined);
  } finally { await t.done(); }
  const ok = await boot({ link: MAC_A.id, config: cfg({ mappings: [] }) });
  try {
    await mountedState(ok, TA, 'ok');
    const r = await ok.tool.handler({ path: ROOT + '\\' + ALICE + '\\a', to: 'mac' }, { ctx: ALICE_CTX, sessionId: 's' });
    assert.equal(r.result, `/Volumes/${ALICE}/a`);
    assert.equal(r.macMounted, true);
  } finally { await ok.done(); }
});

// ── 档位 ──
test('档位：完全信任档成员的 Mac 有清单；普通档的清单为空、凭据 403 tier-not-allowed；降档后下一次请求就按新档位', async () => {
  const tiers = { [ALICE]: 'pro' };
  const t = await boot({ tiers, config: cfg({ mappings: [] }) });
  try {
    await t.app.actions.setCred({ kind: 'admin' }, { args: { values: { user: 'nasuser', password: 'pw-x' } }, state: {} });
    const mine = await (await t.call(TA, 'GET', 'mounts')).json();
    assert.equal(mine.items.length, 1);
    const carol = await (await t.call(TC, 'GET', 'mounts')).json();
    assert.deepEqual(carol.items, []);
    assert.equal(carol.credential, null);
    assert.equal(carol.drain, true, '经 HTTP 响应带显式的 drain / reason');
    assert.equal(carol.reason, 'tier-not-allowed');
    assert.equal('drain' in mine, false);
    const pub = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
    const rev = t.ctx.store.get('cred').rev;
    const denied = await t.call(TC, 'POST', 'credential', { v: 1, rev, pub });
    assert.equal(denied.status, 403);
    const body = await denied.json();
    assert.equal(body.code, 'tier-not-allowed');
    assert.equal(JSON.stringify(body).includes('pw-x'), false);
    // 降档：alice 的下一次取清单就是空的（档位不缓存），凭据也拒绝
    tiers[ALICE] = 'user';
    const down = await t.planner.planOf({ id: 'd-alice', owner: 'u:' + ALICE, name: 'Alice-Mac' });
    assert.deepEqual(down.items, []);
    const again = await t.call(TA, 'POST', 'credential', { v: 1, rev, pub });
    assert.equal((await again.json()).code, 'tier-not-allowed');
    assert.deepEqual(t.reg.opsCalls.filter((n) => !n.includes('.')), [], '档位读账号库，不调任何不带点的操作名（whoami）');
  } finally { await t.done(); }
});

test('档位：成员状态表里普通档那行是「普通档：不需要挂载」；普通档成员的会话没有成员规则也没有提示里的工作目录行', async () => {
  const t = await boot({ config: cfg({ mappings: [] }), devices: (who) => (who?.user === ALICE ? [MAC_A] : who?.user === 'carol-9x' ? [{ ...MAC_A, id: 'd-carol', name: 'Carol-Mac' }] : [HOST_MAC]) });
  try {
    const view = JSON.stringify(await t.app.view({ kind: 'admin' }, { state: { tab: 'members' } }));
    assert.match(view, /普通档：不需要挂载/);
    const carolTurn = { ctx: { ...CAROL_CTX }, sessionId: 's' };
    assert.equal(t.tool.when(carolTurn), false, '普通档成员没有换算工具（成员总规则对他不生效）');
    const hint = await t.reg.options[0].fn(carolTurn);
    assert.equal(hint, undefined);
    assert.equal(t.tool.when({ ctx: ALICE_CTX, sessionId: 's' }), true);
  } finally { await t.done(); }
});

// ── 通知与标红 ──
test('NAS 连不上：连着两轮探测不通才通知一次（去抖），状态块和配对页标红；恢复后通知「已恢复」一次，红色撤掉；对照表原样', async () => {
  const t = await boot();
  try {
    t.down.add('\\\\nas\\Projects');
    await t.health.tick();
    assert.equal(t.reg.notes.length, 0);
    let st = await t.reg.status();
    assert.equal(st.tone, 'error');
    assert.match(st.text, /NAS 连不上：\\\\nas\\Projects/);
    assert.equal(st.items.find((i) => i.label === 'NAS 连不上').tone, 'error');
    const view = await t.app.view({ kind: 'admin' }, { state: { tab: 'members' } });
    assert.ok(JSON.stringify(view).includes('NAS 连不上'));
    assert.ok(view.some((b) => b.type === 'text' && b.tone === 'error'));
    await t.health.tick();
    await t.health.tick();
    assert.equal(t.reg.notes.length, 1, '同一原因不刷屏');
    assert.equal(t.reg.notes[0].level, 'error');
    assert.match(t.reg.notes[0].title, /NAS 连不上/);
    t.down.clear();
    await t.health.tick();
    assert.equal(t.reg.notes.length, 2);
    assert.match(t.reg.notes[1].title, /已恢复/);
    st = await t.reg.status();
    assert.notEqual(st.tone, 'error');
    assert.equal(st.items.some((i) => i.label === 'NAS 连不上'), false);
    assert.equal(t.reg.setConfigs.length, 0, '没有自动改过配置（对照表、成员规则原样）');
  } finally { await t.done(); }
});
