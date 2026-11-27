// 跨端联调：用客户端 createAutomount 的 status() 真实输出（不是手写样例）走服务端 sanitizeReport -> buildMemberRows。
// 契约：客户端 status() 里每项的 mountPoint 是「计划里的预期挂载点」，mountPoints 才是「实际检测到的挂载点」（suffixed / duplicate / elsewhere 时两者不同）。
// 服务端以前只认 mountPoint，实际路径被预期路径盖掉，状态表就把 /Volumes/alice 当成 Mac 挂出来的名字。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sanitizeReport } from './mac-report.mjs';
import { buildMemberRows } from './member-status.mjs';

const CLIENT = fileURLToPath(new URL('../../../../../client/desktop/platform/mac-automount.cjs', import.meta.url));
const skip = existsSync(CLIENT) ? false : '没有客户端源码（插件单独发布时）';
const require = createRequire(import.meta.url);

const ITEM = {
  id: 'm-7d1e09aa', kind: 'member', hosts: ['nas', 'nas.local', '192.0.2.6'], share: 'Projects', path: 'bridge-users/alice-7k3m',
  mountPoint: '/Volumes/alice-7k3m', method: 'volumes', auth: 'bridge', checkBridgeDir: true,
};
const PLAN = { v: 1, changed: true, role: 'member', rev: '3f9c2a1b7d004e11', items: [ITEM], credential: { rev: 'Hk2m9QxTzv0aB1cD', host: 'nas' }, retry: { minSec: 15, maxSec: 600 } };
const row = (mountPoint) => ({ host: 'nas', share: 'Projects', sub: 'bridge-users/alice-7k3m', mountPoint, byMe: true });
const noEntry = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

// 客户端实例：假的钥匙串 / 网络 / 文件系统，已有的挂载由 volumes 给；不起任何定时器
async function clientStatus(volumes) {
  const { createAutomount } = require(CLIENT);
  const realNetfs = require(path.join(path.dirname(CLIENT), 'mac-netfs.cjs'));
  const am = createAutomount({
    fetchPlan: async () => ({ ok: true, body: PLAN }),
    fetchCred: async () => ({ ok: false }),
    keychain: { hasItem: async () => null, read: async () => null, write: async () => true, removeAll: async () => 0 },
    netfs: { ...realNetfs, mount: async () => ({ rc: 1, points: [] }), unmount: async () => true, mountSmbfsFallback: async () => ({ rc: null, err: 'unsupported' }) },
    mounts: { list: async () => volumes.map((v) => ({ ...v })) },
    fs: {
      readFile: async () => { throw noEntry(); }, writeFile: async () => {}, rename: async () => {}, unlink: async () => {}, mkdir: async () => {},
      stat: async () => { throw noEntry(); }, readdir: async () => { throw noEntry(); }, access: async () => { throw noEntry(); },
    },
    dns: { lookup: async () => [{ address: '192.0.2.6', family: 4 }] },
    os: { homedir: () => '/Users/me', userInfo: () => ({ username: 'me' }) },
    reach: async () => true, stateFile: '', log: () => {}, platform: 'darwin',
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {}, now: () => Date.now() },
  });
  await am.sync('start').catch(() => {});
  am.start();
  for (let i = 0; i < 200 && !(am.status()?.items?.[0] && am.status().items[0].state !== 'pending'); i++) await new Promise((r) => setTimeout(r, 5));
  const st = am.status();
  am.stop();
  return st;
}

// 把客户端上报的 automount 原样塞进成员上报，走服务端清洗，再生成状态表那一行
function rowFor(automount) {
  const r = sanitizeReport({ v: 1, role: 'member', client: { version: '1.0' }, automount, errors: [] }, { role: 'member', planIds: new Set([ITEM.id]) });
  assert.ok(r.report, '服务端清洗通过');
  const dev = { id: 'd-alice', name: 'Alice-Mac', online: true };
  const rows = buildMemberRows({
    accounts: [{ id: 'alice-7k3m', name: 'alice', tier: 'pro', disabled: false, service: false }],
    devices: new Map([['alice-7k3m', [dev]]]), reports: new Map([['d-alice', { receivedAt: 1, report: r.report }]]), lastSeen: new Map(),
    plans: new Map([['alice-7k3m', { ok: true, item: { id: ITEM.id, mountPoint: ITEM.mountPoint } }]]), planRevs: new Map(), macPaths: new Map(), global: null,
    credSet: true, deliveries: { lastFor: () => null }, now: 1000,
  });
  return { report: r.report, row: rows[0] };
}

test('suffixed：客户端 status() 的 mountPoint 是预期路径、mountPoints 是实际的 -1；服务端保留实际路径，状态表说的是实际挂出来的名字', { skip }, async () => {
  const st = await clientStatus([row('/Volumes/alice-7k3m-1')]);
  assert.equal(st.items[0].state, 'suffixed');
  assert.equal(st.items[0].mountPoint, '/Volumes/alice-7k3m');
  assert.deepEqual(st.items[0].mountPoints, ['/Volumes/alice-7k3m-1']);
  const { report, row: r } = rowFor(st);
  const it = report.automount.items[0];
  assert.deepEqual(it.mountPoints, ['/Volumes/alice-7k3m-1'], '实际路径不能被预期路径盖掉');
  assert.equal(it.mountPoint, '/Volumes/alice-7k3m', '预期的挂载点另外保留');
  assert.equal(r.code, 'suffixed');
  assert.match(r.message, /\/Volumes\/alice-7k3m-1/);
});

test('duplicate：两处挂载都列出来', { skip }, async () => {
  const st = await clientStatus([row('/Volumes/alice-7k3m'), row('/Volumes/alice-7k3m-1')]);
  assert.equal(st.items[0].state, 'duplicate');
  const { report, row: r } = rowFor(st);
  assert.deepEqual(report.automount.items[0].mountPoints, ['/Volumes/alice-7k3m', '/Volumes/alice-7k3m-1']);
  assert.equal(r.code, 'duplicate');
  assert.match(r.message, /\/Volumes\/alice-7k3m、\/Volumes\/alice-7k3m-1/);
});

test('elsewhere：挂在别处，状态表给出别处的路径', { skip }, async () => {
  const st = await clientStatus([row('/Volumes/somewhere-else')]);
  assert.equal(st.items[0].state, 'elsewhere');
  const { report, row: r } = rowFor(st);
  assert.deepEqual(report.automount.items[0].mountPoints, ['/Volumes/somewhere-else']);
  assert.equal(r.code, 'elsewhere');
  assert.match(r.message, /\/Volumes\/somewhere-else/);
  assert.doesNotMatch(r.message, /alice-7k3m/);
});

test('跨端契约：服务端 buildPlan 的 clearCredential: true 传给真实客户端只删钥匙串不推卷；drain: true 两者都清', { skip }, async () => {
  const { buildPlan } = await import('./mount-plan.mjs');
  const { createAutomount } = require(CLIENT);
  const realNetfs = require(path.join(path.dirname(CLIENT), 'mac-netfs.cjs'));
  let curPlan = { changed: true, ...buildPlan({ role: 'member', items: [ITEM], credRev: 'Hk2m9QxTzv0aB1cD' }) };
  let kcItem = { rev: 'Hk2m9QxTzv0aB1cD', account: 'bridge-member', password: 'pw' };
  let volumes = [];
  const umountCalls = [];
  const am = createAutomount({
    fetchPlan: async () => ({ ok: true, body: curPlan }),
    fetchCred: async () => ({ ok: true, cred: { user: 'bridge-member', password: 'pw', domain: '' } }),
    keychain: {
      hasItem: async () => (kcItem ? { rev: kcItem.rev, account: kcItem.account } : null),
      read: async () => (kcItem ? kcItem.password : null),
      write: async (a) => { kcItem = { rev: a.rev, account: a.user, password: a.password }; return true; },
      removeAll: async () => { kcItem = null; return 1; },
    },
    netfs: {
      ...realNetfs,
      mount: async (it) => { volumes.push(row(it.mountPoint)); return { rc: 0, points: [it.mountPoint] }; },
      unmount: async (mp) => { umountCalls.push(mp); volumes = volumes.filter((v) => v.mountPoint !== mp); return true; },
      mountSmbfsFallback: async () => ({ rc: null, err: 'unsupported' }),
    },
    mounts: { list: async () => volumes.map((v) => ({ ...v })) },
    fs: {
      readFile: async () => { throw noEntry(); }, writeFile: async () => {}, rename: async () => {}, unlink: async () => {}, mkdir: async () => {},
      lstat: async () => { throw noEntry(); }, readdir: async () => { throw noEntry(); }, access: async () => { throw noEntry(); },
    },
    dns: { lookup: async () => [{ address: '192.0.2.6', family: 4 }] },
    os: { homedir: () => '/Users/me', userInfo: () => ({ username: 'me' }) },
    reach: async () => true, stateFile: '', log: () => {}, platform: 'darwin',
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {}, now: () => Date.now() },
  });
  am.start();
  for (let i = 0; i < 200 && am.status()?.items?.[0]?.state !== 'ok'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(am.status()?.items?.[0]?.state, 'ok');
  assert.ok(kcItem);

  // 清除统一凭据：只删钥匙串，卷保留
  curPlan = { changed: true, ...buildPlan({ role: 'member', items: [], credRev: '', clearCredential: true, reason: 'disabled' }) };
  await am.sync('task');
  assert.equal(kcItem, null, 'clearCredential 必须删掉钥匙串条目');
  assert.deepEqual(umountCalls, [], 'clearCredential 不得推出卷');
  assert.equal(volumes.length, 1);

  // 降档 drain: true：推出卷并删钥匙串
  curPlan = { changed: true, ...buildPlan({ role: 'member', items: [], credRev: '', drain: true, reason: 'tier-not-allowed' }) };
  await am.sync('task');
  assert.deepEqual(umountCalls, ['/Volumes/alice-7k3m'], 'drain 必须推出本客户端挂上的卷');
  assert.equal(volumes.length, 0);
  am.stop();
});

test('跨端契约：服务端下发 avoidAccounts 给管理员客户端，客户端避开成员账号、用户手挂成员卷上报 warn 且整份上报不含任何账号名', { skip }, async () => {
  const { buildPlan } = await import('./mount-plan.mjs');
  const { createAutomount } = require(CLIENT);
  const realNetfs = require(path.join(path.dirname(CLIENT), 'mac-netfs.cjs'));
  const admItem = {
    id: 'm-0a1b2c3d', kind: 'admin', hosts: ['NAS1', 'NAS1.local', '192.0.2.6'], share: 'Projects', path: '',
    mountPoint: '/Volumes/Projects', method: 'volumes', auth: 'keychain', checkBridgeDir: false,
  };
  const admPlan = { changed: true, ...buildPlan({ role: 'admin', items: [admItem], avoidAccounts: ['member-user', 'CORP\\member-user', 'member-user@CORP'] }) };

  // 1) 现场：nas1 DNS 查不到但钥匙串命中 admin-user，192.0.2.6 命中手存 member-user → 客户端用 nas1 挂上
  let volumes = [];
  const mountHosts = [];
  const am1 = createAutomount({
    fetchPlan: async () => ({ ok: true, body: admPlan }),
    keychain: {
      findSmbHost: async (h) => (h === 'nas1' ? { host: h, account: 'admin-user', isMember: false } : h === '192.0.2.6' ? { host: h, account: 'member-user', isMember: false } : null),
      findMemberItem: async () => null,
    },
    netfs: {
      ...realNetfs,
      mount: async (it) => { mountHosts.push(it.host); volumes.push({ host: it.host, share: it.share, sub: '', mountPoint: it.mountPoint, byMe: true, user: 'admin-user' }); return { rc: 0, points: [it.mountPoint] }; },
      unmount: async () => true,
      mountSmbfsFallback: async () => ({ rc: null, err: 'unsupported' }),
    },
    mounts: { list: async () => volumes.map((v) => ({ ...v })) },
    fs: {
      readFile: async () => { throw noEntry(); }, writeFile: async () => {}, rename: async () => {}, unlink: async () => {}, mkdir: async () => {},
      lstat: async () => { throw noEntry(); }, readdir: async () => { throw noEntry(); }, access: async () => { throw noEntry(); },
    },
    dns: { lookup: async (h) => (h === '192.0.2.6' ? [{ address: '192.0.2.6', family: 4 }] : (() => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); })()) },
    os: { homedir: () => '/Users/me', userInfo: () => ({ username: 'me' }) },
    reach: async () => true, stateFile: '', log: () => {}, platform: 'darwin',
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {}, now: () => Date.now() },
  });
  am1.start();
  for (let i = 0; i < 200 && am1.status()?.items?.[0]?.state !== 'ok'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(mountHosts, ['nas1']);
  const clean1 = sanitizeReport({
    v: 1, client: { version: '1.0' }, host: { names: ['Mac'], addrs: [] }, fileSharing: { on: false }, shares: [], mounts: [], errors: [],
    automount: am1.status(),
  }, { planIds: new Set([admItem.id]) });
  assert.equal(clean1.report.automount.items[0].state, 'ok');
  assert.equal(clean1.report.automount.items[0].account, undefined);
  assert.doesNotMatch(JSON.stringify(clean1.report), /admin-user|member-user/i);
  am1.stop();

  // 2) 用户手挂成员账号卷 → 不卸，上报 ok + present + member-credential，服务端清洗后保留且绝不含真实用户名
  volumes = [{ host: '192.0.2.6', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', byMe: true, user: 'CORP;member-user' }];
  const umountCalls = [];
  const am2 = createAutomount({
    fetchPlan: async () => ({ ok: true, body: admPlan }),
    keychain: { findSmbHost: async () => null, findMemberItem: async () => null },
    netfs: { ...realNetfs, mount: async () => ({ rc: 1, points: [] }), unmount: async (mp) => { umountCalls.push(mp); return true; }, mountSmbfsFallback: async () => ({ rc: null, err: 'unsupported' }) },
    mounts: { list: async () => volumes.map((v) => ({ ...v })) },
    fs: {
      readFile: async () => { throw noEntry(); }, writeFile: async () => {}, rename: async () => {}, unlink: async () => {}, mkdir: async () => {},
      lstat: async () => { throw noEntry(); }, readdir: async () => { throw noEntry(); }, access: async () => { throw noEntry(); },
    },
    dns: { lookup: async () => [{ address: '192.0.2.6', family: 4 }] },
    os: { homedir: () => '/Users/me', userInfo: () => ({ username: 'me' }) },
    reach: async () => true, stateFile: '', log: () => {}, platform: 'darwin',
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {}, now: () => Date.now() },
  });
  am2.start();
  for (let i = 0; i < 200 && am2.status()?.items?.[0]?.state !== 'ok'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(umountCalls, []);
  const clean2 = sanitizeReport({
    v: 1, client: { version: '1.0' }, host: { names: ['Mac'], addrs: [] }, fileSharing: { on: false }, shares: [], mounts: [], errors: [],
    automount: am2.status(),
  }, { planIds: new Set([admItem.id]) });
  assert.equal(clean2.report.automount.items[0].state, 'ok');
  assert.equal(clean2.report.automount.items[0].how, 'present');
  assert.equal(clean2.report.automount.items[0].account, 'member-credential');
  assert.doesNotMatch(JSON.stringify(clean2.report), /member-user/i, '服务端上报绝不含任何账号名');
  am2.stop();
});
