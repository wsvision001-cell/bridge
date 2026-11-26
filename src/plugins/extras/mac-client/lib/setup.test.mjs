// 插件的接线：用一个假的 ctx 记下登记了什么，再按 bridge 的调法去调——不用起 bridge，也不碰核心。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setup, packageDirOf } from './setup.mjs';
import { macHint } from './hint.mjs';
import { targetsOf, isMacDevice, rulesFor } from './devices.mjs';
import { normalizeRules } from './paths.mjs';

const MAC = { id: 'd-aaaaaa', name: 'MacBook', online: true, os: 'Darwin 24.1.0', caps: ['shell', 'fs', 'pty'] };
const WIN = { id: 'd-bbbbbb', name: 'PC', online: true, os: 'Windows_NT 10.0.26100', caps: ['shell', 'fs', 'desktop'] };
const MAC_OFF = { id: 'd-cccccc', name: 'mini', online: false, os: 'Darwin 24.1.0', caps: [] };

const MAPPINGS = [
  { server: 'D:\\work', mac: '/Volumes/work' },
  { server: '\\\\nas\\share', mac: '/Volumes/share', device: 'MacBook' },
  { server: 'E:\\other', mac: '/Volumes/other', device: 'd-zzzzzz' },   // 别人的设备
];

function fakeCtx({ devices = [], dataDir }) {
  const reg = { options: [], tools: [], routes: new Map(), middleware: [], status: null, logs: [] };
  const deny = (res, code) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(String(code)); return null; };
  const ctx = {
    id: 'mac-client', dataDir,
    has: () => true,
    log: (...a) => reg.logs.push(a.join(' ')), warn: (...a) => reg.logs.push(a.join(' ')),
    ops: { call: async (name, args, opts) => { assert.equal(name, 'devices.list'); reg.lastWho = opts?.who; return { devices }; } },
    claude: { options: (fn, opts) => reg.options.push({ fn, opts }) },
    tools: { add: (spec) => reg.tools.push(spec) },
    route: (method, p, handler) => { for (const m of [].concat(method)) reg.routes.set(m + ' ' + p, handler); },
    router: { use: (fn, opts) => reg.middleware.push({ fn, opts }) },
    status: (fn) => { reg.status = fn; },
    http: {
      user: (req, res) => (req.headers.authorization === 'Bearer ok' || req.headers.authorization === 'Bearer host' ? { kind: 'user' } : deny(res, 401)),
      host: (req, res) => (req.headers.authorization === 'Bearer host' ? { kind: 'admin' } : deny(res, 403)),
      json: (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); },
    },
  };
  return { ctx, reg };
}

const cfg = (over = {}) => ({ mappings: MAPPINGS, hint: true, members: false, packageDir: '', ...over });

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

test('rulesFor：别人设备的规则永远对不上', () => {
  const { rules } = normalizeRules(MAPPINGS);
  assert.deepEqual(rulesFor(rules, [MAC]).map((r) => r.n), [1, 2]);
  assert.deepEqual(rulesFor(rules, [MAC_OFF]).map((r) => r.n), [1]);
  assert.deepEqual(rulesFor(rules, []).map((r) => r.n), [1]);
});

test('macHint：不是 Mac 一字不加；是 Mac 就几行要点加对照表', () => {
  const { rules } = normalizeRules(MAPPINGS);
  assert.equal(macHint([], rules), '');
  const text = macHint([MAC], rules, { tool: 'mcp__mac-client__translate_path' });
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
});

test('每轮参数：只在会话用到 Mac 时追加提示', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    let link;
    const { ctx, reg } = fakeCtx({ devices: [MAC, WIN], dataDir });
    setup(ctx, cfg(), { sessionLink: async () => link });
    assert.equal(reg.options.length, 1);
    assert.equal(reg.options[0].opts.who, 'host');
    const turn = { ctx: { kind: 'admin' }, sessionId: 's-1' };
    link = MAC.id;
    const r = await reg.options[0].fn(turn);
    assert.match(r.append, /「MacBook」是 macOS/);
    assert.equal(reg.lastWho, turn.ctx);   // 按这一轮的身份查设备
    link = WIN.id;
    assert.equal(await reg.options[0].fn(turn), undefined);
    link = 'none';
    assert.equal(await reg.options[0].fn(turn), undefined);

    const none = fakeCtx({ devices: [WIN], dataDir });
    setup(none.ctx, cfg(), { sessionLink: async () => undefined });
    assert.equal(await none.reg.options[0].fn(turn), undefined);

    const off = fakeCtx({ devices: [MAC], dataDir });
    setup(off.ctx, cfg({ hint: false }), { sessionLink: async () => undefined });
    assert.equal(off.reg.options.length, 0);

    const members = fakeCtx({ devices: [MAC], dataDir });
    setup(members.ctx, cfg({ members: true }), { sessionLink: async () => undefined });
    assert.equal(members.reg.options[0].opts.who, 'members');
    assert.equal(members.reg.tools[0].who, 'members');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('换算工具：只读、表空不给、按自己的 Mac 设备筛规则', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mac-setup-'));
  try {
    const { ctx, reg } = fakeCtx({ devices: [MAC, WIN], dataDir });
    setup(ctx, cfg(), { sessionLink: async () => undefined });
    const tool = reg.tools[0];
    assert.equal(tool.name, 'translate_path');
    assert.equal(tool.access, 'read');
    assert.equal(tool.when(), true);
    const turn = { ctx: { kind: 'user' } };
    const list = await tool.handler({}, turn);
    assert.deepEqual(list.rules.map((r) => r.rule), ['D:\\work ↔ /Volumes/work', '\\\\nas\\share ↔ /Volumes/share']);
    assert.equal((await tool.handler({ path: '\\\\nas\\share\\a b\\c.txt', to: 'auto' }, turn)).result, '/Volumes/share/a b/c.txt');
    assert.equal((await tool.handler({ path: 'E:\\other\\x', to: 'auto' }, turn)).ok, false);   // 别人设备的规则用不上
    assert.equal((await tool.handler({ path: 'D:\\work\\x', device: 'nope' }, turn)).ok, false);

    const empty = fakeCtx({ devices: [MAC], dataDir });
    setup(empty.ctx, cfg({ mappings: [] }), { sessionLink: async () => undefined });
    assert.equal(empty.reg.tools[0].when(), false);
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
  setup(ctx, cfg(), { sessionLink: async () => undefined });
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
  const get = (p, auth = 'ok', extra = {}) => fetch(base + p, { headers: { ...(auth ? { Authorization: 'Bearer ' + auth } : {}), ...extra } });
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
  setup(ctx, cfg(), { sessionLink: async () => undefined, deviceAuth });
  assert.equal(reg.middleware.length, 1);
  assert.ok(reg.middleware[0].opts.order < 0, '要排在核心的设备中间件前面');
  assert.ok(reg.middleware[0].opts.order > -200, '要排在公网预览接管后面');
  const server = deviceServer(reg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pkgDir = path.join(dataDir, 'packages');
  try {
    // 还没放包：404（客户端安静不提示）
    let r = await fetch(`${base}/d/${TOKEN}/client/mac/version?current=1.0`);
    assert.equal(r.status, 404);
    writeFileSync(path.join(pkgDir, 'Bridge-2026.11.25.1430-mac.zip'), 'zip-bytes');
    writeFileSync(path.join(pkgDir, 'Bridge-2026.11.25.1430-mac.dmg'), 'dmg');

    r = await fetch(`${base}/d/${'x'.repeat(24)}/client/mac/version`);
    assert.equal(r.status, 401);
    assert.equal((await r.json()).reason, 'unknown');

    r = await fetch(`${base}/d/${TOKEN}/client/mac/version?current=2026.11.20.0900`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.version, '2026.11.25.1430');
    assert.equal(j.fileName, 'Bridge-2026.11.25.1430-mac.zip');
    assert.equal(j.size, 9);
    assert.match(j.sha256, /^[0-9a-f]{64}$/);
    assert.equal(j.downloadPath, '/client/mac/download');
    assert.equal(j.newer, true);
    assert.equal(j.downloadUrl, undefined);

    r = await fetch(`${base}/d/${TOKEN}${j.downloadPath}`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'zip-bytes');
    r = await fetch(`${base}/d/${TOKEN}/client/mac/download`, { headers: { Range: 'bytes=4-' } });
    assert.equal(r.status, 206);
    assert.equal(await r.text(), 'bytes');
    assert.equal((await fetch(`${base}/d/${TOKEN}/client/mac/download?name=Bridge-2026.11.25.1430-mac.dmg`)).status, 200);
    assert.equal((await fetch(`${base}/d/${TOKEN}/client/mac/download?name=..%2Fsecret.zip`)).status, 404);

    // 别的子路径、别的方法原样交给核心
    assert.equal((await fetch(`${base}/d/${TOKEN}/client/version`)).status, 410);
    assert.equal((await fetch(`${base}/d/${TOKEN}/client/mac/version`, { method: 'POST' })).status, 410);
    assert.equal((await fetch(`${base}/d/short/client/mac/version`)).status, 410);
  } finally {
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
  setup(ctx, cfg({ mappings: [] }), { sessionLink: async () => undefined });
  const server = http.createServer((req, res) => { const url = new URL(req.url, 'http://x'); reg.routes.get('GET ' + url.pathname)(req, res, url); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/plugin/mac-client/release`, { headers: { Authorization: 'Bearer ok' } });
    assert.deepEqual(await r.json(), { available: false, version: null, files: [] });
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
});
