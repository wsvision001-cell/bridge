// 插件的接线：用一个假的 ctx 记下登记了什么，再按 bridge 的调法去调——不用起 bridge，也不碰核心。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setup as realSetup, packageDirOf } from './setup.mjs';
import { macHint } from './hint.mjs';
import { targetsOf, isMacDevice, rulesFor } from './devices.mjs';
import { normalizeRules } from './paths.mjs';

// 单测里一律注入假的核心信息和定位：真的会去读核心的 config 模块、起 net use 子进程
const CORE = {
  usersRootInfo: async () => ({ root: 'D:\\bridge\\users', system: 'D:\\bridge\\users\\_system' }),
  listAccounts: async () => [{ id: 'u-1', name: 'u1', disabled: false, tier: 'user', service: false }],
};
const setup = (ctx, config, deps = {}) => realSetup(ctx, config, { core: CORE, locate: async () => ({ kind: 'invalid', code: 'not-found' }), secrets: null, plannerIntervalMs: 0, ...deps });

const MAC = { id: 'd-aaaaaa', name: 'MacBook', online: true, os: 'Darwin 24.1.0', caps: ['shell', 'fs', 'pty'] };
const WIN = { id: 'd-bbbbbb', name: 'PC', online: true, os: 'Windows_NT 10.0.26100', caps: ['shell', 'fs', 'desktop'] };
const MAC_OFF = { id: 'd-cccccc', name: 'mini', online: false, os: 'Darwin 24.1.0', caps: [] };

const MAPPINGS = [
  { server: 'D:\\work', mac: '/Volumes/work' },
  { server: '\\\\nas\\share', mac: '/Volumes/share', device: 'MacBook' },
  { server: 'E:\\other', mac: '/Volumes/other', device: 'd-zzzzzz' },   // 别人的设备
];

function fakeCtx({ devices = [], dataDir, runtime = {} }) {
  const reg = { options: [], tools: [], routes: new Map(), middleware: [], status: null, logs: [], listenReads: 0, onConfig: [], apps: [], actions: new Map(), notices: [], disposers: [], refreshes: 0 };
  const deny = (res, code) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(String(code)); return null; };
  const ctx = {
    id: 'mac-client', dataDir, runtime,
    has: () => true,
    log: (...a) => reg.logs.push(a.join(' ')), warn: (...a) => reg.logs.push(a.join(' ')),
    ops: {
      call: async (name, args, opts) => {
        // 与核心 ops-call.mjs 的 NAME_RE 一致：不带点的操作名在真实核心上恒抛 bad_args
        if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(name)) throw Object.assign(new Error('bad_args'), { code: 'bad_args' });
        assert.equal(name, 'devices.list');
        reg.lastWho = opts?.who;
        return { devices: typeof devices === 'function' ? devices(opts?.who) : devices };
      },
    },
    claude: { options: (fn, opts) => reg.options.push({ fn, opts }) },
    tools: { add: (spec) => reg.tools.push(spec) },
    route: (method, p, handler) => { for (const m of [].concat(method)) reg.routes.set(m + ' ' + p, handler); },
    router: { use: (fn, opts) => reg.middleware.push({ fn, opts }) },
    status: Object.assign((fn) => { reg.status = fn; }, { refresh: () => { reg.refreshes++; } }),
    onConfig: (fn) => reg.onConfig.push(fn),
    onDispose: (fn) => reg.disposers.push(fn),
    ui: { app: (spec) => reg.apps.push(spec), refresh: () => {} },
    action: (spec) => reg.actions.set(spec.id, spec),
    notify: (n) => reg.notices.push(n),
    store: { get: (k, d) => d, set: () => {} },
    http: {
      user: (req, res) => (req.headers.authorization === 'Bearer ok' || req.headers.authorization === 'Bearer host' ? { kind: 'user' } : deny(res, 401)),
      host: (req, res) => (req.headers.authorization === 'Bearer host' ? { kind: 'admin' } : deny(res, 403)),
      json: (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); },
      text: (res, status, str) => { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(String(str)); },
    },
  };
  return { ctx, reg };
}

const cfg = (over = {}) => ({ mappings: MAPPINGS, hint: true, members: false, packageDir: '', ...over });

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

test('isMacDevice / targetsOf：按会话连接的设备挑要提醒的 Mac', () => {
  assert.equal(isMacDevice(MAC), true);
  assert.equal(isMacDevice(WIN), false);
  assert.equal(isMacDevice({ os: 'macOS 15.1' }), true);
  assert.deepEqual(targetsOf([MAC, WIN], 'none'), []);
  assert.deepEqual(targetsOf([MAC, WIN], WIN.id), []);           // 连的是 Windows：一字不提
  assert.deepEqual(targetsOf([MAC, WIN], MAC.id), [MAC]);
  assert.deepEqual(targetsOf([MAC, WIN], 'd-gone00'), []);
  assert.deepEqual(targetsOf([MAC, MAC_OFF], undefined), [MAC]); // 自动：只有一台在线
  assert.deepEqual(targetsOf([WIN, MAC_OFF], undefined), []);
  assert.deepEqual(targetsOf([MAC, WIN], undefined), [MAC]);     // 自动且好几台在线：只点出 Mac
});

test('rulesFor：别人设备的规则永远对不上；设备名只对主机算数', () => {
  const { rules } = normalizeRules(MAPPINGS);
  assert.deepEqual(rulesFor(rules, [MAC], { byName: true }).map((r) => r.n), [1, 2]);
  assert.deepEqual(rulesFor(rules, [MAC]).map((r) => r.n), [1]);
  assert.deepEqual(rulesFor(rules, [MAC_OFF]).map((r) => r.n), [1]);
  assert.deepEqual(rulesFor(rules, []).map((r) => r.n), [1]);
});

test('macHint：不是 Mac 一字不加；是 Mac 就几行要点加对照表', () => {
  const { rules } = normalizeRules(MAPPINGS);
  assert.equal(macHint([], rules), '');
  const text = macHint([MAC], rules, { tool: 'mcp__mac-client__translate_path', byName: true });
  assert.match(text, /「MacBook」是 macOS/);
  assert.match(text, /zsh/);
  assert.match(text, /不能桌面操控/);
  assert.match(text, /D:\\work ↔ \/Volumes\/work/);
  assert.match(text, /\\\\nas\\share ↔ \/Volumes\/share（只限设备「MacBook」）/);
  assert.doesNotMatch(text, /E:\\other/);
  assert.match(text, /mcp__mac-client__translate_path/);
  assert.ok(text.split('\n').length <= 8, '要短');
  const withDesktop = macHint([{ ...MAC, caps: ['desktop'] }], rules);
  assert.doesNotMatch(withDesktop, /桌面操控/);
  assert.match(macHint([MAC], []), /还没配路径对照表/);
  // 成员的会话（缺省）：按名字写的规则不出现
  assert.doesNotMatch(macHint([MAC], rules), /nas/);
});

test('每轮参数：只在会话用到 Mac 时追加提示', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    let link;
    const { ctx, reg } = fakeCtx({ devices: [MAC, WIN], dataDir });
    setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => link });
    assert.equal(reg.options.length, 1);
    // 登记时一律 who:'members'，谁能用由每轮的 eligible 判断（成员总规则可以热更新，不能让登记跟着变）
    assert.equal(reg.options[0].opts.who, 'members');
    const turn = { ctx: { kind: 'admin' }, sessionId: 's-1' };
    link = MAC.id;
    assert.equal(await reg.options[0].fn({ ctx: { kind: 'user', user: 'u-1' }, sessionId: 's-1' }), undefined, '成员的会话：「成员也给」和成员总规则都关着，一字不加');
    link = MAC.id;
    const r = await reg.options[0].fn(turn);
    assert.match(r.append, /「MacBook」是 macOS/);
    assert.equal(reg.lastWho, turn.ctx);   // 按这一轮的身份查设备
    link = WIN.id;
    assert.equal(await reg.options[0].fn(turn), undefined);
    link = 'none';
    assert.equal(await reg.options[0].fn(turn), undefined);

    const none = fakeCtx({ devices: [WIN], dataDir });
    setup(none.ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    assert.equal(await none.reg.options[0].fn(turn), undefined);

    const off = fakeCtx({ devices: [MAC], dataDir });
    setup(off.ctx, cfg({ hint: false }), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    assert.equal(off.reg.options.length, 0);

    const members = fakeCtx({ devices: [MAC], dataDir });
    setup(members.ctx, cfg({ members: true }), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    assert.equal(members.reg.options[0].opts.who, 'members');
    assert.equal(members.reg.tools[0].who, 'members');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('换算工具：只读、表空不给、按自己的 Mac 设备筛规则', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const { ctx, reg } = fakeCtx({ devices: [MAC, WIN], dataDir });
    setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    const tool = reg.tools[0];
    assert.equal(tool.name, 'translate_path');
    assert.equal(tool.access, 'read');
    assert.equal(tool.who, 'members');
    assert.equal(tool.when({ ctx: { kind: 'admin' } }), true);
    assert.equal(tool.when({ ctx: { kind: 'admin', sandbox: true } }), false);
    assert.equal(tool.when({ ctx: { kind: 'user', user: 'u-1' } }), false, '成员：「成员也给」和成员总规则都关着');
    const turn = { ctx: { kind: 'admin' } };
    const list = await tool.handler({}, turn);
    assert.deepEqual(list.rules.map((r) => r.rule), ['D:\\work ↔ /Volumes/work', '\\\\nas\\share ↔ /Volumes/share']);
    assert.equal((await tool.handler({ path: '\\\\nas\\share\\a b\\c.txt', to: 'auto' }, turn)).result, '/Volumes/share/a b/c.txt');
    assert.equal((await tool.handler({ path: 'E:\\other\\x', to: 'auto' }, turn)).ok, false);   // 别人设备的规则用不上
    assert.equal((await tool.handler({ path: 'D:\\work\\x', device: 'nope' }, turn)).ok, false);

    const empty = fakeCtx({ devices: [MAC], dataDir });
    setup(empty.ctx, cfg({ mappings: [] }), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    assert.equal(empty.reg.tools[0].when({ ctx: { kind: 'admin' } }), false);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('packageDirOf：空 = 数据目录下的 packages；相对路径不收', () => {
  const ctx = { dataDir: path.resolve('/data/plugin-data/mac-client') };
  assert.equal(packageDirOf(ctx, {}).dir, path.join(ctx.dataDir, 'packages'));
  assert.equal(packageDirOf(ctx, { packageDir: path.resolve('/pkgs') }).dir, path.resolve('/pkgs'));
  assert.match(packageDirOf(ctx, { packageDir: 'pkgs' }).problem, /不是绝对路径/);
});

test('版本接口与下载：要登录、版本比较、防穿越、状态块', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  const { ctx, reg } = fakeCtx({ devices: [MAC], dataDir });
  setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
  const pkgDir = path.join(dataDir, 'packages');
  writeFileSync(path.join(pkgDir, 'Bridge-2026.11.25.1430-mac.zip'), 'zip-bytes');
  writeFileSync(path.join(pkgDir, 'Bridge-2026.11.20.0900-mac.zip'), 'old');
  writeFileSync(path.join(dataDir, 'secret.zip'), 'secret');
  mkdirSync(path.join(pkgDir, 'sub'));
  writeFileSync(path.join(pkgDir, 'sub', 'Bridge-9.9.zip'), 'nested');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const h = reg.routes.get(req.method + ' ' + url.pathname);
    if (!h) { res.writeHead(404); res.end(); return; }
    Promise.resolve(h(req, res, url)).catch((e) => { res.writeHead(500); res.end(String(e)); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, auth = 'ok', extra = {}) => httpReq(base + p, { headers: { ...(auth ? { Authorization: 'Bearer ' + auth } : {}), ...extra } });
  try {
    assert.equal((await get('/api/plugin/mac-client/release', '')).status, 401);
    let r = await get('/api/plugin/mac-client/release?current=2026.11.20.0900');
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.available, true);
    assert.equal(j.version, '2026.11.25.1430');
    assert.equal(j.current, '2026.11.20.0900');
    assert.equal(j.newer, true);
    assert.equal(j.files.length, 1);
    assert.equal(j.files[0].size, 9);
    assert.match(j.files[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(j.url, '/api/plugin/mac-client/download?name=Bridge-2026.11.25.1430-mac.zip');
    assert.equal((await (await get('/api/plugin/mac-client/release?current=2026.11.25.1430')).json()).newer, false);

    assert.equal((await get(j.url, '')).status, 401);
    r = await get(j.url);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'zip-bytes');
    for (const evil of ['../secret.zip', '..%2Fsecret.zip', '..%5Csecret.zip', 'sub%2FBridge-9.9.zip', '%2E%2E%2Fsecret.zip', 'Bridge-9.9.zip']) {
      assert.equal((await get('/api/plugin/mac-client/download?name=' + evil)).status, 404, evil);
    }

    assert.equal((await get('/api/plugin/mac-client/translate?path=D:%5Cwork%5Ca', 'ok')).status, 403);
    const tr = await (await get('/api/plugin/mac-client/translate?path=D:%5Cwork%5Ca', 'host')).json();
    assert.equal(tr.result, '/Volumes/work/a');
    const hint = await (await get('/api/plugin/mac-client/hint', 'host')).json();
    assert.match(hint.text, /MacBook/);

    const st = await reg.status();
    assert.equal(st.tone, 'ok');
    assert.match(st.text, /2026\.11\.25\.1430/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// 按核心 router 的口径跑：中间件回 false = 已处理；回 undefined = 放行（这里放行就回 410，模拟核心对 /d/<令牌>/ 未知子路径的回法）
function deviceServer(reg) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    for (const { fn } of reg.middleware) {
      if ((await fn(req, res, url)) === false) return;
    }
    res.writeHead(410); res.end('core');
  });
}
const TOKEN = 'T'.repeat(32);

test('设备通道：/d/<令牌>/client/mac/version 与 download', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  const { ctx, reg } = fakeCtx({ devices: [], dataDir });
  const seen = [];
  const deviceAuth = async (tok) => { seen.push(tok); return tok === TOKEN ? { ok: true, device: { id: 'd-aaaaaa' } } : { ok: false, status: 401, body: { error: '设备未登记或令牌已失效', reason: 'unknown' } }; };
  setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, deviceAuth });
  assert.equal(reg.middleware.length, 1);
  assert.ok(reg.middleware[0].opts.order < 0, '要排在核心的设备中间件前面');
  assert.ok(reg.middleware[0].opts.order > -200, '要排在公网预览接管后面');
  const server = deviceServer(reg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pkgDir = path.join(dataDir, 'packages');
  try {
    // 还没放包：404（客户端安静不提示）
    let r = await httpReq(`${base}/d/${TOKEN}/client/mac/version?current=1.0`);
    assert.equal(r.status, 404);
    writeFileSync(path.join(pkgDir, 'Bridge-2026.11.25.1430-mac.zip'), 'zip-bytes');
    writeFileSync(path.join(pkgDir, 'Bridge-2026.11.25.1430-mac.dmg'), 'dmg');

    r = await httpReq(`${base}/d/${'x'.repeat(24)}/client/mac/version`);
    assert.equal(r.status, 401);
    assert.equal((await r.json()).reason, 'unknown');

    r = await httpReq(`${base}/d/${TOKEN}/client/mac/version?current=2026.11.20.0900`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.version, '2026.11.25.1430');
    assert.equal(j.fileName, 'Bridge-2026.11.25.1430-mac.zip');
    assert.equal(j.size, 9);
    assert.match(j.sha256, /^[0-9a-f]{64}$/);
    assert.equal(j.downloadPath, '/client/mac/download');
    assert.equal(j.newer, true);
    assert.equal(j.downloadUrl, undefined);

    r = await httpReq(`${base}/d/${TOKEN}${j.downloadPath}`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'zip-bytes');
    r = await httpReq(`${base}/d/${TOKEN}/client/mac/download`, { headers: { Range: 'bytes=4-' } });
    assert.equal(r.status, 206);
    assert.equal(await r.text(), 'bytes');
    assert.equal((await httpReq(`${base}/d/${TOKEN}/client/mac/download?name=Bridge-2026.11.25.1430-mac.dmg`)).status, 200);
    assert.equal((await httpReq(`${base}/d/${TOKEN}/client/mac/download?name=..%2Fsecret.zip`)).status, 404);

    // 别的子路径、别的方法原样交给核心
    assert.equal((await httpReq(`${base}/d/${TOKEN}/client/version`)).status, 410);
    assert.equal((await httpReq(`${base}/d/${TOKEN}/client/mac/version`, { method: 'POST' })).status, 410);
    assert.equal((await httpReq(`${base}/d/short/client/mac/version`)).status, 410);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('makeDeviceAuth：拿令牌问本机 /api/device/whoami，拒绝原样转回', async () => {
  const { makeDeviceAuth } = await import('./device-auth.mjs');
  const fake = http.createServer((req, res) => {
    const ok = req.url === '/api/device/whoami' && req.headers.authorization === 'Bearer ' + TOKEN;
    const revoked = req.headers.authorization === 'Bearer ' + 'R'.repeat(32);
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? { device: { id: 'd-aaaaaa', name: 'MacBook', owner: 'admin', kind: 'desktop' } } : revoked ? { error: '这台设备已被吊销', reason: 'revoked' } : { error: 'x', reason: 'unknown' }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${fake.address().port}`;
  try {
    const auth = makeDeviceAuth({ localOrigin: async () => origin });
    assert.deepEqual(await auth(TOKEN), { ok: true, device: { id: 'd-aaaaaa', name: 'MacBook', owner: 'admin', kind: 'desktop' } });
    const rv = await auth('R'.repeat(32));
    assert.equal(rv.ok, false);
    assert.equal(rv.status, 401);
    assert.equal(rv.body.reason, 'revoked');
    assert.equal((await auth('short')).status, 401);   // 格式都不对，不去问
    assert.equal((await makeDeviceAuth({ localOrigin: async () => '' })(TOKEN)).status, 503);
    assert.equal((await makeDeviceAuth({ localOrigin: async () => 'http://127.0.0.1:1' })(TOKEN)).status, 503);
  } finally { await new Promise((r) => fake.close(r)); }
});

test('还没放包：available false，不是 404', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  const { ctx, reg } = fakeCtx({ devices: [], dataDir });
  setup(ctx, cfg({ mappings: [] }), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
  const server = http.createServer((req, res) => { const url = new URL(req.url, 'http://x'); reg.routes.get('GET ' + url.pathname)(req, res, url); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await httpReq(`http://127.0.0.1:${server.address().port}/api/plugin/mac-client/release`, { headers: { Authorization: 'Bearer ok' } });
    assert.deepEqual(await r.json(), { available: false, version: null, files: [] });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ── 成员同名设备：限定了设备的规则在成员的会话里只按设备 id 认 ──

test('成员的会话：同名设备拿不到写给主机那台的规则；按 id 写给成员的拿得到；主机按名字照样能用', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const TWIN = { id: 'd-eeeeee', name: 'macbook', online: true, os: 'Darwin 24.1.0', caps: [] };   // 成员把自己的 Mac 改成了同名
    const mappings = [
      { server: 'D:\\work', mac: '/Volumes/work' },
      { server: 'D:\\host-only', mac: '/Volumes/secret', device: 'MacBook' },
      { server: 'D:\\member', mac: '/Volumes/member', device: TWIN.id },
    ];
    const hostWho = { kind: 'admin' };
    const memberWho = { kind: 'user', id: 'u-1' };
    const { ctx, reg } = fakeCtx({ devices: (who) => (who === hostWho ? [MAC] : [TWIN]), dataDir });
    setup(ctx, cfg({ mappings, members: true }), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, isHost: async (who) => who === hostWho });
    const tool = reg.tools[0];

    const member = { ctx: memberWho, sessionId: 's-m' };
    assert.deepEqual((await tool.handler({}, member)).rules.map((r) => r.rule), ['D:\\work ↔ /Volumes/work', 'D:\\member ↔ /Volumes/member']);
    assert.equal((await tool.handler({ path: 'D:\\host-only\\a' }, member)).ok, false);
    assert.equal((await tool.handler({ path: '/Volumes/secret/a', to: 'server' }, member)).ok, false);
    assert.equal((await tool.handler({ path: 'D:\\host-only\\a', device: 'MacBook' }, member)).ok, false);
    assert.equal((await tool.handler({ path: 'D:\\member\\a' }, member)).result, '/Volumes/member/a');
    const mHint = (await reg.options[0].fn(member)).append;
    assert.match(mHint, /\/Volumes\/member/);
    assert.doesNotMatch(mHint, /host-only|secret/);

    const host = { ctx: hostWho, sessionId: 's-h' };
    assert.deepEqual((await tool.handler({}, host)).rules.map((r) => r.rule), ['D:\\work ↔ /Volumes/work', 'D:\\host-only ↔ /Volumes/secret']);
    assert.equal((await tool.handler({ path: 'D:\\host-only\\a' }, host)).result, '/Volumes/secret/a');
    assert.match((await reg.options[0].fn(host)).append, /\/Volumes\/secret（只限设备「MacBook」）/);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('换算工具显式给 device：不是 Mac 的设备不算', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const { ctx, reg } = fakeCtx({ devices: [MAC, WIN], dataDir });
    setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    const tool = reg.tools[0];
    const turn = { ctx: { kind: 'admin' } };
    for (const ref of ['PC', WIN.id]) {
      const r = await tool.handler({ path: 'D:\\work\\x', device: ref }, turn);
      assert.equal(r.ok, false, ref);
      assert.match(r.message, /Mac 设备/);
    }
    assert.equal((await tool.handler({ path: 'D:\\work\\x', device: MAC.id }, turn)).result, '/Volumes/work/x');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

// ── 设备通道中间件：NO_AUTH 本机实例的 Host 复核、本机地址不跨实例记 ──

function rawGet(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: { Connection: 'close', ...headers }, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('NO_AUTH 实例：设备通道中间件先复核 Host 与 Origin 是回环', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  let calls = 0;
  const deviceAuth = async () => { calls++; return { ok: false, status: 401, body: { error: 'x', reason: 'unknown' } }; };
  const guarded = fakeCtx({ devices: [], dataDir, runtime: { noAuth: true } });
  setup(guarded.ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, deviceAuth });
  const open = fakeCtx({ devices: [], dataDir, runtime: { noAuth: false } });
  setup(open.ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, deviceAuth });
  const s1 = deviceServer(guarded.reg);
  const s2 = deviceServer(open.reg);
  await new Promise((r) => s1.listen(0, '127.0.0.1', r));
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const p1 = s1.address().port;
  const p2 = s2.address().port;
  const at = `/d/${TOKEN}/client/mac/version`;
  try {
    for (const host of ['evil.example', 'evil.example:' + p1, '192.0.2.5:' + p1, '127.0.0.1.evil.example']) {
      const r = await rawGet(p1, at, { Host: host });
      assert.equal(r.status, 403, host);
    }
    assert.equal((await rawGet(p1, at, { Host: '127.0.0.1:' + p1, Origin: 'https://evil.example' })).status, 403);
    assert.equal(calls, 0, '没过守卫就不去核令牌');
    for (const host of ['127.0.0.1:' + p1, 'localhost:' + p1, '[::1]:' + p1]) {
      assert.equal((await rawGet(p1, at, { Host: host })).status, 401, host);
    }
    assert.equal((await rawGet(p1, at, { Host: 'localhost', Origin: 'http://localhost:5173' })).status, 401);
    // 别的路径照旧交给核心（核心自己的守卫管）
    assert.equal((await rawGet(p1, `/d/${TOKEN}/client/version`, { Host: 'evil.example' })).status, 410);
    // 有鉴权的实例不查 Host（隧道、局域网地址都是正常的）
    assert.equal((await rawGet(p2, at, { Host: 'bridge.example.com' })).status, 401);
  } finally {
    s1.closeAllConnections?.();
    s2.closeAllConnections?.();
    await new Promise((r) => s1.close(r));
    await new Promise((r) => s2.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('本机地址由监听地址 + ctx.runtime.port 推出，记在每次 setup 自己的闭包里：插件重载、端口变了都不沿用旧值；不调 ctx.ops.call 的 whoami', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  const hits = { a: 0, b: 0 };
  const whoamiServer = (tag) => http.createServer((req, res) => {
    hits[tag]++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ device: { id: 'd-' + tag } }));
  });
  const a = whoamiServer('a');
  const b = whoamiServer('b');
  await new Promise((r) => a.listen(0, '127.0.0.1', r));
  await new Promise((r) => b.listen(0, '127.0.0.1', r));
  const servers = [];
  const serve = async (reg) => {
    const s = deviceServer(reg);
    servers.push(s);
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    return s.address().port;
  };
  const ask = (port) => rawGet(port, `/d/${TOKEN}/client/mac/version`);
  try {
    const first = fakeCtx({ devices: [], dataDir, runtime: { port: a.address().port } });
    setup(first.ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, listenHost: async () => { first.reg.listenReads++; return '0.0.0.0'; } });
    const p1 = await serve(first.reg);
    assert.equal((await ask(p1)).status, 404);   // 核过了，只是还没放包
    assert.equal((await ask(p1)).status, 404);
    assert.equal(hits.a, 2);
    assert.equal(first.reg.listenReads, 1, '同一次 setup 里记住地址');

    // 重新加载（新的 setup），端口变了：必须按新的算
    const second = fakeCtx({ devices: [], dataDir, runtime: { port: b.address().port } });
    setup(second.ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, listenHost: async () => '127.0.0.1' });
    const p2 = await serve(second.reg);
    assert.equal((await ask(p2)).status, 404);
    assert.equal(hits.b, 1);
    assert.equal(hits.a, 2);

    // 端口变了也重新算
    first.ctx.runtime.port = b.address().port;
    await ask(p1);
    assert.equal(first.reg.listenReads, 2);
    assert.equal(hits.b, 2);

    // 记住的地址连不上：回 503，并且丢掉，下次重新算
    b.closeAllConnections?.();
    await new Promise((r) => b.close(r));
    assert.equal((await ask(p1)).status, 503);
    await ask(p1);
    assert.equal(first.reg.listenReads, 3);
  } finally {
    for (const s of servers) { s.closeAllConnections?.(); await new Promise((r) => s.close(r)); }
    if (b.listening) { b.closeAllConnections?.(); await new Promise((r) => b.close(r)); }
    if (a.listening) { a.closeAllConnections?.(); await new Promise((r) => a.close(r)); }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ── 路径配对：热更新、接口挂载、应用登记、状态块、重测按钮 ──

test('配置热更新：只有对照表变了就原地换规则，hint / members / packageDir 变了回 false（整个重启）', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const { ctx, reg } = fakeCtx({ devices: [MAC], dataDir });
    setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    assert.equal(reg.onConfig.length, 1, '必须登记 onConfig，不然保存配置会让插件整个重启');
    const turn = { ctx: { kind: 'admin' } };
    const tool = reg.tools[0];
    assert.equal((await tool.handler({ path: 'D:\\work\\a' }, turn)).result, '/Volumes/work/a');

    const next = cfg({ mappings: [{ server: 'F:\\new', mac: '/Volumes/new' }] });
    assert.equal(reg.onConfig[0](next, cfg()), true);
    assert.equal((await tool.handler({ path: 'F:\\new\\x' }, turn)).result, '/Volumes/new/x');
    assert.equal((await tool.handler({ path: 'D:\\work\\a' }, turn)).ok, false, '旧规则没了');
    assert.match((await reg.status()).items.find((i) => i.label === '路径对照').value, /^1 条可用/);

    assert.equal(reg.onConfig[0](cfg({ hint: false }), cfg()), false);
    assert.equal(reg.onConfig[0](cfg({ members: true }), cfg()), false);
    assert.equal(reg.onConfig[0](cfg({ packageDir: 'D:\\pk' }), cfg()), false);
    assert.equal(reg.onConfig[0](cfg(), cfg()), true);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('热更新之后，提示里的对照表也用新规则', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const { ctx, reg } = fakeCtx({ devices: [MAC], dataDir });
    setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => MAC.id });
    reg.onConfig[0](cfg({ mappings: [{ server: 'F:\\new', mac: '/Volumes/new' }] }), cfg());
    const r = await reg.options[0].fn({ ctx: { kind: 'admin' }, sessionId: 's' });
    assert.match(r.append, /F:\\new ↔ \/Volumes\/new/);
    assert.doesNotMatch(r.append, /D:\\work/);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('登记了「Mac 路径配对」应用（只给主机），没有声明式应用能力时不登记也不抛错', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const { ctx, reg } = fakeCtx({ devices: [], dataDir });
    setup(ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined });
    assert.equal(reg.apps.length, 1);
    assert.equal(reg.apps[0].id, 'pair');
    assert.equal(reg.apps[0].who, 'host');
    assert.equal(typeof reg.apps[0].view, 'function');
    assert.ok(reg.actions.has('retest'));

    const old = fakeCtx({ devices: [], dataDir });
    old.ctx.has = (n) => n !== 'ui.app.view';
    assert.doesNotThrow(() => setup(old.ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined }));
    assert.equal(old.reg.apps.length, 0);
    assert.equal(old.reg.tools.length, 1, '其余功能照常');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

const HOST_TOKEN = 'H'.repeat(32);
const REPORT = {
  v: 1, client: { version: '1' }, host: { names: ['Mac-mini'], addrs: ['192.0.2.20'] }, fileSharing: { on: true },
  shares: [], mounts: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: [] }], errors: [],
};

test('设备通道：新接口走同一个中间件；version / download 原样；成员设备回 403；上报进状态块', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  const { ctx, reg } = fakeCtx({ devices: [], dataDir });
  ctx.http.body = async (req) => new Promise((resolve) => { let t = ''; req.on('data', (c) => { t += c; }); req.on('end', () => resolve(t ? JSON.parse(t) : {})); });
  const deviceAuth = async (tok) => (tok === HOST_TOKEN ? { ok: true, device: { id: 'd-aaaaaa', name: 'MacBook', owner: 'admin' } } : tok === TOKEN ? { ok: true, device: { id: 'd-memb01', owner: 'u:x' } } : { ok: false, status: 401, body: { error: 'no' } });
  setup(ctx, cfg({ mappings: [{ server: 'E:\\p', mac: '/Volumes/Gone/p', device: 'd-aaaaaa', note: '自动配对' }] }), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, deviceAuth });
  assert.equal(reg.middleware.length, 1, '仍是同一个中间件');
  const server = deviceServer(reg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await httpReq(`${base}/d/${TOKEN}/client/mac/version`)).status, 404);   // 还没放包：原有行为
    assert.equal((await httpReq(`${base}/d/${TOKEN}/client/mac/probe`, { method: 'POST', body: '{}' })).status, 403);     // 成员设备不能实测
    assert.equal((await httpReq(`${base}/d/${'x'.repeat(24)}/client/mac/report`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await httpReq(`${base}/d/${HOST_TOKEN}/client/mac/tasks`, { method: 'POST' })).status, 405);
    assert.equal((await httpReq(`${base}/d/${HOST_TOKEN}/client/mac/other`)).status, 410, '不认识的子路径照旧放给核心');
    const r = await httpReq(`${base}/d/${HOST_TOKEN}/client/mac/report`, { method: 'POST', body: JSON.stringify(REPORT) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).nextReportSec, 1800);
    // 已保存的自动配对行和上报对不上：状态块报 warn，并发一次提醒
    const st = await reg.status();
    assert.equal(st.tone, 'warn');
    assert.match(st.text, /Gone/);
    assert.equal(st.items.find((i) => i.label === '自动配对').value, '1 条');
    assert.match(st.items.find((i) => i.label === 'Mac 上报').value, /MacBook：\d+ 分钟前/);
    assert.ok(st.items.find((i) => i.label === '自动配对的行和最新上报对不上'));
    assert.equal(reg.notices.length, 1);
  } finally {
    reg.disposers.forEach((f) => f());
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('重测按钮：只有主机；没有自动配对行时直接说；设备不在线说清楚；不改表', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const none = fakeCtx({ devices: [MAC], dataDir });
    setup(none.ctx, cfg(), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, isHost: async (w) => w?.kind === 'admin' });
    const act = none.reg.actions.get('retest');
    await assert.rejects(act.handler({ kind: 'user' }), /只有服务器主机/);
    assert.equal(await act.handler({ kind: 'admin' }), '没有自动配对的行');

    const some = fakeCtx({ devices: [{ ...MAC, online: false }], dataDir });
    setup(some.ctx, cfg({ mappings: [{ server: 'E:\\p', mac: '/Volumes/p', device: MAC.id, note: '自动配对' }] }), { healthIntervalMs: 0, probe: async () => 'ok', sessionLink: async () => undefined, isHost: async () => true });
    const msg = await some.reg.actions.get('retest').handler({ kind: 'admin' });
    assert.match(msg, /E:\\p ↔ \/Volumes\/p：设备不在线/);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
