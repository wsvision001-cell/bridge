import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanner } from './planner.mjs';
import { normalizeRules, parsePath, translatePath } from './paths.mjs';
import { locKey } from './mount-plan.mjs';

const ROOT = 'D:\\bridge\\users';
const SYS = ROOT + '\\_system';
const UL = (host, share, segs = [], extra = {}) => ({ kind: 'unc', unc: { host, share, segs }, uncText: `\\\\${host}\\${share}`, via: 'symlink', reachable: true, hostAddrs: ['192.0.2.6'], ...extra });
const ACCOUNTS = [
  { id: 'alice-7k3m', name: 'alice', disabled: false, tier: 'pro', service: false },
  { id: 'bob', name: 'bob', disabled: false, tier: 'pro', service: false },
];
const MAC_A = { id: 'd-alice', name: 'Alice-Mac', online: true, os: 'Darwin 24', tier: 'control' };

function build(over = {}) {
  const pushes = [];
  const reports = new Map(over.memberReports || []);
  const locMap = over.locs || {
    [ROOT]: UL('nas', 's', ['users']),
    [SYS]: UL('nas', 's', ['users', '_system']),
    [ROOT + '\\alice-7k3m']: UL('nas', 's', ['users', 'alice-7k3m']),
    [ROOT + '\\bob']: UL('nas', 's', ['users', 'bob']),
  };
  const state = { config: { memberRule: { enabled: true, mac: '/Volumes/{账号}', wide: false }, automount: true, members: true }, rules: normalizeRules(over.mappings || []).rules, accounts: over.accounts || ACCOUNTS, credRev: over.credRev === undefined ? 'CREDREV1' : over.credRev };
  const located = [];
  const planner = createPlanner({
    getRules: () => state.rules,
    getConfig: () => state.config,
    core: { usersRootInfo: async () => (over.noRoot ? null : { root: ROOT, system: SYS }), listAccounts: async () => state.accounts },
    locate: async (p) => { located.push(p); return locMap[p] || { kind: 'invalid', code: 'not-found' }; },
    serverIdentity: () => ({ names: ['SRV'], addrs: ['192.0.2.5'] }),
    ownDevices: async (who) => (over.devices ? over.devices(who) : who.user === 'alice-7k3m' ? [MAC_A] : []),
    channel: {
      getReport: (id) => over.adminReports?.[id] || null,
      getMemberReport: (id) => reports.get(id) || null,
      lastSeen: () => 0,
      pushMounts: (ids, reason, opts) => pushes.push(opts ? [ids, reason, opts] : [ids, reason]),
      waitReport: async () => null,
    },
    creds: { info: () => (state.credRev ? { set: true, rev: state.credRev, ...(over.credInfo || {}) } : { set: false }) },
    deliveries: { lastFor: () => null },
    intervalMs: 0,
  });
  return { planner, state, pushes, located, reports };
}

test('读不到 usersRoot：围栏全拒绝、成员规则不给、状态表报 users-root-unknown', async () => {
  const { planner } = build({ noRoot: true });
  await planner.ready;
  assert.equal(planner.memberOn(), false);
  const f = planner.fenceOf('alice-7k3m');
  assert.equal(f.areas, '*');
  assert.equal(f.denies(parsePath('E:\\projects')), true);
  assert.deepEqual(planner.memberRulesOf('alice-7k3m'), []);
  assert.equal(planner.memberLine('alice-7k3m'), null);
  assert.equal(planner.snapshot().rows[0].code, 'users-root-unknown');
  assert.equal(planner.snapshot().coreOk, false);
  planner.dispose();
});

test('正常：成员只拿自己的规则（原写法 + UNC 写法）；围栏认原写法和 UNC 写法', async () => {
  const { planner } = build();
  await planner.ready;
  assert.equal(planner.memberOn(), true);
  const rules = planner.memberRulesOf('alice-7k3m');
  assert.deepEqual(rules.map((r) => r.server.kind), ['drive', 'unc']);
  const f = planner.fenceOf('alice-7k3m');
  const P = (s) => parsePath(s);
  assert.equal(f.denies(P(ROOT + '\\alice-7k3m\\a')), false);
  assert.equal(f.denies(P('\\\\nas\\s\\users\\alice-7k3m\\a')), false);
  assert.equal(f.denies(P(ROOT + '\\bob\\a')), true);
  assert.equal(f.denies(P('\\\\nas\\s\\users\\bob')), true);
  assert.equal(f.denies(P(SYS + '\\users.json')), true);
  assert.equal(f.denies(P('\\\\nas\\s\\users\\_system')), true);
  assert.equal(f.denies(P(ROOT + '\\alice-7k3m\\.bridge\\x')), true);
  // 实际换算：两个会话得到的结果不一样
  const all = [...rules];
  const own = translatePath(ROOT + '\\alice-7k3m\\x.txt', all, { to: 'mac', fence: f });
  assert.equal(own.result, '/Volumes/alice-7k3m/x.txt');
  assert.equal(translatePath(ROOT + '\\bob\\x.txt', all, { to: 'mac', fence: f }).ok, false);
  // 管理员写过一条把整个 usersRoot 共享给所有 Mac 的规则：成员拿它也换不出别人的目录
  const wide = normalizeRules([{ server: ROOT, mac: '/Volumes/users' }]).rules;
  assert.equal(translatePath(ROOT + '\\bob\\x.txt', [...all, ...wide], { to: 'mac', fence: f }).reason, 'denied');
  assert.equal(translatePath('/Volumes/users/_system/users.json', [...all, ...wide], { to: 'server', fence: f }).reason, 'denied');
  const bobRules = planner.memberRulesOf('bob');
  assert.equal(translatePath(ROOT + '\\bob\\x.txt', bobRules, { to: 'mac', fence: planner.fenceOf('bob') }).result, '/Volumes/bob/x.txt');
  assert.deepEqual(planner.memberLine('alice-7k3m'), { server: ROOT + '\\alice-7k3m', mac: '/Volumes/alice-7k3m' });
  planner.dispose();
});

test('成员设备的计划：只有他自己的一项，带凭据 rev；不是 bridge 凭据以外的东西', async () => {
  const { planner } = build();
  const plan = await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m', name: 'Alice-Mac' });
  assert.equal(plan.role, 'member');
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].share, 's');
  assert.equal(plan.items[0].path, 'users/alice-7k3m');
  assert.equal(plan.items[0].mountPoint, '/Volumes/alice-7k3m');
  assert.deepEqual(plan.credential, { rev: 'CREDREV1', host: 'nas' });
  // 另一个成员拿到的是他自己的
  const bob = await planner.planOf({ id: 'd-bob', owner: 'u:bob', name: 'B' });
  assert.equal(bob.items[0].mountPoint, '/Volumes/bob');
  assert.notEqual(bob.items[0].id, plan.items[0].id);
  planner.dispose();
});

test('成员规则没启用或 automount 关着：成员计划为空；没配凭据时 credential 为 null', async () => {
  const a = build();
  a.state.config.memberRule.enabled = false;
  await a.planner.ready;
  a.planner.invalidate();
  await a.planner.refresh({ force: true });
  assert.deepEqual((await a.planner.planOf({ id: 'd', owner: 'u:alice-7k3m' })).items, []);
  assert.equal(a.planner.snapshot().rows[0].code, 'rule-off');
  a.planner.dispose();
  const b = build({ credRev: '' });
  const p = await b.planner.planOf({ id: 'd', owner: 'u:alice-7k3m' });
  assert.equal(p.items.length, 1);
  assert.equal(p.credential, null);
  b.state.config.automount = false;
  assert.deepEqual((await b.planner.planOf({ id: 'd', owner: 'u:alice-7k3m' })).items, []);
  b.planner.dispose();
});

test('刚建的账号（缓存里还没有）：取清单时现算', async () => {
  const { planner, state, located } = build({ locs: undefined });
  await planner.ready;
  state.accounts = [...ACCOUNTS, { id: 'carol-1', name: 'carol', disabled: false, tier: 'pro', service: false }];   // 缓存里没有 carol，现读的列表里有
  const p = await planner.planOf({ id: 'd-c', owner: 'u:carol-1' });
  assert.equal(p.items.length, 0, '位置没定位到（假 locate 里没有这个目录）：回空清单');
  assert.ok(located.includes(ROOT + '\\carol-1'));
  planner.dispose();
});

test('服务端那一侧的问题进状态表：本机盘、没有目录、模板对不上、wide', async () => {
  const local = build({ locs: { [ROOT]: { kind: 'local', code: 'not-network' }, [SYS]: { kind: 'local', code: 'not-network' }, [ROOT + '\\alice-7k3m']: { kind: 'local', code: 'not-network' }, [ROOT + '\\bob']: { kind: 'invalid', code: 'not-found' } } });
  await local.planner.ready;
  const snap = local.planner.snapshot();
  assert.deepEqual(snap.rows.map((r) => r.code), ['not-network', 'server-dir-missing']);
  assert.equal(snap.networkProblem, 'not-network');
  local.planner.dispose();
  const wide = build();
  wide.state.config.memberRule.mac = '/Volumes/s/users/{账号}';
  await wide.planner.ready;
  await wide.planner.refresh({ force: true });
  assert.equal(wide.planner.snapshot().rows[0].code, 'wide-blocked');
  assert.deepEqual((await wide.planner.planOf({ id: 'd', owner: 'u:alice-7k3m' })).items, []);
  wide.state.config.memberRule.wide = true;
  await wide.planner.refresh({ force: true });
  const p = await wide.planner.planOf({ id: 'd', owner: 'u:alice-7k3m' });
  assert.equal(p.items[0].path, '');
  assert.equal(p.items[0].share, 's');
  wide.planner.dispose();
});

test('模板不合法：状态表给原因，成员规则关闭', async () => {
  const { planner, state } = build();
  state.config.memberRule.mac = '/Volumes/shared';
  await planner.ready;
  await planner.refresh({ force: true });
  assert.equal(planner.memberOn(), false);
  const r = planner.snapshot().rows[0];
  assert.equal(r.code, 'template-invalid');
  assert.match(r.message, /占位符/);
  planner.dispose();
});

test('计划变了就对已取过清单的设备 pushMounts：凭据换了是 credential-changed，其余 plan-changed', async () => {
  const { planner, state, pushes } = build();
  await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m', name: 'A' });
  await planner.refresh();
  assert.deepEqual(pushes, [], '没变不推');
  state.credRev = 'CREDREV2';
  await planner.refresh();
  assert.deepEqual(pushes, [[['d-alice'], 'credential-changed']]);
  await planner.refresh();
  assert.equal(pushes.length, 1, '推过一次就不再推');
  state.config.memberRule.mac = '/Volumes/x-{账号}';   // 模板变了：计划清空
  state.config.memberRule.mac = '/Volumes/{账号}/sub';
  await planner.refresh({ force: true });
  assert.equal(pushes.at(-1)[1], 'plan-changed');
  planner.dispose();
});

test('管理员 Mac 的计划：按规则和定位结果；没定位到的规则跳过并安排后台刷新；adminTags 报每行的挂载状态', async () => {
  const { planner } = build({
    mappings: [{ server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1', device: 'd-admin' }, { server: 'E:\\x', mac: '/Volumes/X/x' }],
    locs: {
      [ROOT]: UL('nas', 's', ['users']), [SYS]: UL('nas', 's', ['users', '_system']),
      '\\\\nas\\Projects\\p1': UL('nas', 'Projects', ['p1']),
    },
    adminReports: { 'd-admin': { report: { host: { names: ['Mac'], addrs: [] }, mounts: [], shares: [], automount: { planRev: 'x'.repeat(16), items: [] } } } },
  });
  await planner.ready;
  const plan = await planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
  assert.equal(plan.role, 'admin');
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].auth, 'keychain');
  assert.equal(plan.items[0].mountPoint, '/Volumes/Projects');
  assert.equal(plan.credential, null);
  const tags = planner.adminTags(1);
  assert.deepEqual(tags, [{ device: 'MacBook', state: 'pending' }]);
  assert.deepEqual(planner.adminTags(2).map((t) => t.state), ['not-found']);
  planner.dispose();

  // adminTags 带出 auth 封锁的 blockedUntil，供配对页对照行 tag 显示暂停到什么时候
  const b2 = build({
    mappings: [{ server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1', device: 'd-admin' }],
    locs: {
      [ROOT]: UL('nas', 's', ['users']), [SYS]: UL('nas', 's', ['users', '_system']),
      '\\\\nas\\Projects\\p1': UL('nas', 'Projects', ['p1']),
    },
    adminReports: {
      'd-admin': {
        report: {
          host: { names: ['Mac'], addrs: [] }, mounts: [], shares: [],
          automount: { planRev: 'x'.repeat(16), items: [{ id: plan.items[0].id, state: 'auth-needed', blockedUntil: '2026-11-27T12:30:00Z' }] },
        },
      },
    },
  });
  await b2.planner.ready;
  await b2.planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
  assert.deepEqual(b2.planner.adminTags(1), [{ device: 'MacBook', state: 'auth-needed', blockedUntil: '2026-11-27T12:30:00Z' }]);
  assert.deepEqual(b2.planner.adminAuthTargets(1), [{ deviceId: 'd-admin', device: 'MacBook', state: 'auth-needed', blockedUntil: '2026-11-27T12:30:00Z' }]);
  b2.planner.retryMount(['d-admin']);
  assert.deepEqual(b2.pushes.at(-1), [['d-admin'], 'admin', { retryAuth: true }]);
  b2.planner.dispose();

  // 管理员计划带出成员统一凭据用户名 avoidAccounts（含域展开 DOMAIN\user 与 user@domain，绝不带密码）；adminTags 带出 account:'member-credential'
  const b3 = build({
    credInfo: { user: 'member-user', domain: 'CORP', password: 'SECRET-SHOULD-NOT-LEAK' },
    mappings: [{ server: '\\\\nas\\Projects\\p1', mac: '/Volumes/Projects/p1', device: 'd-admin' }],
    locs: {
      [ROOT]: UL('nas', 's', ['users']), [SYS]: UL('nas', 's', ['users', '_system']),
      '\\\\nas\\Projects\\p1': UL('nas', 'Projects', ['p1']),
    },
    adminReports: {
      'd-admin': {
        report: {
          host: { names: ['Mac'], addrs: [] }, mounts: [], shares: [],
          automount: { planRev: 'x'.repeat(16), items: [{ id: plan.items[0].id, state: 'ok', how: 'present', account: 'member-credential' }] },
        },
      },
    },
  });
  await b3.planner.ready;
  const admPlan = await b3.planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
  assert.deepEqual(admPlan.avoidAccounts, ['member-user', 'CORP\\member-user', 'member-user@CORP']);
  assert.ok(!JSON.stringify(admPlan).includes('SECRET-SHOULD-NOT-LEAK'), '计划绝不含密码');
  const memPlan = await b3.planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m', name: 'Alice-Mac' });
  assert.equal('avoidAccounts' in memPlan, false, '成员计划不带 avoidAccounts');
  assert.deepEqual(b3.planner.adminTags(1), [{ device: 'MacBook', state: 'ok', account: 'member-credential' }]);
  b3.planner.dispose();
});

test('管理员 Mac：automount 关着回空清单', async () => {
  const { planner, state } = build({ mappings: [{ server: '\\\\nas\\P\\a', mac: '/Volumes/P/a' }] });
  state.config.automount = false;
  assert.deepEqual((await planner.planOf({ id: 'd', owner: 'admin' })).items, []);
  planner.dispose();
});

test('凭据下发的前置检查：账号、设备在线且是 Mac、计划里有 bridge 项、凭据已设置', async () => {
  const { planner, state } = build();
  const dev = { id: 'd-alice', owner: 'u:alice-7k3m', name: 'Alice-Mac' };
  let r = await planner.credentialCheck(dev);
  assert.deepEqual(r, { ok: true, accountId: 'alice-7k3m', rev: 'CREDREV1' });
  assert.equal((await planner.credentialCheck({ id: 'd-x', owner: 'u:ghost' })).code, 'not-member-device');
  state.accounts = [{ ...ACCOUNTS[0], disabled: true }, ACCOUNTS[1]];
  await planner.refresh();
  assert.equal((await planner.credentialCheck(dev)).code, 'not-member-device');
  state.accounts = ACCOUNTS;
  await planner.refresh();
  assert.equal((await planner.credentialCheck({ ...dev, id: 'd-other' })).code, 'not-mac-device', '设备不是他的');
  state.credRev = '';
  assert.equal((await planner.credentialCheck(dev)).code, 'no-credential');
  state.credRev = 'CREDREV1';
  state.config.memberRule.enabled = false;
  assert.equal((await planner.credentialCheck(dev)).code, 'not-needed');
  planner.dispose();
});

test('状态表：成员的 Mac 报来 ok 就是已挂上；macMountedOf 跟着变', async () => {
  const { planner, reports } = build();
  await planner.ready;
  const plan = await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m' });
  assert.equal(planner.macMountedOf('alice-7k3m'), null, '还没有上报');
  const revNow = planner.snapshot().rows[0];
  assert.equal(revNow.code, 'client-old');
  reports.set('d-alice', { receivedAt: 1, report: { automount: { planRev: plan.rev, credRev: 'CREDREV1', items: [{ id: plan.items[0].id, state: 'ok', bridgeDirVisible: true }] } } });
  const row = planner.snapshot().rows[0];
  assert.equal(row.code, 'bridge-dir-visible');
  assert.equal(row.level, 'ok', '完全信任档：只是提示，不算问题');
  assert.equal(planner.snapshot().exposed, 0, '普通档不挂，不会有暴露');
  assert.equal(planner.macMountedOf('alice-7k3m'), true);
  assert.equal(planner.snapshot().rows[1].code, 'no-mac');
  planner.dispose();
});

test('refreshMembers：给在线的成员 Mac 推 admin 任务并等上报', async () => {
  const { planner, pushes } = build();
  await planner.ready;
  const r = await planner.refreshMembers({ waitMs: 10 });
  assert.deepEqual(r, { asked: 1, answered: 0 });
  assert.deepEqual(pushes.at(-1), [['d-alice'], 'admin']);
  planner.dispose();
});

test('locKey 导出可用（和 mount-plan 一致）', () => {
  assert.equal(locKey('D:\\A\\B'), 'd:\\a\\b');
});

test('locate 遇到 EBUSY（返回 busy:true 或抛 EBUSY）时不进缓存，不覆盖已有结果，下次刷新重新定位', async () => {
  let calls = 0;
  let mode = 'busy-res';
  const planner = createPlanner({
    getRules: () => normalizeRules([{ server: '\\\\nas.example\\share\\p', mac: '/Volumes/share/p' }]).rules,
    getConfig: () => ({ memberRule: { enabled: false, mac: '', wide: false }, automount: true, members: false }),
    core: { usersRootInfo: async () => null, listAccounts: async () => [] },
    locate: async (p) => {
      calls++;
      if (mode === 'busy-res') return { input: p, kind: 'unc', unc: { host: 'nas.example', share: 'share', segs: ['p'] }, uncText: p, via: 'unc', chain: [p], reachable: false, code: 'server-unreachable', busy: true };
      if (mode === 'busy-throw') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return UL('nas.example', 'share', ['p']);
    },
    serverIdentity: () => ({ names: ['SRV'], addrs: ['192.0.2.5'] }),
    ownDevices: async () => [],
    channel: { getReport: () => null, getMemberReport: () => null, lastSeen: () => 0, pushMounts: () => {}, waitReport: async () => null },
    creds: { info: () => ({ set: false }) },
    deliveries: { lastFor: () => null },
    intervalMs: 0,
  });
  await planner.ready;
  assert.equal(calls, 1);
  // busy: true 不进缓存，再 refresh（非 force）仍会重新定位
  mode = 'ok';
  await planner.refresh();
  assert.equal(calls, 2, 'busy:true 结果未入缓存，再次 refresh 重新定位');
  const plan1 = await planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
  assert.equal(plan1.items.length, 1);
  // 已有缓存时 force 刷新遇到 EBUSY 抛错：不覆盖已有有效缓存
  mode = 'busy-throw';
  await planner.refresh({ force: true });
  assert.equal(calls, 3);
  const plan2 = await planner.planOf({ id: 'd-admin', owner: 'admin', name: 'MacBook' });
  assert.equal(plan2.items.length, 1, 'EBUSY 不覆盖之前已缓存的有效定位结果');
  planner.dispose();
});

test('planner：TTL 过期遇 busy 不返回过期 hit；成员首次遇 busy 不抖成 not-located（给 pending），已有计划则保持；ETIMEOUT 用短 TTL（30s）', async () => {
  let now = 1_000_000;
  let calls = 0;
  let mode = 'busy';
  const planner = createPlanner({
    now: () => now,
    getRules: () => [],
    getConfig: () => ({ memberRule: { enabled: true, mac: '/Volumes/{账号}', wide: false }, automount: true, members: true }),
    core: { usersRootInfo: async () => ({ root: ROOT, system: SYS }), listAccounts: async () => [ACCOUNTS[0]] },
    locate: async (p) => {
      calls++;
      if (mode === 'busy') return { input: p, kind: 'invalid', code: 'open-failed', via: null, chain: [], reachable: false, busy: true };
      if (mode === 'timeout') return { input: p, kind: 'unc', unc: { host: 'nas.example', share: 's', segs: ['users', 'alice-7k3m'] }, uncText: '\\\\nas.example\\s\\users\\alice-7k3m', via: 'symlink', reachable: false, code: 'server-unreachable', timedOut: true };
      if (p === ROOT) return UL('nas.example', 's', ['users']);
      if (p === SYS) return UL('nas.example', 's', ['users', '_system']);
      return UL('nas.example', 's', ['users', 'alice-7k3m']);
    },
    serverIdentity: () => ({ names: ['SRV'], addrs: ['192.0.2.5'] }),
    ownDevices: async () => [MAC_A],
    channel: { getReport: () => null, getMemberReport: () => null, lastSeen: () => 0, pushMounts: () => {}, waitReport: async () => null },
    creds: { info: () => ({ set: true, rev: 'CREDREV1' }) },
    deliveries: { lastFor: () => null },
    intervalMs: 0,
  });
  await planner.ready;
  // 首次启动即遇 busy 且无缓存：不抖成报错，给中性 locating（level: na，内部为 pending）
  assert.equal(planner.snapshot().rows[0].level, 'na');
  assert.equal(planner.snapshot().rows[0].code, 'locating');

  // 正常定位后得到有效计划
  mode = 'ok';
  await planner.refresh();
  const planOk = await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m', name: 'Alice-Mac' });
  assert.equal(planOk.items.length, 1);

  // TTL 过期后再遇 busy：不继续拿过期 hit 当新定位，但成员计划保持上一次有效结果不抖动
  now += 11 * 60_000;
  mode = 'busy';
  await planner.refresh();
  const planKept = await planner.planOf({ id: 'd-alice', owner: 'u:alice-7k3m', name: 'Alice-Mac' });
  assert.equal(planKept.items.length, 1, 'busy 时保持上一次有效成员计划不抖动');

  // ETIMEOUT（timedOut: true）：短 TTL 30s，不缓存 10 分钟
  mode = 'timeout';
  await planner.refresh({ force: true });
  const cBefore = calls;
  now += 10_000;
  await planner.refresh();
  assert.equal(calls, cBefore, '30 秒内命中短 TTL 缓存');
  now += 25_000;
  mode = 'ok';
  await planner.refresh();
  assert.ok(calls > cBefore, '超过 30 秒短 TTL 后重新定位，不必等 10 分钟');
  planner.dispose();
});
