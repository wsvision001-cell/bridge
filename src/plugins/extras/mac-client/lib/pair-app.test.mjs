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
  const log = { saved: [], probes: [], refreshes: [], locates: [], requested: [], pushedMounts: [] };
  let mappings = over.mappings || [];
  const reports = new Map(over.reports || [[MAC.id, { deviceId: MAC.id, deviceName: 'MacBook', receivedAt: Date.now() - 120_000, report: REPORT }]]);
  const channel = {
    getReport: (id) => reports.get(id) || null,
    listReports: () => [...reports.values()],
    requestReport: (ids) => { log.requested.push(ids); },
    pushMounts: (ids, reason, opts) => { log.pushedMounts.push([ids, reason, opts]); return (ids || []).length; },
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
    ...(over.members ? { members: over.members } : {}),
    deps: {
      locate: async (p) => { log.locates.push(p); return over.located || LOC_NAS; },
      candidates: async () => over.candidates || [{ path: 'E:\\nas-projects', label: '链接：E:\\nas-projects', uncText: '\\\\nas\\Projects', via: 'symlink', source: 'link' }],
      listDirs: async (p) => over.listing?.(p) || { ok: true, path: p, parent: '', dirs: [{ name: 'p1', path: p.replace(/\\$/, '') + '\\p1' }, { name: 'lnk', path: p.replace(/\\$/, '') + '\\lnk', link: true }], truncated: false },
      listDrives: async () => [{ path: 'C:\\', name: 'C:' }, { path: 'E:\\', name: 'E:' }],
      netUse: async () => over.netUse || [],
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

test('浏览：盘符与网络位置 → 进目录 → 上一级 → 选这个', async () => {
  const { app } = build({
    netUse: [{ drive: 'Z:', unc: '\\\\nas.example\\Data\\sub' }],
    mappings: [{ server: '\\\\192.0.2.30\\Archive\\2026', mac: '/Volumes/Archive/2026' }],
    reports: [[MAC.id, { deviceId: MAC.id, deviceName: 'MacBook', receivedAt: Date.now() - 120_000, report: { ...REPORT, mounts: [{ host: 'studio.local', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: [] }] } }]],
  });
  let r = await run(app, 'browse', ADMIN, { path: '' });
  assert.deepEqual(r.state, { screen: 'browse', browse: '', path: '', unc: true });
  let tree = await app.view(ADMIN, { state: r.state });
  const secs = find(tree, (b) => b.type === 'section');
  const driveSec = secs.find((s) => s.title === '本机盘符');
  const netSec = secs.find((s) => s.title === '网络位置');
  assert.ok(driveSec && netSec, '顶层列出本机盘符与网络位置两组');
  assert.deepEqual(items([driveSec]).map((i) => i.title), ['C:', 'E:']);
  assert.ok(!items([driveSec])[0].trailing, '盘符那一层不给「选这个」');
  assert.deepEqual(items([netSec]).map((i) => i.title), ['\\\\nas.example\\Data', '\\\\192.0.2.30\\Archive', '\\\\studio\\Projects']);
  assert.deepEqual(items([netSec])[0].action, { name: 'browse', args: { path: '\\\\nas.example\\Data' } });
  // 规范化后网络位置分组和动作都在
  assert.equal(find(valid(app, tree), (b) => b.type === 'section' && b.title === '网络位置').length, 1);

  // 点进网络位置 → 进子目录 → 上一级回到共享根 → 再上一级回到顶层
  r = await run(app, 'browse', ADMIN, { path: '\\\\studio\\Projects' }, r.state);
  assert.equal(r.state.browse, '\\\\studio\\Projects');
  r = await run(app, 'browse', ADMIN, { path: '\\\\studio\\Projects\\renamed-proj' }, r.state);
  assert.equal(r.state.browse, '\\\\studio\\Projects\\renamed-proj');
  r = await run(app, 'up', ADMIN, {}, r.state);
  assert.equal(r.state.browse, '\\\\studio\\Projects');
  r = await run(app, 'up', ADMIN, {}, r.state);
  assert.equal(r.state.browse, '', 'UNC 共享根的上一级回到顶层列表');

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

test('结果屏与首页：target-missing 区分文案；缺失候选标「目标文件夹不存在」并带 warn', async () => {
  const missingLoc = { ...LOC_NAS, unc: { host: 'nas.example', share: 'Projects', segs: ['old-name'] }, uncText: '\\\\nas.example\\Projects\\old-name', reachable: false, code: 'target-missing' };
  const rep = { ...REPORT, mounts: [{ host: 'nas.example', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: [] }] };
  const { app } = build({
    located: missingLoc,
    reports: [[MAC.id, { deviceId: MAC.id, deviceName: 'MacBook', receivedAt: Date.now() - 60_000, report: rep }]],
    candidates: [
      { path: 'E:\\ok', label: '链接：E:\\ok', uncText: '\\\\nas.example\\Projects\\renamed-proj', via: 'symlink', source: 'link' },
      { path: 'E:\\old', label: '链接：E:\\old', uncText: '\\\\nas.example\\Projects\\old-name', via: 'symlink', source: 'link', missing: true },
    ],
  });
  // 首页候选列表：缺失项带「目标文件夹不存在」和 warn
  await app.view(ADMIN, { state: {} });
  await new Promise((r) => setTimeout(r, 20));
  const home = await app.view(ADMIN, { state: {} });
  const oldCand = items(home).find((i) => i.id === 'E:\\old');
  assert.match(oldCand.desc, /目标文件夹不存在/);
  assert.equal(oldCand.tone, 'warn');
  assert.equal(oldCand.badge, '不存在');
  const okCand = items(home).find((i) => i.id === 'E:\\ok');
  assert.doesNotMatch(okCand.desc, /目标文件夹不存在/);
  assert.equal(okCand.tone, undefined);
  assert.equal(items(valid(app, home)).find((i) => i.id === 'E:\\old').tone, 'warn');

  // 结果屏：区分 target-missing 和 server-unreachable
  const r = await run(app, 'pick', ADMIN, { path: 'E:\\old' });
  const tree = await app.view(ADMIN, { state: r.state });
  const infoText = find(tree, (b) => b.type === 'text' && /网络位置：/.test(b.text))[0];
  assert.equal(infoText.tone, 'warn');
  assert.match(infoText.text, /NAS 能连上，但没有这个文件夹/);
  assert.doesNotMatch(infoText.text, /服务端现在连不上/);
  const macRow = items(tree).find((i) => i.id === MAC.id);
  assert.equal(macRow.badge, '配不上');
  assert.match(macRow.desc, /NAS 能连上，但没有这个文件夹（可能被改名或删了）/);
  assert.doesNotMatch(macRow.desc, /可能没开共享|已睡眠/);

  // server-unreachable 仍保持「服务端现在连不上」
  const downLoc = { ...missingLoc, code: 'server-unreachable' };
  const downApp = build({
    located: downLoc,
    reports: [[MAC.id, { deviceId: MAC.id, deviceName: 'MacBook', receivedAt: Date.now() - 60_000, report: rep }]],
  }).app;
  const rDown = await run(downApp, 'pick', ADMIN, { path: 'E:\\old' });
  const downTree = await downApp.view(ADMIN, { state: rDown.state });
  assert.match(find(downTree, (b) => b.type === 'text' && /网络位置：/.test(b.text))[0].text, /服务端现在连不上/);
  assert.match(items(downTree).find((i) => i.id === MAC.id).desc, /服务端连不上 \\\\nas\.example\\Projects/);

  // target-denied 单独提示无权限，不显示「连不上」；候选 unknown / denied 显示对应文案
  const deniedLoc = { ...missingLoc, code: 'target-denied' };
  const deniedApp = build({
    located: deniedLoc,
    reports: [[MAC.id, { deviceId: MAC.id, deviceName: 'MacBook', receivedAt: Date.now() - 60_000, report: rep }]],
    candidates: [
      { path: 'E:\\unk', label: '链接：E:\\unk', uncText: '\\\\nas.example\\Projects\\p', via: 'symlink', source: 'link', unknown: true },
      { path: 'E:\\den', label: '链接：E:\\den', uncText: '\\\\nas.example\\Projects\\s', via: 'symlink', source: 'link', denied: true },
    ],
  }).app;
  await deniedApp.view(ADMIN, { state: {} });
  await new Promise((r) => setTimeout(r, 20));
  const deniedHome = await deniedApp.view(ADMIN, { state: {} });
  const unkCand = items(deniedHome).find((i) => i.id === 'E:\\unk');
  assert.match(unkCand.desc, /暂时没查到/);
  assert.doesNotMatch(unkCand.desc, /目标文件夹不存在/);
  assert.equal(unkCand.badge, undefined);
  const denCand = items(deniedHome).find((i) => i.id === 'E:\\den');
  assert.match(denCand.desc, /没有权限/);
  assert.equal(denCand.tone, 'warn');
  assert.equal(denCand.badge, '无权限');
  const rDen = await run(deniedApp, 'pick', ADMIN, { path: 'E:\\den' });
  const denTree = await deniedApp.view(ADMIN, { state: rDen.state });
  const denInfo = find(denTree, (b) => b.type === 'text' && /网络位置：/.test(b.text))[0];
  assert.match(denInfo.text, /NAS 能连上，但服务端没有权限读这个文件夹/);
  assert.doesNotMatch(denInfo.text, /服务端现在连不上/);
  assert.match(items(denTree).find((i) => i.id === MAC.id).desc, /NAS 能连上，但服务端没有权限读这个文件夹/);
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

test('已保存对照行的自动挂载 tag 与「重试挂载」按钮：auth 封锁显示按钮，点按推 retryAuth:true，桶满旁注提示，成员 403', async () => {
  const nowMs = new Date(2026, 10, 27, 10, 0, 0).getTime();
  const sixHoursLater = new Date(nowMs + 6 * 3600_000).toISOString();
  const fourMinLater = new Date(nowMs + 4 * 60_000).toISOString();
  const retryCalls = [];
  const { app, log } = build({
    mappings: [
      { server: 'E:\\nas-projects\\p1', mac: '/Volumes/Projects/p1', device: MAC.id },
      { server: 'E:\\nas-projects\\p2', mac: '/Volumes/Projects/p2', device: MAC.id },
      { server: 'E:\\nas-projects\\p3', mac: '/Volumes/Projects/p3', device: MAC.id },
    ],
    members: {
      planner: {
        adminTags: (n) => (n === 1
          ? [{ device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater }]
          : n === 2
            ? [{ device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater, retryAfter: fourMinLater }]
            : [{ device: 'MacBook', state: 'ok' }]),
        adminAuthTargets: (n) => (n === 1
          ? [{ deviceId: MAC.id, device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater }]
          : n === 2
            ? [{ deviceId: MAC.id, device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater, retryAfter: fourMinLater }]
            : []),
        retryMount: (ids) => { retryCalls.push(ids); return ids.length; },
        snapshot: () => ({ rows: [], counts: { ok: 0, bad: 0, total: 0 } }),
      },
      getRule: () => ({ enabled: false, mac: '', wide: false }),
      creds: { info: () => ({ available: true, set: false }) },
      deliveredDevices: () => 0,
      onCredChanged: () => {},
    },
  });
  // 用固定 now 验证精确的 HH:MM 文案
  const fixedApp = createPairApp({
    ctx: { ops: {}, has: () => true, setConfig: async () => {}, ui: { refresh: () => {} } },
    channel: {
      getReport: () => null, listReports: () => [], requestReport: () => {}, waitReport: async () => null, onReport: () => () => {},
      pushMounts: (ids, reason, opts) => { log.pushedMounts.push([ids, reason, opts]); return ids.length; },
    },
    getMappings: () => [
      { server: 'E:\\nas-projects\\p1', mac: '/Volumes/Projects/p1', device: MAC.id },
      { server: 'E:\\nas-projects\\p2', mac: '/Volumes/Projects/p2', device: MAC.id },
      { server: 'E:\\nas-projects\\p3', mac: '/Volumes/Projects/p3', device: MAC.id },
    ],
    isHost: async (w) => w?.kind === 'admin',
    members: {
      planner: {
        adminTags: (n) => (n === 1
          ? [{ device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater }]
          : n === 2
            ? [{ device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater, retryAfter: fourMinLater }]
            : [{ device: 'MacBook', state: 'ok' }]),
        adminAuthTargets: (n) => (n === 1
          ? [{ deviceId: MAC.id, device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater }]
          : n === 2
            ? [{ deviceId: MAC.id, device: 'MacBook', state: 'auth-needed', blockedUntil: sixHoursLater, retryAfter: fourMinLater }]
            : []),
        retryMount: (ids) => { retryCalls.push(ids); return ids.length; },
        snapshot: () => ({ rows: [], counts: { ok: 0, bad: 0, total: 0 } }),
      },
      getRule: () => ({ enabled: false, mac: '', wide: false }),
      creds: { info: () => ({ available: true, set: false }) },
      deliveredDevices: () => 0,
      onCredChanged: () => {},
    },
    deps: {
      candidates: async () => [],
      ownDevices: async () => [MAC, WIN],
      now: () => nowMs,
      refresh: () => {},
    },
  });
  const tree = await fixedApp.view(ADMIN, { state: { screen: 'home' } });
  const norm = valid(fixedApp, tree);
  const rows = items(norm);
  const r1 = rows.find((i) => i.id === 'row0');
  const r2 = rows.find((i) => i.id === 'row1');
  const r3 = rows.find((i) => i.id === 'row2');
  assert.match(r1.desc, /暂停到 16:00/, '第 1 行应显示暂停到 HH:MM');
  assert.equal(r1.trailing?.type, 'button', 'auth 封锁行应显示「重试挂载」按钮');
  assert.equal(r1.trailing?.label, '重试挂载');
  assert.equal(r1.trailing?.action?.name, 'retryMount');
  assert.doesNotMatch(r1.desc, /为避免 NAS 封锁/, '未满桶时不显示桶满等待提示');
  assert.equal(r2.trailing?.label, '重试挂载');
  assert.match(r2.desc, /为避免 NAS 封锁，10:04 后才能再试/, '桶满时按钮旁显示等待提示');
  assert.equal(r3.trailing, undefined, '正常已挂上行不显示重试挂载按钮');

  // 点击第 1 行按钮：经 planner.retryMount 推 retryAuth:true
  const res1 = await run(fixedApp, 'retryMount', ADMIN, r1.trailing.action.args);
  assert.deepEqual(retryCalls, [[MAC.id]]);
  assert.match(res1.toast, /已通知/);
  // 点击第 2 行（桶满）按钮：仍推任务并提示到 HH:MM 才能再试
  const res2 = await run(fixedApp, 'retryMount', ADMIN, r2.trailing.action.args);
  assert.equal(retryCalls.length, 2);
  assert.match(res2.toast, /为避免 NAS 封锁，10:04 后才能再试/);
  // 成员调用 retryMount 必须 403，且 view 为空
  assert.deepEqual(await fixedApp.view(MEMBER, { state: { screen: 'home' } }), []);
  await assert.rejects(run(fixedApp, 'retryMount', MEMBER, { row: 1, deviceId: MAC.id }), (e) => e.status === 403);
  // 伪造不属于管理员的设备 id：拒绝推送
  const badRes = await run(fixedApp, 'retryMount', ADMIN, { row: 1, deviceId: 'd-stranger' });
  assert.equal(retryCalls.length, 2);
  assert.match(badRes.toast, /找不到|不在你的设备/);
  void app;
});

test('已保存对照行：用户手挂了成员统一账号卷（state:ok, account:member-credential）显示告警文案且不显示密码或账号名', async () => {
  const { app } = build({
    mappings: [{ server: 'E:\\nas-projects\\p1', mac: '/Volumes/Projects/p1', device: MAC.id }],
    members: {
      planner: {
        adminTags: () => [{ device: 'MacBook', state: 'ok', account: 'member-credential' }],
        adminAuthTargets: () => [],
        snapshot: () => ({ rows: [], counts: { ok: 0, bad: 0, total: 0 } }),
      },
      getRule: () => ({ enabled: false, mac: '', wide: false }),
      creds: { info: () => ({ available: true, set: false }) },
      deliveredDevices: () => 0,
      onCredChanged: () => {},
    },
  });
  const tree = await app.view(ADMIN, { state: { screen: 'home' } });
  const row = items(valid(app, tree)).find((i) => i.id === 'row0');
  assert.ok(row);
  assert.match(row.desc, /当前用的是成员统一账号/);
  assert.equal(row.tone, 'warn');
  assert.equal(row.trailing, undefined, '已挂上的成员账号卷不是 auth 封锁，不弹重试按钮');
});
