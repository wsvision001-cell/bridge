import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCoreInfo } from './core-info.mjs';

test('usersRootInfo：import 抛错时回 null；正常时回 root / system，结果缓存', async () => {
  const bad = makeCoreInfo({ importer: async () => { throw new Error('boom'); } });
  assert.equal(await bad.usersRootInfo(), null);
  assert.equal(await bad.listAccounts(), null);
  let n = 0;
  const ok = makeCoreInfo({ importer: async () => { n++; return { NATIVE_ROOT: 'D:\\bridge\\users', SYSTEM_DIR: 'D:\\bridge\\users\\_system' }; } });
  assert.deepEqual(await ok.usersRootInfo(), { root: 'D:\\bridge\\users', system: 'D:\\bridge\\users\\_system' });
  await ok.usersRootInfo();
  assert.equal(n, 1);
});

test('usersRootInfo：没有 SYSTEM_DIR 就用 root 下的 _system；root 不是绝对路径当拿不到', async () => {
  const a = makeCoreInfo({ importer: async () => ({ NATIVE_ROOT: '\\\\nas\\s\\users' }) });
  assert.equal((await a.usersRootInfo()).root, '\\\\nas\\s\\users');
  const b = makeCoreInfo({ importer: async () => ({ NATIVE_ROOT: 'relative/users' }) });
  assert.equal(await b.usersRootInfo(), null);
  const c = makeCoreInfo({ importer: async () => ({}) });
  assert.equal(await c.usersRootInfo(), null);
});

test('listAccounts：只取需要的字段，不带哈希之类', async () => {
  const k = makeCoreInfo({ importer: async () => ({ listUsers: () => [
    { id: 'alice-7k3m', name: 'Alice', disabled: false, tier: 'user', hash: 'SECRET', quota: { x: 1 }, service: false },
    { id: 'bob', name: 'bob', disabled: true, tier: 'pro' },
    { name: 'no-id' },
  ] }) });
  const list = await k.listAccounts();
  assert.deepEqual(list, [
    { id: 'alice-7k3m', name: 'Alice', disabled: false, tier: 'user', service: false, trustPending: false },
    { id: 'bob', name: 'bob', disabled: true, tier: 'pro', service: false, trustPending: false },
  ]);
  assert.doesNotMatch(JSON.stringify(list), /SECRET/);
});

test('listAccounts：带出 trustPending（遗留的完全信任账号还没经管理员确认）；只有 pro 档才算待确认', async () => {
  const k = makeCoreInfo({ importer: async () => ({ listUsers: () => [
    { id: 'old', name: 'old', tier: 'pro', trustPending: true },
    { id: 'low', name: 'low', tier: 'user', trustPending: true },
    { id: 'ack', name: 'ack', tier: 'pro', trustPending: false },
  ] }) });
  const by = Object.fromEntries((await k.listAccounts()).map((a) => [a.id, a]));
  assert.equal(by.old.trustPending, true);
  assert.equal(by.low.trustPending, false);
  assert.equal(by.ack.trustPending, false);
});

test('listenHost：读核心 config 的 LISTEN_HOST（ctx.runtime 里没有）；拿不到回 null，结果缓存', async () => {
  let n = 0;
  const ok = makeCoreInfo({ importer: async (spec) => { n++; assert.equal(spec, '@bridge/core/config/index.mjs'); return { LISTEN_HOST: ' 192.168.1.20 ' }; } });
  assert.equal(await ok.listenHost(), '192.168.1.20');
  await ok.listenHost();
  assert.equal(n, 1);
  assert.equal(await makeCoreInfo({ importer: async () => ({}) }).listenHost(), null);
  assert.equal(await makeCoreInfo({ importer: async () => { throw new Error('x'); } }).listenHost(), null);
});
