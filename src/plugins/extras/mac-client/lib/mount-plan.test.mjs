import test from 'node:test';
import assert from 'node:assert/strict';
import { mountFrom, adminPlan, memberPlan, planRev, hostsFor, itemId, buildPlan, locKey, PLAN_REASONS } from './mount-plan.mjs';
import { parseTemplate } from './member-rule.mjs';
import { normalizeRules, parsePath } from './paths.mjs';

const unc = (host, share, ...segs) => ({ host, share, segs });
const pm = (s) => parsePath(s, { slashes: 'posix' });

test('mountFrom：设计稿 §4.2 表里的每个例子', () => {
  // 子目录挂到 /Volumes/<账号>
  let r = mountFrom(unc('NAS', 'Share', 'bridge-users', 'alice-7k3m'), pm('/Volumes/alice-7k3m'));
  assert.deepEqual({ ...r }, { ok: true, host: 'NAS', share: 'Share', path: 'bridge-users/alice-7k3m', pathSegs: ['bridge-users', 'alice-7k3m'], mountPoint: '/Volumes/alice-7k3m', method: 'volumes', sub: true, tail: [] });
  // 整个共享
  r = mountFrom(unc('NAS', 'Share', 'bridge-users', 'alice-7k3m'), pm('/Volumes/Share/bridge-users/alice-7k3m'));
  assert.equal(r.ok, true);
  assert.equal(r.path, '');
  assert.equal(r.sub, false);
  assert.equal(r.mountPoint, '/Volumes/Share');
  assert.deepEqual(r.tail, ['bridge-users', 'alice-7k3m']);
  // 一人一个共享
  r = mountFrom(unc('NAS', 'alice-7k3m'), pm('/Volumes/alice-7k3m'));
  assert.equal(r.ok, true);
  assert.equal(r.path, '');
  assert.equal(r.mountPoint, '/Volumes/alice-7k3m');
  // 挂上一级
  r = mountFrom(unc('NAS', 'Share', 'bridge-users', 'alice-7k3m'), pm('/Volumes/bridge-users/alice-7k3m'));
  assert.equal(r.ok, true);
  assert.equal(r.path, 'bridge-users');
  assert.equal(r.mountPoint, '/Volumes/bridge-users');
  // 管理员行：共享根
  r = mountFrom(unc('NAS', 'Projects', 'a'), pm('/Volumes/Projects/a'));
  assert.equal(r.path, '');
  assert.equal(r.share, 'Projects');
});

test('mountFrom：名字对不上回 template-mismatch；尾巴不是后缀回 template-mismatch', () => {
  // NetFS 会把挂载点起名为子路径最后一段，/Volumes/x 对不上
  assert.equal(mountFrom(unc('NAS', 'Share', 'bridge-users', 'alice'), pm('/Volumes/x')).code, 'template-mismatch');
  // 尾巴 zzz 不在 U 的末尾
  assert.equal(mountFrom(unc('NAS', 'Share', 'a'), pm('/Volumes/Share/zzz')).code, 'template-mismatch');
  // 名字大小写、NFC 不敏感
  assert.equal(mountFrom(unc('NAS', 'SHARE', 'Sub'), pm('/Volumes/sub')).ok, true);
  assert.equal(mountFrom(unc('NAS', 'Share'), pm('/Volumes')).code, 'template-mismatch');
});

test('mountFrom：dir 方式（挂到用户主目录下）；不在主目录下回 mountpoint-not-allowed', () => {
  // 管理员口径：取最长的相同末尾
  let r = mountFrom(unc('NAS', 'S', 'p', 'proj'), pm('/Users/me/work/proj'), { home: '/Users/me' });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'dir');
  assert.equal(r.mountPoint, '/Users/me/work');
  assert.equal(r.path, 'p');
  assert.deepEqual(r.tail, ['proj']);
  // 成员口径（narrow）：只挂他自己那一层，挂在 M 本身
  r = mountFrom(unc('NAS', 'S', 'bridge-users', 'alice'), pm('/Users/me/work/alice'), { home: '/Users/me', narrow: true });
  assert.equal(r.mountPoint, '/Users/me/work/alice');
  assert.equal(r.path, 'bridge-users/alice');
  assert.deepEqual(r.tail, []);
  // 不在主目录下
  assert.equal(mountFrom(unc('NAS', 'S', 'p'), pm('/opt/x/p'), { home: '/Users/me' }).code, 'mountpoint-not-allowed');
  assert.equal(mountFrom(unc('NAS', 'S', 'p'), pm('/Users/me'), { home: '/Users/me', narrow: true }).code, 'mountpoint-not-allowed');
  // 没给 home：认 /Users/<名字>/… 的形状
  assert.equal(mountFrom(unc('NAS', 'S', 'p'), pm('/Users/me/x'), { narrow: true }).ok, true);
  assert.equal(mountFrom(unc('NAS', 'S', 'p'), pm('/private/x'), { narrow: true }).code, 'mountpoint-not-allowed');
});

test('hostsFor：Mac 已有挂载的写法排第一，再 H、H.local、IPv4，去重，最多 6 个', () => {
  const report = { mounts: [{ host: 'nas.local', share: 'Share', sub: '', mountPoint: '/Volumes/Share', addrs: ['192.0.2.6'] }] };
  assert.deepEqual(hostsFor('nas', report, ['192.0.2.6', '2001:db8::6'], 'Share'), ['nas.local', 'nas', '192.0.2.6']);
  assert.deepEqual(hostsFor('nas', null, ['192.0.2.6'], 'Share'), ['nas', 'nas.local', '192.0.2.6']);
  assert.deepEqual(hostsFor('192.0.2.6', null, ['192.0.2.6'], 'S'), ['192.0.2.6']);
  assert.deepEqual(hostsFor('nas.example.lan', null, [], 'S'), ['nas.example.lan']);
  assert.equal(hostsFor('nas', null, ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4', '192.0.2.5', '192.0.2.6'], 'S').length, 6);
  assert.deepEqual(hostsFor('nas', { mounts: [{ host: 'x._smb._tcp.local', share: 'Other', mountPoint: '/Volumes/o', addrs: [] }] }, [], 'Share'), ['nas', 'nas.local']);
});

const MAC_REPORT = { host: { names: ['Mac-mini'], addrs: ['192.0.2.20'], netbios: '' }, mounts: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: ['192.0.2.6'] }], shares: [] };
const SERVER = { names: ['SRV'], addrs: ['192.0.2.5'] };
const DEV = { id: 'd-mac001', name: 'MacBook' };

function locs(rules, map) {
  const m = new Map();
  for (const r of rules) {
    const hit = map[r.n];
    if (hit) m.set(locKey(r.server), hit);
  }
  return m;
}
const UL = (host, share, segs = [], extra = {}) => ({ kind: 'unc', unc: { host, share, segs }, uncText: `\\\\${host}\\${share}`, reachable: true, hostAddrs: ['192.0.2.6'], ...extra });

test('adminPlan：按共享去重、跳过 mount:false 和别人设备的行、跳过情况 B', () => {
  const { rules } = normalizeRules([
    { server: 'E:\\nas\\p1', mac: '/Volumes/Projects/p1', device: DEV.id },
    { server: '\\\\nas\\Projects\\p2', mac: '/Volumes/Projects/p2' },
    { server: 'E:\\nomount', mac: '/Volumes/Other/x', device: DEV.id, mount: false },
    { server: 'E:\\else', mac: '/Volumes/Else/x', device: 'd-zzzzzz' },
    { server: 'E:\\macself', mac: '/Users/m/Public/x', device: DEV.id },
    { server: 'E:\\unloc', mac: '/Volumes/U/x' },
  ]);
  const located = locs(rules, {
    1: UL('nas', 'Projects', ['p1']), 2: UL('nas', 'Projects', ['p2']), 3: UL('nas', 'Other', ['x']), 4: UL('nas', 'Else', ['x']),
    5: UL('Mac-mini', 'Public', ['x'], { hostAddrs: ['192.0.2.20'] }),
    6: { kind: 'local', code: 'not-network' },
  });
  const r = adminPlan({ rules, device: DEV, report: MAC_REPORT, located, server: SERVER });
  assert.equal(r.items.length, 1, '同一个共享只一项');
  const it = r.items[0];
  assert.equal(it.kind, 'admin');
  assert.equal(it.share, 'Projects');
  assert.equal(it.path, '');
  assert.equal(it.mountPoint, '/Volumes/Projects');
  assert.equal(it.method, 'volumes');
  assert.equal(it.auth, 'keychain');
  assert.equal(it.checkBridgeDir, false);
  assert.match(it.id, /^m-[0-9a-f]{8}$/);
  assert.equal(it.hosts[0], 'nas');
  assert.deepEqual(r.skipped.map((s) => [s.n, s.code]).sort(), [[5, 'own-share'], [6, 'not-network']]);
  assert.equal(r.byRule[1], it.id);
  assert.equal(r.byRule[2], it.id);
  assert.equal(r.byRule[3], undefined);
});

test('adminPlan：没有上报也能出计划；服务端本机共享（情况 C）要挂；名字对不上的行进 skipped', () => {
  const { rules } = normalizeRules([
    { server: 'D:\\srv-share\\a', mac: '/Volumes/pub/a' },
    { server: '\\\\nas\\S\\p', mac: '/Volumes/wrong/p' },
  ]);
  const located = locs(rules, {
    1: { kind: 'server-share', unc: { host: 'SRV', share: 'pub', segs: ['a'] }, reachable: true, hostAddrs: ['192.0.2.5'] },
    2: UL('nas', 'S', ['p']),
  });
  const r = adminPlan({ rules, device: DEV, report: null, located, server: SERVER });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].share, 'pub');
  assert.deepEqual(r.skipped.map((s) => [s.n, s.code]), [[2, 'template-mismatch']]);
});

test('itemId：同一项一直不变，源或挂载点变了 id 跟着变', () => {
  const a = itemId({ kind: 'member', host: 'NAS', share: 'S', path: 'a/b', mountPoint: '/Volumes/b' });
  assert.equal(a, itemId({ kind: 'member', host: 'nas', share: 's', path: 'A/B', mountPoint: '/Volumes/b' }), '源不分大小写');
  assert.notEqual(a, itemId({ kind: 'member', host: 'NAS', share: 'S', path: 'a/b', mountPoint: '/Volumes/c' }));
  assert.match(a, /^m-[0-9a-f]{8}$/);
});

const TPL = (s) => parseTemplate(s);
const AREAS = { root: unc('nas', 's', 'bridge-users'), system: unc('nas', 's', 'bridge-users', '_system') };

test('memberPlan：只挂他自己的子目录', () => {
  const located = UL('nas', 's', ['bridge-users', 'alice-7k3m']);
  const r = memberPlan({ id: 'alice-7k3m', tpl: TPL('/Volumes/{账号}'), wide: false, located, areas: AREAS });
  assert.equal(r.ok, true);
  assert.equal(r.item.kind, 'member');
  assert.equal(r.item.auth, 'bridge');
  assert.equal(r.item.checkBridgeDir, true);
  assert.equal(r.item.share, 's');
  assert.equal(r.item.path, 'bridge-users/alice-7k3m');
  assert.equal(r.item.mountPoint, '/Volumes/alice-7k3m');
  assert.equal(r.warn, undefined);
});

test('memberPlan：一人一个共享', () => {
  const r = memberPlan({ id: 'alice', tpl: TPL('/Volumes/{账号}'), wide: false, located: UL('nas', 'alice', []), areas: AREAS });
  assert.equal(r.ok, true);
  assert.equal(r.item.share, 'alice');
  assert.equal(r.item.path, '');
});

test('memberPlan：范围包含 usersRoot 或 _system 时 wide-blocked；wide=true 放行但带 warn', () => {
  const located = UL('nas', 's', ['bridge-users', 'alice']);
  let r = memberPlan({ id: 'alice', tpl: TPL('/Volumes/s/bridge-users/{账号}'), wide: false, located, areas: AREAS });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'wide-blocked');
  r = memberPlan({ id: 'alice', tpl: TPL('/Volumes/s/bridge-users/{账号}'), wide: true, located, areas: AREAS });
  assert.equal(r.ok, true);
  assert.equal(r.warn, 'wide');
  assert.equal(r.item.path, '');
  // 挂上一级（bridge-users）
  r = memberPlan({ id: 'alice', tpl: TPL('/Volumes/bridge-users/{账号}'), wide: false, located, areas: AREAS });
  assert.equal(r.code, 'wide-blocked');
  assert.equal(r.item, undefined);
});

test('memberPlan：挂载范围比他自己的目录大（会带上别的成员的目录）也要 wide，哪怕 usersRoot 不在共享里', () => {
  const located = UL('nas', 's', ['x', 'alice']);
  const noAreas = { root: null, system: null };
  let r = memberPlan({ id: 'alice', tpl: TPL('/Volumes/x/{账号}'), wide: false, located, areas: noAreas });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'wide-blocked');
  r = memberPlan({ id: 'alice', tpl: TPL('/Volumes/x/{账号}'), wide: true, located, areas: noAreas });
  assert.equal(r.ok, true);
  assert.equal(r.warn, 'wide');
});

test('memberPlan：服务端那一侧的各种问题给对应的码', () => {
  const t = TPL('/Volumes/{账号}');
  const run = (located, tpl = t) => memberPlan({ id: 'alice', tpl, wide: false, located, areas: AREAS });
  assert.equal(run({ kind: 'local', code: 'not-network' }).code, 'not-network');
  assert.equal(run({ kind: 'invalid', code: 'not-found' }).code, 'server-dir-missing');
  assert.equal(run({ kind: 'invalid', code: 'mapped-other-session' }).code, 'server-unreachable');
  assert.equal(run(undefined).code, 'not-located');
  assert.equal(run(UL('nas', 's', ['x', 'alice']), { ok: false, problem: 'p' }).code, 'template-invalid');
  assert.equal(run(UL('nas', 's', ['x', 'bob'])).code, 'template-mismatch', '网络位置的最后一段不是账号 id');
  assert.equal(run(UL('nas', 's', ['x', 'alice']), TPL('/Volumes/y-{账号}')).code, 'template-invalid');
  // 解析出了 UNC 但服务端现在连不上 / 文件夹不存在 / 没有权限：照样出计划，warn 区分具体原因
  const r = run(UL('nas', 's', ['x', 'alice'], { reachable: false, code: 'server-unreachable' }));
  assert.equal(r.ok, true);
  assert.equal(r.warn, 'server-unreachable');
  const rMiss = run(UL('nas', 's', ['x', 'alice'], { reachable: false, code: 'target-missing' }));
  assert.equal(rMiss.ok, true);
  assert.equal(rMiss.warn, 'target-missing');
  const rDen = run(UL('nas', 's', ['x', 'alice'], { reachable: false, code: 'target-denied' }));
  assert.equal(rDen.ok, true);
  assert.equal(rDen.warn, 'target-denied');
  // 模板和位置对不上
  assert.equal(memberPlan({ id: 'alice', tpl: TPL('/Volumes/zzz/{账号}'), wide: false, located: UL('nas', 's', ['x', 'alice']), areas: AREAS }).code, 'template-mismatch');
});

test('planRev / buildPlan：同样的输入结果相同，任一字段变了 rev 跟着变', () => {
  const a = { id: 'm-00000001', kind: 'member', hosts: ['nas'], share: 's', path: 'p', mountPoint: '/Volumes/p', method: 'volumes', auth: 'bridge', checkBridgeDir: true };
  const b = { ...a, id: 'm-00000002', mountPoint: '/Volumes/q' };
  const r1 = planRev([a, b], 'cred1');
  assert.match(r1, /^[0-9a-f]{16}$/);
  assert.equal(planRev([b, a], 'cred1'), r1, '顺序无关');
  assert.equal(planRev([{ ...a }, { ...b }], 'cred1'), r1);
  assert.notEqual(planRev([a, b], 'cred2'), r1);
  assert.notEqual(planRev([a, { ...b, hosts: ['nas2'] }], 'cred1'), r1);
  assert.notEqual(planRev([a, { ...b, checkBridgeDir: false }], 'cred1'), r1);
  assert.notEqual(planRev([a], 'cred1'), r1);
  assert.equal(planRev([], ''), planRev([], ''));
});

test('buildPlan：成员计划带 credential，管理员计划 credential 为 null；没有 bridge 项或没配凭据时也是 null', () => {
  const m = { id: 'm-00000001', kind: 'member', hosts: ['nas', 'nas.local'], share: 's', path: 'p', mountPoint: '/Volumes/p', method: 'volumes', auth: 'bridge', checkBridgeDir: true };
  const adm = { ...m, id: 'm-00000003', kind: 'admin', auth: 'keychain', checkBridgeDir: false };
  let p = buildPlan({ role: 'member', items: [m], credRev: 'Hk2m9QxTzv0aB1cD' });
  assert.equal(p.v, 1);
  assert.equal(p.role, 'member');
  assert.deepEqual(p.credential, { rev: 'Hk2m9QxTzv0aB1cD', host: 'nas' });
  assert.deepEqual(p.retry, { minSec: 15, maxSec: 600 });
  assert.match(p.rev, /^[0-9a-f]{16}$/);
  assert.equal(buildPlan({ role: 'member', items: [m], credRev: '' }).credential, null);
  assert.equal(buildPlan({ role: 'admin', items: [adm], credRev: 'x' }).credential, null);
  assert.equal(buildPlan({ role: 'member', items: [], credRev: 'x' }).credential, null);
  assert.ok(JSON.stringify(p).indexOf('password') < 0);
  // 计划里一个字段都不多
  assert.deepEqual(Object.keys(p.items[0]).sort(), ['auth', 'checkBridgeDir', 'hosts', 'id', 'kind', 'method', 'mountPoint', 'path', 'share']);
});

test('buildPlan：drain / reason 是显式字段；只有 drain 会让 rev 变（客户端靠 rev 才知道要清盘）；非法 reason 丢掉', () => {
  const plain = buildPlan({ role: 'member', items: [], credRev: '' });
  assert.equal('drain' in plain, false);
  assert.equal('reason' in plain, false);
  const drain = buildPlan({ role: 'member', items: [], credRev: '', drain: true, reason: 'tier-not-allowed' });
  assert.equal(drain.drain, true);
  assert.equal(drain.reason, 'tier-not-allowed');
  assert.notEqual(drain.rev, plain.rev);
  const off = buildPlan({ role: 'member', items: [], credRev: '', reason: 'disabled' });
  assert.equal(off.rev, plain.rev, 'reason 只是说明，不影响 rev');
  assert.equal('drain' in off, false);
  assert.equal('reason' in buildPlan({ role: 'member', items: [], reason: 'whatever' }), false);
  assert.equal('drain' in buildPlan({ role: 'member', items: [], drain: 'yes' }), false, '只认 === true');
  assert.deepEqual(PLAN_REASONS, ['tier-not-allowed', 'account-disabled', 'trust-pending', 'disabled', 'unavailable']);
});

test('buildPlan：clearCredential 只在成员无凭据且非 drain 时生效并进入 rev，与「关自动挂载」区分开', () => {
  const m = { id: 'm-00000001', kind: 'member', hosts: ['nas'], share: 's', path: 'p', mountPoint: '/Volumes/p', method: 'volumes', auth: 'bridge', checkBridgeDir: true };
  const plainEmpty = buildPlan({ role: 'member', items: [], credRev: '', reason: 'disabled' });
  const clearedEmpty = buildPlan({ role: 'member', items: [], credRev: '', clearCredential: true, reason: 'disabled' });
  assert.equal('clearCredential' in plainEmpty, false);
  assert.equal(clearedEmpty.clearCredential, true);
  assert.equal('drain' in clearedEmpty, false);
  assert.notEqual(clearedEmpty.rev, plainEmpty.rev, '清凭据必须改变 rev，客户端才会取到');
  const clearedWithItem = buildPlan({ role: 'member', items: [m], credRev: '', clearCredential: true });
  assert.equal(clearedWithItem.clearCredential, true);
  assert.equal(clearedWithItem.credential, null);
  assert.notEqual(clearedWithItem.rev, buildPlan({ role: 'member', items: [m], credRev: '' }).rev);
  // 有凭据、管理员、drain、非布尔值都不带 clearCredential
  assert.equal('clearCredential' in buildPlan({ role: 'member', items: [m], credRev: 'REV1', clearCredential: true }), false);
  assert.equal('clearCredential' in buildPlan({ role: 'admin', items: [], credRev: '', clearCredential: true }), false);
  assert.equal('clearCredential' in buildPlan({ role: 'member', items: [], credRev: '', drain: true, clearCredential: true }), false);
  assert.equal('clearCredential' in buildPlan({ role: 'member', items: [], credRev: '', clearCredential: 'yes' }), false);
});

test('buildPlan：管理员计划带 avoidAccounts（含域展开两种写法，无凭据为空数组，计入 planRev）；成员计划不带；绝不含密码', () => {
  const adm = { id: 'm-00000003', kind: 'admin', hosts: ['nas1'], share: 'Projects', path: '', mountPoint: '/Volumes/Projects', method: 'volumes', auth: 'keychain', checkBridgeDir: false };
  const mem = { ...adm, id: 'm-00000001', kind: 'member', auth: 'bridge', checkBridgeDir: true };
  const emptyAdm = buildPlan({ role: 'admin', items: [adm] });
  assert.deepEqual(emptyAdm.avoidAccounts, [], '没配成员凭据时为空数组');
  assert.equal(emptyAdm.rev, planRev([adm], ''), '空 avoidAccounts 不改变旧 planRev');

  const withUser = buildPlan({ role: 'admin', items: [adm], avoidAccounts: ['member-user'] });
  assert.deepEqual(withUser.avoidAccounts, ['member-user']);
  assert.notEqual(withUser.rev, emptyAdm.rev, '非空 avoidAccounts 必须计入 planRev');

  const withDomain = buildPlan({ role: 'admin', items: [adm], avoidAccounts: ['member-user', 'CORP\\member-user', 'member-user@CORP', 'MEMBER-USER'] });
  assert.deepEqual(withDomain.avoidAccounts, ['member-user', 'CORP\\member-user', 'member-user@CORP']);
  assert.notEqual(withDomain.rev, withUser.rev);

  const memPlan = buildPlan({ role: 'member', items: [mem], credRev: 'REV1', avoidAccounts: ['member-user'] });
  assert.equal('avoidAccounts' in memPlan, false, '成员计划不带 avoidAccounts');
});
