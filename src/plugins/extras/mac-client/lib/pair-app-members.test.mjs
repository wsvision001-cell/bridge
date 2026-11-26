// 「Mac 路径配对」应用的成员工作空间标签页
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairApp, cleanState, RISK_LINES } from './pair-app.mjs';
import { createCredStore } from './nas-cred.mjs';
import { normalizeBlocks } from '../../../ui-blocks.mjs';

const ADMIN = { kind: 'admin', key: 'admin' };
const MEMBER = { kind: 'user', key: 'u:1' };
const PASSWORD = 'SECRETPW-中文"\\';

function build(over = {}) {
  const log = { saved: [], credChanged: 0, refreshed: [] };
  let rule = { enabled: false, mac: '', wide: false, ...(over.rule || {}) };
  const files = new Map();
  const meta = new Map();
  const secrets = over.noSecrets ? null : { readSecrets: (d) => JSON.parse(files.get(d) || '{}'), writeSecrets: (d, m) => files.set(d, JSON.stringify(m)) };
  const creds = createCredStore({ dir: '/c', secrets, meta: { get: (k, d) => (meta.has(k) ? JSON.parse(JSON.stringify(meta.get(k))) : d), set: (k, v) => meta.set(k, v), delete: (k) => meta.delete(k) } });
  const snap = {
    enabled: rule.enabled, template: rule.mac, templateProblem: '', wide: rule.wide, coreOk: true, usersRoot: 'D:\\bridge\\users', usersRootNetwork: '\\\\nas\\s\\users', networkProblem: '',
    rows: over.rows || [
      { id: 'alice-7k3m', name: 'alice', tier: 'pro', tierText: '完全信任', device: 'Alice-Mac', online: true, macPath: '/Volumes/alice-7k3m', level: 'ok', status: '已挂上', code: 'ok', message: '已挂上', hint: '', credText: '2 小时前下发过', bridgeDirVisible: false },
      { id: 'bob', name: 'bob', tier: 'pro', tierText: '完全信任', device: '', online: false, macPath: '/Volumes/bob', level: 'bad', status: '没挂上', code: 'no-mac', message: '他没有登记 Mac 设备', hint: '在他的 Mac 上装 Bridge 客户端', credText: '' },
    ],
    counts: { ok: 1, bad: 1, total: 2 }, exposed: over.exposed || 0,
  };
  const members = {
    planner: { snapshot: () => snap, adminTags: (n) => (over.tags?.[n] || []), refreshMembers: async () => { log.refreshed.push(1); return { asked: 2, answered: 1 }; } },
    creds, getRule: () => rule, deliveredDevices: () => 3, onCredChanged: () => { log.credChanged++; },
  };
  const ctx = {
    ops: {}, has: () => true,
    setConfig: async (patch) => { if (over.saveFails) throw new Error('boom'); log.saved.push(patch); if (patch.memberRule) { rule = patch.memberRule; snap.enabled = rule.enabled; snap.wide = rule.wide; } },
    ui: { refresh: () => {} },
  };
  const channel = { getReport: () => null, listReports: () => [], requestReport() {}, waitReport: async () => null, dispatchProbe: async () => ({}), onReport: () => () => {} };
  const app = createPairApp({ ctx, channel, getMappings: () => over.mappings || [], isHost: async (w) => w?.kind === 'admin', members: over.noMembers ? null : members, deps: { candidates: async () => [], ownDevices: async () => [], serverIdentity: () => ({ names: [], addrs: [] }), refresh: () => {} } });
  return { app, log, creds, members, snap, getRule: () => rule, meta, files };
}

const find = (tree, pred, out = []) => { for (const b of Array.isArray(tree) ? tree : []) { if (pred(b)) out.push(b); if (b.children) find(b.children, pred, out); } return out; };
const run = (app, name, who, args, state) => app.actions[name](who, { args: args || {}, state: state || app.state });
const MS = { tab: 'members' };
const norm = (app, tree) => normalizeBlocks(tree, { plugin: 'mac-client', actions: Object.keys(app.actions) });

test('cleanState：tab 只认 members；缺省不写进 state', () => {
  assert.deepEqual(cleanState({ tab: 'members' }), { screen: 'home', browse: '', path: '', unc: true, tab: 'members' });
  assert.deepEqual(cleanState({ tab: 'evil' }), { screen: 'home', browse: '', path: '', unc: true });
});

test('顶层有两个标签页；tab 动作来回切换，切换时回到首页', async () => {
  const { app } = build();
  const home = await app.view(ADMIN, { state: {} });
  assert.equal(home[0].type, 'tabs');
  assert.deepEqual(home[0].items.map((i) => i.label), ['管理员工作空间', '成员工作空间']);
  assert.equal(home[0].value, 'admin');
  let r = await run(app, 'tab', ADMIN, { tab: 'members' }, { screen: 'result', path: 'E:\\x' });
  assert.equal(r.state.tab, 'members');
  assert.equal(r.state.screen, 'home');
  const mv = await app.view(ADMIN, { state: r.state });
  assert.equal(mv[0].value, 'members');
  r = await run(app, 'tab', ADMIN, { tab: 'admin' }, r.state);
  assert.equal(r.state.tab, undefined);
  // 规范化之后标签页还在（动作登记过）
  assert.equal(norm(app, home)[0].type, 'tabs');
  assert.equal(norm(app, mv)[0].type, 'tabs');
});

test('成员身份：成员标签页的 view 回空树，新动作都抛 403', async () => {
  const { app } = build();
  assert.deepEqual(await app.view(MEMBER, { state: MS }), []);
  for (const name of ['tab', 'saveMemberRule', 'setMemberEnabled', 'setWide', 'setCred', 'clearCred', 'refreshMembers']) {
    await assert.rejects(run(app, name, MEMBER, { tab: 'members', values: { mac: '/Volumes/{账号}', password: 'x', user: 'u' }, value: true }), (e) => e.status === 403, name);
  }
});

test('成员页：说明常驻（五条，tone 为 warn；不再有「必须在 NAS 上限权」的硬要求）、总规则、凭据、状态表、灰着的「迁移到…」', async () => {
  const { app } = build({ rule: { enabled: true, mac: '/Volumes/{账号}' } });
  const tree = await app.view(ADMIN, { state: MS });
  const sections = find(tree, (b) => b.type === 'section');
  const risk = sections.find((s) => s.title === '启用前请先读');
  assert.equal(risk.children[0].tone, 'warn');
  assert.equal(RISK_LINES.length, 5);
  for (const line of RISK_LINES) assert.ok(risk.children[0].text.includes(line));
  assert.match(risk.children[0].text, /普通档成员由 bridge 沙箱隔离/);
  assert.match(risk.children[0].text, /Mac 不挂 NAS/);
  assert.match(risk.children[0].text, /不下发凭据/);
  assert.match(risk.children[0].text, /同一个系统账户/);
  assert.match(risk.children[0].text, /对他们没有隔离意义/);
  assert.match(risk.children[0].text, /只开 SMB/);
  assert.match(risk.children[0].text, /不要用 NAS 管理员账号/);
  assert.match(risk.children[0].text, /服务端自己访问 NAS 请用另一个账号/);
  assert.doesNotMatch(risk.children[0].text, /必须|请在 NAS 上让成员/);
  assert.match(risk.children[0].text, /局域网 HTTP/);
  // 总规则：表单带当前模板，服务端一侧只读文字
  const form = find(tree, (b) => b.type === 'form' && b.id === 'memberRule')[0];
  assert.deepEqual(form.value, { mac: '/Volumes/{账号}' });
  assert.ok(find(tree, (b) => b.type === 'text' && /服务端一侧：D:\\bridge\\users（自动读取，不能改）；网络位置：\\\\nas\\s\\users/.test(b.text)).length);
  // 凭据表单：密码字段是 password 控件，不带 value
  const cred = find(tree, (b) => b.type === 'form' && b.id === 'cred')[0];
  assert.equal(cred.fields.password.widget, 'password');
  assert.equal(cred.value, undefined);
  // 状态表
  const table = find(tree, (b) => b.type === 'table')[0];
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0].status, '已挂上');
  assert.match(table.rows[1].reason, /他没有登记 Mac 设备。在他的 Mac 上装 Bridge 客户端/);
  // 迁移入口：没有动作、muted
  const mig = find(tree, (b) => b.type === 'list').flatMap((l) => l.items).find((i) => i.id === 'migrate');
  assert.equal(mig.action, undefined);
  assert.equal(mig.trailing, undefined);
  assert.equal(mig.badge, '以后');
  assert.equal(mig.tone, 'muted');
  // 规范化后表单、表格、按钮都还在
  const n = norm(app, tree);
  assert.equal(find(n, (b) => b.type === 'form').length, 2);
  assert.equal(find(n, (b) => b.type === 'table').length, 1);
  assert.equal(find(n, (b) => b.type === 'buttons').length, 1);
});

test('成员页：wide 关着时开它要确认，开着时关它不用确认；wide 开着常驻红色警告', async () => {
  const off = build({ rule: { enabled: true, mac: '/Volumes/{账号}', wide: false } });
  let sw = find(await off.app.view(ADMIN, { state: MS }), (b) => b.type === 'list').flatMap((l) => l.items).find((i) => i.id === 'wide');
  assert.match(sw.trailing.action.confirm, /整个共享/);
  assert.equal(sw.trailing.value, false);
  const on = build({ rule: { enabled: true, mac: '/Volumes/{账号}', wide: true } });
  const tree = await on.app.view(ADMIN, { state: MS });
  sw = find(tree, (b) => b.type === 'list').flatMap((l) => l.items).find((i) => i.id === 'wide');
  assert.equal(sw.trailing.action, 'setWide');
  assert.ok(find(tree, (b) => b.type === 'text' && b.tone === 'error' && /整个共享/.test(b.text)).length);
  // 规范化后 confirm 还在
  const n = norm(off.app, await off.app.view(ADMIN, { state: MS }));
  assert.match(find(n, (b) => b.type === 'list').flatMap((l) => l.items).find((i) => i.id === 'wide').trailing.action.confirm, /整个共享/);
});

test('saveMemberRule：合法模板写进配置（保留 enabled / wide）；不合法的不保存', async () => {
  const { app, log, getRule } = build({ rule: { enabled: true, wide: true, mac: '/Volumes/old/{账号}' } });
  const r = await run(app, 'saveMemberRule', ADMIN, { values: { mac: ' /Volumes/S/bridge-users/{account} ' } }, MS);
  assert.equal(r.toast, '模板已保存');
  assert.deepEqual(log.saved, [{ memberRule: { enabled: true, mac: '/Volumes/S/bridge-users/{account}', wide: true } }]);
  assert.equal(r.state.tab, 'members');
  for (const bad of ['', '/Volumes/share', '/Volumes/x-{账号}', '/Volumes/{账号}/{账号}', 'relative/{账号}', '/a/../{账号}']) {
    const b = await run(app, 'saveMemberRule', ADMIN, { values: { mac: bad } }, MS);
    assert.match(b.toast, /没有保存/, JSON.stringify(bad));
  }
  assert.equal(log.saved.length, 1);
  assert.equal(getRule().mac, '/Volumes/S/bridge-users/{account}');
});

test('setMemberEnabled：没有合法模板不让启用；停用随时可以', async () => {
  const a = build({ rule: { enabled: false, mac: '' } });
  let r = await run(a.app, 'setMemberEnabled', ADMIN, { value: true }, MS);
  assert.match(r.toast, /先填好路径模板/);
  assert.equal(a.log.saved.length, 0);
  const b = build({ rule: { enabled: false, mac: '/Volumes/{账号}' } });
  r = await run(b.app, 'setMemberEnabled', ADMIN, { value: true }, MS);
  assert.equal(b.log.saved[0].memberRule.enabled, true);
  r = await run(b.app, 'setMemberEnabled', ADMIN, { value: false }, MS);
  assert.equal(b.log.saved[1].memberRule.enabled, false);
  const c = build({ rule: { enabled: true, mac: '' } });   // 老数据里没模板也能停用
  await run(c.app, 'setMemberEnabled', ADMIN, { value: false }, MS);
  assert.equal(c.log.saved.length, 1);
});

test('setWide：开关写进配置；保存失败给提示', async () => {
  const a = build({ rule: { enabled: true, mac: '/Volumes/{账号}' } });
  await run(a.app, 'setWide', ADMIN, { value: true }, MS);
  assert.equal(a.log.saved[0].memberRule.wide, true);
  const f = build({ rule: { enabled: true, mac: '/Volumes/{账号}' }, saveFails: true });
  assert.match((await run(f.app, 'setWide', ADMIN, { value: true }, MS)).toast, /保存失败/);
});

test('setCred：存进加密存储；返回的 state、toast 里没有密码；通知计划器', async () => {
  const { app, creds, log, files, meta } = build();
  const r = await run(app, 'setCred', ADMIN, { values: { user: 'bridge-member', password: PASSWORD, domain: 'WORKGROUP' } }, MS);
  assert.equal(r.toast, '凭据已保存');
  assert.equal(JSON.stringify(r).includes('SECRETPW'), false);
  assert.equal(creds.reveal().password, PASSWORD);
  assert.equal(log.credChanged, 1);
  assert.equal(JSON.stringify([...meta]).includes('SECRETPW'), false);
  // 页面上只有「已设置：用户名……」
  const tree = await app.view(ADMIN, { state: r.state });
  const text = JSON.stringify(tree);
  assert.equal(text.includes('SECRETPW'), false);
  assert.match(text, /已设置：用户名 bridge-member，域 WORKGROUP，更新于 刚刚，已下发到 3 台 Mac/);
  assert.ok(files.size === 1);
});

test('setCred：出错时的 toast 不带密码（输入不合格、不支持加密保存、底层把密码带进了错误文字）', async () => {
  const a = build();
  let r = await run(a.app, 'setCred', ADMIN, { values: { user: '', password: PASSWORD } }, MS);
  assert.match(r.toast, /没有保存/);
  assert.equal(r.toast.includes('SECRETPW'), false);
  const n = build({ noSecrets: true });
  r = await run(n.app, 'setCred', ADMIN, { values: { user: 'u', password: PASSWORD } }, MS);
  assert.match(r.toast, /不支持加密保存/);
  assert.equal(r.toast.includes('SECRETPW'), false);
  // 底层抛出带密码的错误文字：被抹掉
  const evil = build();
  evil.members.creds.set = () => { throw new Error('写入失败：' + PASSWORD + ' 出错'); };
  r = await run(evil.app, 'setCred', ADMIN, { values: { user: 'u', password: PASSWORD } }, MS);
  assert.equal(r.toast.includes('SECRETPW'), false);
  assert.equal(evil.log.credChanged, 0);
});

test('clearCred：清除凭据并通知计划器', async () => {
  const { app, creds, log } = build();
  await run(app, 'setCred', ADMIN, { values: { user: 'u', password: 'pw' } }, MS);
  const r = await run(app, 'clearCred', ADMIN, {}, MS);
  assert.equal(r.toast, '凭据已清除');
  assert.equal(creds.info().set, false);
  assert.equal(log.credChanged, 2);
  // 带确认
  const tree = await app.view(ADMIN, { state: MS });
  assert.equal(find(tree, (b) => b.type === 'button' && b.label === '清除凭据').length, 0, '没设凭据时不显示清除按钮');
  await run(app, 'setCred', ADMIN, { values: { user: 'u', password: 'pw' } }, MS);
  const t2 = await app.view(ADMIN, { state: MS });
  assert.match(find(t2, (b) => b.type === 'button' && b.label === '清除凭据')[0].action.confirm, /继续吗/);
});

test('refreshMembers：让计划器去刷新，toast 说几台回报了', async () => {
  const { app, log } = build();
  const r = await run(app, 'refreshMembers', ADMIN, {}, MS);
  assert.match(r.toast, /2 台在线的成员 Mac.*1 台已回报/);
  assert.equal(log.refreshed.length, 1);
});

test('管理员页：「已保存的对照」每行带自动挂载状态；没有 members 后端时成员页说不可用', async () => {
  const { app } = build({
    mappings: [{ server: 'E:\\a', mac: '/Volumes/a', device: 'd1', note: '自动配对' }, { server: 'D:\\b', mac: '/Volumes/b' }],
    tags: { 1: [{ device: 'MacBook', state: 'ok' }, { device: 'Mini', state: 'auth-failed' }], 2: [{ device: 'MacBook', state: 'own-share' }] },
  });
  const tree = await app.view(ADMIN, { state: {} });
  const items = find(tree, (b) => b.type === 'list').flatMap((l) => l.items);
  const r1 = items.find((i) => i.id === 'row0');
  assert.match(r1.desc, /自动挂载：MacBook 已挂上；Mini NAS 拒绝了/);
  assert.match(items.find((i) => i.id === 'row1').desc, /MacBook 不用挂（Mac 自己的共享）/);
  const none = build({ noMembers: true });
  const tree2 = await none.app.view(ADMIN, { state: MS });
  assert.ok(find(tree2, (b) => b.type === 'empty').length);
  assert.match((await run(none.app, 'saveMemberRule', ADMIN, { values: { mac: '/Volumes/{账号}' } }, MS)).toast, /不可用/);
});

test('NAS 连不上：管理员页和成员页顶上都标红（error），恢复后没有；不会动对照表', async () => {
  const down = { share: '\\\\nas\\s', paths: ['D:\\x'], kinds: ['members'], since: 1 };
  const { app, log } = build({ rule: { enabled: true, mac: '/Volumes/{账号}' } });
  const hs = { down: [] };
  const withHealth = createPairApp({
    ctx: { ops: {}, has: () => true, setConfig: async (p) => { log.saved.push(p); }, ui: { refresh: () => {} } },
    channel: { getReport: () => null, listReports: () => [], requestReport() {}, waitReport: async () => null, dispatchProbe: async () => ({}), onReport: () => () => {} },
    getMappings: () => [], isHost: async (w) => w?.kind === 'admin', health: { snapshot: () => hs },
    members: null, deps: { candidates: async () => [], ownDevices: async () => [], serverIdentity: () => ({ names: [], addrs: [] }), refresh: () => {} },
  });
  const red = (tree) => find(tree, (b) => b.type === 'text' && b.tone === 'error' && /NAS 连不上/.test(b.text));
  assert.equal(red(await withHealth.view(ADMIN, { state: {} })).length, 0);
  hs.down = [down];
  const home = await withHealth.view(ADMIN, { state: {} });
  assert.equal(red(home).length, 1);
  assert.match(red(home)[0].text, /\\\\nas\\s/);
  assert.match(red(home)[0].text, /不会自动改对照表或换路径/);
  assert.equal(red(await withHealth.view(ADMIN, { state: MS })).length, 1);
  hs.down = [];
  assert.equal(red(await withHealth.view(ADMIN, { state: {} })).length, 0);
  assert.equal(log.saved.length, 0);
  assert.ok(app);
});

test('已保存对照的挂载小标签：NAS 连不上显示为「NAS 连不上」', async () => {
  const { app } = build({ mappings: [{ server: '\\\\nas\\s\\a', mac: '/Volumes/s/a' }], tags: { 1: [{ device: '服务端', state: 'nas-down' }, { device: 'MacBook', state: 'ok' }] } });
  const tree = await app.view(ADMIN, { state: {} });
  const row = find(tree, (b) => b.type === 'list').flatMap((l) => l.items).find((i) => i.id === 'row0');
  assert.match(row.desc, /自动挂载：服务端 NAS 连不上；MacBook 已挂上/);
});
