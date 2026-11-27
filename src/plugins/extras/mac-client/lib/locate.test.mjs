import test from 'node:test';
import assert from 'node:assert/strict';
import { locate, createLimiter, serverIdentity } from './locate.mjs';

const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
const lower = (s) => String(s).toLowerCase();

// 假文件系统：links = 路径 → { target, realpath? }；dirs = 存在的普通目录；realFail = realpath 一律失败（目标连不上）
function fakeFs({ links = {}, dirs = [], realFail = false, uncOk = true } = {}) {
  const L = new Map(Object.entries(links).map(([k, v]) => [lower(k), v]));
  const D = new Set(dirs.map(lower));
  const linkOf = (p) => {
    const low = lower(p);
    for (const [k, v] of L) if (low === k || low.startsWith(k + '\\')) return { key: k, v };
    return null;
  };
  return {
    calls: [],
    async realpath(p) {
      this.calls.push(['realpath', p]);
      const hit = linkOf(p);
      if (hit) {
        if (realFail || !hit.v.reachable) throw enoent();
        return hit.v.target + p.slice(hit.key.length);
      }
      if (D.has(lower(p)) || [...D].some((d) => lower(p).startsWith(d + '\\'))) return p;
      throw enoent();
    },
    async lstat(p) {
      this.calls.push(['lstat', p]);
      const low = lower(p.replace(/\\$/, ''));
      if (L.has(low)) return { isSymbolicLink: () => true };
      if (D.has(low) || /^[a-z]:$/.test(low) && [...D].some((d) => d.startsWith(low))) return { isSymbolicLink: () => false };
      throw enoent();
    },
    async readlink(p) { return L.get(lower(p)).target; },
    async stat(p) {
      this.calls.push(['stat', p]);
      const low = lower(p);
      if (String(p).startsWith('\\\\')) {
        if (typeof uncOk === 'function') { if (!uncOk(p)) throw enoent(); return {}; }
        if (!uncOk) throw enoent();
        for (const v of L.values()) {
          const t = lower(v.target);
          if (v.reachable === false && (low === t || low.startsWith(t + '\\') || t.startsWith(low + '\\'))) throw enoent();
        }
      }
      return {};
    },
  };
}

const base = (over = {}) => ({
  netUse: async () => [],
  regShares: async () => [],
  os: { hostname: () => 'SRV', networkInterfaces: () => ({ eth0: [{ address: '192.0.2.5', internal: false }, { address: '127.0.0.1', internal: true }] }) },
  lookup: async () => [{ address: '192.0.2.6' }],
  ...over,
});

test('UNC 原样返回：kind=unc、via=unc，并带上主机解析出的地址', async () => {
  const r = await locate('\\\\nas\\Share\\a\\b', base({ fs: fakeFs() }));
  assert.equal(r.kind, 'unc');
  assert.equal(r.via, 'unc');
  assert.deepEqual(r.unc, { host: 'nas', share: 'Share', segs: ['a', 'b'] });
  assert.equal(r.uncText, '\\\\nas\\Share\\a\\b');
  assert.equal(r.reachable, true);
  assert.deepEqual(r.hostAddrs, ['192.0.2.6']);
});

test('UNC 打不开：reachable=false、code=server-unreachable', async () => {
  const r = await locate('//nas/share', base({ fs: fakeFs({ uncOk: false }) }));
  assert.equal(r.kind, 'unc');
  assert.equal(r.reachable, false);
  assert.equal(r.code, 'server-unreachable');
});

test('主机写 IP 时不再解析', async () => {
  let looked = 0;
  const r = await locate('\\\\192.0.2.9\\s', base({ fs: fakeFs(), lookup: async () => { looked++; return []; } }));
  assert.deepEqual(r.hostAddrs, ['192.0.2.9']);
  assert.equal(looked, 0);
});

test('符号链接加子目录：realpath 给出 UNC，via=symlink，后半截原样保留', async () => {
  const fs = fakeFs({ links: { 'E:\\nas-projects': { target: '\\\\nas\\bridge\\projects', reachable: true } } });
  const r = await locate('e:\\nas-projects\\p1\\src', base({ fs }));
  assert.equal(r.kind, 'unc');
  assert.equal(r.via, 'symlink');
  assert.equal(r.uncText, '\\\\nas\\bridge\\projects\\p1\\src');
  assert.deepEqual(r.chain, ['E:\\nas-projects\\p1\\src', '\\\\nas\\bridge\\projects\\p1\\src']);
  assert.equal(r.reachable, true);
});

test('realpath 失败（目标连不上）：逐段 readlink，reachable=false 但仍说得出指向哪', async () => {
  const fs = fakeFs({ links: { 'E:\\mac-projects': { target: '\\\\mac\\bridge-ws', reachable: false } }, dirs: ['E:'] });
  const r = await locate('E:\\mac-projects\\demo', base({ fs, regShares: async () => [] }));
  assert.equal(r.kind, 'unc');
  assert.equal(r.via, 'symlink');
  assert.equal(r.uncText, '\\\\mac\\bridge-ws\\demo');
  assert.equal(r.reachable, false);
  assert.equal(r.code, 'server-unreachable');
});

test('链接指向另一个盘符路径：继续往下查', async () => {
  const links = { 'd:\\hop': 'E:\\jump', 'e:\\jump': '\\\\nas\\s\\x' };
  const fs = {
    realpath: async () => { throw enoent(); },
    lstat: async (p) => {
      const k = lower(p).replace(/\\$/, '');
      if (links[k] || /^[de]:$/.test(k)) return { isSymbolicLink: () => !!links[k] };
      throw enoent();
    },
    readlink: async (p) => links[lower(p)],
    stat: async () => ({}),
  };
  const r = await locate('D:\\hop\\a', base({ fs }));
  assert.equal(r.kind, 'unc');
  assert.equal(r.uncText, '\\\\nas\\s\\x\\a');
  assert.equal(r.chain[0], 'D:\\hop\\a');
});

test('映射盘：realpath 还是盘符，但 net use 里有，结果是 UNC，via=mapped', async () => {
  const fs = fakeFs({ dirs: ['Z:\\work'] });
  const r = await locate('Z:\\work\\p', base({ fs, netUse: async () => [{ drive: 'Z:', unc: '\\\\nas\\data' }] }));
  assert.equal(r.kind, 'unc');
  assert.equal(r.via, 'mapped');
  assert.equal(r.uncText, '\\\\nas\\data\\work\\p');
});

test('映射盘 realpath 直接给 UNC：via 仍记 mapped', async () => {
  const fs = fakeFs({ links: { 'Z:': { target: '\\\\nas\\data', reachable: true } } });
  const r = await locate('Z:\\work', base({ fs, netUse: async () => [{ drive: 'Z:', unc: '\\\\nas\\data' }] }));
  assert.equal(r.via, 'mapped');
  assert.equal(r.uncText, '\\\\nas\\data\\work');
});

test('映射盘当前连不上（盘根都打不开）：用 net use 里的 UNC，reachable=false', async () => {
  const r = await locate('Z:\\work', base({ fs: fakeFs(), netUse: async () => [{ drive: 'Z:', unc: '\\\\nas\\data' }] }));
  assert.equal(r.uncText, '\\\\nas\\data\\work');
  assert.equal(r.reachable, false);
});

test('盘符看不到（服务端进程会话里没有这个映射盘）：mapped-other-session', async () => {
  const r = await locate('Y:\\work', base({ fs: fakeFs() }));
  assert.equal(r.kind, 'invalid');
  assert.equal(r.code, 'mapped-other-session');
});

test('本机共享：按最长前缀匹配，kind=server-share，主机取服务端名字', async () => {
  const fs = fakeFs({ dirs: ['D:\\work\\proj\\sub'] });
  const shares = [{ name: 'work', path: 'D:\\work' }, { name: 'proj', path: 'D:\\WORK\\proj' }, { name: 'other', path: 'D:\\work2' }];
  const r = await locate('D:\\work\\proj\\sub', base({ fs, regShares: async () => shares }));
  assert.equal(r.kind, 'server-share');
  assert.deepEqual(r.unc, { host: 'SRV', share: 'proj', segs: ['sub'] });
  assert.equal(r.uncText, '\\\\SRV\\proj\\sub');
  assert.deepEqual(r.hostAddrs, ['192.0.2.5']);
});

test('本地没共享的回 not-network；相对路径、posix 路径回 invalid；不存在回 not-found', async () => {
  const fs = fakeFs({ dirs: ['D:\\work'] });
  assert.equal((await locate('D:\\work', base({ fs }))).code, 'not-network');
  assert.equal((await locate('D:\\work', base({ fs }))).kind, 'local');
  assert.equal((await locate('work\\a', base({ fs }))).code, 'invalid');
  assert.equal((await locate('/Volumes/x', base({ fs }))).code, 'invalid');
  assert.equal((await locate('', base({ fs }))).code, 'invalid');
  assert.equal((await locate('D:\\nope\\x', base({ fs }))).code, 'not-found');
});

test('限流器：并发不超过 2，超时只是不再等、名额等底层返回才还', async () => {
  const limit = createLimiter(2);
  let running = 0;
  let peak = 0;
  const job = () => new Promise((r) => { running++; peak = Math.max(peak, running); setTimeout(() => { running--; r(1); }, 20); });
  await Promise.all(Array.from({ length: 6 }, () => limit(job, 1000)));
  assert.equal(peak, 2);

  const lim2 = createLimiter(1);
  let release;
  const hang = lim2(() => new Promise((r) => { release = r; }), 30);
  await assert.rejects(hang, (e) => e.code === 'ETIMEOUT');
  let ran = false;
  const second = lim2(async () => { ran = true; return 'ok'; }, 1000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ran, false, '挂着的调用还没返回，名额不还');
  release();
  assert.equal(await second, 'ok');
});

test('限流器：排队太多直接拒绝', async () => {
  const limit = createLimiter(1, 2);
  const hang = () => new Promise(() => {});
  limit(hang, 100).catch(() => {});
  limit(hang, 100).catch(() => {});
  limit(hang, 100).catch(() => {});
  await assert.rejects(limit(hang, 100), (e) => e.code === 'EBUSY');
});

test('serverIdentity：主机名和非回环地址', () => {
  const id = serverIdentity({ os: base().os });
  assert.deepEqual(id, { names: ['SRV'], addrs: ['192.0.2.5'] });
});

test('UNC 子目录不存在但共享根通：code=target-missing，共享根 stat 走限流器；共享根也不通才是 server-unreachable', async () => {
  const limited = [];
  const limit = (fn) => { limited.push(1); return fn(); };
  // 共享根 \\nas.example\share 通，旧文件夹名改名后不存在
  const fsMissing = fakeFs({ uncOk: (p) => lower(p) === '\\\\nas.example\\share' });
  const r1 = await locate('\\\\nas.example\\share\\old-folder', base({ fs: fsMissing, limit }));
  assert.equal(r1.kind, 'unc');
  assert.equal(r1.reachable, false);
  assert.equal(r1.code, 'target-missing');
  assert.deepEqual(fsMissing.calls.filter(([op]) => op === 'stat').map(([, p]) => p), ['\\\\nas.example\\share\\old-folder', '\\\\nas.example\\share']);
  assert.equal(limited.length, 2, '整条路径与共享根两次 stat 都走限流器');

  // 共享根也不通：server-unreachable
  const fsDown = fakeFs({ uncOk: false });
  const r2 = await locate('\\\\nas.example\\share\\old-folder', base({ fs: fsDown }));
  assert.equal(r2.reachable, false);
  assert.equal(r2.code, 'server-unreachable');

  // 本身就是共享根且不通：不重复 stat 第二次
  const fsRoot = fakeFs({ uncOk: false });
  const r3 = await locate('\\\\nas.example\\share', base({ fs: fsRoot }));
  assert.equal(r3.code, 'server-unreachable');
  assert.equal(fsRoot.calls.filter(([op]) => op === 'stat').length, 1);

  // 整条路径 stat 超时：不再等第二次 stat，直接 server-unreachable
  const statCalls = [];
  const fsTimeout = {
    ...fakeFs(),
    async stat(p) { statCalls.push(p); throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); },
  };
  const r4 = await locate('\\\\nas.example\\share\\old-folder', base({ fs: fsTimeout }));
  assert.equal(r4.code, 'server-unreachable');
  assert.equal(r4.timedOut, true);
  assert.deepEqual(statCalls, ['\\\\nas.example\\share\\old-folder']);
});

test('符号链接与映射盘指向改名后的 UNC 子目录：共享根通时判 target-missing', async () => {
  const fsLink = fakeFs({
    links: { 'E:\\proj': { target: '\\\\nas.example\\share\\old-folder', reachable: false } },
    dirs: ['E:'],
    uncOk: (p) => lower(p) === '\\\\nas.example\\share',
  });
  const r1 = await locate('E:\\proj', base({ fs: fsLink }));
  assert.equal(r1.kind, 'unc');
  assert.equal(r1.via, 'symlink');
  assert.equal(r1.uncText, '\\\\nas.example\\share\\old-folder');
  assert.equal(r1.reachable, false);
  assert.equal(r1.code, 'target-missing');

  // 映射盘 Z: → \\nas.example\share，Z:\ 盘根通但 Z:\old-folder 不存在
  const fsMapped = {
    realpath: async () => { throw enoent(); },
    lstat: async (p) => { if (lower(p).replace(/\\$/, '') === 'z:') return { isSymbolicLink: () => false }; throw enoent(); },
    readlink: async () => { throw enoent(); },
    stat: async (p) => { if (lower(p) === '\\\\nas.example\\share') return {}; throw enoent(); },
  };
  const r2 = await locate('Z:\\old-folder', base({ fs: fsMapped, netUse: async () => [{ drive: 'Z:', unc: '\\\\nas.example\\share' }] }));
  assert.equal(r2.via, 'mapped');
  assert.equal(r2.reachable, false);
  assert.equal(r2.code, 'target-missing');

  // 映射盘盘根打不开（即使映射到子目录、共享根通）：不误判为 target-missing，不探共享根
  const statSub = [];
  const fsMappedSub = { ...fakeFs({ uncOk: (p) => lower(p) === '\\\\nas.example\\share' }), async stat(p) { statSub.push(p); return {}; } };
  const r3 = await locate('Z:\\', base({ fs: fsMappedSub, netUse: async () => [{ drive: 'Z:', unc: '\\\\nas.example\\share\\old-folder' }] }));
  assert.equal(r3.via, 'mapped');
  assert.equal(r3.reachable, false);
  assert.equal(r3.code, 'server-unreachable');
  assert.deepEqual(statSub, [], '映射盘盘根打不开时不探共享根');

  // 映射盘盘根 lstat 遇到 EBUSY / ETIMEOUT：关掉共享根复探，EBUSY 标 busy:true
  const statBusy = [];
  const fsRootBusy = {
    realpath: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); },
    lstat: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); },
    readlink: async () => { throw enoent(); },
    stat: async (p) => { statBusy.push(p); return {}; },
  };
  const rBusy = await locate('Z:\\old-folder', base({ fs: fsRootBusy, netUse: async () => [{ drive: 'Z:', unc: '\\\\nas.example\\share' }] }));
  assert.equal(rBusy.code, 'server-unreachable');
  assert.equal(rBusy.busy, true);
  assert.deepEqual(statBusy, []);

  // 映射盘直接指到共享根 Z: → \\nas.example\share 且盘根打不开：不误判为 target-missing
  const fsMappedRootDown = fakeFs({ uncOk: true });
  const r4 = await locate('Z:\\work', base({ fs: fsMappedRootDown, netUse: async () => [{ drive: 'Z:', unc: '\\\\nas.example\\share' }] }));
  assert.equal(r4.reachable, false);
  assert.equal(r4.code, 'server-unreachable');
});

test('UNC 与符号链接：EACCES/EPERM 报 target-denied，EIO 不探共享根仍报 server-unreachable，仅 ENOENT/ENOTDIR 探共享根', async () => {
  const errWith = (code) => Object.assign(new Error(code), { code });
  // 直接 UNC：EACCES / EPERM → target-denied（不探共享根）
  for (const code of ['EACCES', 'EPERM']) {
    const stats = [];
    const fs = { ...fakeFs(), async stat(p) { stats.push(p); if (lower(p) === '\\\\nas.example\\share') return {}; throw errWith(code); } };
    const r = await locate('\\\\nas.example\\share\\secret', base({ fs }));
    assert.equal(r.reachable, false);
    assert.equal(r.code, 'target-denied', code);
    assert.deepEqual(stats, ['\\\\nas.example\\share\\secret']);
  }
  // 直接 UNC：EIO → server-unreachable（不探共享根，不误报 target-missing）
  {
    const stats = [];
    const fs = { ...fakeFs(), async stat(p) { stats.push(p); if (lower(p) === '\\\\nas.example\\share') return {}; throw errWith('EIO'); } };
    const r = await locate('\\\\nas.example\\share\\broken', base({ fs }));
    assert.equal(r.code, 'server-unreachable');
    assert.deepEqual(stats, ['\\\\nas.example\\share\\broken']);
  }
  // 符号链接分支：先 stat 链接目标拿到真实错误码再判（EACCES → target-denied，EIO → server-unreachable，ENOENT + 共享根通 → target-missing）
  const linkFs = (targetErr) => {
    const stats = [];
    return {
      stats,
      realpath: async () => { throw errWith('ENOENT'); },
      lstat: async (p) => {
        const k = lower(p).replace(/\\$/, '');
        if (k === 'e:') return { isSymbolicLink: () => false };
        if (k === 'e:\\proj') return { isSymbolicLink: () => true };
        throw errWith('ENOENT');
      },
      readlink: async () => '\\\\nas.example\\share\\sub',
      stat: async (p) => {
        stats.push(p);
        if (lower(p) === '\\\\nas.example\\share') return {};
        throw errWith(targetErr);
      },
    };
  };
  const fDen = linkFs('EACCES');
  const rDen = await locate('E:\\proj', base({ fs: fDen }));
  assert.equal(rDen.code, 'target-denied');
  assert.deepEqual(fDen.stats, ['\\\\nas.example\\share\\sub']);

  const fIo = linkFs('EIO');
  const rIo = await locate('E:\\proj', base({ fs: fIo }));
  assert.equal(rIo.code, 'server-unreachable');
  assert.deepEqual(fIo.stats, ['\\\\nas.example\\share\\sub']);

  const fMiss = linkFs('ENOTDIR');
  const rMiss = await locate('E:\\proj', base({ fs: fMiss }));
  assert.equal(rMiss.code, 'target-missing');
  assert.deepEqual(fMiss.stats, ['\\\\nas.example\\share\\sub', '\\\\nas.example\\share']);
});
