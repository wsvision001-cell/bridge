import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairApp, registerPairApp, cleanState, mergeRows } from './pair-app.mjs';
import { normalizeBlocks } from '../../../ui-blocks.mjs';
import { normApp } from '../../../app-spec.mjs';

const ADMIN = { kind: 'admin', key: 'admin' };
const MEMBER = { kind: 'user', key: 'u:1' };
const MAC = { id: 'd-mac001', name: 'MacBook', online: true, os: 'Darwin 24.1.0' };
const WIN = { id: 'd-win001', name: 'PC', online: true, os: 'Windows_NT 10.0' };
const REPORT = {
  client: { version: '1' },
  host: { names: ['Mac-mini'], netbios: '', addrs: ['192.0.2.20'] },
  fileSharing: { on: true },
  shares: [{ name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' }],
  mounts: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: ['192.0.2.6'] }],
  errors: [],
};
const LOC_NAS = { input: 'E:\\nas-projects\\p1', kind: 'unc', unc: { host: 'nas', share: 'Projects', segs: ['p1'] }, uncText: '\\\\nas\\Projects\\p1', via: 'symlink', chain: ['E:\\nas-projects\\p1', '\\\\nas\\Projects\\p1'], reachable: true, hostAddrs: ['192.0.2.6'] };

function build(over = {}) {
  const log = { saved: [], probes: [], refreshes: [], locates: [], requested: [] };
  let mappings = over.mappings || [];
  const reports = new Map(over.reports || [[MAC.id, { deviceId: MAC.id, deviceName: 'MacBook', receivedAt: Date.now() - 120_000, report: REPORT }]]);
  const channel = {
    getReport: (id) => reports.get(id) || null,
    listReports: () => [...reports.values()],
    requestReport: (ids) => { log.requested.push(ids); },
    waitReport: async (id) => (over.noFresh ? null : reports.get(id)),
    dispatchProbe: async () => ({ ok: true }),
    onReport: () => () => {},
  };
  const ctx = {
    ops: {}, has: () => true,
    setConfig: async (patch) => { if (over.saveFails) throw new Error('boom'); log.saved.push(patch); mappings = patch.mappings; },
    ui: { refresh: (id, o) => log.refreshes.push([id, o]) },
  };
  const app = createPairApp({
    ctx, channel, getMappings: () => mappings, isHost: async (w) => w?.kind === 'admin',
    deps: {
      locate: async (p) => { log.locates.push(p); return over.located || LOC_NAS; },
      candidates: async () => over.candidates || [{ path: 'E:\\nas-projects', label: '链接：E:\\nas-projects', uncText: '\\\\nas\\Projects', via: 'symlink', source: 'link' }],
      listDirs: async (p) => over.listing?.(p) || { ok: true, path: p, parent: '', dirs: [{ name: 'p1', path: p.replace(/\\$/, '') + '\\p1' }, { name: 'lnk', path: p.replace(/\\$/, '') + '\\lnk', link: true }], truncated: false },
      listDrives: async () => [{ path: 'C:\\', name: 'C:' }, { path: 'E:\\', name: 'E:' }],
      ownDevices: async () => over.devices || [MAC, WIN],
      serverIdentity: () => ({ names: ['SRV'], addrs: ['192.0.2.5'] }),
      testPairing: async (a) => { log.probes.push(a); return over.tested || { ok: true, leftovers: [] }; },
      refresh: (who) => log.refreshes.push(['pair', who]),
    },
  });
  return { app, log, ctx, channel, setMappings: (m) => { mappings = m; } };
}

const json = (x) => JSON.stringify(x);
const find = (tree, pred, out = []) => {
  for (const b of Array.isArray(tree) ? tree : []) {
    if (pred(b)) out.push(b);
    if (b.children) find(b.children, pred, out);
  }
  return out;
};
const items = (tree) => find(tree, (b) => b.type === 'list').flatMap((l) => l.items);
const run = (app, name, who, args, state) => app.actions[name](who, { args: args || {}, state: state || app.state });
const valid = (app, tree) => normalizeBlocks(tree, { plugin: 'mac-client', actions: Object.keys(app.actions) });

test('成员：view 回空树，每个动作都抛 403', async () => {
  const { app } = build();
  assert.deepEqual(await app.view(MEMBER, { state: {} }), []);
  assert.deepEqual(await app.view(null, { state: {} }), []);
  for (const name of Object.keys(app.actions)) {
    await assert.rejects(run(app, name, MEMBER, { path: 'E:\\x', deviceId: MAC.id, values: { path: 'E:\\x' } }), (e) => e.status === 403, name);
  }
});

test('cleanState：前端给的 state 只收白名单字段', () => {
  assert.deepEqual(cleanState(null), { screen: 'home', browse: '', path: '', unc: true });
  assert.deepEqual(cleanState({ screen: 'evil', path: 5, browse: 'x'.repeat(900), extra: 1, unc: false }), { screen: 'home', browse: 'x'.repeat(400), path: '', unc: false });
});

test('首页：已保存的对照、候选（后台算完推刷新）、Mac 上报', async () => {
  const { app, log } = build({ mappings: [{ server: 'E:\\a', mac: '/Volumes/a', device: MAC.id, note: '自动配对' }, { server: 'D:\\b', mac: '/Volumes/b', note: '' }] });
  let tree = await app.view(ADMIN, { state: {} });
  assert.ok(find(tree, (b) => b.type === 'text' && /正在扫描/.test(b.text)).length, '第一次先说在扫描');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(log.refreshes.length, 1, '算完推了一次刷新');
  tree = await app.view(ADMIN, { state: {} });
  const all = items(tree);
  assert.ok(all.some((i) => i.title === 'E:\\a ↔ /Volumes/a' && i.badge === '自动配对'));
  assert.ok(all.some((i) => i.title === 'D:\\b ↔ /Volumes/b' && !i.badge));
  const cand = all.find((i) => i.id === 'E:\\nas-projects');
  assert.deepEqual(cand.action, { name: 'pick', args: { path: 'E:\\nas-projects' } });
  assert.ok(all.some((i) => i.id === MAC.id && /挂载 1 个，共享 1 个/.test(i.desc)));
  assert.equal(find(tree, (b) => b.type === 'form').length, 1);
  // 规范化后动作都还在（没有被丢）
  const norm = valid(app, tree);
  assert.equal(find(norm, (b) => b.type === 'form').length, 1);
  assert.equal(find(norm, (b) => b.type === 'buttons')[0].items.length, 2);
  assert.equal(items(norm).filter((i) => i.action).length, 1);
  assert.equal(log.refreshes.length, 1, '没有刷新循环');
});

test('选候选 → 结果屏：网络位置、UNC 开关、每台 Mac 一行（只列 Mac）', async () => {
  const { app, log } = build();
  const r = await run(app, 'pick', ADMIN, { path: 'e:\\nas-projects\\p1' });
  assert.deepEqual(r.state, { screen: 'result', browse: '', path: 'e:\\nas-projects\\p1'.replace('e:', 'E:'), unc: true });
  assert.deepEqual(log.locates, ['E:\\nas-projects\\p1']);
  const tree = await app.view(ADMIN, { state: r.state });
  assert.ok(find(tree, (b) => b.type === 'text' && /\\\\nas\\Projects\\p1（经目录符号链接）/.test(b.text)).length);
  const rows = items(tree);
  assert.ok(rows.some((i) => i.id === 'unc' && i.trailing.type === 'switch' && i.trailing.value === true));
  const mac = rows.find((i) => i.id === MAC.id);
  assert.equal(mac.badge, '可配对');
  assert.match(mac.desc, /\/Volumes\/Projects\/p1/);
  assert.deepEqual(mac.trailing.action, { name: 'test', args: { deviceId: MAC.id } });
  assert.ok(!rows.some((i) => i.id === WIN.id), 'Windows 设备不列');
  const norm = valid(app, tree);
  assert.ok(items(norm).find((i) => i.id === MAC.id).trailing, '规范化后按钮还在');
});

test('结果屏：配不上的给具体原因；设备不在线；没上报', async () => {
  const noMount = { ...LOC_NAS, unc: { ...LOC_NAS.unc, share: 'Other' }, uncText: '\\\\nas\\Other' };
  const a = build({ located: noMount });
  const r = await run(a.app, 'pick', ADMIN, { path: 'E:\\x' });
  let row = items(await a.app.view(ADMIN, { state: r.state })).find((i) => i.id === MAC.id);
  assert.equal(row.badge, '配不上');
  assert.match(row.desc, /没有挂载 \\\\nas\\Other/);
  assert.ok(!row.trailing);

  const off = build({ devices: [{ ...MAC, online: false }] });
  const r2 = await run(off.app, 'pick', ADMIN, { path: 'E:\\x' });
  row = items(await off.app.view(ADMIN, { state: r2.state })).find((i) => i.id === MAC.id);
  assert.match(row.desc, /不在线/);

  const none = build({ reports: [] });
  const r3 = await run(none.app, 'pick', ADMIN, { path: 'E:\\x' });
  row = items(await none.app.view(ADMIN, { state: r3.state })).find((i) => i.id === MAC.id);
  assert.match(row.desc, /还没有收到/);
});

test('选到不能共享的位置：结果屏只说原因，不列 Mac', async () => {
  const { app } = build({ located: { input: 'D:\\x', kind: 'local', code: 'not-network', via: null, chain: [], reachable: false } });
  const r = await run(app, 'pick', ADMIN, { path: 'D:\\x' });
  const tree = await app.view(ADMIN, { state: r.state });
  const empty = find(tree, (b) => b.type === 'empty')[0];
  assert.match(empty.title, /本机的文件夹/);
  assert.match(empty.desc, /共享/);
  assert.ok(!find(tree, (b) => b.type === 'section' && b.title === 'Mac 设备').length);
});

test('输入路径：manual 取表单里的 path；不是绝对路径给提示、不动状态', async () => {
  const { app, log } = build();
  const ok = await run(app, 'manual', ADMIN, { values: { path: '"\\\\nas\\Projects\\p1"' } });
  assert.equal(ok.state.screen, 'result');
  assert.equal(ok.state.path, '\\\\nas\\Projects\\p1');
  const bad = await run(app, 'manual', ADMIN, { values: { path: 'relative\\x' } });
  assert.match(bad.toast, /绝对路径/);
  assert.equal(bad.state.screen, 'home');
  assert.equal(log.locates.length, 1);
  assert.match((await run(app, 'manual', ADMIN, { values: { path: '/Volumes/x' } })).toast, /绝对路径/);
});

test('浏览：盘符 → 进目录 → 上一级 → 选这个', async () => {
  const { app } = build();
  let r = await run(app, 'browse', ADMIN, { path: '' });
  assert.deepEqual(r.state, { screen: 'browse', browse: '', path: '', unc: true });
  let tree = await app.view(ADMIN, { state: r.state });
  assert.deepEqual(items(tree).map((i) => i.title), ['C:', 'E:']);
  assert.ok(!items(tree)[0].trailing, '盘符那一层不给「选这个」');

  r = await run(app, 'browse', ADMIN, { path: 'E:\\' });
  assert.equal(r.state.browse, 'E:\\');
  r = await run(app, 'browse', ADMIN, { path: 'E:\\p1' }, r.state);
  assert.equal(r.state.browse, 'E:\\p1');
  tree = await app.view(ADMIN, { state: r.state });
  const rows = items(tree);
  assert.deepEqual(rows.map((i) => i.title), ['p1', 'lnk']);
  assert.equal(rows[1].desc, '符号链接');
  assert.deepEqual(rows[0].action, { name: 'browse', args: { path: 'E:\\p1\\p1' } });
  assert.deepEqual(rows[0].trailing.action, { name: 'pick', args: { path: 'E:\\p1\\p1' } });
  const bar = find(tree, (b) => b.type === 'buttons')[0].items.map((b) => b.label);
  assert.deepEqual(bar, ['上一级', '选这个文件夹', '返回']);

  r = await run(app, 'up', ADMIN, {}, r.state);
  assert.equal(r.state.browse, 'E:\\');
  r = await run(app, 'up', ADMIN, {}, r.state);
  assert.equal(r.state.browse, '', '盘根的上一级是盘符列表');
  const back = await run(app, 'back', ADMIN, {}, r.state);
  assert.equal(back.state.screen, 'home');
});

test('浏览读不了：说原因，不抛；页面状态过期：提示返回', async () => {
  const { app } = build({ listing: () => ({ ok: false, code: 'unreadable', message: '读不了这个文件夹（可能没有权限）' }) });
  const r = await run(app, 'browse', ADMIN, { path: 'E:\\secret' });
  const tree = await app.view(ADMIN, { state: r.state });
  assert.match(find(tree, (b) => b.type === 'empty')[0].desc, /没有权限/);
  const stale = await app.view(ADMIN, { state: { screen: 'browse', browse: 'Z:\\gone' } });
  assert.match(find(stale, (b) => b.type === 'empty')[0].desc, /过期/);
  const stale2 = await app.view(ADMIN, { state: { screen: 'result', path: 'Z:\\gone' } });
  assert.match(find(stale2, (b) => b.type === 'empty')[0].desc, /过期/);
});

test('实测并保存：通过后 setConfig 写原写法 + UNC 写法两行（UNC 行紧跟其后）', async () => {
  const { app, log } = build({ mappings: [{ server: 'D:\\keep', mac: '/Volumes/keep', device: '', note: '手填' }] });
  let r = await run(app, 'pick', ADMIN, { path: 'E:\\nas-projects\\p1' });
  r = await run(app, 'test', ADMIN, { deviceId: MAC.id }, r.state);
  assert.equal(log.probes.length, 1);
  assert.equal(log.probes[0].serverDir, 'E:\\nas-projects\\p1');
  assert.equal(log.probes[0].macDir, '/Volumes/Projects/p1');
  assert.equal(log.probes[0].deviceId, MAC.id);
  assert.deepEqual(log.saved[0].mappings, [
    { server: 'D:\\keep', mac: '/Volumes/keep', device: '', note: '手填' },
    { server: 'E:\\nas-projects\\p1', mac: '/Volumes/Projects/p1', device: MAC.id, note: '自动配对' },
    { server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1', device: MAC.id, note: '自动配对（UNC 写法）' },
  ]);
  assert.equal(r.state.screen, 'home');
  assert.match(r.toast, /实测通过，已保存/);
});

test('实测并保存：关掉「同时保存 UNC 写法」只写一行；直接是 UNC 时本来就只有一行', async () => {
  const a = build();
  let r = await run(a.app, 'pick', ADMIN, { path: 'E:\\nas-projects\\p1' });
  r = await run(a.app, 'setUnc', ADMIN, { value: false }, r.state);
  assert.equal(r.state.unc, false);
  await run(a.app, 'test', ADMIN, { deviceId: MAC.id }, r.state);
  assert.equal(a.log.saved[0].mappings.length, 1);

  const b = build({ located: { ...LOC_NAS, via: 'unc', uncText: '\\\\nas\\Projects\\p1' } });
  r = await run(b.app, 'pick', ADMIN, { path: '\\\\nas\\Projects\\p1' });
  const tree = await b.app.view(ADMIN, { state: r.state });
  assert.ok(!items(tree).some((i) => i.id === 'unc'), '没经过链接就没有这个开关');
  await run(b.app, 'test', ADMIN, { deviceId: MAC.id }, r.state);
  assert.equal(b.log.saved[0].mappings.length, 1);
});

test('同一前缀同一设备：替换旧行，按钮带确认；不同设备的追加', async () => {
  const old = [
    { server: 'e:/nas-projects/p1/', mac: '/Volumes/old', device: MAC.id, note: '自动配对' },
    { server: 'E:\\nas-projects\\p1', mac: '/Volumes/other', device: 'd-other', note: '' },
  ];
  const { app, log } = build({ mappings: old });
  let r = await run(app, 'pick', ADMIN, { path: 'E:\\nas-projects\\p1' });
  const tree = await app.view(ADMIN, { state: r.state });
  assert.match(items(tree).find((i) => i.id === MAC.id).trailing.action.confirm, /替换/);
  r = await run(app, 'test', ADMIN, { deviceId: MAC.id }, r.state);
  const rows = log.saved[0].mappings;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], old[1]);
  assert.equal(rows[1].mac, '/Volumes/Projects/p1');
  assert.match(r.toast, /替换了旧行/);
});

test('实测失败：不写配置，给原因；配不上：不去实测', async () => {
  const f = build({ tested: { ok: false, code: 'probe-timeout', message: 'Mac 在时限内没有回应实测任务', leftovers: ['x'] } });
  let r = await run(f.app, 'pick', ADMIN, { path: 'E:\\nas-projects\\p1' });
  r = await run(f.app, 'test', ADMIN, { deviceId: MAC.id }, r.state);
  assert.equal(f.log.saved.length, 0);
  assert.match(r.toast, /实测没通过：Mac 在时限内/);
  assert.match(r.toast, /请手动删掉/);
  assert.equal(r.state.screen, 'result');

  const g = build({ located: { ...LOC_NAS, unc: { ...LOC_NAS.unc, share: 'Nope' } } });
  r = await run(g.app, 'pick', ADMIN, { path: 'E:\\x' });
  r = await run(g.app, 'test', ADMIN, { deviceId: MAC.id }, r.state);
  assert.match(r.toast, /配不上：/);
  assert.equal(g.log.probes.length, 0);
  assert.equal(g.log.saved.length, 0);
});

test('保存失败（setConfig 抛错）：给提示；设备 id 不是自己的 Mac：不实测', async () => {
  const a = build({ saveFails: true });
  let r = await run(a.app, 'pick', ADMIN, { path: 'E:\\nas-projects\\p1' });
  r = await run(a.app, 'test', ADMIN, { deviceId: MAC.id }, r.state);
  assert.match(r.toast, /保存失败：boom/);

  const b = build();
  r = await run(b.app, 'pick', ADMIN, { path: 'E:\\nas-projects\\p1' });
  for (const id of ['d-win001', 'd-nobody', '']) {
    const x = await run(b.app, 'test', ADMIN, { deviceId: id }, r.state);
    assert.match(x.toast, /不在你的设备里|不是服务器主机/);
  }
  assert.equal(b.log.probes.length, 0);
});

test('state 被改：test 不信 state 里的路径以外的任何东西，重新定位；路径坏了拒绝', async () => {
  const { app, log } = build();
  const bad = await run(app, 'test', ADMIN, { deviceId: MAC.id }, { screen: 'result', path: 'not-absolute' });
  assert.match(bad.toast, /过期/);
  assert.equal(log.probes.length, 0);
  // 没先 pick 直接带路径 test：照样重新 locate
  await run(app, 'test', ADMIN, { deviceId: MAC.id }, { screen: 'result', path: 'E:\\nas-projects\\p1', unc: true });
  assert.deepEqual(log.locates, ['E:\\nas-projects\\p1']);
  assert.equal(log.probes.length, 1);
});

test('刷新：请求在线 Mac 上报；没回应的标记并提示；回了就没有提示', async () => {
  const fresh = build();
  let r = await run(fresh.app, 'refresh', ADMIN, {}, { screen: 'home' });
  assert.deepEqual(fresh.log.requested, [[MAC.id]]);
  assert.match(r.toast, /已收到 1 台/);

  const stale = build({ noFresh: true });
  const p = await run(stale.app, 'pick', ADMIN, { path: 'E:\\nas-projects\\p1' });
  r = await run(stale.app, 'refresh', ADMIN, {}, p.state);
  assert.match(r.toast, /1 台 Mac 没有新的上报/);
  const tree = await stale.app.view(ADMIN, { state: r.state });
  assert.match(items(tree).find((i) => i.id === MAC.id).desc, /没有回应，以上是 2 分钟前的上报/);

  const off = build({ devices: [{ ...MAC, online: false }] });
  r = await run(off.app, 'refresh', ADMIN, {}, { screen: 'home' });
  assert.match(r.toast, /没有在线的 Mac/);
});

test('mergeRows：只替换同路径同设备的；写法不同（斜杠、大小写、末尾分隔符）也算同一个', () => {
  const { rows, replaced } = mergeRows([
    { server: 'e:/A/b/', mac: '/x', device: 'd1' },
    { server: 'E:\\a\\b', mac: '/y', device: 'd2' },
    { server: 'E:\\a\\b', mac: '/z', device: '' },
  ], { server: 'E:\\A\\B', mac: '/new', device: 'd1' });
  assert.equal(replaced, 1);
  assert.deepEqual(rows.map((r) => r.mac), ['/y', '/z', '/new']);
});

test('registerPairApp：有声明式应用能力才登记，登记项是只给主机的 pair 应用；上报到达时推刷新', () => {
  const calls = [];
  const listeners = [];
  const ctx = { has: (n) => n === 'ui.app.view', ui: { app: (spec) => calls.push(spec), refresh: (...a) => calls.push(['refresh', ...a]) }, ops: {} };
  const channel = { getReport: () => null, listReports: () => [], onReport: (fn) => listeners.push(fn) };
  const app = registerPairApp(ctx, { channel, getMappings: () => [], isHost: async () => true });
  assert.ok(app);
  assert.equal(calls[0].id, 'pair');
  assert.equal(calls[0].who, 'host');
  assert.equal(calls[0].titleEn, 'Mac path pairing');
  const spec = normApp(calls[0], { allowView: true });   // 核心的校验（标题不撞名、动作名合规）
  assert.equal(spec.fatal, null);
  assert.deepEqual(spec.warn, []);
  assert.equal(typeof calls[0].view, 'function');
  assert.ok(['home', 'rescan', 'browse', 'up', 'manual', 'pick', 'refresh', 'test', 'back', 'setUnc'].every((n) => typeof calls[0].actions[n] === 'function'));
  listeners[0]();
  assert.equal(calls[1][0], 'refresh');
  assert.equal(registerPairApp({ has: () => false, ui: { app() { throw new Error('不该调'); } } }, { channel, getMappings: () => [], isHost: async () => true }), null);
  assert.equal(registerPairApp({ has: () => true, ui: {} }, { channel, getMappings: () => [], isHost: async () => true }), null);
  void json;
});
