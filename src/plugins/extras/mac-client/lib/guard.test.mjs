// 会话拦截：NAS 服务端连不上、Mac 上该挂的盘没挂上
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuard, MSG_NAS, msgMac } from './guard.mjs';
import { parsePath } from './paths.mjs';

const MAC = { id: 'd-1', name: 'MacBook', online: true, os: 'Darwin 24' };
const MAC2 = { id: 'd-2', name: 'Mini', online: true, os: 'Darwin 24' };
const WIN = { id: 'd-w', name: 'PC', online: true, os: 'Windows_NT 10' };
const ADMIN = { kind: 'admin', tier: 'admin', shell: true };
const FULL = { kind: 'user', user: 'bob', tier: 'pro', shell: true };
const REGULAR = { kind: 'user', user: 'alice', tier: 'user', shell: false };

function build(over = {}) {
  const calls = { down: [], issue: [], warn: [] };
  const g = createGuard({
    health: { downFor: async (p) => { calls.down.push(p); return over.down ? over.down(p) : []; } },
    planner: { mountIssue: async (a) => { calls.issue.push(a); return over.issue ? over.issue(a) : null; } },
    ownDevices: async () => over.devices || [MAC],
    linkOf: async () => over.link,
    warn: (m) => calls.warn.push(m),
    ...over.extra,
  });
  return { g, calls };
}

test('提示文字是约定的两句', () => {
  assert.equal(MSG_NAS, '工作空间所在的 NAS 无法访问，请管理员检查');
  assert.equal(msgMac('Projects'), '这台 Mac 上 Projects 未挂载，请检查 NAS 或联系管理员');
});

test('NAS 不通：工作目录落在不通的范围里 → 拦，reason 是约定的那句；不管是管理员还是成员、是不是完全信任档', async () => {
  const { g } = build({ down: () => [{ id: 'members' }] });
  for (const who of [ADMIN, FULL, REGULAR]) {
    const r = await g.decide({ identity: who, cwd: 'D:\\users\\bob', sessionId: 's' });
    assert.equal(r.block, true);
    assert.equal(r.kind, 'nas');
    assert.equal(r.reason, MSG_NAS);
  }
});

test('NAS 通（或工作目录不在任何网络范围里）：不拦，也不去查 Mac', async () => {
  const { g, calls } = build({ devices: [WIN] });
  assert.deepEqual(await g.decide({ identity: ADMIN, cwd: 'D:\\work', sessionId: 's' }), { block: false });
  assert.equal(calls.issue.length, 0);
});

test('没给工作目录就用身份里的 cwd；都没有或不是 Windows 路径就不拦', async () => {
  const { g, calls } = build({ down: () => [{ id: 'x' }] });
  assert.equal((await g.decide({ identity: { ...FULL, cwd: 'D:\\users\\bob' }, cwd: '', sessionId: 's' })).block, true);
  assert.equal(calls.down.at(-1), 'D:\\users\\bob');
  assert.equal((await g.decide({ identity: FULL, cwd: '', sessionId: 's' })).block, false);
  assert.equal((await g.decide({ identity: FULL, cwd: '/home/x', sessionId: 's' })).block, false);
});

test('Mac 没挂上：管理员和完全信任档，会话连着的 Mac 对应的盘没挂上 → 拦，点名共享', async () => {
  const { g, calls } = build({ issue: () => ({ missing: true, state: 'host-unreachable', share: 'Projects', mountPoint: '/Volumes/Projects' }), link: 'd-1' });
  const r = await g.decide({ identity: ADMIN, cwd: '\\\\nas\\Projects\\p1', sessionId: 's' });
  assert.equal(r.block, true);
  assert.equal(r.kind, 'mac');
  assert.equal(r.reason, '这台 Mac 上 Projects 未挂载，请检查 NAS 或联系管理员');
  assert.equal(calls.issue[0].accountId, null);
  assert.equal(calls.issue[0].device.id, 'd-1');
  assert.deepEqual(calls.issue[0].cwd, parsePath('\\\\nas\\Projects\\p1'));
  const f = await g.decide({ identity: FULL, cwd: 'D:\\users\\bob', sessionId: 's' });
  assert.equal(f.block, true);
  assert.equal(calls.issue.at(-1).accountId, 'bob');
});

test('Mac 没挂上：普通档成员不受影响（他的 Mac 本来就不挂）', async () => {
  const { g, calls } = build({ issue: () => ({ missing: true, share: 'x' }), link: 'd-1' });
  assert.deepEqual(await g.decide({ identity: REGULAR, cwd: 'D:\\users\\alice', sessionId: 's' }), { block: false });
  assert.equal(calls.issue.length, 0);
});

test('Mac 没挂上：会话没连 Mac（连了 Windows、选了「不连」）、Mac 不在线、没有证据 → 不拦', async () => {
  const bad = () => ({ missing: true, share: 'P' });
  assert.equal((await build({ issue: bad, link: 'none' }).g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, false);
  assert.equal((await build({ issue: bad, devices: [WIN, MAC], link: 'd-w' }).g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, false);
  assert.equal((await build({ issue: bad, devices: [{ ...MAC, online: false }], link: 'd-1' }).g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, false);
  assert.equal((await build({ issue: () => null, link: 'd-1' }).g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, false);
  assert.equal((await build({ issue: () => ({ missing: false }), link: 'd-1' }).g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, false);
});

test('Mac 没挂上：自动选设备时恰好一台在线的 Mac 就是它；好几台在线的 Mac 要全都没挂上才拦', async () => {
  const bad = () => ({ missing: true, share: 'P' });
  assert.equal((await build({ issue: bad, link: undefined }).g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, true);
  const mixed = build({ devices: [MAC, MAC2], link: undefined, issue: (a) => (a.device.id === 'd-1' ? { missing: true, share: 'P' } : { missing: false }) });
  assert.equal((await mixed.g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, false);
  const all = build({ devices: [MAC, MAC2], link: undefined, issue: bad });
  assert.equal((await all.g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, true);
  const some = build({ devices: [MAC, MAC2], link: undefined, issue: (a) => (a.device.id === 'd-1' ? { missing: true, share: 'P' } : null) });
  assert.equal((await some.g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' })).block, false, '另一台没证据：不拦');
});

test('检查本身出错：不拦，记日志，同样的错 1 分钟内只记一次', async () => {
  const t = { now: 0 };
  const calls = [];
  const g = createGuard({
    health: { downFor: async () => { throw new Error('炸了'); } }, planner: {}, ownDevices: async () => [], linkOf: async () => undefined,
    warn: (m) => calls.push(m), now: () => t.now,
  });
  assert.deepEqual(await g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' }), { block: false });
  await g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /不拦/);
  t.now += 61_000;
  await g.decide({ identity: ADMIN, cwd: 'D:\\x', sessionId: 's' });
  assert.equal(calls.length, 2);
});

test('不是管理员也不是成员（快照、分享、沙箱）：不管', async () => {
  const { g } = build({ down: () => [{ id: 'x' }] });
  assert.equal((await g.decide({ identity: { kind: 'snap' }, cwd: 'D:\\x', sessionId: 's' })).block, false);
  assert.equal((await g.decide({ identity: null, cwd: 'D:\\x', sessionId: 's' })).block, false);
});

test('钩子总耗时有硬上限：超时按缓存兜底（有确认不通的缓存就拦，没有就放行并记日志）', async () => {
  const hang = () => new Promise(() => {});
  const warns = [];
  const noCache = createGuard({
    health: { downFor: hang, cachedDownFor: () => [] },
    planner: { mountIssue: async () => null },
    ownDevices: async () => [MAC],
    linkOf: async () => undefined,
    warn: (m) => warns.push(m),
    timeoutMs: 40,
  });
  const t0 = Date.now();
  const r0 = await noCache.decide({ identity: ADMIN, cwd: 'D:\\work', sessionId: 's' });
  assert.equal(r0.block, false);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(warns.length, 1);

  const withCache = createGuard({
    health: { downFor: hang, cachedDownFor: () => [{ id: 'members' }] },
    planner: { mountIssue: async () => null },
    ownDevices: async () => [MAC],
    linkOf: async () => undefined,
    warn: () => {},
    timeoutMs: 40,
  });
  const t1 = Date.now();
  const r1 = await withCache.decide({ identity: ADMIN, cwd: 'D:\\users\\bob', sessionId: 's' });
  assert.equal(r1.block, true);
  assert.equal(r1.kind, 'nas');
  assert.equal(r1.reason, MSG_NAS);
  assert.ok(Date.now() - t1 < 500);
});
