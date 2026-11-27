// 上报里的挂载状态（automount）与成员设备的最小上报
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeReport } from './mac-report.mjs';

const SAMPLE = {
  v: 1,
  client: { version: '1.0.0' },
  host: { names: ['Mac-mini', 'Mac-mini.local'], netbios: 'MACMINI', addrs: ['192.0.2.20', '2001:db8::20'] },
  fileSharing: { on: true },
  shares: [{ name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' }],
  mounts: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: ['192.0.2.6'] }],
  errors: [{ source: 'sharing', message: 'sharing -l 退出码 1' }],
};
const AM = {
  planRev: '3f9c2a1b7d004e11', credRev: 'Hk2m9QxTzv0aB1cD',
  items: [{ id: 'm-7d1e09aa', state: 'ok', mountPoint: '/Volumes/alice-7k3m', how: 'mounted', bridgeDirVisible: false, at: '2026-11-26T09:00:00Z' }],
};
const MEMBER_SAMPLE = { v: 1, role: 'member', client: { version: '2026.11.26.1315' }, automount: AM, errors: [] };

test('成员的上报：只留 client、role、automount、errors，主机名、共享、挂载全丢掉', () => {
  const r = sanitizeReport({ ...SAMPLE, ...MEMBER_SAMPLE, user: 'alice', password: 'SECRETPW' }, { role: 'member' });
  assert.deepEqual(Object.keys(r.report).sort(), ['automount', 'client', 'errors', 'role']);
  assert.equal(r.report.role, 'member');
  assert.deepEqual(r.report.automount, {
    planRev: '3f9c2a1b7d004e11', credRev: 'Hk2m9QxTzv0aB1cD',
    items: [{ id: 'm-7d1e09aa', state: 'ok', mountPoint: '/Volumes/alice-7k3m', mountPoints: ['/Volumes/alice-7k3m'], how: 'mounted', bridgeDirVisible: false, at: '2026-11-26T09:00:00Z' }],
  });
  assert.doesNotMatch(JSON.stringify(r), /SECRETPW|192\.0\.2\.20|Mac-mini/);
  // 老客户端发来的完整上报也照最小口径存
  const old = sanitizeReport(SAMPLE, { role: 'member' });
  assert.deepEqual(Object.keys(old.report).sort(), ['client', 'errors', 'role']);
});

test('主机的上报：完整，automount 是可选的附加字段', () => {
  const r = sanitizeReport({ ...SAMPLE, automount: AM });
  assert.equal(r.report.mounts.length, 1);
  assert.equal(r.report.automount.items[0].state, 'ok');
  assert.equal(sanitizeReport(SAMPLE).report.automount, undefined);
});

test('automount：id 不合格或不在当前计划里的项丢掉；最多 16 项；状态不认识的项丢掉', () => {
  const items = [
    { id: 'm-7d1e09aa', state: 'ok' }, { id: 'bad', state: 'ok' }, { id: 'm-00000001', state: 'ok' },
    { id: 'm-7d1e09ab', state: 'weird' }, { id: 'm-7d1e09ac', state: 'auth-failed' }, 'str', null,
  ];
  const r = sanitizeReport({ ...MEMBER_SAMPLE, automount: { ...AM, items } }, { role: 'member', planIds: new Set(['m-7d1e09aa', 'm-7d1e09ab', 'm-7d1e09ac']) });
  assert.deepEqual(r.report.automount.items.map((x) => x.id), ['m-7d1e09aa', 'm-7d1e09ac']);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: 'm-' + i.toString(16).padStart(8, '0'), state: 'ok' }));
  assert.equal(sanitizeReport({ ...MEMBER_SAMPLE, automount: { ...AM, items: many } }, { role: 'member' }).report.automount.items.length, 16);
});

test('automount：字段按类型收口；按退避重试的状态（pending / host-unreachable / mount-failed / keychain-*）才有 nextRetryAt，mount-failed 才有 rc；多个挂载点最多 4 个', () => {
  const r = sanitizeReport({ ...MEMBER_SAMPLE, automount: { planRev: 'XYZ', credRev: 'a b', items: [
    { id: 'm-00000001', state: 'pending', nextRetryAt: '2026-11-26T09:01:00Z', rc: 5, how: 'x', bridgeDirVisible: 'yes' },
    { id: 'm-00000002', state: 'mount-failed', rc: 65.5, nextRetryAt: '2026-11-26T09:01:00Z' },
    { id: 'm-00000003', state: 'mount-failed', rc: 65 },
    { id: 'm-00000004', state: 'suffixed', mountPoint: ['/Volumes/a', '/Volumes/a-1', '/Volumes/a-2', '/Volumes/a-3', '/Volumes/a-4', 'rel'] },
    { id: 'm-00000005', state: 'ok', mountPoint: 'relative/path', at: 'not a date' },
  ] } }, { role: 'member' });
  const a = r.report.automount;
  assert.equal(a.planRev, '', '不是 16 位十六进制的 planRev 当没有');
  assert.equal(a.credRev, '');
  const by = Object.fromEntries(a.items.map((x) => [x.id, x]));
  assert.deepEqual(by['m-00000001'], { id: 'm-00000001', state: 'pending', nextRetryAt: '2026-11-26T09:01:00Z' });
  // 客户端对 host-unreachable / mount-failed / keychain-locked 也上报 nextRetryAt（退避重试）；以前只留 pending 的，其余被服务端丢掉
  assert.deepEqual(by['m-00000002'], { id: 'm-00000002', state: 'mount-failed', nextRetryAt: '2026-11-26T09:01:00Z' });
  assert.deepEqual(by['m-00000003'], { id: 'm-00000003', state: 'mount-failed', rc: 65 });
  assert.deepEqual(by['m-00000004'].mountPoints, ['/Volumes/a', '/Volumes/a-1', '/Volumes/a-2', '/Volumes/a-3']);
  assert.equal(by['m-00000004'].mountPoint, '/Volumes/a');
  assert.deepEqual(by['m-00000005'], { id: 'm-00000005', state: 'ok' });
});

test('automount：nextRetryAt 只留给会重试的状态；其余状态（ok / auth-failed / suffixed ...）带了也丢掉', () => {
  const at = '2026-11-26T09:01:00Z';
  const states = ['pending', 'host-unreachable', 'mount-failed', 'keychain-locked', 'keychain-error', 'ok', 'auth-failed', 'suffixed', 'ejected'];
  const r = sanitizeReport({ ...MEMBER_SAMPLE, automount: { items: states.map((state, i) => ({ id: 'm-0000000' + i, state, nextRetryAt: at })) } }, { role: 'member' });
  const kept = r.report.automount.items.filter((x) => x.nextRetryAt).map((x) => x.state);
  assert.deepEqual(kept, ['pending', 'host-unreachable', 'mount-failed', 'keychain-locked', 'keychain-error']);
});

test('automount：mountPoints（实际）优先于 mountPoint（预期）；只有 mountPoint 时（老写法）照旧', () => {
  const r = sanitizeReport({ ...MEMBER_SAMPLE, automount: { items: [
    { id: 'm-00000001', state: 'suffixed', mountPoint: '/Volumes/a', mountPoints: ['/Volumes/a-1'] },
    { id: 'm-00000002', state: 'duplicate', mountPoint: '/Volumes/a', mountPoints: ['/Volumes/a', '/Volumes/a-1', 'rel', 7] },
    { id: 'm-00000003', state: 'elsewhere', mountPoint: '/Volumes/a', mountPoints: ['relative', ''] },
    { id: 'm-00000004', state: 'suffixed', mountPoints: ['/Volumes/a-1'] },
    { id: 'm-00000005', state: 'ok', mountPoint: '/Volumes/a' },
  ] } }, { role: 'member' });
  const by = Object.fromEntries(r.report.automount.items.map((x) => [x.id, x]));
  assert.deepEqual([by['m-00000001'].mountPoint, by['m-00000001'].mountPoints], ['/Volumes/a', ['/Volumes/a-1']]);
  assert.deepEqual(by['m-00000002'].mountPoints, ['/Volumes/a', '/Volumes/a-1']);
  assert.deepEqual([by['m-00000003'].mountPoint, by['m-00000003'].mountPoints], ['/Volumes/a', ['/Volumes/a']], 'mountPoints 里没有合格的路径就退回 mountPoint');
  assert.deepEqual([by['m-00000004'].mountPoint, by['m-00000004'].mountPoints], ['/Volumes/a-1', ['/Volumes/a-1']], '没有预期路径时取实际的第一个');
  assert.deepEqual([by['m-00000005'].mountPoint, by['m-00000005'].mountPoints], ['/Volumes/a', ['/Volumes/a']]);
});

test('automount 不是对象就不要；errors 照旧清洗', () => {
  assert.equal(sanitizeReport({ ...MEMBER_SAMPLE, automount: 'x' }, { role: 'member' }).report.automount, undefined);
  assert.equal(sanitizeReport({ ...MEMBER_SAMPLE, automount: [] }, { role: 'member' }).report.automount, undefined);
  const r = sanitizeReport({ ...MEMBER_SAMPLE, errors: [{ source: 'mount', message: 'x'.repeat(500) }] }, { role: 'member' });
  assert.equal(r.report.errors[0].message.length, 200);
});

test('automount：保留诊断字段 host（去 user@）与白名单枚举 account: member-credential，不收任意账号名', () => {
  const r = sanitizeReport({
    ...SAMPLE,
    automount: {
      ...AM,
      items: [
        { id: 'm-00000001', state: 'ok', mountPoint: '/Volumes/Projects', how: 'mounted', host: 'user@nas1', account: 'member-credential' },
        { id: 'm-00000002', state: 'auth-needed', mountPoint: '/Volumes/Projects', host: 'bad/host', account: 'real-user-secret' },
      ],
    },
  });
  const by = Object.fromEntries(r.report.automount.items.map((x) => [x.id, x]));
  assert.equal(by['m-00000001'].host, 'nas1');
  assert.equal(by['m-00000001'].account, 'member-credential');
  assert.equal(by['m-00000002'].host, undefined);
  assert.equal(by['m-00000002'].account, undefined, '非白名单的任意账号名必须丢掉');
});

test('automount：auth-failed / auth-needed 放行合法 ISO blockedUntil 与 retryAfter，非 auth 状态或非法时间丢弃', () => {
  const r = sanitizeReport({
    ...SAMPLE,
    automount: {
      ...AM,
      items: [
        { id: 'm-00000001', state: 'auth-needed', mountPoint: '/Volumes/Projects', blockedUntil: '2026-11-27T12:30:00Z', retryAfter: '2026-11-27T06:35:00Z' },
        { id: 'm-00000002', state: 'auth-failed', mountPoint: '/Volumes/Projects', blockedUntil: 'not-a-date', retryAfter: 'bad' },
        { id: 'm-00000003', state: 'ok', mountPoint: '/Volumes/Projects', blockedUntil: '2026-11-27T12:30:00Z', retryAfter: '2026-11-27T06:35:00Z' },
      ],
    },
  });
  const by = Object.fromEntries(r.report.automount.items.map((x) => [x.id, x]));
  assert.equal(by['m-00000001'].blockedUntil, '2026-11-27T12:30:00Z');
  assert.equal(by['m-00000001'].retryAfter, '2026-11-27T06:35:00Z');
  assert.equal(by['m-00000002'].blockedUntil, undefined);
  assert.equal(by['m-00000002'].retryAfter, undefined);
  assert.equal(by['m-00000003'].blockedUntil, undefined);
  assert.equal(by['m-00000003'].retryAfter, undefined);
});
