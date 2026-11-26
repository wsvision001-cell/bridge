// 挂载计划器的第三轮：档位限制、健康检查的范围与标红、Mac 上该挂的盘有没有挂上
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanner } from './planner.mjs';
import { normalizeRules, parsePath } from './paths.mjs';

const ROOT = 'D:\\bridge\\users';
const SYS = ROOT + '\\_system';
const UL = (host, share, segs = [], extra = {}) => ({ kind: 'unc', unc: { host, share, segs }, uncText: `\\\\${host}\\${share}`, via: 'symlink', reachable: true, hostAddrs: ['192.0.2.6'], ...extra });
const ACCOUNTS = [
  { id: 'alice-7k3m', name: 'alice', disabled: false, tier: 'pro', service: false },
  { id: 'bob', name: 'bob', disabled: false, tier: 'pro', service: false },
];
const CAROL = { id: 'carol-9x', name: 'carol', disabled: false, tier: 'user', service: false };
const CAROL_DEV = { id: 'd-carol', owner: 'u:carol-9x', name: 'Carol-Mac' };
const MAC_A = { id: 'd-alice', name: 'Alice-Mac', online: true, os: 'Darwin 24', tier: 'control' };
const BASE_LOCS = () => ({
  [ROOT]: UL('nas', 's', ['users']), [SYS]: UL('nas', 's', ['users', '_system']),
  [ROOT + '\\alice-7k3m']: UL('nas', 's', ['users', 'alice-7k3m']), [ROOT + '\\bob']: UL('nas', 's', ['users', 'bob']),
  [ROOT + '\\carol-9x']: UL('nas', 's', ['users', 'carol-9x']),
});

function build(over = {}) {
  const pushes = [];
  const reports = new Map();
  const adminReports = {};
  const state = {
    config: { memberRule: { enabled: true, mac: '/Volumes/{账号}', wide: false }, automount: true, members: true },
    rules: normalizeRules(over.mappings || []).rules, accounts: over.accounts || ACCOUNTS, credRev: 'CREDREV1',
  };
  const locs = over.locs || BASE_LOCS();
  const planner = createPlanner({
    getRules: () => state.rules,
    getConfig: () => state.config,
    core: { usersRootInfo: async () => ({ root: ROOT, system: SYS }), listAccounts: async () => { if (state.listFails) throw new Error('boom'); return state.listNull ? null : state.accounts; } },
    locate: async (p) => locs[p] || { kind: 'invalid', code: 'not-found' },
    serverIdentity: () => ({ names: ['SRV'], addrs: ['192.0.2.5'] }),
    ownDevices: async (who) => (who.user === 'alice-7k3m' ? [MAC_A] : []),
    channel: {
      getReport: (id) => adminReports[id] || null,
      getMemberReport: (id) => reports.get(id) || null,
      lastSeen: () => 0,
      pushMounts: (ids, reason) => pushes.push([ids, reason]),
      waitReport: async () => null,
    },
    creds: { info: () => ({ set: true, rev: state.credRev }) },
    deliveries: { lastFor: () => null },
    intervalMs: 0,
  });
  return { planner, state, pushes, reports, adminReports };
}
const withCarol = () => ({ accounts: [...ACCOUNTS, CAROL] });

test('普通档成员：清单为空、不带凭据；完全信任档照旧；档位一变，下一次请求就按新档位算', async () => {
  const { planner, state } = build(withCarol());
  await planner.ready;
  const c = await planner.planOf(CAROL_DEV);
  assert.equal(c.role, 'member');
  assert.deepEqual(c.items, []);
  assert.equal(c.credential, null);
  assert.equal((await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m' })).items.length, 1);
  state.accounts = [...ACCOUNTS, { ...CAROL, tier: 'pro' }];
  assert.equal((await planner.planOf(CAROL_DEV)).items.length, 1, '升档：下一次就有');
  state.accounts = [{ ...ACCOUNTS[0], tier: 'user' }, ACCOUNTS[1], CAROL];
  const down = await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m' });
  assert.deepEqual(down.items, [], '降档：下一次就空');
  assert.equal(down.credential, null);
  planner.dispose();
});

test('普通档成员取凭据：403 tier-not-allowed；降档后同样；不存在的账号仍是 not-member-device', async () => {
  const { planner, state } = build(withCarol());
  await planner.ready;
  const r = await planner.credentialCheck(CAROL_DEV);
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
  assert.equal(r.code, 'tier-not-allowed');
  const dev = { id: 'd-alice', owner: 'u:alice-7k3m', name: 'A' };
  assert.equal((await planner.credentialCheck(dev)).ok, true);
  state.accounts = [{ ...ACCOUNTS[0], tier: 'user' }, ACCOUNTS[1]];
  const after = await planner.credentialCheck(dev);
  assert.equal(after.code, 'tier-not-allowed');
  assert.equal(after.status, 403);
  assert.equal((await planner.credentialCheck({ id: 'd-x', owner: 'u:ghost' })).code, 'not-member-device');
  planner.dispose();
});

test('档位只读账号库（listAccounts）：不依赖 ctx.ops；账号库读不了（抛错 / null / 空表）时一律不给、也不清盘', async () => {
  const dev = { id: 'd-alice', owner: 'u:alice-7k3m', name: 'A' };
  const { planner, state } = build();
  await planner.ready;
  assert.equal((await planner.planOf(dev)).items.length, 1);
  for (const mode of ['listFails', 'listNull']) {
    state[mode] = true;
    const p = await planner.planOf(dev);
    assert.deepEqual(p.items, [], mode);
    assert.equal(p.drain, undefined, mode + '：读不到不算降档，不清盘');
    assert.equal(p.reason, 'unavailable', mode);
    assert.equal((await planner.credentialCheck(dev)).code, 'not-member-device', mode);
    state[mode] = false;
  }
  state.accounts = [];
  const empty = await planner.planOf(dev);
  assert.equal(empty.drain, undefined, '账号表读成空表按读不到算，不会让所有成员的 Mac 一起清盘');
  assert.equal(empty.reason, 'unavailable');
  planner.dispose();
});

// ── 清盘（drain）只有「真降为普通档」「账号停用 / 删除」两种；别的空清单一律只是不再挂新盘 ──
const MEMBER_DEV = { id: 'd-alice', owner: 'u:alice-7k3m', name: 'A' };
const member = (state, over) => { state.accounts = [{ ...ACCOUNTS[0], ...over }, ACCOUNTS[1]]; };

test('清盘：降为普通档 -> drain: true, reason: tier-not-allowed；停用 / 删除 -> account-disabled；回到完全信任档后 drain 消失', async () => {
  const { planner, state } = build();
  await planner.ready;
  const base = await planner.planOf(MEMBER_DEV);
  assert.equal(base.drain, undefined);
  assert.equal(base.reason, undefined);
  member(state, { tier: 'user' });
  const down = await planner.planOf(MEMBER_DEV);
  assert.deepEqual([down.items, down.drain, down.reason, down.credential], [[], true, 'tier-not-allowed', null]);
  assert.notEqual(down.rev, base.rev);
  member(state, { disabled: true });
  const off = await planner.planOf(MEMBER_DEV);
  assert.deepEqual([off.items, off.drain, off.reason], [[], true, 'account-disabled']);
  state.accounts = [ACCOUNTS[1]];
  const gone = await planner.planOf(MEMBER_DEV);
  assert.deepEqual([gone.drain, gone.reason], [true, 'account-disabled']);
  member(state, {});
  const back = await planner.planOf(MEMBER_DEV);
  assert.equal(back.drain, undefined);
  assert.equal(back.items.length, 1);
  assert.equal(back.rev, base.rev);
  planner.dispose();
});

test('清盘的档位优先：自动挂载关着 / 成员规则关着，普通档成员照样清盘（降档要收回凭据）', async () => {
  const { planner, state } = build(withCarol());
  await planner.ready;
  state.config.automount = false;
  assert.equal((await planner.planOf(CAROL_DEV)).drain, true);
  state.config.automount = true;
  state.config.memberRule.enabled = false;
  assert.equal((await planner.planOf(CAROL_DEV)).drain, true);
  planner.dispose();
});

test('空清单但不清盘：自动挂载总开关关、成员总规则关、模板无效、服务端定位失败（reason 说明原因）', async () => {
  const t = build();
  await t.planner.ready;
  const check = async (label, reason) => {
    const p = await t.planner.planOf(MEMBER_DEV);
    assert.deepEqual(p.items, [], label);
    assert.equal(p.drain, undefined, label + ' 不清盘');
    assert.equal(p.reason, reason, label);
    assert.equal(p.credential, null, label);
  };
  t.state.config.automount = false;
  await check('开关关', 'disabled');
  t.state.config.automount = true;
  t.state.config.memberRule.enabled = false;
  await check('规则关', 'disabled');
  t.state.config.memberRule.enabled = true;
  t.state.config.memberRule.mac = '没有占位符';
  await check('模板无效', 'unavailable');
  t.state.config.memberRule.mac = '/Volumes/{账号}';
  assert.equal((await t.planner.planOf(MEMBER_DEV)).items.length, 1, '恢复后又有清单');
  // 定位失败：新建账号缓存里没有，现算时 locate 失败
  t.state.accounts = [...ACCOUNTS, { id: 'dave', name: 'dave', disabled: false, tier: 'pro', service: false }];
  const p = await t.planner.planOf({ id: 'd-dave', owner: 'u:dave', name: 'D' });
  assert.deepEqual(p.items, []);
  assert.equal(p.drain, undefined, '定位失败不清盘');
  assert.equal(p.reason, 'unavailable');
  t.planner.dispose();
});

test('管理员设备：自动挂载关着回空清单，reason: disabled，没有 drain', async () => {
  const { planner, state } = build();
  await planner.ready;
  state.config.automount = false;
  const p = await planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
  assert.deepEqual([p.role, p.items, p.drain, p.reason], ['admin', [], undefined, 'disabled']);
  planner.dispose();
});

test('syncAccounts：降档 / 停用推 plan-changed（清盘信息靠它到客户端）', async () => {
  const { planner, state, pushes } = build();
  await planner.planOf(MEMBER_DEV);
  await planner.syncAccounts();
  member(state, { tier: 'user' });
  assert.equal(await planner.syncAccounts(), true);
  assert.deepEqual(pushes, [[['d-alice'], 'plan-changed']]);
  planner.dispose();
});

// ── trustPending：遗留的完全信任账号还没经管理员确认，按普通档处理，但不清盘 ──
const PENDING = { id: 'alice-7k3m', name: 'alice', disabled: false, tier: 'pro', service: false, trustPending: true };

test('trustPending：不给清单、不给凭据（403 tier-not-allowed）、不清盘；管理员确认后自动放行；确认降为普通才清盘', async () => {
  const { planner, state } = build();
  await planner.ready;
  state.accounts = [PENDING, ACCOUNTS[1]];
  const p = await planner.planOf(MEMBER_DEV);
  assert.deepEqual([p.items, p.credential, p.drain, p.reason], [[], null, undefined, 'trust-pending']);
  const c = await planner.credentialCheck(MEMBER_DEV);
  assert.deepEqual([c.ok, c.status, c.code], [false, 403, 'tier-not-allowed']);
  assert.match(c.error, /待管理员确认/);
  state.accounts = [{ ...PENDING, trustPending: false }, ACCOUNTS[1]];
  assert.equal((await planner.planOf(MEMBER_DEV)).items.length, 1);
  assert.equal((await planner.credentialCheck(MEMBER_DEV)).ok, true);
  state.accounts = [{ ...PENDING, tier: 'user', trustPending: false }, ACCOUNTS[1]];
  const d = await planner.planOf(MEMBER_DEV);
  assert.deepEqual([d.drain, d.reason], [true, 'tier-not-allowed']);
  planner.dispose();
});

test('trustPending：状态表显示「完全信任待管理员确认」（不算问题），成员规则 / 提示行 / 挂载检查都不给', async () => {
  const { planner, state } = build();
  await planner.ready;
  state.accounts = [PENDING, ACCOUNTS[1]];
  await planner.syncAccounts();
  await planner.refresh();
  const row = planner.snapshot().rows.find((r) => r.id === 'alice-7k3m');
  assert.equal(row.code, 'trust-pending');
  assert.equal(row.level, 'na');
  assert.match(row.message, /完全信任待管理员确认/);
  assert.match(row.tierText, /待确认/);
  assert.deepEqual(planner.memberRulesOf('alice-7k3m'), []);
  assert.equal(planner.memberLine('alice-7k3m'), null);
  assert.equal(await planner.mountIssue({ device: { id: 'd-alice' }, accountId: 'alice-7k3m', cwd: parsePath(ROOT + '\\alice-7k3m\\x') }), null);
  planner.dispose();
});

test('syncAccounts：trustPending 变了也算账号变化（确认后马上推给设备）', async () => {
  const { planner, state, pushes } = build();
  await planner.planOf(MEMBER_DEV);
  await planner.syncAccounts();
  state.accounts = [PENDING, ACCOUNTS[1]];
  assert.equal(await planner.syncAccounts(), true);
  assert.deepEqual(pushes, [[['d-alice'], 'plan-changed']]);
  planner.dispose();
});

test('账号表读不到时成员规则一律不给：管理员预览 ?as= 不会对普通档账号误给', async () => {
  const t = build({ accounts: [] });
  await t.planner.ready;
  assert.deepEqual(t.planner.memberRulesOf('alice-7k3m'), []);
  assert.equal(t.planner.memberLine('alice-7k3m'), null);
  t.planner.dispose();
});

test('状态表：普通档成员标「普通档：不需要挂载」（不算已挂上也不算问题）；他的 Mac 不给成员规则', async () => {
  const { planner } = build(withCarol());
  await planner.ready;
  const row = planner.snapshot().rows.find((r) => r.id === 'carol-9x');
  assert.equal(row.code, 'tier-user');
  assert.equal(row.level, 'na');
  assert.match(row.message, /普通档：不需要挂载/);
  assert.match(row.hint, /沙箱/);
  assert.equal(planner.snapshot().counts.bad, 2, 'alice 没上报、bob 没有 Mac 算问题，carol 不算');
  assert.deepEqual(planner.memberRulesOf('carol-9x'), [], '普通档的 Mac 不挂 NAS，成员规则不给');
  assert.equal(planner.memberLine('carol-9x'), null);
  assert.equal(planner.memberRulesOf('alice-7k3m').length, 2);
  planner.dispose();
});

test('syncAccounts：档位变了就重算并推给已取过清单的设备；没变不动', async () => {
  const { planner, state, pushes } = build();
  await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m', name: 'A' });
  assert.equal(await planner.syncAccounts(), false);
  assert.deepEqual(pushes, []);
  state.accounts = [{ ...ACCOUNTS[0], tier: 'user' }, ACCOUNTS[1]];
  assert.equal(await planner.syncAccounts(), true);
  assert.deepEqual(pushes, [[['d-alice'], 'plan-changed']]);
  assert.equal(await planner.syncAccounts(), false);
  planner.dispose();
});

// ── 健康检查的范围与标红 ──
test('healthScopes：成员目录所在的网络位置、有网络位置的规则前缀；本机盘和服务端自己的共享不进范围', async () => {
  const locs = {
    ...BASE_LOCS(),
    'E:\\nas-link\\p': UL('nas2', 'proj', ['p']),
    'F:\\local': { kind: 'local', code: 'not-network' },
    'G:\\own': { kind: 'server-share', unc: { host: 'SRV', share: 'x', segs: [] }, via: 'server-share', reachable: true },
  };
  const { planner } = build({ mappings: [{ server: 'E:\\nas-link\\p', mac: '/Volumes/p' }, { server: 'F:\\local', mac: '/Volumes/l' }, { server: 'G:\\own', mac: '/Volumes/o' }], locs });
  await planner.ready;
  const scopes = planner.healthScopes();
  assert.deepEqual(scopes.map((x) => x.id).sort(), ['members', 'rule:e:\\nas-link\\p']);
  const m = scopes.find((x) => x.kind === 'members');
  assert.equal(m.path, ROOT);
  assert.equal(m.share, '\\\\nas\\s');
  assert.equal(m.host, 'nas');
  assert.ok(m.alts.includes('\\\\nas\\s\\users'));
  const r = scopes.find((x) => x.kind === 'rule');
  assert.equal(r.share, '\\\\nas2\\proj');
  assert.equal(r.n, 1);
  planner.dispose();
});

test('healthScopes：usersRoot 在本机盘、只有成员目录各自链到 NAS：每个这样的成员一个范围', async () => {
  const locs = {
    [ROOT]: { kind: 'local', code: 'not-network' }, [SYS]: { kind: 'local', code: 'not-network' },
    [ROOT + '\\alice-7k3m']: UL('nas', 's', ['users', 'alice-7k3m']), [ROOT + '\\bob']: { kind: 'local', code: 'not-network' },
  };
  const { planner } = build({ locs });
  await planner.ready;
  assert.deepEqual(planner.healthScopes().map((x) => x.id), ['member:alice-7k3m']);
  planner.dispose();
});

test('挂上健康检查以后：成员状态表、已保存对照的标签都会标出「NAS 连不上」', async () => {
  const locs = { ...BASE_LOCS(), '\\\\nas\\P\\a': UL('nas', 'P', ['a']) };
  const { planner } = build({ mappings: [{ server: '\\\\nas\\P\\a', mac: '/Volumes/P/a' }], locs });
  await planner.ready;
  await planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
  const down = new Set();
  planner.attachHealth({ stateOf: (id) => ({ state: down.has(id) ? 'down' : 'ok' }) });
  assert.notEqual(planner.snapshot().rows[0].code, 'nas-down');
  down.add('members');
  const rows = planner.snapshot().rows;
  assert.deepEqual(rows.map((r) => r.code), ['nas-down', 'nas-down']);
  assert.equal(rows[0].level, 'bad');
  down.clear();
  down.add(planner.healthScopes().find((x) => x.kind === 'rule').id);
  assert.deepEqual(planner.adminTags(1).map((t) => t.state), ['nas-down', 'pending'], '服务端连不上排在前面');
  planner.dispose();
});

// ── Mac 上该挂的盘有没有挂上 ──
const ADMIN_MAP = [{ server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1' }];
function adminBuild() {
  const t = build({ mappings: ADMIN_MAP, locs: { ...BASE_LOCS(), '\\\\nas\\Projects\\p1': UL('nas', 'Projects', ['p1']) } });
  t.setItems = async (fn) => {
    const plan = await t.planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
    t.adminReports['d-admin'] = { receivedAt: 1, report: { automount: { planRev: plan.rev, items: fn(plan.items[0].id) } } };
  };
  return t;
}
const DEV = { id: 'd-admin', name: 'MacBook' };

test('mountIssue（管理员）：对应的挂载项没 ok 就是没挂上；ok 是挂上；没有上报 / 没这一项 / 路径不在规则里都是没证据', async () => {
  const t = adminBuild();
  await t.planner.ready;
  const cwd = parsePath('\\\\nas\\Projects\\p1\\sub\\x');
  assert.equal(await t.planner.mountIssue({ device: DEV, cwd }), null, '还没上报');
  await t.setItems((id) => [{ id, state: 'host-unreachable' }]);
  const bad = await t.planner.mountIssue({ device: DEV, cwd });
  assert.equal(bad.missing, true);
  assert.equal(bad.share, 'Projects');
  assert.equal(bad.state, 'host-unreachable');
  await t.setItems((id) => [{ id, state: 'ok' }]);
  assert.deepEqual(await t.planner.mountIssue({ device: DEV, cwd }), { missing: false });
  await t.setItems(() => [{ id: 'm-00000000', state: 'pending' }]);
  assert.equal(await t.planner.mountIssue({ device: DEV, cwd }), null, '上报里没有这一项');
  await t.setItems((id) => [{ id, state: 'pending' }]);
  assert.equal(await t.planner.mountIssue({ device: DEV, cwd: parsePath('E:\\elsewhere') }), null);
  t.state.config.automount = false;
  assert.equal(await t.planner.mountIssue({ device: DEV, cwd }), null, '自动挂载关着：没有该挂的盘');
  t.planner.dispose();
});

test('mountIssue（成员）：他自己目录对应的项；只在他自己的目录里才算', async () => {
  const t = build();
  await t.planner.ready;
  const plan = await t.planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m' });
  const dev = { id: 'd-alice', name: 'Alice-Mac' };
  const cwd = parsePath(ROOT + '\\alice-7k3m\\proj');
  assert.equal(await t.planner.mountIssue({ device: dev, accountId: 'alice-7k3m', cwd }), null, '还没上报');
  t.reports.set('d-alice', { receivedAt: 1, report: { automount: { planRev: plan.rev, items: [{ id: plan.items[0].id, state: 'auth-failed' }] } } });
  const bad = await t.planner.mountIssue({ device: dev, accountId: 'alice-7k3m', cwd });
  assert.equal(bad.missing, true);
  assert.equal(bad.share, 's');
  assert.equal(await t.planner.mountIssue({ device: dev, accountId: 'alice-7k3m', cwd: parsePath('E:\\x') }), null);
  t.reports.set('d-alice', { receivedAt: 1, report: { automount: { planRev: plan.rev, items: [{ id: plan.items[0].id, state: 'ok' }] } } });
  assert.deepEqual(await t.planner.mountIssue({ device: dev, accountId: 'alice-7k3m', cwd }), { missing: false });
  t.planner.dispose();
});

test('mountIssue（成员）：刚建的账号缓存里还没有他的计划，也要现算，不能因为缓存没有就漏过检查', async () => {
  const DAVE = { id: 'dave', name: 'dave', disabled: false, tier: 'pro', service: false };
  const locs = { ...BASE_LOCS(), [ROOT + '\\dave']: UL('nas', 's', ['users', 'dave']) };
  const known = build({ accounts: [...ACCOUNTS, DAVE], locs });
  await known.planner.ready;
  const plan = await known.planner.planOf({ id: 'd-dave', owner: 'u:dave' });
  const fresh = build({ locs });   // 启动时还没有 dave
  await fresh.planner.ready;
  fresh.state.accounts = [...ACCOUNTS, DAVE];
  fresh.reports.set('d-dave', { receivedAt: 1, report: { automount: { planRev: plan.rev, items: [{ id: plan.items[0].id, state: 'auth-failed' }] } } });
  const bad = await fresh.planner.mountIssue({ device: { id: 'd-dave', name: 'D' }, accountId: 'dave', cwd: parsePath(ROOT + '\\dave\\proj') });
  assert.equal(bad?.missing, true);
  known.planner.dispose();
  fresh.planner.dispose();
});

test('mountGate（换算工具用）：按规则看一组 Mac：有一台挂着就放行；全都没挂上才拒绝；没证据放行', async () => {
  const t = adminBuild();
  await t.planner.ready;
  const rule = t.state.rules[0];
  assert.deepEqual(await t.planner.mountGate({ rule, devices: [DEV] }), { mounted: null });
  await t.setItems((id) => [{ id, state: 'pending' }]);
  const g = await t.planner.mountGate({ rule, devices: [DEV] });
  assert.equal(g.mounted, false);
  assert.equal(g.share, 'Projects');
  await t.setItems((id) => [{ id, state: 'ok' }]);
  assert.equal((await t.planner.mountGate({ rule, devices: [DEV] })).mounted, true);
  t.planner.dispose();
});

test('清除统一凭据：完全信任档成员收到 clearCredential: true（不含 drain），即使自动挂载关着也能推 credential-changed', async () => {
  const { planner, state, pushes } = build();
  await planner.ready;
  const p0 = await planner.planOf(MEMBER_DEV);
  assert.equal(p0.clearCredential, undefined);
  assert.ok(p0.credential);

  // 自动挂载开着时清除凭据
  state.credRev = '';
  await planner.refresh();
  assert.deepEqual(pushes.at(-1), [['d-alice'], 'credential-changed']);
  const p1 = await planner.planOf(MEMBER_DEV);
  assert.equal(p1.clearCredential, true);
  assert.equal(p1.drain, undefined);
  assert.equal(p1.credential, null);
  assert.equal(p1.items.length, 1);

  // 重新设置凭据后再关自动挂载：此时不清凭据
  state.credRev = 'CREDREV2';
  state.config.automount = false;
  await planner.refresh();
  const pOff = await planner.planOf(MEMBER_DEV);
  assert.deepEqual(pOff.items, []);
  assert.equal(pOff.reason, 'disabled');
  assert.equal(pOff.clearCredential, undefined, '凭据还在，关自动挂载不能要求删钥匙串');
  assert.equal(pOff.drain, undefined);

  // 自动挂载关着时管理员点清除凭据：仍要下发 clearCredential: true 并推 credential-changed
  pushes.length = 0;
  state.credRev = '';
  await planner.refresh();
  assert.deepEqual(pushes, [[['d-alice'], 'credential-changed']]);
  const pOffClear = await planner.planOf(MEMBER_DEV);
  assert.deepEqual(pOffClear.items, []);
  assert.equal(pOffClear.reason, 'disabled');
  assert.equal(pOffClear.clearCredential, true);
  assert.equal(pOffClear.drain, undefined);
  assert.notEqual(pOffClear.rev, pOff.rev);
  planner.dispose();
});

test('syncAccounts：账号库临时读成空表 [] 时当作读不到，不覆盖缓存也不推空清单', async () => {
  const { planner, state, pushes } = build();
  await planner.ready;
  await planner.planOf(MEMBER_DEV);
  await planner.syncAccounts();
  pushes.length = 0;
  assert.equal(planner.memberRulesOf('alice-7k3m').length, 2);

  state.accounts = [];
  assert.equal(await planner.syncAccounts(), false, '临时空表不能算账号变化');
  assert.deepEqual(pushes, [], '不能给设备推空清单');
  assert.equal(planner.accounts().length, 2, '原有账号缓存不能被临时空表冲掉');
  assert.equal(planner.memberRulesOf('alice-7k3m').length, 2, '成员规则不能被误清空');

  // 即使随后调用 refresh，临时空表也不应冲掉已有账号缓存
  await planner.refresh();
  assert.equal(planner.accounts().length, 2);
  planner.dispose();
});
