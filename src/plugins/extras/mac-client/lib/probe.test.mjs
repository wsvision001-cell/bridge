import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startProbe, finishProbe, cleanup, testPairing, probeMessage, probeFiles, PROBE_ID_RE } from './probe.mjs';

const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
const DIR = path.join('S', 'proj');
const NONCE = '00112233445566778899aabbccddeeff';

// 固定「随机数」：第一次 16 字节给 id，第二次给 secret
const fixedRandom = () => {
  let n = 0;
  return (len) => Buffer.alloc(len, ++n);
};

function memFs(init = {}) {
  const files = new Map(Object.entries(init));
  const calls = [];
  return {
    files, calls,
    async writeFile(p, data, opts) { calls.push(['write', p, opts?.flag]); if (opts?.flag === 'wx' && files.has(p)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }); files.set(p, String(data)); },
    async readFile(p) { if (!files.has(p)) throw enoent(); return files.get(p); },
    async unlink(p) { calls.push(['unlink', p]); if (!files.has(p)) throw enoent(); files.delete(p); },
  };
}

test('startProbe：写探测文件（wx），id 是 22 位 base64url，secret 是 32 位十六进制', async () => {
  const fs = memFs();
  const p = await startProbe({ dir: DIR, fs, random: fixedRandom() });
  assert.equal(p.ok, true);
  assert.match(p.id, PROBE_ID_RE);
  assert.match(p.secret, /^[0-9a-f]{32}$/);
  assert.equal(p.files.server, path.join(DIR, '.bridge-probe-' + p.id));
  assert.equal(p.files.mac, p.files.server + '.mac');
  assert.equal(fs.files.get(p.files.server), p.secret);
  assert.deepEqual(fs.calls[0], ['write', p.files.server, 'wx']);
  // 真随机数：两次不一样
  const a = await startProbe({ dir: DIR, fs: memFs() });
  const b = await startProbe({ dir: DIR, fs: memFs() });
  assert.notEqual(a.id, b.id);
});

test('startProbe：写不进去回 probe-server-write-failed', async () => {
  const fs = { writeFile: async () => { throw Object.assign(new Error('EROFS'), { code: 'EROFS' }); } };
  const p = await startProbe({ dir: DIR, fs });
  assert.equal(p.ok, false);
  assert.equal(p.code, 'probe-server-write-failed');
  assert.equal(p.detail, 'EROFS');
});

async function started(fs) {
  const p = await startProbe({ dir: DIR, fs, random: fixedRandom() });
  return p;
}

test('finishProbe：正常往返', async () => {
  const fs = memFs();
  const p = await started(fs);
  fs.files.set(p.files.mac, NONCE);
  const r = await finishProbe({ probe: p, result: { ok: true, read: p.secret, nonce: NONCE }, fs, retry: { sleep: async () => {} } });
  assert.deepEqual(r, { ok: true });
});

test('finishProbe：read 不对、nonce 不对', async () => {
  const fs = memFs();
  const p = await started(fs);
  fs.files.set(p.files.mac, NONCE);
  const noSleep = { sleep: async () => {} };
  assert.equal((await finishProbe({ probe: p, result: { ok: true, read: 'f'.repeat(32), nonce: NONCE }, fs, retry: noSleep })).code, 'probe-mismatch-read');
  assert.equal((await finishProbe({ probe: p, result: { ok: true, read: p.secret, nonce: 'a'.repeat(32) }, fs, retry: noSleep })).code, 'probe-mismatch-write');
  assert.equal((await finishProbe({ probe: p, result: { ok: true, read: p.secret, nonce: 'not-hex' }, fs, retry: noSleep })).code, 'probe-mismatch-write');
});

test('finishProbe：.mac 前 3 次 ENOENT，第 4 次读到，算通过；一直读不到回 probe-server-read-failed', async () => {
  const fs = memFs();
  const p = await started(fs);
  let reads = 0;
  const sleeps = [];
  const slowFs = { ...fs, readFile: async (f) => { if (++reads <= 3) throw enoent(); return NONCE + '\n'; } };
  const r = await finishProbe({ probe: p, result: { ok: true, read: p.secret, nonce: NONCE }, fs: slowFs, retry: { sleep: async (ms) => sleeps.push(ms) } });
  assert.equal(r.ok, true);
  assert.equal(reads, 4);
  assert.deepEqual(sleeps, [1000, 1000, 1000]);

  let n = 0;
  const never = { readFile: async () => { n++; throw enoent(); } };
  const r2 = await finishProbe({ probe: p, result: { ok: true, read: p.secret, nonce: NONCE }, fs: never, retry: { sleep: async () => {} } });
  assert.equal(r2.code, 'probe-server-read-failed');
  assert.equal(n, 11);
  const denied = { readFile: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } };
  assert.equal((await finishProbe({ probe: p, result: { ok: true, read: p.secret, nonce: NONCE }, fs: denied, retry: { sleep: async () => {} } })).code, 'probe-server-read-failed');
});

test('finishProbe：Mac 回失败 / 超时，转成 probe-mac-<code> / probe-timeout', async () => {
  const p = await started(memFs());
  assert.equal((await finishProbe({ probe: p, result: { ok: false, code: 'not-found' } })).code, 'probe-mac-not-found');
  assert.equal((await finishProbe({ probe: p, result: { timeout: true } })).code, 'probe-timeout');
  assert.equal((await finishProbe({ probe: p, result: null })).code, 'probe-timeout');
  assert.match(probeMessage('probe-mac-outside'), /不在/);
  assert.match(probeMessage('probe-mac-whatever'), /失败/);
});

test('cleanup：连 ._ 一起删；删失败要记录，本来就没有的不算', async () => {
  const fs = memFs();
  const p = await started(fs);
  const f = probeFiles(DIR, p.id);
  fs.files.set(f.mac, 'x');
  fs.files.set(f.extra[0], 'meta');
  const r = await cleanup({ probe: p, fs });
  assert.deepEqual(r.failed, []);
  assert.equal(fs.files.size, 0);
  assert.ok(f.extra[0].includes('._.bridge-probe-'));

  const stuck = { unlink: async (x) => { if (x === p.files.mac) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); throw enoent(); } };
  const r2 = await cleanup({ probe: p, fs: stuck });
  assert.deepEqual(r2.failed, [p.files.mac]);
});

test('testPairing：整条流程，通过 / Mac 失败都会清理；不下发 secret', async () => {
  const fs = memFs();
  let task;
  const channel = {
    dispatchProbe: async (deviceId, t) => {
      task = { deviceId, ...t };
      const secretFile = [...fs.files.entries()].find(([k]) => k.includes('.bridge-probe-'));
      fs.files.set(path.join(DIR, '.bridge-probe-' + t.id + '.mac'), NONCE);
      return { ok: true, read: secretFile[1], nonce: NONCE };
    },
  };
  const r = await testPairing({ serverDir: DIR, macDir: '/Volumes/x/proj', deviceId: 'd-1', channel, fs, retry: { sleep: async () => {} } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.leftovers, []);
  assert.equal(fs.files.size, 0);
  assert.equal(task.dir, '/Volumes/x/proj');
  assert.equal(task.deviceId, 'd-1');
  assert.equal(task.secret, undefined);
  assert.match(task.id, PROBE_ID_RE);

  const fs2 = memFs();
  const r2 = await testPairing({ serverDir: DIR, macDir: '/m', deviceId: 'd-1', channel: { dispatchProbe: async () => ({ timeout: true }) }, fs: fs2 });
  assert.equal(r2.code, 'probe-timeout');
  assert.equal(fs2.files.size, 0, '失败也要清掉');

  const r3 = await testPairing({ serverDir: DIR, macDir: '/m', deviceId: 'd-1', channel: { dispatchProbe: async () => { throw new Error('x'); } }, fs: memFs() });
  assert.equal(r3.ok, false);

  const roFs = { writeFile: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } };
  const r4 = await testPairing({ serverDir: DIR, macDir: '/m', deviceId: 'd-1', channel, fs: roFs });
  assert.equal(r4.code, 'probe-server-write-failed');
});
