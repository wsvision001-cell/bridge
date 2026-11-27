import test from 'node:test';
import assert from 'node:assert/strict';
import { listDrives, listDirs, parentOf, candidates, networkLocations, MAX_DIRS, isHiddenName } from './browse.mjs';

const ent = (name, kind = 'dir') => ({ name, isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'link' });

test('listDirs：只列文件夹（含符号链接），过滤 $ 开头和系统目录，按名字排序', async () => {
  const fs = { readdir: async () => [ent('b'), ent('a.txt', 'file'), ent('$Recycle.Bin'), ent('System Volume Information'), ent('$hidden'), ent('Config.Msi'), ent('A'), ent('nas', 'link'), ent('项目')] };
  const r = await listDirs('E:\\', { fs });
  assert.equal(r.ok, true);
  assert.equal(r.path, 'E:\\');
  assert.equal(r.parent, '');
  assert.deepEqual(r.dirs.map((d) => d.name), ['A', 'b', 'nas', '项目']);
  assert.deepEqual(r.dirs.find((d) => d.name === 'nas'), { name: 'nas', path: 'E:\\nas', link: true });
  assert.equal(r.dirs[0].path, 'E:\\A');
  assert.equal(r.truncated, false);
});

test('listDirs：最多 300 条，超了标记 truncated', async () => {
  const fs = { readdir: async () => Array.from({ length: 400 }, (_, i) => ent('d' + String(i).padStart(3, '0'))) };
  const r = await listDirs('\\\\nas\\share\\x', { fs });
  assert.equal(r.dirs.length, MAX_DIRS);
  assert.equal(r.truncated, true);
  assert.equal(r.parent, '\\\\nas\\share');
});

test('listDirs：不是绝对路径、读不了、超时都给 code，不抛', async () => {
  assert.equal((await listDirs('rel\\x', { fs: {} })).code, 'invalid');
  assert.equal((await listDirs('/Volumes/x', { fs: {} })).code, 'invalid');
  const enoent = (await listDirs('E:\\x', { fs: { readdir: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } } }));
  assert.equal(enoent.code, 'not-found');
  assert.equal((await listDirs('E:\\x', { fs: { readdir: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } } })).code, 'unreadable');
  const slow = await listDirs('E:\\x', { fs: { readdir: () => new Promise(() => {}) }, limit: async () => { throw Object.assign(new Error('t'), { code: 'ETIMEOUT' }); } });
  assert.equal(slow.code, 'timeout');
});

test('parentOf：盘根和 UNC 共享根的上一级是盘符列表（空串）', () => {
  assert.equal(parentOf('E:\\a\\b'), 'E:\\a');
  assert.equal(parentOf('E:\\a'), 'E:\\');
  assert.equal(parentOf('E:\\'), '');
  assert.equal(parentOf('\\\\nas\\s\\x'), '\\\\nas\\s');
  assert.equal(parentOf('\\\\nas\\s'), '');
  assert.equal(parentOf('garbage'), '');
});

test('listDrives：只列存在的盘符', async () => {
  const fs = { stat: async (p) => { if (/^[CE]:/.test(p)) return {}; throw new Error('no'); } };
  assert.deepEqual(await listDrives({ fs, limit: (f) => f(), netUse: async () => [] }), [{ path: 'C:\\', name: 'C:' }, { path: 'E:\\', name: 'E:' }]);
});

test('listDrives：只有映射盘（net use 里有的）才走 SMB 限流器；几个断连的映射盘挂着，不拖累靠后的本机盘符', async () => {
  const { createLimiter } = await import('./locate.mjs');
  const hang = () => new Promise(() => {});
  const mapped = ['D:', 'E:', 'F:'];
  const fs = { stat: async (p) => { if (mapped.includes(p.slice(0, 2))) return hang(); if (/^[CZ]:/.test(p)) return {}; throw new Error('no'); } };
  // 与真实的 limitUnc 同样的形状：并发 2、队列 32；24 个盘符一股脑塞进去时，靠后的盘符在排队阶段就超时消失
  const limit = createLimiter(2, 32);
  const got = await listDrives({ fs, limit, statMs: 80, netUse: async () => mapped.map((drive) => ({ drive, unc: '\\\\nas\\s' })) });
  assert.deepEqual(got.map((d) => d.name), ['C:', 'Z:'], '本机盘符都在，断连的映射盘（挂死）不在');
  // 映射盘通的话照样列出来
  const ok = await listDrives({ fs: { stat: async () => ({}) }, limit: createLimiter(2, 32), letters: ['C', 'Y'], statMs: 80, netUse: async () => [{ drive: 'Y:', unc: '\\\\nas\\s' }] });
  assert.deepEqual(ok.map((d) => d.name), ['C:', 'Y:']);
  // 查不到 net use：保守起见全部走限流器（老行为）
  const all = await listDrives({ fs: { stat: async () => ({}) }, limit: createLimiter(2, 32), letters: ['C', 'D'], statMs: 80, netUse: async () => { throw new Error('x'); } });
  assert.deepEqual(all.map((d) => d.name), ['C:', 'D:']);
});

test('isHiddenName', () => {
  assert.equal(isHiddenName('$x'), true);
  assert.equal(isHiddenName('system volume information'), true);
  assert.equal(isHiddenName('work'), false);
});

test('candidates：项目、盘根符号链接、映射盘、本机共享；只留通得到网络的，去重', async () => {
  const net = { 'E:\\proj-nas': { kind: 'unc', uncText: '\\\\nas\\s\\p', via: 'symlink' }, 'E:\\nas-projects': { kind: 'unc', uncText: '\\\\nas\\s', via: 'symlink' }, 'D:\\local': { kind: 'local' } };
  const locate = async (p) => net[p] || { kind: 'local' };
  const fs = { readdir: async (p) => (p === 'E:\\' ? [ent('nas-projects', 'link'), ent('plain'), ent('$x', 'link')] : []) };
  const seenWho = [];
  const ops = { call: async (name, args, opts) => { seenWho.push(opts?.who); return { projects: [{ id: 1, name: 'P1', path: 'E:\\proj-nas' }, { id: 2, name: 'Local', path: 'D:\\local' }, { id: 3, name: 'Tmp', path: 'E:\\proj-nas', temporary: true }, { id: 4, name: 'NoPath' }] }; } };
  const list = await candidates({
    ops, who: { kind: 'admin' }, locate, fs, limit: (f) => f(),
    listDrives: async () => [{ path: 'E:\\', name: 'E:' }],
    netUse: async () => [{ drive: 'Z:', unc: '\\\\nas\\data' }],
    regShares: async () => [{ name: 'work', path: 'D:\\work' }, { name: 'C$', path: 'C:\\' }],
  });
  assert.deepEqual(seenWho, [{ kind: 'admin' }]);
  assert.deepEqual(list.map((c) => c.path), ['E:\\proj-nas', 'E:\\nas-projects', 'Z:\\', 'D:\\work']);
  assert.equal(list[0].source, 'project');
  assert.equal(list[1].source, 'link');
  assert.equal(list[2].uncText, '\\\\nas\\data');
  assert.equal(list[3].source, 'share');
});

test('candidates：各来源出错都不抛', async () => {
  const boom = async () => { throw new Error('x'); };
  const list = await candidates({ ops: { call: boom }, locate: boom, fs: { readdir: boom }, limit: (f) => f(), listDrives: boom, netUse: boom, regShares: boom });
  assert.deepEqual(list, []);
});

test('candidates：目标不存在的条目（项目、链接、映射盘、本机共享）标 missing 并排到后面，探测走限流器', async () => {
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const locMap = {
    'E:\\proj-gone': { kind: 'unc', uncText: '\\\\nas.example\\share\\old', via: 'symlink', reachable: false, code: 'target-missing' },
    'E:\\proj-ok': { kind: 'unc', uncText: '\\\\nas.example\\share\\cur', via: 'symlink', reachable: true },
    'E:\\link-gone': { kind: 'unc', uncText: '\\\\nas.example\\share\\old2', via: 'symlink', reachable: false, code: 'target-missing' },
    'E:\\link-ok': { kind: 'unc', uncText: '\\\\nas.example\\share\\ok2', via: 'symlink', reachable: true },
  };
  const limitPaths = [];
  const limit = (fn) => { limitPaths.push(1); return fn(); };
  const fs = {
    readdir: async (p) => (p === 'E:\\' ? [ent('link-gone', 'link'), ent('link-ok', 'link')] : []),
    stat: async (p) => {
      if (p === 'Y:\\' || p === 'D:\\share-gone') throw enoent();
      if (p === '\\\\nas.example\\share' || p === 'Z:\\' || p === 'D:\\share-ok') return {};
      throw enoent();
    },
  };
  const ops = { call: async () => ({ projects: [{ id: 1, name: 'Gone', path: 'E:\\proj-gone' }, { id: 2, name: 'Ok', path: 'E:\\proj-ok' }] }) };
  const list = await candidates({
    ops, who: { kind: 'admin' }, locate: async (p) => locMap[p] || { kind: 'local' }, fs, limit,
    listDrives: async () => [{ path: 'E:\\', name: 'E:' }],
    netUse: async () => [{ drive: 'Y:', unc: '\\\\nas.example\\share\\old-sub' }, { drive: 'Z:', unc: '\\\\nas.example\\share' }],
    regShares: async () => [{ name: 'gone', path: 'D:\\share-gone' }, { name: 'ok', path: 'D:\\share-ok' }],
  });
  assert.equal(limitPaths.length, 3, '仅映射盘与共享根探测走限流器，本机共享与本机盘根 readdir 不走 limitUnc');
  const alive = list.filter((c) => !c.missing).map((c) => c.path);
  const missing = list.filter((c) => c.missing).map((c) => c.path);
  assert.deepEqual(alive, ['E:\\proj-ok', 'E:\\link-ok', 'Z:\\', 'D:\\share-ok']);
  assert.deepEqual(missing, ['E:\\proj-gone', 'E:\\link-gone', 'Y:\\', 'D:\\share-gone']);
  // 正常项全部排在不存在项前面
  assert.deepEqual(list.map((c) => c.path), [...alive, ...missing]);
});

test('candidates：映射盘直接映射到共享根（segs 为空）时 ENOENT 不标 missing；本机共享不走限流器', async () => {
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const limitedCalls = [];
  const limit = (fn) => { limitedCalls.push(1); return fn(); };
  const fs = {
    readdir: async () => [],
    stat: async (p) => {
      if (p === 'X:\\' || p === 'D:\\gone-share') throw enoent();
      return {};
    },
  };
  const list = await candidates({
    fs, limit,
    listDrives: async () => [],
    netUse: async () => [{ drive: 'X:', unc: '\\\\nas.example\\share' }],
    regShares: async () => [{ name: 'gone', path: 'D:\\gone-share' }, { name: 'ok', path: 'D:\\ok-share' }],
  });
  const mappedRoot = list.find((c) => c.path === 'X:\\');
  assert.ok(mappedRoot && !mappedRoot.missing, '映射盘直接指共享根时 ENOENT 不能误标 missing');
  assert.equal(list.find((c) => c.path === 'D:\\gone-share')?.missing, true);
  assert.equal(limitedCalls.length, 1, '只有映射盘 X:\\ 走限流器，两条本机共享都不走 limitUnc');
});

test('candidates：已知网络位置的项目与链接在超时、预算耗尽、EBUSY、locate 报错时不消失（标 unknown），普通本地项目不误列', async () => {
  const hang = () => new Promise(() => {});
  const fs = {
    readdir: async (p) => (p === 'E:\\' ? [ent('net-link', 'link'), ent('local-link', 'link')] : []),
    readlink: async (p) => (p === 'E:\\net-link' ? '\\\\nas.example\\share\\sub' : 'D:\\plain'),
    stat: async () => ({}),
  };
  const ops = {
    call: async () => ({
      projects: [
        { id: 1, name: 'UncHang', path: '\\\\192.0.2.50\\dead\\p1' },
        { id: 2, name: 'MappedErr', path: 'Z:\\proj' },
        { id: 3, name: 'BusyUnc', path: '\\\\192.0.2.51\\s\\p2' },
        { id: 4, name: 'LocalErr', path: 'D:\\plain-local' },
      ],
    }),
  };
  const locate = async (p) => {
    if (p.includes('192.0.2.50')) return hang();
    if (p === 'Z:\\proj') throw new Error('boom');
    if (p.includes('192.0.2.51')) return { kind: 'unc', uncText: p, via: 'unc', reachable: false, code: 'server-unreachable', busy: true };
    if (p === 'E:\\net-link') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    throw new Error('fail-local');
  };
  const list = await candidates({
    ops, who: { kind: 'admin' }, locate, fs, limit: (f) => f(),
    listDrives: async () => [{ path: 'E:\\', name: 'E:' }],
    netUse: async () => [{ drive: 'Z:', unc: '\\\\nas.example\\data' }],
    regShares: async () => [],
    probeMs: 50, budgetMs: 250,
  });
  const byPath = new Map(list.map((c) => [c.path, c]));
  assert.ok(byPath.get('\\\\192.0.2.50\\dead\\p1')?.unknown && !byPath.get('\\\\192.0.2.50\\dead\\p1')?.missing);
  assert.ok(byPath.get('Z:\\proj')?.unknown && !byPath.get('Z:\\proj')?.missing);
  assert.ok(byPath.get('\\\\192.0.2.51\\s\\p2')?.unknown && !byPath.get('\\\\192.0.2.51\\s\\p2')?.missing);
  assert.ok(byPath.get('E:\\net-link')?.unknown && !byPath.get('E:\\net-link')?.missing);
  assert.equal(byPath.get('E:\\net-link')?.uncText, '\\\\nas.example\\share\\sub');
  assert.equal(byPath.has('D:\\plain-local'), false, '无法判断是否网络位置的本地项目不误列');
  assert.equal(byPath.has('E:\\local-link'), false, '指向本地目录的链接不误列');
});

test('candidates：限流排队超时 / EBUSY 不拉黑共享进 timedOutShares，且网络探测并发不超过 2', async () => {
  const { createLimiter } = await import('./locate.mjs');
  let active = 0;
  let peak = 0;
  const statCalls = [];
  // 前两路占用并发 2 的限流器，第三条在排队阶段收到 EBUSY，第四条同一共享应仍能发探测
  let busyOnce = true;
  const realLim = createLimiter(2, 32);
  const limit = (fn, ms) => {
    if (busyOnce) {
      busyOnce = false;
      return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    }
    return realLim(async () => {
      active++;
      peak = Math.max(peak, active);
      try { return await fn(); } finally { active--; }
    }, ms);
  };
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const fs = {
    readdir: async () => [],
    stat: async (p) => {
      statCalls.push(p);
      await new Promise((r) => setTimeout(r, 15));
      if (p === 'W:\\') throw enoent();
      return {};
    },
  };
  const list = await candidates({
    fs, limit,
    listDrives: async () => [],
    netUse: async () => [
      { drive: 'V:', unc: '\\\\nas.example\\shared\\sub1' },
      { drive: 'W:', unc: '\\\\nas.example\\shared\\sub2' },
      { drive: 'X:', unc: '\\\\nas.example\\other1' },
      { drive: 'Y:', unc: '\\\\nas.example\\other2' },
      { drive: 'Z:', unc: '\\\\nas.example\\other3' },
    ],
    regShares: async () => [],
    probeMs: 500, budgetMs: 2000,
  });
  assert.ok(peak <= 2, `网络候选探测并发应 ≤ 2，实际 ${peak}`);
  assert.ok(statCalls.includes('W:\\'), 'V:\\ 遇到 EBUSY 后不应拉黑同共享 \\\\nas.example\\shared，W:\\ 仍应探测');
  assert.equal(list.find((c) => c.path === 'W:\\')?.missing, true);
  assert.equal(list.find((c) => c.path === 'V:\\')?.unknown, true);

  // 排队等限流器超时（底层 stat 从未启动）：同样不能拉黑该共享
  const qStats = [];
  const lim1 = createLimiter(1, 32);
  let releaseBlocker;
  const blocker = lim1(() => new Promise((r) => { releaseBlocker = r; }), 5000);
  const fs2 = {
    readdir: async () => [],
    stat: async (p) => { qStats.push(p); if (p === 'W:\\') throw enoent(); return {}; },
  };
  // 并发 2 路：前两条 U:\、V:\ 先在 lim1 里排队 40ms 超时（never started）；释放 blocker 后，第 3 条同共享 W:\ 才开始探测
  setTimeout(() => releaseBlocker(), 60);
  const list2 = await candidates({
    fs: fs2, limit: lim1,
    listDrives: async () => [],
    netUse: async () => [
      { drive: 'U:', unc: '\\\\nas.example\\shared\\sub0' },
      { drive: 'V:', unc: '\\\\nas.example\\shared\\sub1' },
      { drive: 'W:', unc: '\\\\nas.example\\shared\\sub2' },
    ],
    regShares: async () => [],
    probeMs: 40, budgetMs: 500,
  });
  await blocker;
  assert.ok(qStats.includes('W:\\'), '排队超时未启动底层 stat 时，同共享不应被拉黑');
  assert.equal(list2.find((c) => c.path === 'W:\\')?.missing, true);
  assert.equal(list2.find((c) => c.path === 'U:\\')?.unknown, true);
});

test('candidates：挂死的共享不卡住整页，受总耗时上限约束且不把超时误标为不存在', async () => {
  const { createLimiter } = await import('./locate.mjs');
  const hang = () => new Promise(() => {});
  const t0 = Date.now();
  const list = await candidates({
    ops: { call: async () => ({ projects: [{ id: 1, name: 'Dead', path: '\\\\192.0.2.50\\dead\\a' }, { id: 2, name: 'Ok', path: '\\\\nas.example\\ok\\b' }] }) },
    who: { kind: 'admin' },
    locate: async (p) => (p.includes('192.0.2.50') ? hang() : { kind: 'unc', uncText: p, via: 'unc', reachable: true }),
    fs: { readdir: async () => [], stat: async (p) => (p === 'Y:\\' ? hang() : {}) },
    limit: createLimiter(2, 32),
    listDrives: async () => [],
    netUse: async () => [{ drive: 'Y:', unc: '\\\\192.0.2.50\\dead' }, { drive: 'Z:', unc: '\\\\nas.example\\ok' }],
    regShares: async () => [{ name: 'work', path: 'D:\\work' }],
    probeMs: 60,
    budgetMs: 220,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 600, `总耗时应接近 budgetMs，实际 ${elapsed}ms`);
  assert.ok(list.some((c) => c.path === '\\\\nas.example\\ok\\b' && !c.missing));
  assert.ok(list.some((c) => c.path === 'Z:\\' && !c.missing));
  assert.ok(list.some((c) => c.path === 'D:\\work' && !c.missing));
  const deadMapped = list.find((c) => c.path === 'Y:\\');
  assert.ok(deadMapped && !deadMapped.missing, '超时不能误标为目标文件夹不存在');
});

test('networkLocations：合并 netUse、已保存对照、Mac 上报（去 .local / Bonjour）、候选的 UNC 共享根，大小写不敏感去重，不 stat', async () => {
  const list = await networkLocations({
    netUse: async () => [
      { drive: 'Z:', unc: '\\\\NAS.example\\Share\\sub' },
      { drive: 'Y:', unc: '\\\\192.0.2.10\\data' },
    ],
    mappings: [
      { server: '\\\\nas.example\\share\\other', mac: '/Volumes/Share/other' },
      { server: '\\\\192.0.2.20\\Projects\\p1', mac: '/Volumes/Projects/p1' },
      { server: 'E:\\local-dir', mac: '/Volumes/local' },
    ],
    reports: [
      {
        deviceId: 'd-mac001', deviceName: 'MacBook',
        report: {
          mounts: [
            { host: 'studio.local', share: 'Media', sub: '', mountPoint: '/Volumes/Media', addrs: ['192.0.2.30'] },
            { host: 'STUDIO._smb._tcp.local', share: 'media', sub: '', mountPoint: '/Volumes/Media', addrs: [] },
            { host: 'nas.example', share: 'Share', sub: '', mountPoint: '/Volumes/Share', addrs: [] },
            { host: '2001:db8::1', share: 'v6share', sub: '', mountPoint: '/Volumes/v6share', addrs: [] },
          ],
        },
      },
    ],
    candidates: [
      { path: 'E:\\link1', uncText: '\\\\nas.example\\share\\p1', via: 'symlink', source: 'link' },
      { path: 'E:\\link2', uncText: '\\\\archive.example\\Vault\\2026', via: 'symlink', source: 'link' },
      { path: 'D:\\local', uncText: '', via: 'server-share', source: 'share' },
    ],
  });
  assert.deepEqual(list.map((x) => x.path), [
    '\\\\NAS.example\\Share',
    '\\\\192.0.2.10\\data',
    '\\\\192.0.2.20\\Projects',
    '\\\\studio\\Media',
    '\\\\archive.example\\Vault',
  ]);
  assert.equal(parentOf('\\\\studio\\Media'), '');
  assert.equal(parentOf('\\\\NAS.example\\Share\\renamed-proj'), '\\\\NAS.example\\Share');
});

test('candidates：上级目录是 UNC 链接 / net use 超时 / locate 回 invalid 或 server-unreachable / 映射盘根 error 或共享根失败均标 unknown 不消失', async () => {
  const hang = () => new Promise(() => {});
  const errWith = (code) => Object.assign(new Error(code), { code });
  // 1) 上级目录 E:\nas-link 是指向 UNC 的链接，项目路径是其子目录 E:\nas-link\sub\proj
  const fsParent = {
    readdir: async () => [],
    readlink: async (p) => { if (p === 'E:\\nas-link') return '\\\\nas.example\\share'; throw errWith('EINVAL'); },
    stat: async () => ({}),
  };
  const list1 = await candidates({
    ops: {
      call: async () => ({
        projects: [
          { id: 1, name: 'SubHang', path: 'E:\\nas-link\\sub\\proj' },
          { id: 2, name: 'SubInvalid', path: 'E:\\nas-link\\sub\\openfail' },
          { id: 3, name: 'Unreach', path: '\\\\nas.example\\share\\unreach' },
        ],
      }),
    },
    who: { kind: 'admin' },
    locate: async (p) => {
      if (p.endsWith('\\proj')) return hang();
      if (p.endsWith('\\openfail')) return { input: p, kind: 'invalid', code: 'open-failed', via: null, chain: [], reachable: false };
      return { input: p, kind: 'unc', unc: { host: 'nas.example', share: 'share', segs: ['unreach'] }, uncText: p, via: 'unc', reachable: false, code: 'server-unreachable' };
    },
    fs: fsParent, limit: (f) => f(),
    listDrives: async () => [],
    netUse: async () => [],
    regShares: async () => [],
    probeMs: 50, budgetMs: 250,
  });
  const by1 = new Map(list1.map((c) => [c.path, c]));
  assert.equal(by1.get('E:\\nas-link\\sub\\proj')?.unknown, true);
  assert.equal(by1.get('E:\\nas-link\\sub\\proj')?.uncText, '\\\\nas.example\\share\\sub\\proj');
  assert.equal(by1.get('E:\\nas-link\\sub\\openfail')?.unknown, true);
  assert.equal(by1.get('\\\\nas.example\\share\\unreach')?.unknown, true);

  // 2) net use 超时时，超时/预算耗尽的候选不消失（保留为 unknown）；映射盘根 error 与共享根 denied/missing/error 也标 unknown
  const list2 = await candidates({
    ops: { call: async () => ({ projects: [{ id: 1, name: 'NetUseDown', path: 'Z:\\proj' }] }) },
    who: { kind: 'admin' },
    locate: hang,
    fs: { readdir: async () => [], stat: async () => ({}) },
    limit: (f) => f(),
    listDrives: async () => [],
    netUse: hang,
    regShares: async () => [],
    probeMs: 40, budgetMs: 120,
  });
  assert.equal(list2.find((c) => c.path === 'Z:\\proj')?.unknown, true);

  const list3 = await candidates({
    fs: {
      readdir: async () => [],
      stat: async (p) => {
        if (p === 'U:\\') throw errWith('EIO');
        if (p === 'V:\\') throw errWith('ENOENT');
        if (p === '\\\\nas.example\\s1') throw errWith('EACCES');
        if (p === 'W:\\') throw errWith('ENOENT');
        if (p === '\\\\nas.example\\s2') throw errWith('ENOENT');
        if (p === 'X:\\') throw errWith('ENOENT');
        if (p === '\\\\nas.example\\s3') throw errWith('EIO');
        return {};
      },
    },
    limit: (f) => f(),
    listDrives: async () => [],
    netUse: async () => [
      { drive: 'U:', unc: '\\\\nas.example\\s0' },
      { drive: 'V:', unc: '\\\\nas.example\\s1\\sub' },
      { drive: 'W:', unc: '\\\\nas.example\\s2\\sub' },
      { drive: 'X:', unc: '\\\\nas.example\\s3\\sub' },
    ],
    regShares: async () => [],
  });
  for (const drive of ['U:\\', 'V:\\', 'W:\\', 'X:\\']) {
    const it = list3.find((c) => c.path === drive);
    assert.equal(it?.unknown, true, drive + ' 应标 unknown');
    assert.equal(it?.missing, undefined, drive + ' 不应标 missing');
  }
});
