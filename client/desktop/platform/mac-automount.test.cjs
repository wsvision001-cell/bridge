'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const realNetfs = require('./mac-netfs.cjs');
const { createAutomount, normalizePlan, LADDER_SEC } = require('./mac-automount.cjs');

const PW = 'p a"s\\s中文-SECRET';
const STATE_FILE = '/Users/me/Library/Application Support/bridge/mac-automount.json';
const CRED_REV = 'Hk2m9QxTzv0aB1cD';

// ---- 共用样例 1（设计稿 §8.7）：成员 Mac 与管理员 Mac 的计划 ----
const MEMBER_ITEM = {
  id: 'm-7d1e09aa', kind: 'member', hosts: ['nas', 'nas.local', '192.0.2.6'], share: 'Projects', path: 'bridge-users/alice-7k3m',
  mountPoint: '/Volumes/alice-7k3m', method: 'volumes', auth: 'bridge', checkBridgeDir: true,
};
const MEMBER_PLAN = { v: 1, changed: true, role: 'member', rev: '3f9c2a1b7d004e11', items: [MEMBER_ITEM], credential: { rev: CRED_REV, host: 'nas' }, retry: { minSec: 15, maxSec: 600 } };
const ADMIN_ITEM = {
  id: 'm-0a1b2c3d', kind: 'admin', hosts: ['nas'], share: 'Projects', path: '', mountPoint: '/Volumes/Projects', method: 'volumes', auth: 'keychain', checkBridgeDir: false,
};
const ADMIN_PLAN = { v: 1, changed: true, role: 'admin', rev: 'aaaaaaaaaaaaaaaa', items: [ADMIN_ITEM], credential: null, retry: { minSec: 15, maxSec: 600 } };

const flush = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };

function makeClock(startMs = 1_000_000) {
  let now = startMs;
  let seq = 0;
  const timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) { const t = { fn, at: now + ms, id: ++seq, cleared: false, fired: false, unref() {} }; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await flush();
        const due = timers.filter((t) => !t.cleared && !t.fired && t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        due.fired = true;
        now = Math.max(now, due.at);
        due.fn();
      }
      now = end;
      await flush();
    },
  };
}

const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

function makeEnv(opts = {}) {
  const clock = opts.clock || makeClock(opts.startMs);
  const env = {
    clock, logs: [], volumes: [...(opts.volumes || [])], files: { ...(opts.files || {}) }, existing: new Set(opts.existing || []),
    mountCalls: [], umountCalls: [], planCalls: [], credCalls: [], kcCalls: [], mkdirCalls: [], accessCalls: [], notices: [], changes: 0,
    umountOk: true,
    listFails: false, lstatHang: false, readdirHang: false, dangling: new Set(opts.dangling || []),
    kcRemoveFails: false,
    plan: opts.plan === undefined ? MEMBER_PLAN : opts.plan,
    planResponse: opts.planResponse || null,
    credResponse: opts.credResponse || null,
    mountImpl: opts.mountImpl || null,
    fallbackImpl: opts.fallbackImpl || null,
    renameImpl: opts.renameImpl || null,
    writeFileImpl: opts.writeFileImpl || null,
    readFileImpl: opts.readFileImpl || null,
    dnsLookup: opts.dnsLookup || null,
    dnsDown: new Set(opts.dnsDown || []),
    reachable: opts.reachable !== false,
    bridgeVisible: opts.bridgeVisible === true,
    forceSuffix: false,
    enabled: opts.enabled !== false,
    kc: opts.kc || null,
  };

  const kc = { item: env.kc };   // { rev, account, password }
  const smbKc = opts.smbKeychain || null;   // 可选：Map/函数 host -> { account, isMember } | null
  const keychain = {
    async hasItem(arg) { env.kcCalls.push(['hasItem', arg]); if (opts.kcLocked) throw Object.assign(new Error('x'), { code: 'keychain-locked' }); return kc.item ? { rev: kc.item.rev, account: kc.item.account } : null; },
    async read(arg) { env.kcCalls.push(['read', arg]); return kc.item ? kc.item.password : null; },
    async write(arg) { env.kcCalls.push(['write', { ...arg, password: '<pw>' }]); kc.item = { rev: arg.rev, account: arg.domain ? `${arg.domain};${arg.user}` : arg.user, password: arg.password }; return true; },
    async removeAll() { env.kcCalls.push(['removeAll']); if (env.kcRemoveFails) throw Object.assign(new Error('x'), { code: 'keychain-locked' }); const had = !!kc.item; kc.item = null; return had ? 1 : 0; },
    ...(smbKc ? {
      async findSmbHost(host) {
        env.kcCalls.push(['findSmbHost', host]);
        const hit = typeof smbKc === 'function' ? await smbKc(host) : smbKc[host];
        return hit ? { host, account: hit.account || '', isMember: !!hit.isMember, ...(hit.mdat ? { mdat: hit.mdat } : {}) } : null;
      },
      async findMemberItem() {
        env.kcCalls.push(['findMemberItem']);
        return opts.memberKcItem || (kc.item ? { account: kc.item.account, host: 'nas', rev: kc.item.rev } : null);
      },
    } : {}),
  };
  env.keychain = kc;

  const netfs = {
    ...realNetfs,
    async mount(item, cred, mountOpts) {
      env.mountCalls.push({ item: { ...item }, cred: cred ? { ...cred } : null, opts: mountOpts ? { ...mountOpts } : {} });
      if (env.mountImpl) { const r = await env.mountImpl(item, cred, env, mountOpts); if (r) return r; }
      const mp = env.forceSuffix ? item.mountPoint + '-1' : item.mountPoint;
      env.volumes.push({ host: item.host, share: item.share, sub: item.path, mountPoint: mp, byMe: true });
      return { rc: 0, points: [mp] };
    },
    async unmount(path) {
      env.umountCalls.push(path);
      if (!env.umountOk) return false;
      env.volumes = env.volumes.filter((v) => v.mountPoint !== path);
      return true;
    },
    async mountSmbfsFallback(item, fbOpts) {
      if (env.fallbackImpl) return env.fallbackImpl(item, env, fbOpts);
      return { rc: null, err: 'unsupported' };
    },
  };

  const fs = {
    async readFile(p) {
      if (env.readFileImpl) return env.readFileImpl(p, env);
      if (p in env.files) return env.files[p];
      throw enoent();
    },
    async writeFile(p, data) {
      if (env.writeFileImpl) return env.writeFileImpl(p, data, env);
      env.files[p] = String(data);
    },
    async rename(a, b) {
      if (env.renameImpl) return env.renameImpl(a, b, env);
      env.files[b] = env.files[a]; delete env.files[a];
    },
    async unlink(p) { if (!(p in env.files)) throw enoent(); delete env.files[p]; },
    async stat(p) { if (env.existing.has(p)) return {}; throw enoent(); },   // 悬空符号链接：stat 找不到、lstat 找得到
    async lstat(p) { if (env.lstatHang) return new Promise(() => {}); if (env.existing.has(p) || env.dangling.has(p)) return {}; throw enoent(); },
    async readdir(p) { if (env.readdirHang) return new Promise(() => {}); if (env.existing.has(p)) return opts.dirEntries || []; throw enoent(); },
    async mkdir(p) { env.mkdirCalls.push(p); env.existing.add(p); },
    async access(p) { env.accessCalls.push(p); if (env.bridgeVisible && p.endsWith('/.bridge')) return; throw enoent(); },
  };

  const dns = {
    async lookup(host) {
      if (env.dnsDown.has('*') || env.dnsDown.has(host)) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      if (typeof env.dnsLookup === 'function') return env.dnsLookup(host);
      return [{ address: '192.0.2.6', family: 4 }];
    },
  };

  const am = createAutomount({
    fetchPlan: async (have) => {
      env.planCalls.push(have);
      if (env.planResponse) return env.planResponse(have, env);
      if (!env.plan) return { ok: false, status: 404 };
      if (have && have === env.plan.rev) return { ok: true, body: { v: 1, changed: false, rev: have } };
      return { ok: true, body: env.plan };
    },
    fetchCred: async (rev) => {
      env.credCalls.push(rev);
      if (env.credResponse) return env.credResponse(rev, env);
      return { ok: true, cred: { user: 'bridge-member', password: PW, domain: '' } };
    },
    keychain, netfs,
    mounts: { list: async () => { if (env.listFails) throw new Error('mount timeout'); return env.volumes.map((v) => ({ ...v })); } },
    fs, dns, os: { homedir: () => opts.home || '/Users/me', userInfo: () => ({ username: 'me' }) },
    notify: opts.notify === null ? null : (opts.notify || ((n) => { env.notices.push(n); })),
    reach: async () => env.reachable,
    stateFile: opts.noStateFile ? '' : STATE_FILE,
    timers: clock, log: (m) => env.logs.push(m),
    platform: opts.platform || 'darwin',
    enabled: () => env.enabled,
    onChange: () => { env.changes++; },
    ...(opts.keychainTryBudgetMs !== undefined ? { keychainTryBudgetMs: opts.keychainTryBudgetMs } : {}),
  });
  env.am = am;
  env.start = async () => { am.start(); await clock.advance(0); };
  return env;
}

const itemOf = (env, id = 'm-7d1e09aa') => env.am.status().items.find((i) => i.id === id);
const memberRow = (mountPoint, byMe = true) => ({ host: 'nas', share: 'Projects', sub: 'bridge-users/alice-7k3m', mountPoint, byMe });

// ---- 启动与计划 ----

const cacheOf = (plan, extra = {}) => JSON.stringify({ v: 1, plan: { rev: plan.rev, role: plan.role, items: plan.items, credential: plan.credential, retry: plan.retry, ...(plan.drain ? { drain: true, reason: plan.reason } : {}) }, own: [], ...extra });

test('启动：管理员的缓存清单不用等服务端就先挂一轮（服务端请求一直挂着），再刷新', async () => {
  const env = makeEnv({ files: { [STATE_FILE]: cacheOf(ADMIN_PLAN) }, planResponse: () => new Promise(() => {}) });
  await env.start();
  assert.equal(env.mountCalls.length, 1);
  assert.equal(env.am.status().items[0].state, 'ok');
  assert.equal(env.am.status().items[0].how, 'mounted');
});

test('启动：成员的缓存清单先联网确认再挂——服务端请求挂着（3–5 秒超时）时不挂成员项，一直挂着也不挂', async () => {
  const env = makeEnv({ files: { [STATE_FILE]: cacheOf(MEMBER_PLAN) }, planResponse: () => new Promise(() => {}), kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  await env.start();
  assert.equal(env.mountCalls.length, 0, '没等到服务端确认之前不挂');
  await env.clock.advance(6000);
  assert.equal(env.mountCalls.length, 0, '超时以后也不挂');
  assert.notEqual(itemOf(env).state, 'ok');
});

test('启动：成员的缓存清单遇到服务端不可达（网络错）/ 404：不挂成员项；服务端回来以后（60 秒重试）才挂', async () => {
  for (const down of [{ ok: false }, { ok: false, status: 404 }]) {
    let up = false;
    const env = makeEnv({
      files: { [STATE_FILE]: cacheOf(MEMBER_PLAN) }, kc: { rev: CRED_REV, account: 'bridge-member', password: PW },
      planResponse: async (have) => (up ? { ok: true, body: { v: 1, changed: false, rev: have } } : down),
    });
    await env.start();
    assert.equal(env.mountCalls.length, 0, JSON.stringify(down));
    up = true;
    await env.clock.advance(31 * 60_000);
    assert.equal(env.mountCalls.length, 1, JSON.stringify(down));
    assert.equal(itemOf(env).state, 'ok');
  }
});

test('启动：成员的缓存清单联网确认没变（changed:false）就挂；服务端回了降档的清单就一次都不挂、直接清理', async () => {
  const same = makeEnv({ files: { [STATE_FILE]: cacheOf(MEMBER_PLAN) }, kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  await same.start();
  assert.equal(same.mountCalls.length, 1);
  assert.equal(itemOf(same).state, 'ok');
  const demoted = makeEnv({ files: { [STATE_FILE]: cacheOf(MEMBER_PLAN) }, plan: EMPTY_MEMBER, kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  await demoted.start();
  assert.equal(demoted.mountCalls.length, 0);
  assert.equal(demoted.keychain.item, null);
});

test('启动：没有缓存时先取清单，再按清单挂；挂上以后写本地缓存（缓存里没有密码）', async () => {
  const env = makeEnv();
  await env.start();
  assert.deepEqual(env.planCalls, ['']);
  assert.equal(env.mountCalls.length, 1);
  assert.equal(env.mountCalls[0].item.host, 'nas');
  const cache = JSON.parse(env.files[STATE_FILE]);
  assert.equal(cache.plan.rev, MEMBER_PLAN.rev);
  assert.deepEqual(cache.own, ['/Volumes/alice-7k3m']);
  assert.ok(!env.files[STATE_FILE].includes('SECRET'));
  assert.equal(env.am.role(), 'member');
});

test('本地缓存文件坏了不抛错，按保守策略视作桶满 5 分钟内不发认证并写回干净状态，到点自动恢复', async () => {
  const env = makeEnv({ files: { [STATE_FILE]: '{not json' } });
  await env.start();
  assert.equal(env.mountCalls.length, 0, '损坏状态文件 5 分钟内绝不发起认证');
  const clean = JSON.parse(env.files[STATE_FILE]);
  assert.equal(clean.v, 1, '已写回干净合法状态覆盖坏文件');
  assert.ok(Number.isFinite(clean.authLockUntil) && clean.authLockUntil >= env.clock.now() + 4 * 60_000, '保守锁写回磁盘');
  await env.clock.advance(4 * 60_000);
  assert.equal(env.mountCalls.length, 0, '5 分钟内持续不发起认证');
  await env.clock.advance(65_000);
  assert.equal(env.mountCalls.length, 1);
  assert.equal(itemOf(env).state, 'ok');
  env.am.stop();
});

test('enabled() 为 false（档位关闭 / 没配对）时什么都不做；变成 true 以后 sync 才开始', async () => {
  const env = makeEnv({ enabled: false });
  await env.start();
  assert.equal(env.planCalls.length, 0);
  assert.equal(env.mountCalls.length, 0);
  env.enabled = true;
  await env.am.sync('start');
  assert.equal(env.mountCalls.length, 1);
});

test('非 darwin 是空操作：没有任何调用', async () => {
  const env = makeEnv({ platform: 'win32' });
  env.am.start();
  await env.clock.advance(60_000);
  await env.am.sync('task');
  env.am.onWake(); env.am.onNetwork(); env.am.onVolumes();
  assert.equal(env.planCalls.length + env.mountCalls.length + env.kcCalls.length, 0);
  assert.equal(env.am.status(), null);
  assert.deepEqual(await env.am.revoke(), {});
});

// ---- 已有挂载的判定 ----

test('已经挂着（本人挂的）就复用：不挂、不拿凭据；成员项做 .bridge 检查', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m')], bridgeVisible: true });
  await env.start();
  assert.equal(env.mountCalls.length, 0);
  assert.equal(env.credCalls.length, 0);
  assert.equal(itemOf(env).state, 'ok');
  assert.equal(itemOf(env).how, 'present');
  assert.equal(itemOf(env).bridgeDirVisible, true);
});

test('.bridge 看不到时 bridgeDirVisible 为 false；管理员项不带这个字段', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m')] });
  await env.start();
  assert.equal(itemOf(env).bridgeDirVisible, false);
  const admin = makeEnv({ plan: ADMIN_PLAN, volumes: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', byMe: true }] });
  await admin.start();
  assert.equal(admin.am.status().items[0].bridgeDirVisible, undefined);
});

test('同一个源只挂成 X-1：判 suffixed，不挂、不推出', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m-1')] });
  await env.start();
  assert.equal(itemOf(env).state, 'suffixed');
  assert.deepEqual(itemOf(env).mountPoints, ['/Volumes/alice-7k3m-1']);
  assert.equal(env.mountCalls.length, 0);
  assert.equal(env.umountCalls.length, 0);
});

test('同一个源挂了两处：duplicate，列出全部挂载点，不推出', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m'), memberRow('/Volumes/alice-7k3m-1')] });
  await env.start();
  assert.equal(itemOf(env).state, 'duplicate');
  assert.deepEqual(itemOf(env).mountPoints, ['/Volumes/alice-7k3m', '/Volumes/alice-7k3m-1']);
  assert.equal(env.mountCalls.length, 0);
  assert.equal(env.umountCalls.length, 0);
});

test('挂在别的位置：elsewhere，报出实际位置，不再挂', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/somewhere')] });
  await env.start();
  assert.equal(itemOf(env).state, 'elsewhere');
  assert.deepEqual(itemOf(env).mountPoints, ['/Volumes/somewhere']);
  assert.equal(env.mountCalls.length, 0);
});

test('别的用户挂的（byMe 为 false）或本地目录占着挂载点：mountpoint-taken，不挂', async () => {
  const other = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m', false)] });
  await other.start();
  assert.equal(itemOf(other).state, 'mountpoint-taken');
  assert.equal(other.mountCalls.length, 0);
  const local = makeEnv({ existing: ['/Volumes/alice-7k3m'] });
  await local.start();
  assert.equal(itemOf(local).state, 'mountpoint-taken');
  assert.equal(local.mountCalls.length, 0);
});

test('用户自己推出多余的 -1 以后，下一次（卷变化触发）能恢复；用户自己的卷永远不碰', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m-1')] });
  await env.start();
  assert.equal(itemOf(env).state, 'suffixed');
  env.volumes = [memberRow('/Volumes/alice-7k3m')];
  env.am.onVolumes();
  await env.clock.advance(0);
  assert.equal(itemOf(env).state, 'ok');
  assert.equal(env.umountCalls.length, 0);
});

test('挂完发现落在 -1 上（并发造成的）：只推出刚由我们挂上的那个，标 suffixed', async () => {
  const env = makeEnv();
  env.forceSuffix = true;
  await env.start();
  assert.deepEqual(env.umountCalls, ['/Volumes/alice-7k3m-1']);
  assert.equal(itemOf(env).state, 'suffixed');
  assert.equal(env.mountCalls.length, 1);
});

test('NetFS 返回 17（已经挂着）：回头重查，发现已挂上就算 ok，不再挂第二次', async () => {
  const env = makeEnv();
  env.mountImpl = async (item, cred, e) => { e.volumes.push(memberRow('/Volumes/alice-7k3m')); return { rc: 17, points: [] }; };
  await env.start();
  assert.equal(env.mountCalls.length, 1);
  assert.equal(itemOf(env).state, 'ok');
});

// ---- 凭据 ----

test('钥匙串里没有条目：向服务端要（带当前 rev）→ 写钥匙串 → 带凭据挂载；挂载调用只拿到这一份凭据', async () => {
  const env = makeEnv();
  await env.start();
  assert.deepEqual(env.credCalls, [CRED_REV]);
  const write = env.kcCalls.find((c) => c[0] === 'write');
  assert.equal(write[1].host, 'nas');
  assert.equal(write[1].user, 'bridge-member');
  assert.equal(write[1].rev, CRED_REV);
  assert.deepEqual(env.mountCalls[0].cred, { user: 'bridge-member', password: PW, domain: '' });
  // 之后再来一轮，已经挂着，就不再碰凭据
  env.am.onVolumes();
  await env.clock.advance(0);
  assert.equal(env.credCalls.length, 1);
});

test('钥匙串里已有当前 rev：直接读，不向服务端要', async () => {
  const env = makeEnv({ kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  await env.start();
  assert.equal(env.credCalls.length, 0);
  assert.ok(env.kcCalls.some((c) => c[0] === 'read'));
  assert.deepEqual(env.mountCalls[0].cred, { user: 'bridge-member', password: PW, domain: '' });
});

test('钥匙串里的 rev 过期：先删旧条目，再向服务端要新的', async () => {
  const env = makeEnv({ kc: { rev: 'oldRev0000', account: 'bridge-member', password: 'old-password' } });
  await env.start();
  const kinds = env.kcCalls.map((c) => c[0]);
  assert.ok(kinds.indexOf('removeAll') < kinds.indexOf('write'));
  assert.deepEqual(env.credCalls, [CRED_REV]);
  assert.equal(env.mountCalls[0].cred.password, PW);
});

test('主机 Mac（keychain 方式）从来不去拿凭据，也不碰我们的钥匙串条目；挂载时 cred 为 null', async () => {
  const env = makeEnv({ plan: ADMIN_PLAN });
  await env.start();
  assert.equal(env.credCalls.length, 0);
  assert.equal(env.kcCalls.length, 0);
  assert.equal(env.mountCalls.length, 1);
  assert.equal(env.mountCalls[0].cred, null);
  assert.equal(env.am.role(), 'admin');
  assert.equal(env.am.status().credRev, undefined);
});

test('auth-failed：6 小时内不再试；到点才再试一次', async () => {
  const env = makeEnv({ kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  env.mountImpl = async () => ({ rc: 80, points: [] });
  await env.start();
  assert.equal(env.mountCalls.length, 1);
  assert.equal(itemOf(env).state, 'auth-failed');
  env.am.onWake(); await env.clock.advance(8000);       // 唤醒清零退避，但不清 auth 封锁
  env.am.onNetwork(); await env.clock.advance(5000);
  await env.am.sync('volumes');
  await env.clock.advance(5 * 3600_000);
  assert.equal(env.mountCalls.length, 1);
  await env.clock.advance(1 * 3600_000 + 5000);
  assert.equal(env.mountCalls.length, 2);
});

test('auth-failed 以后凭据 rev 变了（计划变了）就解封再试', async () => {
  const env = makeEnv({ kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  env.mountImpl = async (item, cred, e) => { if (cred.password === PW) return { rc: 80, points: [] }; e.volumes.push(memberRow('/Volumes/alice-7k3m')); return { rc: 0, points: [] }; };
  await env.start();
  assert.equal(itemOf(env).state, 'auth-failed');
  env.plan = { ...MEMBER_PLAN, rev: '0000000000000001', credential: { rev: 'newRev12345', host: 'nas' } };
  env.credResponse = async () => ({ ok: true, cred: { user: 'bridge-member', password: 'new-pass', domain: '' } });
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.mountCalls.length, 2);
  assert.equal(itemOf(env).state, 'ok');
});

test('keychain 方式的项认证失败：试完所有候选仍失败才报 auth-needed，且 6 小时内不再重试', async () => {
  const env = makeEnv({ plan: ADMIN_PLAN });
  env.mountImpl = async () => ({ rc: 80, points: [] });
  await env.start();
  assert.equal(env.am.status().items[0].state, 'auth-needed');
  const tried = env.mountCalls.length;
  assert.ok(tried >= 2, '会尝试原主机与补齐的 .local 候选');
  await env.clock.advance(3600_000);
  assert.equal(env.mountCalls.length, tried, '全部失败后 6 小时内不重试');
});

test('服务端不给凭据：403 → no-credential 且 6 小时内不再要；404 → no-credential 等计划变化；429 → 按 retryAfterSec 等', async () => {
  const e403 = makeEnv({ credResponse: async () => ({ ok: false, status: 403, code: 'not-member-device' }) });
  await e403.start();
  assert.equal(itemOf(e403).state, 'no-credential');
  await e403.clock.advance(5 * 3600_000);
  assert.equal(e403.credCalls.length, 1);

  const e404 = makeEnv({ credResponse: async () => ({ ok: false, status: 404, code: 'no-credential' }) });
  await e404.start();
  await e404.clock.advance(24 * 3600_000);
  assert.equal(itemOf(e404).state, 'no-credential');
  assert.equal(e404.credCalls.length, 1);

  const e429 = makeEnv({ credResponse: async (rev, e) => (e.credCalls.length === 1 ? { ok: false, status: 429, code: 'rate-limited', retryAfterSec: 120 } : { ok: true, cred: { user: 'u', password: PW, domain: '' } }) });
  await e429.start();
  assert.equal(itemOf(e429).state, 'pending');
  await e429.clock.advance(119_000);
  assert.equal(e429.credCalls.length, 1);
  await e429.clock.advance(3000);
  assert.equal(e429.credCalls.length, 2);
  assert.equal(itemOf(e429).state, 'ok');
});

test('409 stale-rev：重新取清单，用新 rev 再试一次', async () => {
  const env = makeEnv();
  let n = 0;
  env.credResponse = async () => (++n === 1 ? { ok: false, status: 409, code: 'stale-rev' } : { ok: true, cred: { user: 'bridge-member', password: PW, domain: '' } });
  await env.start();
  assert.equal(env.credCalls.length, 2);
  assert.ok(env.planCalls.length >= 2);
  assert.equal(itemOf(env).state, 'ok');
});

test('钥匙串被锁：报 keychain-locked，按退避重试', async () => {
  const env = makeEnv({ kcLocked: true });
  await env.start();
  assert.equal(itemOf(env).state, 'keychain-locked');
  assert.equal(env.mountCalls.length, 0);
  assert.ok(itemOf(env).nextRetryAt);
});

// ---- 退避与唤醒 ----

test('退避：15 秒 → 30 秒 → 1 分 → 2 分 → 5 分 → 10 分封顶', async () => {
  const env = makeEnv({ plan: ADMIN_PLAN });
  const times = [];
  env.mountImpl = async () => { times.push(env.clock.now()); return { rc: 60, points: [] }; };
  await env.start();
  await env.clock.advance(3 * 3600_000);
  const gaps = times.slice(1, 8).map((t, i) => (t - times[i]) / 1000);
  assert.deepEqual(gaps.slice(0, 6), LADDER_SEC);
  assert.equal(gaps[6], 600);
  assert.equal(env.am.status().items[0].state, 'host-unreachable');
});

test('服务端给的 retry 范围会被限制在 5–60 / 60–3600 秒之内', () => {
  const p = normalizePlan({ ...ADMIN_PLAN, retry: { minSec: 1, maxSec: 99999 } }, '/Users/me');
  assert.deepEqual(p.retry, { minSec: 5, maxSec: 3600 });
  const q = normalizePlan({ ...ADMIN_PLAN, retry: { minSec: 500, maxSec: 5 } }, '/Users/me');
  assert.deepEqual(q.retry, { minSec: 60, maxSec: 60 });
});

test('唤醒（8 秒后）和网络变化（5 秒后）清零退避，马上重试', async () => {
  const env = makeEnv({ plan: ADMIN_PLAN });
  let fail = true;
  env.mountImpl = async (item, cred, e) => { if (fail) return { rc: 64, points: [] }; e.volumes.push({ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', byMe: true }); return { rc: 0, points: [] }; };
  await env.start();
  await env.clock.advance(15_000 + 30_000 + 60_000 + 1000);
  const n = env.mountCalls.length;
  assert.equal(n, 4);   // 此时下一次要等 2 分钟
  env.am.onWake();
  await env.clock.advance(7000);
  assert.equal(env.mountCalls.length, n);
  fail = false;
  await env.clock.advance(1500);
  assert.equal(env.mountCalls.length, n + 1);
  assert.equal(env.am.status().items[0].state, 'ok');

  const env2 = makeEnv({ plan: ADMIN_PLAN });
  env2.mountImpl = async () => ({ rc: 64, points: [] });
  await env2.start();
  await env2.clock.advance(1000);
  env2.am.onNetwork();
  await env2.clock.advance(4000);
  assert.equal(env2.mountCalls.length, 1);
  await env2.clock.advance(1500);
  assert.equal(env2.mountCalls.length, 2);
});

test('DNS 都解析不了：host-unreachable 并退避，不调挂载；恢复后用第一个能解析的主机', async () => {
  const env = makeEnv({ dnsDown: ['*'], plan: { ...MEMBER_PLAN, items: [{ ...MEMBER_ITEM, hosts: ['nas', 'nas.local'] }] } });
  await env.start();
  assert.equal(itemOf(env).state, 'host-unreachable');
  assert.equal(env.mountCalls.length, 0);
  env.dnsDown = new Set(['nas']);   // 只有第二个主机名能解析
  await env.clock.advance(16_000);
  assert.equal(env.mountCalls.length, 1);
  assert.equal(env.mountCalls[0].item.host, 'nas.local');
});

test('卷被用户推出（网络正常）：标 ejected，唤醒之前不再重挂；唤醒后才重挂', async () => {
  const env = makeEnv();
  await env.start();
  assert.equal(itemOf(env).state, 'ok');
  env.volumes = [];
  env.am.onVolumes();
  await env.clock.advance(0);
  assert.equal(itemOf(env).state, 'ejected');
  await env.clock.advance(3600_000);
  env.am.onVolumes();
  await env.clock.advance(0);
  assert.equal(env.mountCalls.length, 1);
  env.am.onWake();
  await env.clock.advance(8500);
  assert.equal(env.mountCalls.length, 2);
  assert.equal(itemOf(env).state, 'ok');
});

test('卷没了但 NAS 连不上（掉线 / 关机）：不算 ejected，按退避重挂', async () => {
  const env = makeEnv();
  await env.start();
  env.volumes = [];
  env.reachable = false;
  env.am.onVolumes();
  await env.clock.advance(0);
  assert.notEqual(itemOf(env).state, 'ejected');
  env.reachable = true;
  await env.clock.advance(16_000);
  assert.equal(env.mountCalls.length, 2);
});

// ---- 清单变化与撤销 ----

test('任务触发的刷新：新清单生效；清单里的凭据没了就删钥匙串条目；管理员清单里没有的卷不推出（只有成员的空清单才推出，见下面降档的用例）', async () => {
  const env = makeEnv();
  await env.start();
  env.plan = { ...ADMIN_PLAN, rev: 'bbbbbbbbbbbbbbbb', role: 'admin', items: [], credential: null };
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.am.status().items.length, 0);
  assert.ok(env.kcCalls.some((c) => c[0] === 'removeAll'));
  assert.equal(env.umountCalls.length, 0);
});

test('刷新清单：have 带当前 rev，changed:false 时什么都不变', async () => {
  const env = makeEnv();
  await env.start();
  await env.clock.advance(6000);
  await env.am.sync('task');
  assert.equal(env.planCalls[env.planCalls.length - 1], MEMBER_PLAN.rev);
  assert.equal(env.am.status().planRev, MEMBER_PLAN.rev);
});

test('服务端没有这个接口（404）：管理员继续用缓存的清单，30 分钟内不再问', async () => {
  const env = makeEnv({ files: { [STATE_FILE]: cacheOf(ADMIN_PLAN) }, plan: null });
  await env.start();
  assert.equal(env.am.status().items[0].state, 'ok');
  env.am.onWake();
  await env.clock.advance(9000);
  assert.equal(env.planCalls.length, 1);
});

test('revoke：只推出自己挂上的卷，删钥匙串条目和本地缓存，状态清空', async () => {
  const mine = memberRow('/Volumes/alice-7k3m');
  const users = { host: 'other', share: 'Docs', sub: '', mountPoint: '/Volumes/Docs', byMe: true };
  const env = makeEnv({ volumes: [users] });
  await env.start();
  assert.ok(env.volumes.some((v) => v.mountPoint === mine.mountPoint));
  assert.ok(STATE_FILE in env.files);
  await env.am.revoke();
  assert.deepEqual(env.umountCalls, ['/Volumes/alice-7k3m']);
  assert.ok(env.volumes.some((v) => v.mountPoint === '/Volumes/Docs'));
  assert.equal(env.keychain.item, null);
  assert.ok(!(STATE_FILE in env.files));
  assert.equal(env.am.status(), null);
});

test('revoke：本来就挂着的（不是我们挂的）卷不推出', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m')] });
  await env.start();
  await env.am.revoke();
  assert.equal(env.umountCalls.length, 0);
});

// ---- 清单的清洗 ----

test('清单清洗：坏项丢掉；挂载点不合法的项保留但标 mountpoint-not-allowed，不挂', async () => {
  const bad = [
    { ...MEMBER_ITEM, id: 'bad-id' },
    { ...MEMBER_ITEM, id: 'm-00000001', auth: 'weird' },
    { ...MEMBER_ITEM, id: 'm-00000002', hosts: ['a/b', 'user@h'] },
    { ...MEMBER_ITEM, id: 'm-00000003', mountPoint: '/Volumes/x/../../etc' },
    { ...MEMBER_ITEM, id: 'm-00000004', mountPoint: '/Volumes/a/b' },
    { ...MEMBER_ITEM, id: 'm-00000005', mountPoint: '/etc' },
    { ...MEMBER_ITEM, id: 'm-00000006', method: 'dir', mountPoint: '/tmp/x' },
    { ...MEMBER_ITEM, id: 'm-00000007', method: 'dir', mountPoint: '/Users/me/x' },
    { ...MEMBER_ITEM, id: 'm-00000008', path: '../up' },
  ];
  const plan = normalizePlan({ ...MEMBER_PLAN, items: bad }, '/Users/me');
  assert.deepEqual(plan.items.map((i) => [i.id, i.invalid || '']), [
    ['m-00000003', 'mountpoint-not-allowed'], ['m-00000004', 'mountpoint-not-allowed'], ['m-00000005', 'mountpoint-not-allowed'],
    ['m-00000006', 'mountpoint-not-allowed'], ['m-00000007', ''],
  ]);
  assert.equal(normalizePlan({ ...MEMBER_PLAN, rev: 'zz' }, '/Users/me'), null);
  assert.equal(normalizePlan(null, '/Users/me'), null);
  const env = makeEnv({ plan: { ...MEMBER_PLAN, items: [{ ...MEMBER_ITEM, mountPoint: '/etc' }] } });
  await env.start();
  assert.equal(env.mountCalls.length, 0);
  assert.equal(env.am.status().items[0].state, 'mountpoint-not-allowed');
});

test('清单最多 16 项；凭据的 host / rev 不合法时当作没有', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ ...ADMIN_ITEM, id: 'm-' + String(i).padStart(8, '0'), mountPoint: '/Volumes/V' + i }));
  assert.equal(normalizePlan({ ...ADMIN_PLAN, items: many }, '/Users/me').items.length, 16);
  assert.equal(normalizePlan({ ...MEMBER_PLAN, credential: { rev: 'x', host: 'nas' } }, '/Users/me').credential, null);
  assert.equal(normalizePlan({ ...MEMBER_PLAN, credential: { rev: CRED_REV, host: 'a b' } }, '/Users/me').credential, null);
});

test('dir 方式：先建目录再挂（NetFS 用挂载点当 mountpath）', async () => {
  const item = { ...ADMIN_ITEM, method: 'dir', mountPoint: '/Users/me/mnt/Projects' };
  const env = makeEnv({ plan: { ...ADMIN_PLAN, items: [item] } });
  env.mountImpl = async (it, cred, e) => { e.volumes.push({ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Users/me/mnt/Projects', byMe: true }); return { rc: 0, points: [] }; };
  await env.start();
  assert.deepEqual(env.mkdirCalls, ['/Users/me/mnt/Projects']);
  assert.equal(env.mountCalls[0].item.method, 'dir');
  assert.equal(env.am.status().items[0].state, 'ok');
});

// ---- 上报状态与变化通知 ----

test('status：形状符合 §4.6，item 带 id / state / mountPoint / how / at；不带用户名密码', async () => {
  const env = makeEnv();
  await env.start();
  const st = env.am.status();
  assert.equal(st.planRev, MEMBER_PLAN.rev);
  assert.equal(st.credRev, CRED_REV);
  assert.equal(st.items.length, 1);
  const it = st.items[0];
  assert.match(it.id, /^m-[0-9a-f]{8}$/);
  assert.equal(it.state, 'ok');
  assert.equal(it.how, 'mounted');
  assert.equal(it.mountPoint, '/Volumes/alice-7k3m');
  assert.match(it.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(typeof it.bridgeDirVisible, 'boolean');
});

test('onChange：状态有变化才通知；没变化的重复一轮不通知', async () => {
  const env = makeEnv();
  await env.start();
  const n = env.changes;
  assert.ok(n >= 1);
  env.am.onVolumes();
  await env.clock.advance(0);
  env.am.onVolumes();
  await env.clock.advance(0);
  // present 取代 mounted：第一次会变一次，之后不再变
  assert.ok(env.changes <= n + 1);
  const m = env.changes;
  env.am.onVolumes();
  await env.clock.advance(0);
  assert.equal(env.changes, m);
});

// ---- 凭据不外泄 ----

test('密码不出现在日志、状态、本地缓存、钥匙串调用的记录、挂载 item 里；挂载抛错也不带出来', async () => {
  const env = makeEnv();
  env.mountImpl = async () => { throw Object.assign(new Error('failed with ' + PW), { code: 'EBOOM' }); };
  await env.start();
  await env.clock.advance(60_000);
  const everything = JSON.stringify({
    logs: env.logs, status: env.am.status(), cache: env.files, kc: env.kcCalls, items: env.mountCalls.map((c) => c.item), plan: env.planCalls, cred: env.credCalls,
  });
  assert.ok(!everything.includes('SECRET'), 'found secret');
  assert.ok(!everything.includes('p a"s'));
  assert.ok(env.logs.length > 0);
});

test('成功路径同样：密码只出现在传给挂载与钥匙串写入的那一份凭据里', async () => {
  const env = makeEnv();
  await env.start();
  const everything = JSON.stringify({ logs: env.logs, status: env.am.status(), cache: env.files, kc: env.kcCalls, items: env.mountCalls.map((c) => c.item) });
  assert.ok(!everything.includes('SECRET'));
  assert.equal(env.mountCalls[0].cred.password, PW);
});

test('日志兜底：即使有地方把密码写进日志文字，输出前也会被抹掉', async () => {
  // 构造一个会把错误对象的 code 设成密码的挂载实现：doItem 的 catch 会把 code 写进日志
  const env = makeEnv();
  env.mountImpl = async () => { throw Object.assign(new Error('x'), { code: PW }); };
  await env.start();
  assert.ok(!env.logs.join('\n').includes('SECRET'));
});

test('停用：stop 之后定时器全部收掉，不再有任何动作', async () => {
  const env = makeEnv({ plan: ADMIN_PLAN });
  env.mountImpl = async () => ({ rc: 60, points: [] });
  await env.start();
  env.am.stop();
  const n = env.mountCalls.length;
  await env.clock.advance(3600_000);
  env.am.onWake();
  await env.clock.advance(60_000);
  assert.equal(env.mountCalls.length, n);
});

// ---- 降档：成员收到空清单 ----

const EMPTY_MEMBER = { v: 1, changed: true, role: 'member', rev: 'cccccccccccccccc', items: [], credential: null, drain: true, reason: 'tier-not-allowed', retry: { minSec: 15, maxSec: 600 } };

test('降档：成员收到空清单 → 推出自己挂的盘、删自己写的钥匙串条目；用户自己挂的别的卷不碰；以后不再重复', async () => {
  const other = { host: 'other', share: 'Docs', sub: '', mountPoint: '/Volumes/Docs', byMe: true };
  const env = makeEnv({ volumes: [other] });
  await env.start();
  assert.equal(itemOf(env).state, 'ok');
  assert.ok(env.keychain.item);
  env.plan = EMPTY_MEMBER;
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.deepEqual(env.umountCalls, ['/Volumes/alice-7k3m']);
  assert.equal(env.keychain.item, null);
  assert.ok(env.volumes.some((v) => v.mountPoint === '/Volumes/Docs'));
  assert.deepEqual(env.am.status().items, []);
  assert.deepEqual(JSON.parse(env.files[STATE_FILE]).own, []);
  const removes = env.kcCalls.filter((c) => c[0] === 'removeAll').length;
  await env.clock.advance(3600_000);
  env.am.onVolumes();
  await env.clock.advance(0);
  assert.equal(env.kcCalls.filter((c) => c[0] === 'removeAll').length, removes);
  assert.equal(env.umountCalls.length, 1);
});

test('降档：本来就挂着的（不是我们挂的）卷不推出，钥匙串条目照删', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m')], kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  await env.start();
  assert.equal(env.mountCalls.length, 0);
  env.plan = EMPTY_MEMBER;
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.umountCalls.length, 0);
  assert.equal(env.keychain.item, null);
});

test('降档：推不出（卷在用）就留着，5 分钟后再试；钥匙串被锁也一样，等到删成功为止', async () => {
  const env = makeEnv();
  await env.start();
  env.umountOk = false;
  env.kcRemoveFails = true;
  env.plan = EMPTY_MEMBER;
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.umountCalls.length, 1);
  assert.ok(env.keychain.item, '钥匙串没删成');
  assert.deepEqual(JSON.parse(env.files[STATE_FILE]).own, ['/Volumes/alice-7k3m'], '没推出的继续记着');
  await env.clock.advance(4 * 60_000);
  assert.equal(env.umountCalls.length, 1);
  env.umountOk = true;
  env.kcRemoveFails = false;
  await env.clock.advance(2 * 60_000);
  assert.equal(env.umountCalls.length, 2);
  assert.ok(!env.volumes.some((v) => v.mountPoint === '/Volumes/alice-7k3m'));
  assert.equal(env.keychain.item, null);
  const n = env.umountCalls.length;
  await env.clock.advance(3600_000);
  assert.equal(env.umountCalls.length, n);
});

test('降档：重启后缓存里已经是空清单、还记着我们挂的盘，照样推出', async () => {
  const cached = JSON.stringify({ v: 1, plan: { rev: EMPTY_MEMBER.rev, role: 'member', items: [], credential: null, retry: EMPTY_MEMBER.retry, drain: true, reason: 'tier-not-allowed' }, own: ['/Volumes/alice-7k3m'], drain: true });
  const env = makeEnv({ files: { [STATE_FILE]: cached }, plan: EMPTY_MEMBER, volumes: [memberRow('/Volumes/alice-7k3m')] });
  await env.start();
  assert.deepEqual(env.umountCalls, ['/Volumes/alice-7k3m']);
  assert.equal(env.mountCalls.length, 0);
});

test('一直是普通档的成员 Mac：拿到空清单只做一次清理（删钥匙串条目），不挂、不要凭据、不重复', async () => {
  const env = makeEnv({ plan: EMPTY_MEMBER });
  await env.start();
  assert.equal(env.mountCalls.length, 0);
  assert.equal(env.credCalls.length, 0);
  assert.equal(env.kcCalls.filter((c) => c[0] === 'removeAll').length, 1);
  await env.clock.advance(3600_000);
  env.am.onWake();
  await env.clock.advance(60_000);
  assert.equal(env.kcCalls.filter((c) => c[0] === 'removeAll').length, 1);
  assert.equal(env.am.role(), 'member');
});

test('升档：空清单之后又拿到有项的清单，重新取凭据、挂载', async () => {
  const env = makeEnv();
  await env.start();
  env.plan = EMPTY_MEMBER;
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.credCalls.length, 1);
  env.plan = MEMBER_PLAN;
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.credCalls.length, 2);
  assert.equal(env.mountCalls.length, 2);
  assert.equal(itemOf(env).state, 'ok');
});

test('凭据接口回 403（档位变了）：马上重新取清单；清单已空就收尾，不弹通知；清单没变才按 6 小时封住', async () => {
  const env = makeEnv({
    credResponse: async () => ({ ok: false, status: 403, code: 'tier-not-allowed' }),
    planResponse: async (have, e) => ({ ok: true, body: e.planCalls.length === 1 ? MEMBER_PLAN : EMPTY_MEMBER }),
  });
  await env.start();
  assert.equal(env.credCalls.length, 1);
  assert.equal(env.mountCalls.length, 0);
  assert.deepEqual(env.am.status().items, []);
  assert.equal(env.notices.length, 0);
  assert.ok(env.kcCalls.some((c) => c[0] === 'removeAll'));

  const same = makeEnv({ credResponse: async () => ({ ok: false, status: 403, code: 'tier-not-allowed' }) });
  await same.start();
  assert.ok(same.planCalls.length >= 2, '先去核对清单是不是变了');
  assert.equal(itemOf(same).state, 'no-credential');
  await same.clock.advance(5 * 3600_000);
  assert.equal(same.credCalls.length, 1);
});

// ---- 不碰 /Volumes：没确认挂上就当没挂 ----

test('挂载返回成功但挂载表里没有这个卷：当作没挂上，不去访问挂载点下的任何东西', async () => {
  const env = makeEnv({ bridgeVisible: true });
  env.mountImpl = async () => ({ rc: 0, points: ['/Volumes/alice-7k3m'] });   // 没往挂载表里加
  await env.start();
  assert.equal(itemOf(env).state, 'mount-failed');
  assert.deepEqual(env.accessCalls, []);
  assert.deepEqual(env.mkdirCalls, []);
});

test('已挂上才做 .bridge 检查，检查的就是挂载表里的那个挂载点；全程不在 /Volumes 下建目录', async () => {
  const env = makeEnv({ bridgeVisible: true });
  await env.start();
  assert.deepEqual(env.accessCalls, ['/Volumes/alice-7k3m/.bridge']);
  assert.ok(env.mkdirCalls.every((p) => !p.startsWith('/Volumes')));
});

test('dir 方式的挂载点落在 /Volumes 下（哪怕用户主目录在外接盘上）一律不收：不建目录、不挂', async () => {
  const item = { ...ADMIN_ITEM, method: 'dir', mountPoint: '/Volumes/X/me/mnt/Projects' };
  const env = makeEnv({ home: '/Volumes/X/me', plan: { ...ADMIN_PLAN, items: [item] } });
  await env.start();
  assert.deepEqual(env.mkdirCalls, []);
  assert.equal(env.mountCalls.length, 0);
  assert.equal(env.am.status().items[0].state, 'mountpoint-not-allowed');
});

// ---- 挂不上时的系统通知 ----

// 只留主机名（IP 写法的主机不走 DNS，永远「解析得了」）：让 dnsDown 能把它判成不可达
const NAMED_PLAN = { ...MEMBER_PLAN, items: [{ ...MEMBER_ITEM, hosts: ['nas', 'nas.local'] }] };

test('NAS 不可达：连着失败 3 次才弹一条通知（说明哪个共享、原因、请检查 NAS 或联系管理员），同一原因不重复弹', async () => {
  const env = makeEnv({ plan: NAMED_PLAN, dnsDown: ['*'] });
  await env.start();
  await env.clock.advance(20_000);
  assert.equal(env.notices.length, 0, '才失败两次');
  await env.clock.advance(30_000);
  assert.equal(env.notices.length, 1);
  const n = env.notices[0];
  assert.match(n.title, /NAS/);
  assert.match(n.body, /Projects/);
  assert.match(n.body, /连不上 NAS/);
  assert.match(n.body, /检查 NAS/);
  assert.match(n.body, /联系管理员/);
  for (const secret of ['192.0.2.6', 'alice', 'bridge-users', PW]) assert.ok(!(n.title + n.body).includes(secret), secret);
  await env.clock.advance(3 * 3600_000);
  env.am.onWake();
  await env.clock.advance(3 * 3600_000);
  assert.equal(env.notices.length, 1);
});

test('恢复后不再弹；之后又出问题是新的一轮，再弹一次', async () => {
  const env = makeEnv({ plan: NAMED_PLAN, dnsDown: ['*'] });
  await env.start();
  await env.clock.advance(60_000);
  assert.equal(env.notices.length, 1);
  env.dnsDown.clear();
  await env.clock.advance(120_000);
  assert.equal(itemOf(env).state, 'ok');
  assert.equal(env.notices.length, 1, '恢复时不弹');
  env.volumes = [];
  env.reachable = false;
  env.dnsDown.add('*');
  env.am.onVolumes();
  await env.clock.advance(300_000);
  assert.equal(env.notices.length, 2);
});

test('认证被拒：马上弹一条（6 小时内不会再试，等不起），再试仍是同一原因不重复弹', async () => {
  const env = makeEnv();
  env.mountImpl = async () => ({ rc: 80, points: [] });
  await env.start();
  assert.equal(itemOf(env).state, 'auth-failed');
  assert.equal(env.notices.length, 1);
  assert.match(env.notices[0].body, /Projects/);
  assert.match(env.notices[0].body, /账号或密码/);
  await env.clock.advance(7 * 3600_000);
  assert.ok(env.mountCalls.length >= 2);
  assert.equal(env.notices.length, 1);
});

test('已挂着的、被用户推出的、带后缀的、钥匙串被锁：都不弹通知', async () => {
  const env = makeEnv({ volumes: [memberRow('/Volumes/alice-7k3m-1')] });
  await env.start();
  assert.equal(itemOf(env).state, 'suffixed');
  const locked = makeEnv({ kcLocked: true });
  await locked.start();
  await locked.clock.advance(600_000);
  assert.equal(itemOf(locked).state, 'keychain-locked');
  const ok = makeEnv();
  await ok.start();
  assert.equal(env.notices.length + locked.notices.length + ok.notices.length, 0);
});

test('通知函数抛错或没给，都不影响挂载流程', async () => {
  const boom = makeEnv({ plan: NAMED_PLAN, dnsDown: ['*'], notify: () => { throw new Error('boom ' + PW); } });
  await boom.start();
  await boom.clock.advance(60_000);
  assert.equal(itemOf(boom).state, 'host-unreachable');
  assert.ok(!boom.logs.join('\n').includes('SECRET'));
  const none = makeEnv({ plan: NAMED_PLAN, dnsDown: ['*'], notify: null });
  await none.start();
  await none.clock.advance(60_000);
  assert.equal(itemOf(none).state, 'host-unreachable');
});

// ---- 只有明确的降档 / 停用（drain: true）才清盘 ----

test('normalizePlan：drain 只认布尔 true（字符串 / 数字都不算）；reason 只收小写短横线短文字', () => {
  const home = '/Users/me';
  assert.equal(normalizePlan(EMPTY_MEMBER, home).drain, true);
  assert.equal(normalizePlan(EMPTY_MEMBER, home).reason, 'tier-not-allowed');
  for (const bad of ['true', 1, null, undefined, {}]) assert.equal(normalizePlan({ ...EMPTY_MEMBER, drain: bad }, home).drain, false, String(bad));
  assert.equal(normalizePlan({ ...EMPTY_MEMBER, reason: 'x y; rm -rf' }, home).reason, '');
  assert.equal(normalizePlan(MEMBER_PLAN, home).drain, false);
});

test('空清单没有 drain（老服务端 / 关了自动挂载 / 成员规则关闭 / 定位暂时失败 / 完全信任待确认）：已挂的卷不推、钥匙串不删、凭据不丢，恢复后不用重新要凭据', async () => {
  for (const reason of [undefined, 'disabled', 'unavailable', 'trust-pending']) {
    const env = makeEnv();
    await env.start();
    assert.equal(itemOf(env).state, 'ok');
    env.plan = { ...EMPTY_MEMBER, rev: 'dddddddddddddddd', drain: undefined, reason };
    await env.am.sync('task');
    await env.clock.advance(0);
    assert.deepEqual(env.am.status().items, [], String(reason));
    assert.equal(env.umountCalls.length, 0, String(reason));
    assert.ok(env.keychain.item, String(reason));
    assert.equal(env.kcCalls.filter((c) => c[0] === 'removeAll').length, 0, String(reason));
    assert.ok(env.volumes.some((v) => v.mountPoint === '/Volumes/alice-7k3m'), String(reason));
    await env.clock.advance(3600_000);
    env.am.onWake();
    await env.clock.advance(60_000);
    assert.equal(env.umountCalls.length, 0, String(reason));
    assert.equal(env.kcCalls.filter((c) => c[0] === 'removeAll').length, 0, String(reason));
    env.plan = MEMBER_PLAN;
    await env.am.sync('task');
    await env.clock.advance(0);
    assert.equal(itemOf(env).state, 'ok', String(reason));
    assert.equal(env.credCalls.length, 1, '钥匙串里的凭据还在，不用重新向服务端要');
  }
});

test('drain 为字符串 "true" 之类不算：不清盘', async () => {
  const env = makeEnv();
  await env.start();
  env.plan = { ...EMPTY_MEMBER, rev: 'eeeeeeeeeeeeeeee', drain: 'true' };
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.umountCalls.length, 0);
  assert.ok(env.keychain.item);
});

test('账号停用（drain + account-disabled）同样清盘：推出自己挂的卷、删钥匙串条目', async () => {
  const env = makeEnv();
  await env.start();
  env.plan = { ...EMPTY_MEMBER, rev: 'ffffffffffffffff', reason: 'account-disabled' };
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.deepEqual(env.umountCalls, ['/Volumes/alice-7k3m']);
  assert.equal(env.keychain.item, null);
});

test('重启后缓存里是没有 drain 的空清单：什么都不清，钥匙串还在', async () => {
  const quiet = { ...EMPTY_MEMBER, drain: false, reason: 'disabled' };
  const env = makeEnv({ files: { [STATE_FILE]: cacheOf(quiet, { own: ['/Volumes/alice-7k3m'] }) }, plan: quiet, volumes: [memberRow('/Volumes/alice-7k3m')], kc: { rev: CRED_REV, account: 'bridge-member', password: PW } });
  await env.start();
  assert.equal(env.umountCalls.length, 0);
  assert.ok(env.keychain.item);
});

// ---- 429 补拉 ----

test('推送触发的拉清单撞上服务端 429：按 retryAfterSec 到点自动补拉（不等下一次唤醒），补到降档清单就清理', async () => {
  let n = 0;
  const env = makeEnv({
    planResponse: async () => { n++; if (n === 1) return { ok: true, body: MEMBER_PLAN }; if (n === 2) return { ok: false, status: 429, retryAfterSec: 8 }; return { ok: true, body: EMPTY_MEMBER }; },
  });
  await env.start();
  assert.equal(itemOf(env).state, 'ok');
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(n, 2);
  assert.equal(itemOf(env).state, 'ok');
  await env.clock.advance(7000);
  assert.equal(n, 2);
  await env.clock.advance(2000);
  assert.equal(n, 3);
  assert.deepEqual(env.am.status().items, []);
  assert.deepEqual(env.umountCalls, ['/Volumes/alice-7k3m']);
  assert.equal(env.keychain.item, null);
});

test('补拉又撞 429：继续按新的等待时间补，不会就此不管', async () => {
  let n = 0;
  const env = makeEnv({
    planResponse: async () => { n++; if (n === 1) return { ok: true, body: MEMBER_PLAN }; if (n <= 3) return { ok: false, status: 429, retryAfterSec: 10 }; return { ok: true, body: EMPTY_MEMBER }; },
  });
  await env.start();
  await env.am.sync('task');
  await env.clock.advance(11_000);
  assert.equal(n, 3);
  await env.clock.advance(11_000);
  assert.equal(n, 4);
  assert.equal(env.keychain.item, null);
});

test('凭据 403 后复拉清单撞 429 / 网络错：按短退避补拉，不封 6 小时；补到降档清单后清理', async () => {
  for (const fail of [{ ok: false, status: 429, retryAfterSec: 10 }, { ok: false }]) {
    let n = 0;
    const env = makeEnv({
      credResponse: async () => ({ ok: false, status: 403, code: 'tier-not-allowed' }),
      planResponse: async () => { n++; if (n === 1) return { ok: true, body: MEMBER_PLAN }; if (n === 2) return fail; return { ok: true, body: EMPTY_MEMBER }; },
    });
    await env.start();
    assert.equal(env.mountCalls.length, 0);
    assert.equal(n, 2, JSON.stringify(fail));
    await env.clock.advance(61_000);
    assert.equal(n, 3, JSON.stringify(fail));
    assert.deepEqual(env.am.status().items, [], JSON.stringify(fail));
    assert.equal(env.keychain.item, null, JSON.stringify(fail));
    assert.equal(env.notices.length, 0);
  }
});

test('凭据 403 后复拉清单撞 429、补拉回来清单没变：才按 6 小时封住', async () => {
  let n = 0;
  const env = makeEnv({
    credResponse: async () => ({ ok: false, status: 403, code: 'tier-not-allowed' }),
    planResponse: async (have) => { n++; if (n === 2) return { ok: false, status: 429, retryAfterSec: 10 }; return n === 1 ? { ok: true, body: MEMBER_PLAN } : { ok: true, body: { v: 1, changed: false, rev: have } }; },
  });
  await env.start();
  await env.clock.advance(30_000);
  assert.ok(n >= 3);
  assert.equal(itemOf(env).state, 'no-credential');
  const credCalls = env.credCalls.length;
  await env.clock.advance(5 * 3600_000);
  assert.equal(env.credCalls.length, credCalls);
});

// ---- 挂载表读取失败 / 挂载点探测卡死 / 悬空链接 ----

test('读挂载表失败（mount 命令超时 / 出错）：不当成空表去探挂载点或挂载，状态 pending 并退避；恢复后再挂', async () => {
  const env = makeEnv({ existing: ['/Volumes/alice-7k3m'] });
  env.listFails = true;
  await env.start();
  assert.equal(env.mountCalls.length, 0);
  assert.equal(itemOf(env).state, 'pending');
  assert.ok(itemOf(env).nextRetryAt);
  assert.equal(env.notices.length, 0);
  env.listFails = false;
  env.existing.clear();
  await env.clock.advance(16_000);
  assert.equal(env.mountCalls.length, 1);
  assert.equal(itemOf(env).state, 'ok');
});

test('挂载点探测卡死（挂死的 SMB 卷）：lstat 超时就当「被占着」，不挂、队列不停住；dir 方式读目录卡死同理', async () => {
  const env = makeEnv();
  env.lstatHang = true;
  await env.start();
  await env.clock.advance(3000);
  assert.equal(itemOf(env).state, 'mountpoint-taken');
  assert.equal(env.mountCalls.length, 0);
  const item = { ...ADMIN_ITEM, method: 'dir', mountPoint: '/Users/me/mnt/Projects' };
  const dir = makeEnv({ plan: { ...ADMIN_PLAN, items: [item] } });
  dir.readdirHang = true;
  await dir.start();
  await dir.clock.advance(3000);
  assert.equal(dir.am.status().items[0].state, 'mountpoint-taken');
  assert.equal(dir.mountCalls.length, 0);
});

test('挂载点是悬空符号链接（stat 找不到、lstat 找得到）：当被占着，不去挂（挂了只会得到 -1）', async () => {
  const env = makeEnv({ dangling: ['/Volumes/alice-7k3m'] });
  await env.start();
  assert.equal(itemOf(env).state, 'mountpoint-taken');
  assert.equal(env.mountCalls.length, 0);
});

test('挂完发现同一个源已经有 -1 的挂载（并发造成）：状态如实报 duplicate 并带全部挂载点，但我们挂的这个记进 own（以后能清理）', async () => {
  const env = makeEnv();
  env.mountImpl = async (item, cred, e) => { e.volumes.push(memberRow('/Volumes/alice-7k3m-1', true)); return null; };
  await env.start();
  assert.equal(itemOf(env).state, 'duplicate');
  assert.deepEqual(itemOf(env).mountPoints, ['/Volumes/alice-7k3m-1', '/Volumes/alice-7k3m']);
  assert.ok(JSON.parse(env.files[STATE_FILE]).own.includes('/Volumes/alice-7k3m'));
  assert.equal(env.umountCalls.length, 0);
});

// ---- 日志抹密：短密码不做逐字替换 ----

test('密码很短（1–3 个字符）时不做逐字替换（会把日志抹成一片），含密码的整行日志不写；够长的密码仍照旧抹成 ***', async () => {
  const short = makeEnv({ credResponse: async () => ({ ok: true, cred: { user: 'bridge-member', password: 'a', domain: '' } }) });
  short.mountImpl = async () => { throw Object.assign(new Error('x'), { code: 'zzaZZ' }); };
  await short.start();
  const text = short.logs.join('\n');
  assert.ok(!text.includes('zzaZZ'), '含密码的行不写');
  assert.ok(!text.includes('***'), '不做逐字替换');
  assert.ok(short.logs.length > 0, '不含密码的行照常写');
  const long = makeEnv();
  long.mountImpl = async () => { throw Object.assign(new Error('x'), { code: PW }); };
  await long.start();
  assert.ok(long.logs.some((l) => l.includes('***')));
  assert.ok(!long.logs.join('\n').includes('SECRET'));
});

// ---- revoke 前置加载与换服竞态 ----

test('revoke：在 start / load 之前调用也要先读本地缓存，推出上次落盘的 own 卷，不动用户自己挂的卷', async () => {
  const other = { host: 'other', share: 'Docs', sub: '', mountPoint: '/Volumes/Docs', byMe: true };
  const env = makeEnv({
    files: { [STATE_FILE]: cacheOf(MEMBER_PLAN, { own: ['/Volumes/alice-7k3m'] }) },
    volumes: [memberRow('/Volumes/alice-7k3m'), other],
    kc: { rev: CRED_REV, account: 'bridge-member', password: PW },
  });
  // 注意：没有调 env.start()，直接 revoke()
  const r = await env.am.revoke();
  assert.equal(r.unmounted, 1);
  assert.deepEqual(env.umountCalls, ['/Volumes/alice-7k3m']);
  assert.ok(env.volumes.some((v) => v.mountPoint === '/Volumes/Docs'));
  assert.equal(env.keychain.item, null);
  assert.ok(!(STATE_FILE in env.files));
});

test('revoke 与新账号 sync 并发：先完成旧清理再跑新 sync，绝不删掉新账号写入的钥匙串和本地缓存', async () => {
  const NEW_CRED_REV = 'NewRev1234567890';
  const NEW_PLAN = {
    v: 1, changed: true, role: 'member', rev: '9999999999999999',
    items: [{ ...MEMBER_ITEM, id: 'm-88888888', path: 'bridge-users/bob', mountPoint: '/Volumes/bob' }],
    credential: { rev: NEW_CRED_REV, host: 'nas' }, retry: { minSec: 15, maxSec: 600 },
  };
  let releaseUmount;
  const umountGate = new Promise((r) => { releaseUmount = r; });
  let slowUmount = false;
  const { createAutomount: mk } = require('./mac-automount.cjs');
  const clock = makeClock();
  const files = { [STATE_FILE]: cacheOf(MEMBER_PLAN, { own: ['/Volumes/alice-7k3m'] }) };
  let volumes = [memberRow('/Volumes/alice-7k3m')];
  let kcItem = { rev: CRED_REV, account: 'old-member', password: 'old-password' };
  const events = [];
  const am = mk({
    fetchPlan: async () => { events.push('fetchPlan'); return { ok: true, body: NEW_PLAN }; },
    fetchCred: async () => { events.push('fetchCred'); return { ok: true, cred: { user: 'new-member', password: 'new-password', domain: '' } }; },
    keychain: {
      hasItem: async () => (kcItem ? { rev: kcItem.rev, account: kcItem.account } : null),
      read: async () => (kcItem ? kcItem.password : null),
      write: async (arg) => { events.push('kc:write:' + arg.user); kcItem = { rev: arg.rev, account: arg.user, password: arg.password }; return true; },
      removeAll: async () => { events.push('kc:removeAll'); kcItem = null; return 1; },
    },
    netfs: {
      ...realNetfs,
      mount: async (item) => { events.push('mount:' + item.mountPoint); volumes.push({ host: item.host, share: item.share, sub: item.path, mountPoint: item.mountPoint, byMe: true }); return { rc: 0, points: [item.mountPoint] }; },
      unmount: async (p) => { events.push('unmount:start:' + p); if (slowUmount) await umountGate; volumes = volumes.filter((v) => v.mountPoint !== p); events.push('unmount:end:' + p); return true; },
      mountSmbfsFallback: async () => ({ rc: null, err: 'unsupported' }),
    },
    mounts: { list: async () => volumes.map((v) => ({ ...v })) },
    fs: {
      readFile: async (p) => { if (p in files) return files[p]; throw enoent(); },
      writeFile: async (p, d) => { files[p] = String(d); },
      rename: async (a, b) => { events.push('persist'); files[b] = files[a]; delete files[a]; },
      unlink: async (p) => { events.push('unlink'); delete files[p]; },
      lstat: async () => { throw enoent(); }, readdir: async () => { throw enoent(); },
      mkdir: async () => {}, access: async () => { throw enoent(); },
    },
    dns: { lookup: async () => [{ address: '192.0.2.6', family: 4 }] },
    os: { homedir: () => '/Users/me', userInfo: () => ({ username: 'me' }) },
    reach: async () => true, stateFile: STATE_FILE, timers: clock, log: () => {}, platform: 'darwin',
  });
  am.start();
  // 先直接卡在 revoke 的 unmount 上，模拟换账号时旧清理进行中
  slowUmount = true;
  const revP = am.revoke();
  await flush();
  // revoke 还在卸载旧卷，此时换账号的 sync('start') 进来
  const syncP = am.sync('start');
  await flush();
  assert.ok(!events.includes('kc:write:new-member'), 'revoke 未完成前不能提前写入新账号钥匙串');
  releaseUmount();
  await revP;
  await syncP;
  await clock.advance(0);
  assert.equal(kcItem?.account, 'new-member', '新账号钥匙串条目必须完好保留');
  assert.equal(kcItem?.rev, NEW_CRED_REV);
  assert.ok(STATE_FILE in files, '新账号本地缓存必须完好保留');
  assert.equal(JSON.parse(files[STATE_FILE]).plan.rev, NEW_PLAN.rev);
  assert.ok(events.indexOf('unlink') < events.indexOf('persist'), '旧缓存删除必须早于新缓存写入');
  assert.ok(events.indexOf('kc:removeAll') < events.indexOf('kc:write:new-member'), '旧钥匙串删除必须早于新钥匙串写入');
  am.stop();
});

// ---- 管理员清除统一凭据（clearCredential: true） ----

test('clearCredential: true：成员删钥匙串条目但不推出已挂上的卷（无论清单有项还是 automount 关着）', async () => {
  // 1) 清单有项 + clearCredential: true
  const env = makeEnv();
  await env.start();
  assert.equal(itemOf(env).state, 'ok');
  assert.ok(env.keychain.item);
  env.plan = { ...MEMBER_PLAN, rev: '1234567890abcdef', credential: null, clearCredential: true };
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.equal(env.keychain.item, null, '钥匙串条目必须删除');
  assert.equal(env.umountCalls.length, 0, '已挂上的卷不推出');
  assert.ok(env.volumes.some((v) => v.mountPoint === '/Volumes/alice-7k3m'));
  assert.deepEqual(JSON.parse(env.files[STATE_FILE]).own, ['/Volumes/alice-7k3m'], 'own 保留，将来降档仍推得出');

  // 2) automount 关着（items: [], reason: 'disabled'）+ clearCredential: true
  const env2 = makeEnv();
  await env2.start();
  assert.ok(env2.keychain.item);
  env2.plan = { v: 1, changed: true, role: 'member', rev: 'fedcba0987654321', items: [], credential: null, clearCredential: true, reason: 'disabled', retry: { minSec: 15, maxSec: 600 } };
  await env2.am.sync('task');
  await env2.clock.advance(0);
  assert.equal(env2.keychain.item, null, '关自动挂载时管理员清凭据也必须删钥匙串');
  assert.equal(env2.umountCalls.length, 0, '仍不推出卷');
  assert.deepEqual(JSON.parse(env2.files[STATE_FILE]).own, ['/Volumes/alice-7k3m']);
});

test('clearCredential: true 遇到钥匙串被锁：5 分钟后重试直到删掉；字符串 "true" 不认', async () => {
  assert.equal(normalizePlan({ ...MEMBER_PLAN, credential: null, clearCredential: 'true' }, '/Users/me').clearCredential, false);
  assert.equal(normalizePlan({ ...MEMBER_PLAN, credential: null, clearCredential: true }, '/Users/me').clearCredential, true);
  const env = makeEnv();
  await env.start();
  env.kcRemoveFails = true;
  env.plan = { ...MEMBER_PLAN, rev: '1111222233334444', credential: null, clearCredential: true };
  await env.am.sync('task');
  await env.clock.advance(0);
  assert.ok(env.keychain.item, '第一次被锁没删掉');
  env.kcRemoveFails = false;
  await env.clock.advance(5 * 60_000 + 1000);
  assert.equal(env.keychain.item, null, '解锁后重试删掉');
  assert.equal(env.umountCalls.length, 0);
});

// ---- keychain 多主机候选、钥匙串优先排序、成员账号隔离、上报 host、预算与 finally 兜底 ----

test('keychain 多主机回退：大写 NAS1 返回 80 后继续试小写 nas1 挂上；支持 Bonjour 候选、IP 放最后、上报实际 host', async () => {
  const { expandKeychainHosts } = require('./mac-automount.cjs');
  assert.deepEqual(
    expandKeychainHosts(['NAS1', 'NAS1.local', '192.0.2.6'], ['NAS1._smb._tcp.local']),
    ['NAS1', 'nas1', 'NAS1.local', 'nas1.local', 'NAS1._smb._tcp.local', 'nas1._smb._tcp.local', '192.0.2.6'],
  );
  // 没见过 Bonjour 时不凭空拼 Bonjour 名
  assert.deepEqual(
    expandKeychainHosts(['NAS1', '192.0.2.6', 'NAS1.local'], []),
    ['NAS1', 'nas1', 'NAS1.local', 'nas1.local', '192.0.2.6'],
  );

  const plan = {
    ...ADMIN_PLAN,
    items: [{ ...ADMIN_ITEM, hosts: ['NAS1', 'NAS1.local', '192.0.2.6'] }],
  };
  const env = makeEnv({ plan });
  env.mountImpl = async (item, cred, e) => {
    if (item.host !== 'nas1') return { rc: 80, points: [] };
    e.volumes.push({ host: 'nas1', share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await env.start();
  assert.deepEqual(env.mountCalls.map((c) => c.item.host), ['NAS1', 'nas1']);
  assert.equal(env.am.status().items[0].state, 'ok');
  assert.equal(env.am.status().items[0].host, 'nas1');
  assert.equal(env.notices.length, 0);
});

test('keychain 优先尝试钥匙串里已存在的主机写法：命中 nas1 直接排最前，一次挂上', async () => {
  const plan = {
    ...ADMIN_PLAN,
    items: [{ ...ADMIN_ITEM, hosts: ['NAS1', 'NAS1.local', '192.0.2.6'] }],
  };
  const env = makeEnv({
    plan,
    smbKeychain: { nas1: { account: 'admin-user', isMember: false } },
  });
  env.mountImpl = async (item, cred, e) => {
    if (item.host !== 'nas1') return { rc: 80, points: [] };
    e.volumes.push({ host: 'nas1', share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await env.start();
  assert.deepEqual(env.mountCalls.map((c) => c.item.host), ['nas1'], '钥匙串已有条目的主机写法排最前，不必先试 NAS1 碰 80');
  assert.equal(env.am.status().items[0].state, 'ok');
  assert.equal(env.am.status().items[0].host, 'nas1');
});

test('管理员规则避让成员统一账号：用管理员条目挂上时不带 account 警告；仅命中成员条目时拒挂报 auth-needed + account 警告', async () => {
  // 1) IP 命中成员账号、nas1 命中管理员自己账号：跳过 IP、用 nas1 挂上，不带 account: 'member-credential'
  const plan = {
    ...ADMIN_PLAN,
    items: [{ ...ADMIN_ITEM, hosts: ['192.0.2.6', 'NAS1'] }],
  };
  const env1 = makeEnv({
    plan,
    memberKcItem: { account: 'bridge-member', host: 'nas1', rev: CRED_REV },
    smbKeychain: {
      '192.0.2.6': { account: 'bridge-member', isMember: false },
      nas1: { account: 'admin-user', isMember: false },
    },
  });
  env1.mountImpl = async (item, cred, e) => {
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await env1.start();
  assert.deepEqual(env1.mountCalls.map((c) => c.item.host), ['nas1']);
  assert.equal(env1.am.status().items[0].state, 'ok');
  assert.equal(env1.am.status().items[0].host, 'nas1');
  assert.equal(env1.am.status().items[0].account, undefined, '实际用管理员条目挂上时不带 member-credential 警告');

  // 2) 唯一命中的条目是成员统一账号：绝不调用 mount，直接报 auth-needed 并带 account: 'member-credential'
  const ipOnly = { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['192.0.2.6'] }] };
  const env2 = makeEnv({
    plan: ipOnly,
    smbKeychain: { '192.0.2.6': { account: 'bridge-member', isMember: true } },
  });
  await env2.start();
  assert.equal(env2.mountCalls.length, 0, '绝不能用成员统一账号挂管理员规则');
  assert.equal(env2.am.status().items[0].state, 'auth-needed');
  assert.equal(env2.am.status().items[0].account, 'member-credential');
  assert.equal(env2.notices.length, 1);
  assert.match(env2.notices[0].body, /成员统一账号/);
  assert.ok(!JSON.stringify({ status: env2.am.status(), logs: env2.logs, notices: env2.notices }).includes('bridge-member'), '不得泄露账号名');

  // 3) normalizePlan 不保留未使用的 credential.user 死字段
  const norm = normalizePlan({ ...MEMBER_PLAN, credential: { rev: CRED_REV, host: 'nas', user: 'u1' } }, '/Users/me');
  assert.deepEqual(norm.credential, { rev: CRED_REV, host: 'nas' });
});

test('keychain 出现认证失败后预算耗尽或后续候选报错：仍按 auth 封锁 6 小时，绝不落到 backoff 反复撞认证', async () => {
  const plan = { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['NAS1', 'NAS1.local', '192.0.2.6'] }] };
  const env = makeEnv({ plan, keychainTryBudgetMs: 100 });
  env.mountImpl = async () => {
    await new Promise((r) => env.clock.setTimeout(r, 120));
    return { rc: 80, points: [] };
  };
  env.am.start();
  await env.clock.advance(200);
  assert.equal(env.mountCalls.length, 1, '预算用完不再试后续候选');
  assert.equal(env.am.status().items[0].state, 'auth-needed', '已发生认证失败必须封 auth，不能落到 backoff');
  assert.equal(env.am.status().items[0].nextRetryAt, undefined);
  await env.clock.advance(3600_000);
  assert.equal(env.mountCalls.length, 1, '6 小时内不重试，避免反复撞认证');

  // 第 1 个候选 80，第 2 个候选 60（host-unreachable）：仍封 auth 6 小时，不落到 backoff
  const env2 = makeEnv({ plan });
  let n = 0;
  env2.mountImpl = async () => (++n === 1 ? { rc: 80, points: [] } : { rc: 60, points: [] });
  await env2.start();
  assert.equal(env2.am.status().items[0].state, 'auth-needed');
  assert.equal(env2.am.status().items[0].nextRetryAt, undefined);
  await env2.clock.advance(3600_000);
  assert.equal(env2.mountCalls.length, 2);
});

// ---- 第八轮：防群晖封 IP（只试命中/首项、按 NAS 上限 2 次、auth 封锁落盘）、共享轮次预算、跨项 host-down、Bonjour ----

test('防群晖封 IP（1a）：findSmbHost 有命中只试命中的非成员写法；全无命中只试原 hosts 第一个可解析项', async () => {
  const plan = { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['NAS1', 'NAS1.local', '192.0.2.6'] }] };
  // 1) 命中 nas1 且密码错（80）：只试 nas1 这 1 次，不再试没有条目的 NAS1 / NAS1.local / 192.0.2.6
  const envHit = makeEnv({ plan, smbKeychain: { nas1: { account: 'admin-user', isMember: false } } });
  envHit.mountImpl = async () => ({ rc: 80, points: [] });
  await envHit.start();
  assert.deepEqual(envHit.mountCalls.map((c) => c.item.host), ['nas1']);
  assert.equal(envHit.am.status().items[0].state, 'auth-needed');

  // 2) 全无命中：只试原 hosts 第一个可解析项 NAS1（1 次），不展开试其余变体
  const envMiss = makeEnv({ plan, smbKeychain: {} });
  envMiss.mountImpl = async () => ({ rc: 80, points: [] });
  await envMiss.start();
  assert.deepEqual(envMiss.mountCalls.map((c) => c.item.host), ['NAS1']);
  assert.equal(envMiss.am.status().items[0].state, 'auth-needed');
});

test('防群晖封 IP（1b+1c）：3 条规则同一 NAS 凭据全错时，一轮总认证失败 ≤ 2 且全部封锁落盘；重启后再跑一轮为 0；唤醒/网络变化不解封，计划变化解封', async () => {
  const item1 = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1', '192.0.2.6'], share: 'Share1', mountPoint: '/Volumes/Share1' };
  const item2 = { ...ADMIN_ITEM, id: 'm-22222222', hosts: ['nas1.local'], share: 'Share2', mountPoint: '/Volumes/Share2' };
  const item3 = { ...ADMIN_ITEM, id: 'm-33333333', hosts: ['192.0.2.6'], share: 'Share3', mountPoint: '/Volumes/Share3' };
  const plan = { ...ADMIN_PLAN, rev: '1234567890abcdef', items: [item1, item2, item3] };
  const sharedFiles = {};
  const env1 = makeEnv({
    plan,
    files: sharedFiles,
    smbKeychain: {
      nas1: { account: 'admin', isMember: false },
      'nas1.local': { account: 'admin', isMember: false },
      '192.0.2.6': { account: 'admin', isMember: false },
    },
  });
  env1.mountImpl = async () => ({ rc: 80, points: [] });
  await env1.start();
  assert.ok(env1.mountCalls.length <= 2, `同一 NAS 一轮总认证失败必须 ≤ 2，实际 ${env1.mountCalls.length}`);
  assert.ok(env1.mountCalls.length >= 1);
  for (const it of env1.am.status().items) assert.equal(it.state, 'auth-needed', `${it.id} 必须被封 auth-needed`);
  // 唤醒与网络变化不能解开 auth 封锁
  env1.am.onWake();
  await env1.clock.advance(9000);
  env1.am.onNetwork();
  await env1.clock.advance(6000);
  assert.ok(env1.mountCalls.length <= 2, '唤醒 / 网络变化不解 auth 封锁');
  // 拷贝落盘状态文件，新建实例模拟重启客户端
  const persisted = { ...env1.files };
  assert.ok(STATE_FILE in persisted, 'auth 封锁必须落盘到 mac-automount.json');
  env1.am.stop();

  const env2 = makeEnv({
    plan,
    files: persisted,
    smbKeychain: {
      nas1: { account: 'admin', isMember: false },
      'nas1.local': { account: 'admin', isMember: false },
      '192.0.2.6': { account: 'admin', isMember: false },
    },
  });
  env2.mountImpl = async () => ({ rc: 80, points: [] });
  await env2.start();
  assert.equal(env2.mountCalls.length, 0, '重启后读同一状态文件再跑一轮，总认证尝试必须为 0');
  for (const it of env2.am.status().items) assert.equal(it.state, 'auth-needed');

  // 仅 plan.rev 改变而各挂载项本身没变：不解封；且 5 分钟内仍受令牌桶约束
  env2.plan = { ...plan, rev: 'fedcba0987654321' };
  await env2.am.sync('task');
  await env2.clock.advance(0);
  assert.equal(env2.mountCalls.length, 0, '仅 plan.rev 变化而挂载项本身未变时不解封');
  // 5 分钟过后 + 某项自身定义改变（share 改了）：只解封变了的那一项（且仍受同 NAS ≤ 2 令牌桶约束）
  await env2.clock.advance(5 * 60_000 + 2000);
  const item1Changed = { ...item1, share: 'Share1New' };
  env2.plan = { ...plan, rev: '1122334455667788', items: [item1Changed, item2, item3] };
  await env2.am.sync('task');
  await env2.clock.advance(0);
  assert.deepEqual([...new Set(env2.mountCalls.map((c) => c.item.id))], ['m-11111111'], '只有自身定义改变的项才解封重试');
  assert.ok(env2.mountCalls.length <= 2, '解封后仍受 5 分钟 ≤ 2 令牌桶约束');
  env2.am.stop();
});

test('每轮共享预算、单次挂载不截断 45s、跨项 host-down 跳过同 NAS 不饿死另一台 NAS', async () => {
  const a1 = { ...ADMIN_ITEM, id: 'm-aaaaaaaa', hosts: ['nas-a'], share: 'S1', mountPoint: '/Volumes/S1' };
  const a2 = { ...ADMIN_ITEM, id: 'm-bbbbbbbb', hosts: ['192.0.2.10'], share: 'S2', mountPoint: '/Volumes/S2' };
  const b1 = { ...ADMIN_ITEM, id: 'm-cccccccc', hosts: ['nas-b'], share: 'S3', mountPoint: '/Volumes/S3' };
  const plan = { ...ADMIN_PLAN, items: [a1, a2, b1] };
  const env = makeEnv({
    plan,
    keychainTryBudgetMs: 30_000,
    dnsLookup: async (h) => (h === 'nas-a' ? [{ address: '192.0.2.10', family: 4 }] : [{ address: '192.0.2.20', family: 4 }]),
    smbKeychain: {
      'nas-a': { account: 'admin', isMember: false },
      '192.0.2.10': { account: 'admin', isMember: false },
      'nas-b': { account: 'admin', isMember: false },
    },
  });
  env.mountImpl = async (item, cred, e) => {
    if (item.host === 'nas-a' || item.host === '192.0.2.10') return { rc: 60, points: [] };
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await env.start();
  // a1 失败后同 NAS 的 a2 直接跳过不调 mount；不同 NAS 的 b1 照常挂上；且单次 mount 未传截短的 timeout
  assert.deepEqual(env.mountCalls.map((c) => c.item.id), ['m-aaaaaaaa', 'm-cccccccc']);
  assert.equal(env.mountCalls[0].opts.timeout, undefined, '单次挂载不截断，沿用 mac-netfs 默认 45s');
  assert.equal(itemOf(env, 'm-aaaaaaaa').state, 'host-unreachable');
  assert.equal(itemOf(env, 'm-bbbbbbbb').state, 'host-unreachable');
  assert.equal(itemOf(env, 'm-cccccccc').state, 'ok');

  // 共享预算耗尽：第 1 项用掉 120ms（预算 100ms），第 2 项（另一台 NAS）本轮跳过走退避，不等 N×30s
  const p2 = { ...ADMIN_PLAN, items: [a1, b1] };
  const envBudget = makeEnv({
    plan: p2,
    keychainTryBudgetMs: 100,
    dnsLookup: async (h) => (h === 'nas-a' ? [{ address: '192.0.2.10', family: 4 }] : [{ address: '192.0.2.20', family: 4 }]),
    smbKeychain: { 'nas-a': { account: 'admin', isMember: false }, 'nas-b': { account: 'admin', isMember: false } },
  });
  envBudget.mountImpl = async (item, cred, e) => {
    await new Promise((r) => envBudget.clock.setTimeout(r, 120));
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  envBudget.am.start();
  await envBudget.clock.advance(200);
  assert.deepEqual(envBudget.mountCalls.map((c) => c.item.id), ['m-aaaaaaaa'], '每轮共享预算耗尽后后续项推迟到下轮');
  assert.equal(itemOf(envBudget, 'm-aaaaaaaa').state, 'ok');
  assert.equal(itemOf(envBudget, 'm-cccccccc').state, 'pending');
  assert.ok(itemOf(envBudget, 'm-cccccccc').nextRetryAt);
});

test('Bonjour 候选（X._smb._tcp.local）无 A 记录时不被 getaddrinfo 过滤，仅在钥匙串有条目时直接交给 NetFS', async () => {
  const existingBonjour = { host: 'NAS1._smb._tcp.local', share: 'Other', sub: '', mountPoint: '/Volumes/Other', byMe: true };
  const plan = { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['NAS1'] }] };
  // 1) 钥匙串里有 NAS1._smb._tcp.local，且 DNS 对它报 ENOTFOUND（无 A 记录）：照样直接交给 NetFS 挂上
  const envOk = makeEnv({
    plan,
    volumes: [existingBonjour],
    dnsDown: ['NAS1._smb._tcp.local'],
    smbKeychain: { 'NAS1._smb._tcp.local': { account: 'admin', isMember: false } },
  });
  envOk.mountImpl = async (item, cred, e) => {
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await envOk.start();
  assert.deepEqual(envOk.mountCalls.map((c) => c.item.host), ['NAS1._smb._tcp.local']);
  assert.equal(envOk.am.status().items[0].state, 'ok');
  assert.equal(envOk.am.status().items[0].host, 'NAS1._smb._tcp.local');

  // 2) 钥匙串里没有 Bonjour 条目：不会拿 Bonjour 去试（只试原 hosts 第一项 NAS1）
  const envNone = makeEnv({
    plan,
    volumes: [existingBonjour],
    dnsDown: ['NAS1._smb._tcp.local'],
    smbKeychain: {},
  });
  envNone.mountImpl = async () => ({ rc: 80, points: [] });
  await envNone.start();
  assert.deepEqual(envNone.mountCalls.map((c) => c.item.host), ['NAS1']);
});

// ---- 第九轮：5 分钟按 NAS 令牌桶硬上限、选择性解封、钥匙串指纹、立即落盘、deferred、提示文案 ----

test('第九轮(a)：重启＋计划 rev 变化（含某项定义变化）：任意连续 5 分钟内同 NAS 认证失败 ≤ 2', async () => {
  const item1 = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1'], share: 'S1', mountPoint: '/Volumes/S1' };
  const item2 = { ...ADMIN_ITEM, id: 'm-22222222', hosts: ['192.0.2.6'], share: 'S2', mountPoint: '/Volumes/S2' };
  const planA = { ...ADMIN_PLAN, rev: 'aaaaaaaaaaaaaaaa', items: [item1, item2] };
  const planB = { ...ADMIN_PLAN, rev: 'bbbbbbbbbbbbbbbb', items: [item1, { ...item2, share: 'S2Renamed' }] };
  const authTimes = [];
  const smbKc = { nas1: { account: 'admin', isMember: false }, '192.0.2.6': { account: 'admin', isMember: false } };

  const env1 = makeEnv({ plan: planA, smbKeychain: smbKc });
  env1.mountImpl = async () => { authTimes.push(env1.clock.now()); return { rc: 80, points: [] }; };
  await env1.start();
  assert.equal(authTimes.length, 2, '第一轮同 NAS 最多 2 次认证失败');
  const disk = { ...env1.files };
  env1.am.stop();

  // 10 秒后重启客户端：先用缓存计划跑一轮，再 refreshPlan 拿到新 rev（item2 改了 share）
  const env2 = makeEnv({ files: disk, plan: planB, smbKeychain: smbKc });
  await env2.clock.advance(10_000);
  env2.mountImpl = async () => { authTimes.push(env2.clock.now()); return { rc: 80, points: [] }; };
  await env2.start();
  assert.equal(authTimes.length, 2, '重启＋计划 rev 变化（即便某项本身变了）在 5 分钟令牌桶内仍不得再发认证');
  assert.equal(env2.mountCalls.length, 0);
  assert.ok(itemOf(env2, 'm-22222222').blockedUntil, 'auth 封锁上报带 ISO blockedUntil');
  env2.am.stop();
});

test('第九轮(b)：两个命中写法一个 EAUTH 一个 path-missing 不走 backoff 梯子，穿插反复解封跑 10 分钟任意 5 分钟闭区间 ≤ 2；mountSmbfsFallback 扣同 NAS 桶', async () => {
  const plan = { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['NAS1', '192.0.2.6'] }] };
  const kcStore = {
    nas1: { account: 'admin', isMember: false, mdat: '20261126120000Z' },
    '192.0.2.6': { account: 'admin', isMember: false, mdat: '20261126120000Z' },
  };
  const authTimes = [];
  const env = makeEnv({ plan, smbKeychain: (h) => kcStore[h] || null });
  env.mountImpl = async (item) => {
    if (item.host === 'nas1') { authTimes.push(env.clock.now()); return { rc: 80, points: [] }; }
    return { rc: 2, points: [] };   // path-missing
  };
  await env.start();
  assert.equal(env.am.status().items[0].state, 'auth-needed', '出现过 EAUTH 后遇 path-missing 仍按 auth 封锁');
  assert.equal(env.am.status().items[0].nextRetryAt, undefined, '绝不落到 backoff 梯子');
  assert.ok(env.am.status().items[0].blockedUntil, '带 blockedUntil');
  assert.equal(authTimes.length, 1);
  // 1) 即使唤醒、网络变化、走完 4 分钟退避梯子周期，没有改密/解封时不重撞认证
  for (let m = 0; m < 4; m++) {
    if (m === 1) env.am.onWake();
    if (m === 2) env.am.onNetwork();
    await env.clock.advance(60_000);
  }
  assert.equal(authTimes.length, 1, '没走 backoff 梯子：4 分钟内保持仅 1 次 EAUTH');
  // 2) 接下来 10 分钟里每分钟主动解封（模拟频繁改钥匙串/点重试）：真正跨窗口重试 ≥ 3 次，且任意 5 分钟闭区间严格 ≤ 2
  for (let m = 1; m <= 10; m++) {
    kcStore.nas1 = { account: 'admin', isMember: false, mdat: `2026112612${String(m).padStart(2, '0')}00Z` };
    await env.am.sync('task', { retryAuth: true });
    await env.clock.advance(60_000);
  }
  assert.ok(authTimes.length >= 3, `应真正发生跨窗口多次重试，实际 ${authTimes.length}`);
  for (const t of authTimes) {
    const inWin = authTimes.filter((x) => x >= t && x <= t + 5 * 60_000).length;
    assert.ok(inWin <= 2, `闭区间 [${t}, ${t + 300000}] 内认证失败必须 ≤ 2，实际 ${inWin}`);
  }
  env.am.stop();

  // mountSmbfsFallback 返回认证失败（rc=77）真正消耗同 NAS 令牌桶配额（与同 NAS 另一项合计 ≤ 2）
  const dirItem = { ...ADMIN_ITEM, id: 'm-dddddddd', method: 'dir', path: '', mountPoint: '/Users/me/mnt/Projects', hosts: ['NAS1'] };
  const volItem = { ...ADMIN_ITEM, id: 'm-eeeeeeee', method: 'volumes', path: '', mountPoint: '/Volumes/Share2', share: 'Share2', hosts: ['192.0.2.6'] };
  const thirdItem = { ...ADMIN_ITEM, id: 'm-ffffffff', method: 'volumes', path: '', mountPoint: '/Volumes/Share3', share: 'Share3', hosts: ['NAS1'] };
  const fbAttempts = [];
  const envFb = makeEnv({
    plan: { ...ADMIN_PLAN, items: [dirItem, volItem, thirdItem] },
    smbKeychain: { nas1: { account: 'admin', isMember: false }, '192.0.2.6': { account: 'admin', isMember: false } },
  });
  envFb.mountImpl = async (item) => {
    if (item.id === 'm-dddddddd') return { rc: null, err: 'osascript', points: [] };
    fbAttempts.push({ id: item.id, host: item.host, via: 'netfs' });
    return { rc: 80, points: [] };
  };
  envFb.fallbackImpl = async (item) => {
    fbAttempts.push({ id: item.id, host: item.host, via: 'fallback' });
    return { rc: 77 };
  };
  await envFb.start();
  assert.equal(itemOf(envFb, 'm-dddddddd').state, 'auth-needed');
  assert.ok(itemOf(envFb, 'm-dddddddd').blockedUntil);
  assert.equal(fbAttempts.length, 2, 'fallback 认证失败占 1 格 + 第 2 项占 1 格，第 3 项被同 NAS 桶拦下');
  assert.equal(fbAttempts[0].via, 'fallback');
  assert.equal(itemOf(envFb, 'm-ffffffff').state, 'auth-needed');
  envFb.am.stop();
});

test('第九轮(c)：钥匙串指纹（mdat）变化解封但仍受 5 分钟桶约束；仅剩成员条目不封 6 小时且等指纹变化；sync(task, {retryAuth}) 解封受桶约束', async () => {
  const plan = { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['NAS1', '192.0.2.6'] }] };
  const kcStore = {
    nas1: { account: 'admin', isMember: false, mdat: '20261126120000Z' },
    '192.0.2.6': { account: 'admin', isMember: false, mdat: '20261126120000Z' },
  };
  let failAuth = true;
  const env = makeEnv({ plan, smbKeychain: (h) => kcStore[h] || null });
  env.mountImpl = async (item, cred, e) => {
    if (failAuth) return { rc: 80, points: [] };
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await env.start();
  assert.equal(env.mountCalls.length, 2, '两次认证失败填满 5 分钟桶');
  assert.equal(env.am.status().items[0].state, 'auth-needed');
  assert.ok(env.am.status().items[0].blockedUntil, 'auth 封锁带 blockedUntil');
  assert.equal(env.notices.length, 1);
  assert.match(env.notices[0].body, /为避免 NAS 封锁这台 Mac，暂停自动重试到 (?:明天 |\d+月\d+日 )?\d\d:\d\d；在「钥匙串访问」里更新密码后会自动重试/);

  // 1 分钟后用户在钥匙串更新密码（mdat 改变）：触发解封，但 5 分钟桶仍满 → 先不发挂载
  await env.clock.advance(60_000);
  failAuth = false;
  kcStore.nas1 = { account: 'admin', isMember: false, mdat: '20261126120100Z' };
  await env.am.sync('manual');
  await env.clock.advance(0);
  assert.equal(env.mountCalls.length, 2, '指纹变化解封 6 小时块，但 5 分钟桶未空时不得发起挂载');
  // 等到 5 分钟窗口滑出（再推进 4 分钟 + 5 秒）：自动重挂成功
  await env.clock.advance(4 * 60_000 + 5000);
  assert.equal(env.mountCalls.length, 3);
  assert.equal(env.am.status().items[0].state, 'ok');
  env.am.stop();

  // 仅剩成员条目拒挂：未发起认证，不封 6 小时（无 blockedUntil），新增管理员条目后指纹变化立刻挂上
  const memKc = { '192.0.2.6': { account: 'bridge-member', isMember: true, mdat: '20261126120000Z' } };
  const envMem = makeEnv({ plan: { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['192.0.2.6', 'NAS1'] }] }, smbKeychain: (h) => memKc[h] || null });
  await envMem.start();
  assert.equal(envMem.mountCalls.length, 0);
  assert.equal(envMem.am.status().items[0].state, 'auth-needed');
  assert.equal(envMem.am.status().items[0].account, 'member-credential');
  assert.equal(envMem.am.status().items[0].blockedUntil, undefined, '仅剩成员条目未发起认证，不封 6 小时');
  memKc.nas1 = { account: 'admin', isMember: false, mdat: '20261126120500Z' };
  await envMem.clock.advance(65_000);
  assert.equal(envMem.mountCalls.length, 1);
  assert.equal(envMem.am.status().items[0].state, 'ok');
  envMem.am.stop();

  // sync('task', { retryAuth: true }) 解封 6 小时块，但同样受 5 分钟桶约束
  const envRetry = makeEnv({ plan: { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, hosts: ['NAS1'] }] }, smbKeychain: { nas1: { account: 'admin', isMember: false } } });
  let rFail = true;
  envRetry.mountImpl = async (item, cred, e) => {
    if (rFail) return { rc: 80, points: [] };
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await envRetry.start();
  assert.equal(envRetry.mountCalls.length, 1);
  rFail = false;
  await envRetry.am.sync('task', { retryAuth: true });
  await envRetry.clock.advance(0);
  assert.equal(envRetry.mountCalls.length, 2, '桶未满时 retryAuth:true 解封立即重试');
  assert.equal(envRetry.am.status().items[0].state, 'ok');
  envRetry.am.stop();
});

test('第九轮(d)：认证失败后立刻落盘（不跑轮末），进程“被杀”重启后封锁仍在且不重弹通知；rename 失败不误设 lastPersisted', async () => {
  const item1 = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1'], share: 'S1', mountPoint: '/Volumes/S1' };
  const item2 = { ...ADMIN_ITEM, id: 'm-22222222', hosts: ['nas-b'], share: 'S2', mountPoint: '/Volumes/S2' };
  const plan = { ...ADMIN_PLAN, items: [item1, item2] };
  let killedDisk = null;
  const env1 = makeEnv({
    plan,
    dnsLookup: async (h) => (h === 'nas-b' ? [{ address: '192.0.2.20', family: 4 }] : [{ address: '192.0.2.6', family: 4 }]),
    smbKeychain: { nas1: { account: 'admin', isMember: false }, 'nas-b': { account: 'admin', isMember: false } },
  });
  env1.mountImpl = async (item) => {
    if (item.id === 'm-11111111') return { rc: 80, points: [] };
    // item2 开始挂载时轮末 persist 还没执行：此时抓盘并直接“杀掉”进程（永远挂起 + stop）
    killedDisk = { ...env1.files };
    env1.am.stop();
    return new Promise(() => {});
  };
  await env1.start();
  assert.ok(killedDisk && STATE_FILE in killedDisk, 'item1 认证失败后必须立刻落盘，不能等轮末');
  const saved = JSON.parse(killedDisk[STATE_FILE]);
  assert.ok(saved.blocks?.['m-11111111'], 'blocks 必须已立刻落盘');
  assert.ok(Array.isArray(saved.authBuckets) && saved.authBuckets.length >= 1, 'authBuckets 必须已立刻落盘');

  // 重启读同一状态文件：item1 封锁仍在（0 次挂载）且不重弹通知
  const env2 = makeEnv({
    files: killedDisk,
    plan,
    dnsLookup: async (h) => (h === 'nas-b' ? [{ address: '192.0.2.20', family: 4 }] : [{ address: '192.0.2.6', family: 4 }]),
    smbKeychain: { nas1: { account: 'admin', isMember: false }, 'nas-b': { account: 'admin', isMember: false } },
  });
  env2.mountImpl = async (item, cred, e) => {
    if (item.id === 'm-11111111') return { rc: 80, points: [] };
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  await env2.start();
  assert.ok(!env2.mountCalls.some((c) => c.item.id === 'm-11111111'), '重启后 item1 封锁仍在，不再发起认证');
  assert.equal(env2.notices.length, 0, 'notified 已落盘，重启不重弹同一通知');
  env2.am.stop();

  // rename 失败时不误设 lastPersisted，后续内容完全相同时仍能补写成功
  let failRename = true;
  const envRen = makeEnv({ plan: ADMIN_PLAN });
  envRen.renameImpl = async (a, b, e) => {
    if (failRename) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    e.files[b] = e.files[a]; delete e.files[a];
  };
  await envRen.start();
  assert.ok(!(STATE_FILE in envRen.files), '首轮 rename 全部失败时状态文件未写入');
  failRename = false;
  await envRen.am.sync('volumes');
  await envRen.clock.advance(0);
  assert.ok(STATE_FILE in envRen.files, 'rename 失败不能误设 lastPersisted，同内容下一轮必须补写成功');
  envRen.am.stop();
});

test('第九轮(5+6)：查钥匙串途中预算耗尽不退化为试第一个 host；被推迟项走 deferred 不累加 failures、不弹通知、下轮优先执行', async () => {
  const a1 = { ...ADMIN_ITEM, id: 'm-aaaaaaaa', hosts: ['nas-a'], share: 'S1', mountPoint: '/Volumes/S1' };
  const b1 = { ...ADMIN_ITEM, id: 'm-bbbbbbbb', hosts: ['NAS2', 'NAS2.local'], share: 'S2', mountPoint: '/Volumes/S2' };
  const plan = { ...ADMIN_PLAN, items: [a1, b1] };

  // 1) 查钥匙串途中预算耗尽（nas-a 挂完已用 80ms，b1 查第一个 host NAS2 耗时 30ms 跨过 100ms 预算，还没查到 nas2）：不得退化去试 NAS2，直接 deferred
  const env1 = makeEnv({
    plan,
    keychainTryBudgetMs: 100,
    dnsLookup: async (h) => (h.toLowerCase().startsWith('nas-a') ? [{ address: '192.0.2.10', family: 4 }] : [{ address: '192.0.2.20', family: 4 }]),
    smbKeychain: async (h) => {
      if (h === 'NAS2') { await new Promise((r) => env1.clock.setTimeout(r, 30)); return null; }
      if (h === 'nas-a') return { account: 'admin', isMember: false };
      if (h === 'nas2') return { account: 'admin', isMember: false };
      return null;
    },
  });
  env1.mountImpl = async (item, cred, e) => {
    if (item.id === 'm-aaaaaaaa') await new Promise((r) => env1.clock.setTimeout(r, 80));
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  env1.am.start();
  await env1.clock.advance(150);
  assert.deepEqual(env1.mountCalls.map((c) => c.item.host), ['nas-a'], '查钥匙串途中预算耗尽不得退化去试第一个 host NAS2');
  assert.equal(itemOf(env1, 'm-bbbbbbbb').state, 'pending');
  assert.equal(env1.notices.length, 0);
  // 下轮自动优先执行 b1 并用命中的 nas2 挂上
  await env1.clock.advance(6000);
  assert.equal(itemOf(env1, 'm-bbbbbbbb').state, 'ok');
  assert.equal(itemOf(env1, 'm-bbbbbbbb').host, 'nas2');
  env1.am.stop();

  // 2) 连续 3 轮被预算推迟：不累加 failures、不弹通知、下轮排到队首优先执行
  const env2 = makeEnv({
    plan,
    keychainTryBudgetMs: 100,
    dnsLookup: async (h) => (h.toLowerCase().startsWith('nas-a') ? [{ address: '192.0.2.10', family: 4 }] : [{ address: '192.0.2.20', family: 4 }]),
    smbKeychain: { 'nas-a': { account: 'admin', isMember: false }, nas2: { account: 'admin', isMember: false } },
  });
  let slowA = true;
  env2.mountImpl = async (item, cred, e) => {
    if (item.id === 'm-aaaaaaaa' && slowA) {
      await new Promise((r) => env2.clock.setTimeout(r, 120));
      return { rc: 5, points: [] };   // mount-failed，保留在后续轮里
    }
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  env2.am.start();
  await env2.clock.advance(200);
  assert.deepEqual(env2.mountCalls.map((c) => c.item.id), ['m-aaaaaaaa']);
  assert.equal(itemOf(env2, 'm-bbbbbbbb').state, 'pending');
  assert.equal(env2.notices.length, 0);
  // 下一轮（5 秒后，远早于 a1 的 15 秒退避）：b1 排在最前优先执行并直接挂上
  await env2.clock.advance(6000);
  assert.equal(env2.mountCalls[1].item.id, 'm-bbbbbbbb', '被预算推迟的项下轮必须优先执行');
  assert.equal(itemOf(env2, 'm-bbbbbbbb').state, 'ok');
  assert.equal(env2.notices.length, 0);
  env2.am.stop();
});

// ---- 第十轮：fail-closed 预留令牌、gen 结算顺序、写盘/损坏/未来时间保守策略、revoke 保桶、簇合并、10 分钟综合场景、小项 ----

test('第十轮(#1+#2)：挂载前预留 pending 令牌并立即落盘；被杀重启按已失败计；成功/非认证失败释放；myGen 变化先记桶再 return', async () => {
  const item1 = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1'], share: 'S1', mountPoint: '/Volumes/S1' };
  const item2 = { ...ADMIN_ITEM, id: 'm-22222222', hosts: ['NAS1'], share: 'S2', mountPoint: '/Volumes/S2' };
  const plan = { ...ADMIN_PLAN, items: [item1, item2] };
  const smbKc = { nas1: { account: 'admin', isMember: false } };

  // 1) 发起挂载时磁盘上已先写入 pending 令牌；挂载中途进程被杀（永不返回）→ 重启后该预留按已失败计
  let snapDuringMount = null;
  const clk = makeClock();
  const envKill = makeEnv({ clock: clk, plan, smbKeychain: smbKc });
  envKill.mountImpl = async () => {
    snapDuringMount = { ...envKill.files };
    envKill.am.stop();
    return new Promise(() => {});
  };
  await envKill.start();
  assert.ok(snapDuringMount && STATE_FILE in snapDuringMount, '发起 netfs.mount 之前必须先把 pending 令牌落盘');
  const savedMid = JSON.parse(snapDuringMount[STATE_FILE]);
  assert.equal(savedMid.authBuckets?.[0]?.times?.length, 1, '挂载尚未返回时盘上已有 1 格预留令牌');

  // 重启读盘：item1 再次失败占第 2 格后立刻满桶，item2 不得发起认证
  const envAfterKill = makeEnv({ clock: clk, files: snapDuringMount, plan, smbKeychain: smbKc });
  envAfterKill.mountImpl = async () => ({ rc: 80, points: [] });
  await envAfterKill.start();
  assert.equal(envAfterKill.mountCalls.length, 1, '重启后上轮未返回的 pending 已占 1 格，本轮最多再试 1 次即满桶');
  assert.equal(itemOf(envAfterKill, 'm-22222222').state, 'auth-needed');
  assert.ok(itemOf(envAfterKill, 'm-22222222').retryAfter, '桶满时上报 retryAfter 供服务端按钮旁提示');
  envAfterKill.am.stop();

  // 2) 成功或确认非认证失败（host-unreachable / path-missing）后释放预留令牌，不误扣名额
  const envRel = makeEnv({ plan: { ...ADMIN_PLAN, items: [item1] }, smbKeychain: smbKc });
  let releaseSnap = null;
  envRel.mountImpl = async (item, cred, e) => {
    releaseSnap = JSON.parse(e.files[STATE_FILE]);
    return { rc: 2, points: [] };   // path-missing（非认证失败）
  };
  await envRel.start();
  assert.equal(releaseSnap.authBuckets?.[0]?.times?.length, 1, '发起前预留了 1 格');
  const afterRel = JSON.parse(envRel.files[STATE_FILE]);
  assert.equal(afterRel.authBuckets, undefined, '确认非认证失败后释放预留，盘上桶清空');
  envRel.am.stop();

  // 3) 挂载返回前外部 stop() 使 myGen !== gen：仍先结算桶（EAUTH 转正保留，非认证失败释放），再 return
  const clkGen = makeClock();
  let resolveMount;
  const envGen = makeEnv({ clock: clkGen, plan: { ...ADMIN_PLAN, items: [item1] }, smbKeychain: smbKc });
  envGen.mountImpl = () => new Promise((r) => { resolveMount = r; });
  await envGen.start();
  assert.equal(envGen.mountCalls.length, 1);
  // 挂载进行中停止并推进 20 秒，再让挂载返回 EAUTH
  envGen.am.stop();
  await clkGen.advance(20_000);
  resolveMount({ rc: 80, points: [] });
  await flush();
  const afterGen = JSON.parse(envGen.files[STATE_FILE]);
  assert.equal(afterGen.authBuckets?.[0]?.times?.length, 1, 'myGen !== gen 时 EAUTH 仍先记桶并落盘');
  assert.equal(afterGen.authBuckets[0].times[0], clkGen.now(), '记桶时间戳已更新到返回时刻');
});

test('第十轮(#3)：落盘失败暂停新认证直到写盘成功；版本不符与单桶坏 5 分钟保守锁并重写干净状态；未来时间戳钳到 now 不丢弃', async () => {
  const item1 = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1'], share: 'S1', mountPoint: '/Volumes/S1' };
  const plan = { ...ADMIN_PLAN, items: [item1] };

  // 1) 落盘失败：绝不发起认证，恢复写盘成功后自动挂载
  let failWrite = true;
  const envFail = makeEnv({
    plan,
    smbKeychain: { nas1: { account: 'admin', isMember: false } },
    writeFileImpl: async (p, d, e) => {
      if (failWrite) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      e.files[p] = String(d);
    },
  });
  await envFail.start();
  assert.equal(envFail.mountCalls.length, 0, '写盘失败时必须暂停发起新认证');
  failWrite = false;
  await envFail.clock.advance(6000);
  assert.equal(envFail.mountCalls.length, 1, '一次写盘成功后恢复发起挂载');
  assert.equal(itemOf(envFail, 'm-11111111').state, 'ok');
  envFail.am.stop();

  // 2) 版本不符 & 单桶坏：视为桶已满 5 分钟内不发起认证，并写回干净状态
  for (const badState of [
    JSON.stringify({ v: 999, plan: null }),
    JSON.stringify({ v: 1, plan: null, authBuckets: [{ keys: ['nas1'], times: ['bad-ts'] }] }),
    JSON.stringify({ v: 1, plan: null, authBuckets: 'not-an-array' }),
  ]) {
    const envBad = makeEnv({ files: { [STATE_FILE]: badState }, plan });
    await envBad.start();
    assert.equal(envBad.mountCalls.length, 0, '坏状态/版本不符 5 分钟内不得发起认证');
    const clean = JSON.parse(envBad.files[STATE_FILE]);
    assert.equal(clean.v, 1);
    assert.ok(Number.isFinite(clean.authLockUntil) && clean.authLockUntil >= envBad.clock.now() + 4 * 60_000);
    await envBad.clock.advance(5 * 60_000 + 2000);
    assert.equal(envBad.mountCalls.length, 1, '5 分钟保守锁到期后自动恢复挂载');
    envBad.am.stop();
  }

  // 3) 时钟回拨导致盘上时间戳晚于 now 超 60s：钳到 now 绝不丢弃（仍满桶 5 分钟内不发认证）
  const futureClk = makeClock(1_000_000);
  const futureDisk = JSON.stringify({
    v: 1, plan: null, own: [],
    authBuckets: [{ keys: ['nas1', '192.0.2.6'], times: [1_000_000 + 300_000, 1_000_000 + 360_000] }],
  });
  const envClamp = makeEnv({ clock: futureClk, files: { [STATE_FILE]: futureDisk }, plan, smbKeychain: { nas1: { account: 'admin', isMember: false } } });
  await envClamp.start();
  assert.equal(envClamp.mountCalls.length, 0, '晚于 now 超 60s 的时间戳必须钳到 now 保留，不能丢弃');
  const clamped = JSON.parse(envClamp.files[STATE_FILE]);
  assert.deepEqual(clamped.authBuckets[0].times, [1_000_000, 1_000_000], '已钳制到 now');
  envClamp.am.stop();
});

test('第十轮(#4)：revoke 清计划与挂载点但不清令牌桶，换账号 / 重启后 5 分钟内仍限流', async () => {
  const clk = makeClock();
  const plan = { ...ADMIN_PLAN, items: [{ ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1', '192.0.2.6'] }] };
  const smbKc = { nas1: { account: 'admin', isMember: false }, '192.0.2.6': { account: 'admin', isMember: false } };
  const env1 = makeEnv({ clock: clk, plan, smbKeychain: smbKc });
  env1.mountImpl = async () => ({ rc: 80, points: [] });
  await env1.start();
  assert.equal(env1.mountCalls.length, 2, '两次失败填满桶');
  await env1.am.revoke();
  assert.ok(STATE_FILE in env1.files, '有活跃令牌桶时 revoke 保留令牌桶落盘');
  const afterRevoke = JSON.parse(env1.files[STATE_FILE]);
  assert.equal(afterRevoke.plan, null, 'revoke 清空旧计划');
  assert.deepEqual(afterRevoke.own, [], 'revoke 清空旧挂载点');
  assert.equal(afterRevoke.blocks, undefined, 'revoke 清空旧封锁');
  assert.equal(afterRevoke.authBuckets?.[0]?.times?.length, 2, 'revoke 保留 5 分钟令牌桶');
  const disk = { ...env1.files };
  env1.am.stop();

  // 换新账号/新实例（甚至变成成员计划连同一 NAS）：5 分钟内仍受令牌桶约束，发起认证为 0
  await clk.advance(30_000);
  const env2 = makeEnv({ clock: clk, files: disk, plan: MEMBER_PLAN });
  env2.mountImpl = async () => ({ rc: 80, points: [] });
  await env2.start();
  assert.equal(env2.mountCalls.length, 0, 'revoke 后重新登记在 5 分钟内仍不得突破令牌桶');
  env2.am.stop();
});

test('第十轮(#5)：DNS 超时 / 返回空时，同计划项全部 hosts（含 Bonjour、IP）始终同簇，且簇合并落盘', async () => {
  const clk = makeClock();
  const bonjourVol = { host: 'NAS1._smb._tcp.local', share: 'Other', sub: '', mountPoint: '/Volumes/Other', byMe: true };
  // 模拟磁盘上原本有两个分裂的桶：['nas1'] 有 1 次失败，['192.0.2.6'] 有 1 次失败
  const splitDisk = JSON.stringify({
    v: 1, plan: null, own: [],
    authBuckets: [
      { keys: ['nas1._smb._tcp.local'], times: [clk.now() - 10_000] },
      { keys: ['192.0.2.6'], times: [clk.now() - 5_000] },
    ],
  });
  const item = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1', '192.0.2.6'], share: 'Projects', mountPoint: '/Volumes/Projects' };
  const env = makeEnv({
    clock: clk,
    files: { [STATE_FILE]: splitDisk },
    volumes: [bonjourVol],
    plan: { ...ADMIN_PLAN, items: [item] },
    // DNS 对 NAS1 超时挂起（超过 2s 返回空），不依赖 DNS 解析也能把 Bonjour + NAS1 + 192.0.2.6 合并为同一簇！
    dnsLookup: async (h) => (h === '192.0.2.6' ? [{ address: '192.0.2.6', family: 4 }] : new Promise(() => {})),
    smbKeychain: { 'NAS1._smb._tcp.local': { account: 'admin', isMember: false }, '192.0.2.6': { account: 'admin', isMember: false } },
  });
  env.mountImpl = async () => ({ rc: 80, points: [] });
  env.am.start();
  await clk.advance(3000);
  assert.equal(env.mountCalls.length, 0, 'DNS 超时时同项的 Bonjour 与 IP 必须合为同一簇（1+1=2 已满桶，不发认证）');
  const merged = JSON.parse(env.files[STATE_FILE]);
  assert.equal(merged.authBuckets.length, 1, '合并后的单一簇已落盘');
  assert.ok(merged.authBuckets[0].keys.includes('192.0.2.6') && merged.authBuckets[0].keys.includes('nas1'));
  env.am.stop();
});

test('第十轮(#6)：10 分钟综合场景（3 规则混用主机名/IP/Bonjour，穿插重启/rev变化/EAUTH+path-missing/指纹变化/挂载中被杀/DNS超时/revoke 重登），任意 5 分钟闭区间发起认证 ≤ 2', async () => {
  const clk = makeClock(Date.UTC(2026, 10, 27, 10, 0, 0));
  const bonjourVol = { host: 'NAS1._smb._tcp.local', share: 'Other', sub: '', mountPoint: '/Volumes/Other', byMe: true };
  const makeItems = (suffix = '') => [
    { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1', '192.0.2.6'], share: 'S1' + suffix, mountPoint: '/Volumes/S1' },
    { ...ADMIN_ITEM, id: 'm-22222222', hosts: ['192.0.2.6'], share: 'S2' + suffix, mountPoint: '/Volumes/S2' },
    { ...ADMIN_ITEM, id: 'm-33333333', hosts: ['NAS1.local'], share: 'S3' + suffix, mountPoint: '/Volumes/S3' },
  ];
  const kcStore = {
    nas1: { account: 'admin', isMember: false, mdat: '20261127100000Z' },
    'NAS1._smb._tcp.local': { account: 'admin', isMember: false, mdat: '20261127100000Z' },
    '192.0.2.6': { account: 'admin', isMember: false, mdat: '20261127100000Z' },
  };
  let disk = {};
  let dnsTimeoutMode = false;
  let pathMissingIpMode = false;
  let killNextMount = false;
  const attempts = [];   // 记录每一次真正发起认证挂载的时刻

  const spawnClient = (rev, suffix = '') => {
    const env = makeEnv({
      clock: clk,
      files: disk,
      volumes: [bonjourVol],
      plan: { ...ADMIN_PLAN, rev, items: makeItems(suffix) },
      smbKeychain: (h) => kcStore[h] || null,
      dnsLookup: async (h) => {
        if (dnsTimeoutMode && !/^192\./.test(h)) return new Promise(() => {});
        if (/^nas1/i.test(h) || h === '192.0.2.6') return [{ address: '192.0.2.6', family: 4 }];
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      },
    });
    env.mountImpl = async (item) => {
      attempts.push({ t: clk.now(), id: item.id, host: item.host });
      if (killNextMount) {
        killNextMount = false;
        disk = { ...env.files };
        env.am.stop();
        return new Promise(() => {});
      }
      if (pathMissingIpMode && (item.host !== 'nas1' || item.id !== 'm-11111111')) { attempts[attempts.length - 1].pathMissing = true; return { rc: 2, points: [] }; }
      return { rc: 80, points: [] };
    };
    return env;
  };

  // t=0:00 启动，主机名 + Bonjour + IP 全错 → 发起认证 2 次填满桶
  let cur = spawnClient('1111111111111111');
  await cur.start();
  disk = { ...cur.files };

  // t=1:00 重启 + plan.rev 变化（含某项 share 变化）
  await clk.advance(60_000);
  disk = { ...cur.files };
  cur.am.stop();
  cur = spawnClient('2222222222222222', 'A');
  await cur.start();

  // t=2:00 钥匙串指纹变化 + 强制 retryAuth + DNS 超时（推进虚拟时钟驱动 2s DNS 超时完成）
  await clk.advance(60_000);
  dnsTimeoutMode = true;
  kcStore.nas1 = { ...kcStore.nas1, mdat: '20261127100200Z' };
  cur.am.sync('task', { retryAuth: true });
  await clk.advance(5_000);

  // t=3:00 revoke 后重新登记（换新实例加载磁盘继续跑）
  await clk.advance(55_000);
  await cur.am.revoke();
  disk = { ...cur.files };
  cur.am.stop();
  cur = spawnClient('3333333333333333', 'B');
  cur.am.start();
  await clk.advance(5_000);

  // t=5:10 跨过首个 5 分钟窗口：nas1 返回 EAUTH（占第 1 格）、其余写法返回 path-missing（仍转 auth 封锁）；
  // 接着 t=5:20 解封发起第 2 次挂载时挂起被杀（pending 落盘占满第 2 格），再重启验证桶满拦截
  await clk.advance(125_000);
  dnsTimeoutMode = false;
  pathMissingIpMode = true;
  kcStore['192.0.2.6'] = { ...kcStore['192.0.2.6'], mdat: '20261127100510Z' };
  cur.am.sync('task', { retryAuth: true });
  await clk.advance(10_000);
  assert.equal(itemOf(cur, 'm-11111111').state, 'auth-needed', 'EAUTH 后遇 path-missing 必须封 auth');
  pathMissingIpMode = false;
  killNextMount = true;
  kcStore.nas1 = { ...kcStore.nas1, mdat: '20261127100520Z' };
  cur.am.sync('task', { retryAuth: true });   // 模拟挂载中途被杀（mount 永不返回），不能 await sync
  await clk.advance(10_000);
  assert.equal(killNextMount, false, '必须真正触发了一次挂载中途被杀');
  // 进程被杀后重启（使用被杀瞬间的 disk），继续穿插 rev 变化 + 指纹变化 + 唤醒/网络变化直到 10 分钟结束
  cur = spawnClient('4444444444444444', 'C');
  await cur.start();
  for (let i = 0; i < 5; i++) {
    await clk.advance(55_000);
    if (i === 1) dnsTimeoutMode = true;
    if (i === 2) { dnsTimeoutMode = false; cur.am.onWake(); }
    if (i === 3) cur.am.onNetwork();
    kcStore.nas1 = { ...kcStore.nas1, mdat: `20261127100${6 + i}00Z` };
    cur.am.sync('task', { retryAuth: true });
    await clk.advance(5_000);
  }
  cur.am.stop();

  assert.ok(attempts.length >= 4, `10 分钟内应真正发生跨窗口多次认证尝试，实际 ${attempts.length}`);
  // 注意：t=5:10 的 path-missing 也会调用 mountImpl（但不是认证失败，预留已释放）；对所有认证失败/未返回时刻断言每个 5 分钟闭区间 ≤ 2，
  // 同时对「所有非 path-missing 发起认证的时刻」逐一检查闭区间 ≤ 2
  const authAttempts = attempts.filter((a) => !a.pathMissing);
  for (const a of authAttempts) {
    const win = authAttempts.filter((x) => x.t >= a.t && x.t <= a.t + 5 * 60_000);
    assert.ok(win.length <= 2, `闭区间 [${a.t}, ${a.t + 300_000}] 内发起认证次数必须 ≤ 2，实际 ${win.length}：${JSON.stringify(win)}`);
  }
});

test('第十轮(#8)：通知跨天带「明天 HH:MM」；deferred 保留显式解封标记；kcFp 为空项下轮补采指纹后可自动解封', async () => {
  // 1) 跨天通知：本地时间 22:00 触发 6 小时封锁 → 明天 04:00
  const nightMs = new Date(2026, 10, 27, 22, 0, 0).getTime();
  const envNight = makeEnv({ startMs: nightMs, plan: ADMIN_PLAN, smbKeychain: { nas: { account: 'admin', isMember: false } } });
  envNight.mountImpl = async () => ({ rc: 80, points: [] });
  await envNight.start();
  assert.equal(envNight.notices.length, 1);
  assert.match(envNight.notices[0].body, /暂停自动重试到 明天 04:00/, '跨天暂停时间带「明天 HH:MM」');
  envNight.am.stop();

  // 同天通知：本地时间 10:00 触发 6 小时封锁 → 16:00（不带明天）
  const dayMs = new Date(2026, 10, 27, 10, 0, 0).getTime();
  const envDay = makeEnv({ startMs: dayMs, plan: ADMIN_PLAN, smbKeychain: { nas: { account: 'admin', isMember: false } } });
  envDay.mountImpl = async () => ({ rc: 80, points: [] });
  await envDay.start();
  assert.match(envDay.notices[0].body, /暂停自动重试到 16:00；/, '同天不带日期前缀');
  envDay.am.stop();

  // 2) deferred 项保留显式解封标记：先被预算推迟，下轮撞上同 NAS 5 分钟桶时应只暂停到桶空（~5 分钟），而不是封 6 小时
  const slowItem = { ...ADMIN_ITEM, id: 'm-aaaaaaaa', hosts: ['nas-other'], share: 'SO', mountPoint: '/Volumes/SO' };
  const targetItem = { ...ADMIN_ITEM, id: 'm-bbbbbbbb', hosts: ['NAS1'], share: 'S1', mountPoint: '/Volumes/S1' };
  const clkDef = makeClock(dayMs);
  const preFullDisk = JSON.stringify({
    v: 1,
    plan: { ...ADMIN_PLAN, items: [slowItem, targetItem] },
    own: [],
    blocks: {
      'm-bbbbbbbb': { kind: 'auth', until: dayMs + 6 * 3600_000, planRev: ADMIN_PLAN.rev, credRev: '', itemSig: '', state: 'auth-needed', kcFp: '0123456789abcdef01234567' },
    },
    authBuckets: [{ keys: ['nas1', '192.0.2.6'], times: [dayMs - 60_000, dayMs - 30_000] }],
  });
  // 注意：第一轮 slowItem 耗时 120ms 超 100ms 预算，且在进 targetItem 时先让 targetItem 因 retryAuth 解封后因预算耗尽走 deferred，
  // 到下轮（5 秒后）targetItem 排在队首且撞上 5 分钟满桶，因显式解封标记保留，只等到桶空（≤ 5 分钟）而非 6 小时！
  const envDef = makeEnv({
    clock: clkDef,
    files: { [STATE_FILE]: preFullDisk },
    plan: { ...ADMIN_PLAN, items: [slowItem, targetItem] },
    keychainTryBudgetMs: 100,
    dnsLookup: async (h) => (h.startsWith('nas-other') ? [{ address: '192.0.2.99', family: 4 }] : [{ address: '192.0.2.6', family: 4 }]),
    smbKeychain: { 'nas-other': { account: 'admin', isMember: false }, nas1: { account: 'admin', isMember: false } },
  });
  let slowFail = true;
  envDef.mountImpl = async (item, cred, e) => {
    if (item.id === 'm-aaaaaaaa' && slowFail) {
      slowFail = false;
      await new Promise((r) => clkDef.setTimeout(r, 120));
      return { rc: 5, points: [] };
    }
    e.volumes.push({ host: item.host, share: item.share, sub: '', mountPoint: item.mountPoint, byMe: true });
    return { rc: 0, points: [item.mountPoint] };
  };
  envDef.am.start();
  envDef.am.sync('task', { retryAuth: true });   // 不在 advance 前 await，让虚拟时钟推进 120ms 慢挂载
  await clkDef.advance(200);
  // 下轮（5 秒后）targetItem 优先执行，撞上 5 分钟桶，因保留显式解封标记，blockedUntil 应在 5 分钟内而非 6 小时后
  await clkDef.advance(6000);
  const blockedIso = itemOf(envDef, 'm-bbbbbbbb').blockedUntil;
  assert.ok(blockedIso, '撞上 5 分钟桶带 blockedUntil');
  assert.ok(Date.parse(blockedIso) - clkDef.now() <= 5 * 60_000 + 5000, `deferred 必须保留显式解封标记，只暂停到桶空而非 6 小时，实际剩余 ${Date.parse(blockedIso) - clkDef.now()}ms`);
  envDef.am.stop();

  // 3) kcFp 为空的 auth 封锁项：下轮自动补采指纹，之后修改钥匙串 mdat 能自动解封挂上
  const clkFp = makeClock(dayMs);
  const kcFpStore = { nas: { account: 'admin', isMember: false, mdat: '20261127100000Z' } };
  const noFpDisk = JSON.stringify({
    v: 1,
    plan: ADMIN_PLAN,
    own: [],
    blocks: {
      [ADMIN_ITEM.id]: { kind: 'auth', until: dayMs + 6 * 3600_000, planRev: ADMIN_PLAN.rev, credRev: '', state: 'auth-needed' },
    },
  });
  const envFp = makeEnv({ clock: clkFp, files: { [STATE_FILE]: noFpDisk }, plan: ADMIN_PLAN, smbKeychain: (h) => kcFpStore[h] || null });
  await envFp.start();
  assert.equal(envFp.mountCalls.length, 0, '补采指纹那轮不盲目解封');
  const savedAfterProbe = JSON.parse(envFp.files[STATE_FILE]);
  assert.ok(savedAfterProbe.blocks?.[ADMIN_ITEM.id]?.kcFp, 'kcFp 为空的封锁项已补采并落盘指纹');
  // 随后用户更新钥匙串密码（mdat 改变）：60 秒巡检检测到变化并自动挂上
  kcFpStore.nas = { account: 'admin', isMember: false, mdat: '20261127100100Z' };
  await clkFp.advance(65_000);
  assert.equal(envFp.mountCalls.length, 1, '补采指纹后改密能自动解封重试');
  assert.equal(itemOf(envFp, ADMIN_ITEM.id).state, 'ok');
  envFp.am.stop();
});

// ---- 第十一轮（真机现场）：钥匙串命中免 getaddrinfo、avoidAccounts 识别手存成员条目、挂后核验卸载、已存在成员卷告警 ----

test('第十一轮(1+2+3)：复现真机现场——nas1 查不到 DNS 但钥匙串命中 admin-user，192.0.2.6 命中手存 member-user；改用 nas1 挂上，绝不用 member-user', async () => {
  const item = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1', 'NAS1.local', '192.0.2.6'], share: 'Projects', mountPoint: '/Volumes/Projects' };
  const plan = { ...ADMIN_PLAN, items: [item], avoidAccounts: ['member-user', 'CORP\\member-user', 'member-user@CORP'] };
  const env = makeEnv({
    plan,
    dnsDown: ['nas1', 'NAS1', 'NAS1.local'],   // Mac 上 getaddrinfo 查不到短名（只能 NetBIOS/Bonjour 解析），但 NetFS 能挂上
    smbKeychain: {
      nas1: { account: 'admin-user', isMember: false },
      '192.0.2.6': { account: 'member-user', isMember: false },   // 用户手存，没有 Bridge 的 label，isMember=false
    },
  });
  env.mountImpl = async (it, cred, e) => {
    const user = it.host === 'nas1' ? 'admin-user' : 'member-user';
    e.volumes.push({ host: it.host, share: it.share, sub: '', mountPoint: it.mountPoint, byMe: true, user });
    return { rc: 0, points: [it.mountPoint] };
  };
  await env.start();
  assert.deepEqual(env.mountCalls.map((c) => c.item.host), ['nas1'], '钥匙串命中的 nas1 不能被 getaddrinfo 过滤，应直接交给 NetFS');
  assert.equal(itemOf(env, 'm-11111111').state, 'ok');
  assert.equal(itemOf(env, 'm-11111111').host, 'nas1');
  assert.equal(itemOf(env, 'm-11111111').account, undefined);
  assert.equal(env.umountCalls.length, 0);
  const leaked = JSON.stringify({ status: env.am.status(), logs: env.logs, notices: env.notices });
  assert.ok(!leaked.includes('member-user') && !leaked.includes('admin-user'), '状态/日志/通知不得出现任何账号名');
  env.am.stop();

  // 仅剩 IP -> 手存 member-user（含域写法大小写变体 CORP\Member-User / member-user@corp）：绝不挂载，不封 6 小时，弹约定文案
  for (const acct of ['member-user', 'CORP\\Member-User', 'Member-User@corp', 'CORP;member-user']) {
    const ipOnly = { ...ADMIN_PLAN, items: [{ ...item, hosts: ['192.0.2.6'] }], avoidAccounts: ['member-user', 'CORP\\member-user', 'member-user@CORP'] };
    const envOnly = makeEnv({
      plan: ipOnly,
      smbKeychain: { '192.0.2.6': { account: acct, isMember: false, mdat: '20261127100000Z' } },
    });
    await envOnly.start();
    assert.equal(envOnly.mountCalls.length, 0, `${acct} 命中 avoidAccounts，绝不调用 mount`);
    const st = itemOf(envOnly, 'm-11111111');
    assert.equal(st.state, 'auth-needed');
    assert.equal(st.account, 'member-credential');
    assert.equal(st.blockedUntil, undefined, '仅成员条目不封 6 小时，等钥匙串指纹变化');
    assert.equal(envOnly.notices.length, 1);
    assert.match(envOnly.notices[0].body, /这台 Mac 的钥匙串里，这台 NAS 只存了成员统一账号，请在访达里用管理员账号连一次并存入钥匙串/);
    const out = JSON.stringify({ status: envOnly.am.status(), logs: envOnly.logs, notices: envOnly.notices });
    assert.ok(!out.toLowerCase().includes('member-user'), '不得泄露账号名');
    envOnly.am.stop();
  }

  // avoidAccounts 变化导致 planRev 变化时，不解封已有 auth 封锁的无关项（不破坏第十轮约束）
  const envLock = makeEnv({
    plan: { ...ADMIN_PLAN, rev: '1111111111111111', items: [{ ...item, hosts: ['NAS1'] }], avoidAccounts: [] },
    smbKeychain: { nas1: { account: 'admin-user', isMember: false } },
  });
  envLock.mountImpl = async () => ({ rc: 80, points: [] });
  await envLock.start();
  assert.equal(envLock.mountCalls.length, 1);
  envLock.plan = { ...ADMIN_PLAN, rev: '2222222222222222', items: [{ ...item, hosts: ['NAS1'] }], avoidAccounts: ['member-user'] };
  await envLock.am.sync('task');
  await envLock.clock.advance(0);
  assert.equal(envLock.mountCalls.length, 1, '仅 avoidAccounts / planRev 变化不得解封已有 auth 封锁');
  envLock.am.stop();
});

test('第十一轮(4)：系统自选条目挂出成员账号卷时立即卸载并报 auth-needed；用户自己手挂的成员账号卷不卸只报 present 警告', async () => {
  const item = { ...ADMIN_ITEM, id: 'm-11111111', hosts: ['NAS1', '192.0.2.6'], share: 'Projects', mountPoint: '/Volumes/Projects' };
  const plan = { ...ADMIN_PLAN, items: [item], avoidAccounts: ['member-user', 'CORP\\member-user', 'member-user@CORP'] };

  // 1) 系统自选了成员条目（钥匙串查找无命中，但 NetFS 复用 SMB 会话挂上了 WORKGROUP;member-user）：立即卸载本轮刚挂的卷，不动原有其它卷
  const existingOther = { host: 'other', share: 'Docs', sub: '', mountPoint: '/Volumes/Docs', byMe: true, user: 'member-user' };
  const envPost = makeEnv({
    plan,
    volumes: [existingOther],
    smbKeychain: {},
  });
  envPost.mountImpl = async (it, cred, e) => {
    e.volumes.push({ host: it.host, share: it.share, sub: '', mountPoint: it.mountPoint, byMe: true, user: 'WORKGROUP;member-user' });
    return { rc: 0, points: [it.mountPoint] };
  };
  await envPost.start();
  assert.equal(envPost.mountCalls.length, 1);
  assert.deepEqual(envPost.umountCalls, ['/Volumes/Projects'], '挂后核验命中成员账号必须立即卸载刚挂上的卷，不碰原有卷');
  assert.ok(envPost.volumes.some((v) => v.mountPoint === '/Volumes/Docs'), '用户原有挂载完好不动');
  assert.ok(!envPost.volumes.some((v) => v.mountPoint === '/Volumes/Projects'));
  const stPost = itemOf(envPost, 'm-11111111');
  assert.equal(stPost.state, 'auth-needed');
  assert.equal(stPost.account, 'member-credential');
  assert.equal(stPost.blockedUntil, undefined);
  assert.equal(envPost.notices.length, 1);
  assert.match(envPost.notices[0].body, /这台 Mac 的钥匙串里，这台 NAS 只存了成员统一账号，请在访达里用管理员账号连一次并存入钥匙串/);
  assert.ok(!JSON.stringify({ status: envPost.am.status(), logs: envPost.logs, notices: envPost.notices }).toLowerCase().includes('member-user'));
  envPost.am.stop();

  // 2) 用户自己已经手挂了成员账号的管理员卷：绝不卸载，报 state:'ok' + how:'present' + account:'member-credential'
  const userMounted = { host: '192.0.2.6', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', byMe: true, user: 'member-user' };
  const envPre = makeEnv({
    plan,
    volumes: [userMounted],
    smbKeychain: { '192.0.2.6': { account: 'member-user', isMember: false } },
  });
  await envPre.start();
  assert.equal(envPre.mountCalls.length, 0);
  assert.equal(envPre.umountCalls.length, 0, '用户自己已挂上的成员账号卷绝不卸载');
  const stPre = itemOf(envPre, 'm-11111111');
  assert.equal(stPre.state, 'ok');
  assert.equal(stPre.how, 'present');
  assert.equal(stPre.account, 'member-credential');
  assert.ok(!JSON.stringify({ status: envPre.am.status(), logs: envPre.logs, notices: envPre.notices }).toLowerCase().includes('member-user'));
  envPre.am.stop();
});
