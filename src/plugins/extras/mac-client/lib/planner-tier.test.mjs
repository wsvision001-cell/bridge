// 挂载计划器的第三轮：档位限制、健康检查的范围与标红、Mac 上该挂的盘有没有挂上
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanner } from './planner.mjs';
import { normalizeRules, parsePath } from './paths.mjs';

const ROOT = 'D:\\bridge\\users';
const SYS = ROOT + '\\_system';
const UL = (host, share, segs = [], extra = {}) => ({ kind: 'unc', unc: { host, share, segs }, uncText: `\\\\${host}\\${share}`, via: 'symlink', reachable: true, hostAddrs: ['10.0.0.6'], ...extra });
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
    ...(over.tierOf ? { tierOf: over.tierOf } : {}),
    getRules: () => state.rules,
    getConfig: () => state.config,
    core: { usersRootInfo: async () => ({ root: ROOT, system: SYS }), listAccounts: async () => state.accounts },
    locate: async (p) => locs[p] || { kind: 'invalid', code: 'not-found' },
    serverIdentity: () => ({ names: ['SRV'], addrs: ['10.0.0.5'] }),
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

test('档位的来源：注入的 tierOf 优先（公共接口），查不了（undefined）才退回账号列表，账号不可用（null）一律不给', async () => {
  let answer = 'user';
  const { planner } = build({ tierOf: async () => answer });
  await planner.ready;
  const dev = { id: 'd-alice', owner: 'u:alice-7k3m', name: 'A' };
  assert.deepEqual((await planner.planOf(dev)).items, [], '列表里是 pro，但 tierOf 说 user，以 tierOf 为准');
  answer = 'pro';
  assert.equal((await planner.planOf(dev)).items.length, 1);
  answer = undefined;
  assert.equal((await planner.planOf(dev)).items.length, 1, '退回列表');
  answer = null;
  assert.deepEqual((await planner.planOf(dev)).items, []);
  assert.equal((await planner.credentialCheck(dev)).code, 'not-member-device');
  planner.dispose();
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
