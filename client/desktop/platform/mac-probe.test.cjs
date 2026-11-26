'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const probe = require('./mac-probe.cjs');

const NOW = 1_700_000_000_000;
const ID = 'AbCdEfGhIjKlMnOpQrStUv';   // 22 位 base64url
const SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
const NONCE = 'ab'.repeat(16);          // fake random 全填 0xab
const DIR = '/Volumes/Projects/work';
const PROBE_FILE = `${DIR}/.bridge-probe-${ID}`;
const MAC_FILE = `${PROBE_FILE}.mac`;

const task = (over = {}) => ({ type: 'probe', id: ID, dir: DIR, expiresAt: new Date(NOW + 25_000).toISOString(), ...over });

// 内存里的假文件系统：只实现探测用到的那几个调用
function makeFs({ files = {}, dirs = [DIR, '/Volumes/Projects'], links = {}, fifos = [], failCreate = false } = {}) {
  const constants = { O_RDONLY: 0, O_WRONLY: 1, O_CREAT: 0x40, O_EXCL: 0x80, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 };
  const state = { files: new Map(Object.entries(files)), dirs: new Set(dirs), links: new Map(Object.entries(links)), opens: [], unlinked: [] };
  const enoent = (p) => Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
  const promises = {
    async realpath(p) {
      if (state.links.has(p)) return state.links.get(p);
      if (state.dirs.has(p) || state.files.has(p)) return p;
      throw enoent(p);
    },
    async lstat(p) {
      if (state.links.has(p)) return { isDirectory: () => false, isSymbolicLink: () => true, isFile: () => false };
      if (state.dirs.has(p)) return { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
      if (state.files.has(p)) return { isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true };
      throw enoent(p);
    },
    async open(p, flags) {
      state.opens.push({ p, flags });
      const creating = (flags & constants.O_CREAT) !== 0;
      if (creating) {
        if (failCreate) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        if ((flags & constants.O_EXCL) && state.files.has(p)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        state.files.set(p, '');
        return {
          async write(data) { state.files.set(p, state.files.get(p) + data); },
          async close() {},
        };
      }
      if (state.dirs.has(p)) return { async stat() { return { isFile: () => false, size: 0 }; }, async read() { return { bytesRead: 0 }; }, async close() {} };
      if (!state.files.has(p)) throw enoent(p);
      const data = Buffer.from(state.files.get(p));
      return {
        async stat() { return { isFile: () => !fifos.includes(p), size: data.length }; },
        async read(buf, off, len, pos) { const n = data.copy(buf, off, pos, pos + len); return { bytesRead: n }; },
        async close() {},
      };
    },
    async unlink(p) { if (!state.files.has(p)) throw enoent(p); state.files.delete(p); state.unlinked.push(p); },
  };
  return { fs: { constants, promises }, state };
}

const mountsReport = (over = {}) => ({
  v: 1,
  mounts: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: [] }],
  shares: [{ name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' }],
  ...over,
});

// 默认的挂载表：/Volumes/Projects 是已挂载的 smbfs，/Volumes/SSD 是本机外接盘（Mac 自己共享的文件夹在上面）
const TABLE = [
  { mountPoint: '/', fstype: 'apfs' },
  { mountPoint: '/Volumes/Projects', fstype: 'smbfs' },
  { mountPoint: '/Volumes/SSD', fstype: 'apfs' },
];

function deps(extra = {}) {
  const fsx = extra.fsx || makeFs({ files: { [PROBE_FILE]: SECRET + '\n' } });
  const timers = { scheduled: [], setTimeout(fn, ms) { const h = { fn, ms, cleared: false, unref() {} }; this.scheduled.push(h); return h; }, clearTimeout(h) { if (h) h.cleared = true; } };
  return {
    fsx, timers,
    d: {
      fs: fsx.fs,
      collect: async () => mountsReport(),
      mountTable: async () => TABLE,
      random: (n) => Buffer.alloc(n, 0xab),
      now: () => NOW,
      timers,
      platform: 'darwin',
      ...extra.d,
    },
  };
}

// ---- validateTask ----

test('validateTask：合法任务通过；id / dir / 过期 / 非 NFC 都按 bad-task 拒', () => {
  assert.deepEqual(probe.validateTask(task(), NOW), { ok: true, id: ID, dir: DIR });
  const bad = (over) => probe.validateTask(task(over), NOW);
  for (const over of [
    { id: 'short' }, { id: ID + 'x' }, { id: 'AbCdEfGhIjKlMnOpQrSt!v' }, { id: 5 },
    { dir: 'relative/path' }, { dir: '' }, { dir: '/Volumes/P/../etc' }, { dir: '/Volumes/P/./x' }, { dir: '/Volumes//P' },
    { dir: '/Volumes/' + 'a'.repeat(1100) }, { dir: '/Volumes/é' }, { dir: '/Volumes/a\0b' }, { dir: null },
    { expiresAt: new Date(NOW - 1).toISOString() }, { expiresAt: 'not a date' }, { expiresAt: undefined },
  ]) {
    const r = bad(over);
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.equal(r.code, 'bad-task');
  }
  assert.equal(probe.validateTask(null, NOW).code, 'bad-task');
  assert.equal(probe.validateTask({ type: 'report' }, NOW).code, 'bad-task');
});

// ---- runProbe ----

test('runProbe：正常往返，读到服务端写的内容、写出 .mac（独占创建、不跟链接）', async () => {
  const { fsx, d } = deps();
  const r = await probe.runProbe(task(), d);
  assert.deepEqual(r, { v: 1, id: ID, ok: true, read: SECRET, nonce: NONCE });
  assert.equal(fsx.state.files.get(MAC_FILE), NONCE, '内容就是 nonce，不带换行');
  const c = fsx.fs.constants;
  const write = fsx.state.opens.find((o) => o.p === MAC_FILE);
  assert.ok(write.flags & c.O_CREAT && write.flags & c.O_EXCL && write.flags & c.O_NOFOLLOW && write.flags & c.O_WRONLY);
  const read = fsx.state.opens.find((o) => o.p === PROBE_FILE);
  assert.ok(read.flags & c.O_NOFOLLOW && read.flags & c.O_NONBLOCK, '读的时候不跟链接、不会卡在 FIFO 上');
});

test('runProbe：dir 不在上报的挂载或共享里回 outside，什么文件都不碰', async () => {
  for (const dir of ['/etc', '/Volumes/Projects-evil/x', '/Volumes']) {
    const { fsx, d } = deps({ fsx: makeFs({ dirs: [dir], files: { [`${dir}/.bridge-probe-${ID}`]: SECRET } }) });
    const r = await probe.runProbe(task({ dir }), d);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'outside', dir);
    assert.equal(r.read, null);
    assert.equal(fsx.state.opens.length, 0);
  }
});

test('runProbe：本机共享路径之内算在范围里；realpath 之后才比较（链接指到外面算 outside）', async () => {
  const inShare = '/Volumes/SSD/bridge-ws/sub';
  const a = deps({ fsx: makeFs({ dirs: [inShare, '/Volumes/SSD/bridge-ws'], files: { [`${inShare}/.bridge-probe-${ID}`]: SECRET } }) });
  assert.equal((await probe.runProbe(task({ dir: inShare }), a.d)).ok, true);
  const link = '/Volumes/Projects/escape';
  const b = deps({ fsx: makeFs({ dirs: ['/Volumes/Projects'], links: { [link]: '/etc' }, files: {} }) });
  assert.equal((await probe.runProbe(task({ dir: link }), b.d)).code, 'outside');
});

test('runProbe：collect 回 null 或抛错，一律 outside', async () => {
  for (const collect of [async () => null, async () => { throw new Error('x'); }, async () => ({ v: 1 })]) {
    const { d } = deps({ d: { collect } });
    assert.equal((await probe.runProbe(task(), d)).code, 'outside');
  }
});

test('runProbe：dir 本身是链接回 symlink；不是目录回 not-dir', async () => {
  const real = '/Volumes/Projects/real';
  const link = '/Volumes/Projects/link';
  const a = deps({ fsx: makeFs({ dirs: [real, '/Volumes/Projects'], links: { [link]: real } }) });
  assert.equal((await probe.runProbe(task({ dir: link }), a.d)).code, 'symlink');
  const file = '/Volumes/Projects/afile';
  const b = deps({ fsx: makeFs({ dirs: ['/Volumes/Projects'], files: { [file]: 'x' } }) });
  assert.equal((await probe.runProbe(task({ dir: file }), b.d)).code, 'not-dir');
});

test('runProbe：非法任务回 bad-task；过期回 bad-task', async () => {
  const { fsx, d } = deps();
  assert.equal((await probe.runProbe(task({ dir: '/Volumes/Projects/../x' }), d)).code, 'bad-task');
  assert.equal((await probe.runProbe(task({ expiresAt: new Date(NOW - 5).toISOString() }), d)).code, 'bad-task');
  assert.equal(fsx.state.opens.length, 0);
});

test('runProbe：探测文件不存在 not-found；超过 128 字节 / FIFO / 目录 read-failed', async () => {
  const none = deps({ fsx: makeFs({}) });
  assert.equal((await probe.runProbe(task(), none.d)).code, 'not-found');
  const big = deps({ fsx: makeFs({ files: { [PROBE_FILE]: 'x'.repeat(129) } }) });
  const r = await probe.runProbe(task(), big.d);
  assert.equal(r.code, 'read-failed');
  assert.equal(big.fsx.state.files.has(MAC_FILE), false, '读失败就不写');
  const edge = deps({ fsx: makeFs({ files: { [PROBE_FILE]: 'y'.repeat(128) } }) });
  assert.equal((await probe.runProbe(task(), edge.d)).ok, true, '正好 128 字节可以');
  const fifo = deps({ fsx: makeFs({ files: { [PROBE_FILE]: 'x' }, fifos: [PROBE_FILE] }) });
  assert.equal((await probe.runProbe(task(), fifo.d)).code, 'read-failed');
  const dirAsFile = deps({ fsx: makeFs({ dirs: [DIR, PROBE_FILE, '/Volumes/Projects'] }) });
  assert.equal((await probe.runProbe(task(), dirAsFile.d)).code, 'read-failed');
});

test('runProbe：.mac 已存在回 exists，不覆盖；读到的内容仍随结果带回', async () => {
  const { fsx, d } = deps({ fsx: makeFs({ files: { [PROBE_FILE]: SECRET, [MAC_FILE]: 'old' } }) });
  const r = await probe.runProbe(task(), d);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'exists');
  assert.equal(r.read, SECRET);
  assert.equal(fsx.state.files.get(MAC_FILE), 'old');
});

test('runProbe：写失败但读成功时，结果里带 read', async () => {
  const { d } = deps({ fsx: makeFs({ files: { [PROBE_FILE]: SECRET }, failCreate: true }) });
  const r = await probe.runProbe(task(), d);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'write-failed');
  assert.equal(r.read, SECRET);
  assert.equal(typeof r.message, 'string');
});

test('runProbe：120 秒后自清理，内容还是 nonce 才删', async () => {
  const a = deps();
  await probe.runProbe(task(), a.d);
  assert.equal(a.timers.scheduled.length, 1);
  assert.equal(a.timers.scheduled[0].ms, 120_000);
  await a.timers.scheduled[0].fn();
  assert.equal(a.fsx.state.files.has(MAC_FILE), false);

  const b = deps();
  await probe.runProbe(task(), b.d);
  b.fsx.state.files.set(MAC_FILE, '别人改过的内容');
  await b.timers.scheduled[0].fn();
  assert.equal(b.fsx.state.files.get(MAC_FILE), '别人改过的内容', '内容不对就不删');

  const c = deps();
  await probe.runProbe(task(), c.d);
  c.fsx.state.files.delete(MAC_FILE);
  await assert.doesNotReject(async () => c.timers.scheduled[0].fn(), '文件已经没了也不报错');
});

test('runProbe：同一时间只跑一个，后来的回 busy；跑完又能接新的', async () => {
  const { d } = deps();
  const first = probe.runProbe(task(), d);
  const second = await probe.runProbe(task({ id: 'ZyXwVuTsRqPoNmLkJiHgFe' }), d);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'busy');
  assert.equal(second.id, 'ZyXwVuTsRqPoNmLkJiHgFe');
  assert.equal((await first).ok, true);
  const { d: d2 } = deps({ fsx: makeFs({ files: { [PROBE_FILE]: SECRET } }) });
  assert.equal((await probe.runProbe(task(), d2)).ok, true);
});

test('runProbe：失败结果的形状与契约一致', async () => {
  const { d } = deps({ fsx: makeFs({}) });
  const r = await probe.runProbe(task(), d);
  assert.deepEqual(Object.keys(r).sort(), ['code', 'id', 'message', 'ok', 'read', 'v']);
  assert.equal(r.v, 1);
  assert.ok(probe.CODES.includes(r.code));
});

test('runProbe：非 darwin 回 bad-task，不碰文件系统', async () => {
  const { fsx, d } = deps({ d: { platform: 'win32' } });
  const r = await probe.runProbe(task(), d);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'bad-task');
  assert.equal(fsx.state.opens.length, 0);
});

// ---- 挂载确认：路径不是已挂载的卷就当「没挂载」，什么都不写 ----

test('runProbe：目录所在的 SMB 卷没挂上（/Volumes 下只剩一个本机上的空目录）：outside，不读不写', async () => {
  const noMount = async () => [{ mountPoint: '/', fstype: 'apfs' }, { mountPoint: '/Volumes/SSD', fstype: 'apfs' }];
  const { fsx, d } = deps({ d: { mountTable: noMount } });
  const r = await probe.runProbe(task(), d);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'outside');
  assert.match(r.message, /没有挂载/);
  assert.equal(fsx.state.opens.length, 0, '一个文件都没碰');
  assert.ok(![...fsx.state.files.keys()].includes(MAC_FILE));
});

test('runProbe：上报里有这个挂载点、但现在挂载表里它不是 smbfs（被别的卷占了）：outside', async () => {
  const other = async () => [{ mountPoint: '/', fstype: 'apfs' }, { mountPoint: '/Volumes/Projects', fstype: 'apfs' }];
  const { fsx, d } = deps({ d: { mountTable: other } });
  assert.equal((await probe.runProbe(task(), d)).code, 'outside');
  assert.equal(fsx.state.opens.length, 0);
});

test('runProbe：读不出挂载表就按没挂载处理（不放行）', async () => {
  const { fsx, d } = deps({ d: { mountTable: async () => { throw new Error('boom'); } } });
  assert.equal((await probe.runProbe(task(), d)).code, 'outside');
  assert.equal(fsx.state.opens.length, 0);
});

test('runProbe：Mac 自己共享的文件夹在外接盘上（/Volumes/SSD 是真的本机卷）照常放行；落在启动盘的 /Volumes 空壳里不放行', async () => {
  const inShare = '/Volumes/SSD/bridge-ws/sub';
  const files = { [`${inShare}/.bridge-probe-${ID}`]: SECRET };
  const ok = deps({ fsx: makeFs({ dirs: [inShare, '/Volumes/SSD/bridge-ws'], files }) });
  assert.equal((await probe.runProbe(task({ dir: inShare }), ok.d)).ok, true);
  const stub = deps({
    fsx: makeFs({ dirs: [inShare, '/Volumes/SSD/bridge-ws'], files }),
    d: { mountTable: async () => [{ mountPoint: '/', fstype: 'apfs' }] },
  });
  assert.equal((await probe.runProbe(task({ dir: inShare }), stub.d)).code, 'outside');
  assert.equal(stub.fsx.state.opens.length, 0);
});

test('runProbe：共享路径不在 /Volumes 下时不需要挂载表也放行', async () => {
  const home = '/Users/me/Share/sub';
  const x = deps({
    fsx: makeFs({ dirs: [home, '/Users/me/Share'], files: { [`${home}/.bridge-probe-${ID}`]: SECRET } }),
    d: { collect: async () => mountsReport({ shares: [{ name: 's', path: '/Users/me/Share' }] }), mountTable: async () => { throw new Error('boom'); } },
  });
  assert.equal((await probe.runProbe(task({ dir: home }), x.d)).ok, true);
});
