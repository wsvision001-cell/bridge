'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createDownloadGuard, createFailureNotifier, expectedBodyBytes } = require('./downloads.cjs');

const URL_A = 'http://bridge.test/api/file?path=big.bin&dl=1';

// 手动推进的时钟：退避与停滞判定以分钟计，不能真等。
function fakeClock() {
  let now = 0;
  let seq = 0;
  const jobs = new Map();
  const add = (fn, ms, every) => { const id = ++seq; jobs.set(id, { fn, at: now + ms, every }); return id; };
  return {
    timers: {
      setTimeout: (fn, ms) => add(fn, ms, 0),
      setInterval: (fn, ms) => add(fn, ms, ms),
      clearTimeout: (id) => jobs.delete(id),
      clearInterval: (id) => jobs.delete(id),
    },
    pending: () => jobs.size,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await settle();
        const next = [...jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        const [id, job] = next;
        now = Math.max(now, job.at);
        if (job.every) job.at += job.every; else jobs.delete(id);
        job.fn();
      }
      now = end;
      await settle();
    },
  };
}
// 删除走真实文件系统：推进时钟前后都等在途的那几步落地，结果才不随机器快慢变
let fsInFlight = 0;
const tracked = (fn) => async (...args) => { fsInFlight++; try { return await fn(...args); } finally { fsInFlight--; } };
async function settle() {
  let quiet = 0;
  while (quiet < 3) { await new Promise((resolve) => setImmediate(resolve)); quiet = fsInFlight ? 0 : quiet + 1; }
}

// 照 Electron 的行为做的假下载项：cancel() 同步发 done: cancelled，并由内核删掉它自己的半成品。
class FakeItem extends EventEmitter {
  constructor({ url = URL_A, total = 1000, savePath = '', partial = savePath, name = 'big.bin', kernelDeletes = true, etag = '', mime = '' } = {}) {
    super();
    Object.assign(this, { url, total, savePath, partial, name, kernelDeletes, etag, mime });
    this.state = 'progressing'; this.received = 0; this.resumable = false; this.paused = false;
    this.resumes = 0; this.cancels = 0; this.rate = 0;
  }
  getURL() { return this.url; }
  getURLChain() { return [this.url]; }
  getFilename() { return this.name; }
  getState() { return this.state; }
  getReceivedBytes() { return this.received; }
  getTotalBytes() { return this.total; }
  getSavePath() { return this.savePath; }
  getETag() { return this.etag; }
  getLastModifiedTime() { return ''; }
  getMimeType() { return this.mime; }
  getCurrentBytesPerSecond() { return this.rate; }
  isPaused() { return this.paused; }
  canResume() { return this.state === 'interrupted' && this.resumable; }
  setSaveDialogOptions(options) { this.dialog = options; }
  // 位置上已有文件时，内核先写在「名称 (1)」里，收完才换掉
  setSavePath(file) {
    const { dir, name, ext } = path.parse(file);
    this.savePath = file;
    this.partial = fs.existsSync(file) ? path.join(dir, `${name} (1)${ext}`) : file;
  }
  resume() { this.resumes++; this.state = 'progressing'; }
  cancel() {
    if (this.state === 'completed' || this.state === 'cancelled') return;
    this.cancels++;
    this.state = 'cancelled';
    if (this.kernelDeletes && this.partial) fs.rmSync(this.partial, { force: true });
    this.emit('done', {}, 'cancelled');
  }
  progress(bytes) {
    this.state = 'progressing'; this.received = bytes;
    if (this.partial) fs.writeFileSync(this.partial, 'x'.repeat(bytes));
    this.emit('updated', {}, 'progressing');
  }
  interrupt({ resumable = true, received = this.received } = {}) {
    this.state = 'interrupted'; this.resumable = resumable; this.received = received;
    this.emit('updated', {}, 'interrupted');
  }
  done(state) { this.state = state; this.emit('done', {}, state); }
  // 正常收尾：内核收完时先把总长改写成实收字节数，再报一次 updated，然后才是 done。
  // 所以完成那一刻两个数恒等，连接提前收尾造成的截断从它们身上看不出来。
  complete() {
    if (this.partial !== this.savePath) fs.renameSync(this.partial, this.savePath);
    this.total = this.received;
    this.emit('updated', {}, 'progressing');
    this.done('completed');
  }
}

class FakeSession extends EventEmitter {
  constructor() { super(); this.requested = []; }
  downloadURL(url) { this.requested.push(url); }
}

function setup(t, { lstat = fsp.lstat, unlink = fsp.unlink } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-downloads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  const ses = new FakeSession();
  const notices = [];
  const names = new Map();
  const state = { online: true };
  const guard = createDownloadGuard({
    takeName: (key) => { const v = names.get(key) || ''; names.delete(key); return v; },
    rememberName: (key, name) => names.set(key, name),
    sanitizeName: (s) => String(s || ''),
    downloadsDir: () => dir,
    isOnline: () => state.online,
    notify: (n) => notices.push(n),
    log: () => {},
    timers: clock.timers,
    lstat: tracked(lstat),
    unlink: tracked(unlink),
    readdir: tracked(fsp.readdir),
  });
  guard.attach(ses);
  const start = (options = {}) => {
    const { file = 'big.bin', write = true, session = ses, ...rest } = options;
    const savePath = file ? path.join(dir, file) : '';
    const item = new FakeItem({ savePath, ...rest });
    item.event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    session.emit('will-download', item.event, item, null);
    if (savePath && write) fs.writeFileSync(savePath, '');
    return item;
  };
  // 进行中的下载没有新字节时，内核也每半秒报一次 updated
  const beat = (item) => clock.timers.setInterval(() => {
    if (item.state === 'progressing') item.emit('updated', {}, 'progressing');
  }, 500);
  return { dir, clock, ses, notices, names, state, guard, start, beat };
}

test('保存对话框的标题与默认名不变：先用页面登记的名字，再用响应里的文件名', (t) => {
  const h = setup(t);
  h.names.set(URL_A, '报表.bin');
  const named = h.start({ file: '' });
  assert.deepEqual(named.dialog, { title: '另存为', defaultPath: path.join(h.dir, '报表.bin') });
  assert.equal(h.start({ file: '' }).dialog.defaultPath, path.join(h.dir, 'big.bin'));
  assert.equal(h.start({ file: '', name: '' }).dialog.defaultPath, path.join(h.dir, 'download'));
});

test('① 不可续传的中断（浏览器内核自己会重试）：不计次、不调 resume、不报失败', async (t) => {
  const h = setup(t);
  const item = h.start();
  item.progress(100);
  for (let i = 0; i < 20; i++) item.interrupt({ resumable: false });
  await h.clock.advance(60_000);
  assert.equal(item.resumes, 0);
  assert.equal(item.cancels, 0);
  assert.equal(h.notices.length, 0);
  // 前面那些没有占用次数：之后真正可续传的中断仍有完整的重试机会
  item.interrupt();
  await h.clock.advance(1_000);
  assert.equal(item.resumes, 1);
});

test('② 字节没有超过历史最大值就不清零，次数用尽后取消、删除、通知各一次', async (t) => {
  const h = setup(t);
  const item = h.start();
  item.progress(500);
  // 服务端没有强校验头时每次恢复都从零开始：有字节进来，但从没越过 500
  for (let i = 0; i < 30 && !item.cancels; i++) {
    item.interrupt({ received: 0 });
    await h.clock.advance(20_000);
    if (!item.cancels) item.progress(400);
  }
  assert.equal(item.resumes, 6);
  assert.equal(item.cancels, 1);
  assert.equal(fs.existsSync(item.savePath), false);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].body, /big\.bin/);
  assert.equal(h.clock.pending(), 0);
});

test('② 每次都有新进展时不限断线次数，续完后不报失败', async (t) => {
  const h = setup(t);
  const item = h.start();
  for (let i = 1; i <= 20; i++) {
    item.progress(i * 50);
    item.interrupt();
    await h.clock.advance(1_000);
    assert.equal(item.resumes, i);
  }
  item.progress(1000);
  item.complete();
  await h.clock.advance(600_000);
  assert.equal(item.cancels, 0);
  assert.equal(h.notices.length, 0);
  assert.equal(fs.existsSync(item.savePath), true);
});

test('同一次中断报两遍只安排一次续传', async (t) => {
  const h = setup(t);
  const item = h.start();
  item.interrupt();
  item.interrupt();
  await h.clock.advance(30_000);
  assert.equal(item.resumes, 1);
});

test('③ 连接挂住、2 分钟没有新字节 → 失败', async (t) => {
  const h = setup(t);
  const item = h.start();
  item.progress(100);
  h.beat(item);
  await h.clock.advance(105_000);
  assert.equal(item.cancels, 0);
  await h.clock.advance(30_000);
  assert.equal(item.cancels, 1);
  assert.equal(fs.existsSync(item.savePath), false);
  assert.equal(h.notices.length, 1);
});

test('③ 没有总长的下载（文件夹 zip）同样判停滞，慢但有进展的不判', async (t) => {
  const h = setup(t);
  const zip = h.start({ file: 'folder.zip', total: 0 });
  h.beat(zip);
  for (let i = 1; i <= 20; i++) { zip.progress(i); await h.clock.advance(90_000); }
  assert.equal(zip.cancels, 0);
  await h.clock.advance(135_000);
  assert.equal(zip.cancels, 1);
});

test('③ 已暂停、已收齐、保存位置还没选的，都不判停滞', async (t) => {
  const h = setup(t);
  const paused = h.start({ file: 'paused.bin' });
  paused.progress(10); paused.paused = true;
  const full = h.start({ file: 'full.bin' });
  full.progress(1000);
  const choosing = h.start({ file: '', total: 0 });
  await h.clock.advance(3_600_000);
  for (const item of [paused, full, choosing]) assert.equal(item.cancels, 0);
  assert.equal(h.notices.length, 0);
});

// 内核丢了重连之后的样子：停在 progressing，不再报 updated，速度为 0
async function loseReconnect(h, options) {
  const item = h.start(options);
  item.progress(100);
  await h.clock.advance(45_000);
  return item;
}
// 重下的请求有了应答
const answer = (h, options = {}) => h.start({ file: '', url: h.ses.requested.at(-1), write: false, ...options });

test('内核丢了重连：从头下到原来的位置，不弹保存对话框，也不通知', async (t) => {
  const h = setup(t);
  const url = `${URL_A}#page=2`;
  h.names.set(URL_A, '报告.bin');
  const lost = await loseReconnect(h, { url });
  assert.equal(lost.cancels, 1);
  assert.equal(fs.existsSync(lost.savePath), false);
  assert.equal(h.ses.requested.length, 1);
  assert.equal(h.ses.requested[0].split('#')[0], URL_A);

  const again = answer(h);
  assert.equal(again.event.defaultPrevented, false);
  assert.equal(again.dialog, undefined);
  assert.equal(again.savePath, lost.savePath);
  again.progress(1000);
  again.complete();
  await h.clock.advance(600_000);
  assert.equal(fs.statSync(lost.savePath).size, 1000);
  assert.equal(h.notices.length, 0);
  assert.equal(h.ses.requested.length, 1);
  assert.equal(h.clock.pending(), 0);
});

test('服务端不给校验信息：半成品已删、已收字节归零、速度停在旧值，也认得出丢了重连', async (t) => {
  const h = setup(t);
  const item = h.start();
  item.progress(400);
  item.rate = 5000;
  item.received = 0;
  fs.rmSync(item.partial);
  await h.clock.advance(60_000);
  assert.equal(item.cancels, 1);
  assert.equal(h.ses.requested.length, 1);
  assert.equal(h.notices.length, 0);
  assert.equal(answer(h).savePath, item.savePath);
});

test('重下拿到的已经是另一个文件：不写盘，按失败通知；校验信息只差强弱标记的照常写', async (t) => {
  const PDF = 'application/pdf';
  const cases = [
    // [断线前的应答, 重下的应答, 还是不是同一个]
    [{ etag: '"a"', mime: PDF }, { etag: '"b"', mime: PDF }, false],
    [{ etag: '"a"' }, { etag: '', total: 0 }, false],                                  // 登录过期，跳到了登录页
    [{ total: 1000 }, { total: 900 }, false],
    [{ total: 0, mime: 'application/zip' }, { total: 0, mime: 'text/html' }, false],
    [{ etag: '"a"', mime: PDF }, { etag: 'W/"a"', total: 0, mime: PDF }, true],
    [{ total: 0 }, { total: 500 }, true],                                              // 之前没有可比的
    [{ total: 1000 }, { total: 0 }, true],
  ];
  for (const [before, after, same] of cases) {
    const h = overwrite(t, before);
    const { target } = h;
    const label = JSON.stringify([before, after]);
    await h.clock.advance(45_000);
    assert.equal(h.ses.requested.length, 1, label);
    const again = answer(h, after);
    await h.clock.advance(1000);
    assert.equal(again.event.defaultPrevented, !same, label);
    assert.equal(again.savePath, same ? target : '', label);
    assert.equal(h.notices.length, same ? 0 : 1, label);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original', label);
  }
});

test('已经收了很多的，多等半分钟再从头下：服务端只是应答慢时，免得白丢', async (t) => {
  const h = setup(t);
  const item = h.start({ total: 200 * 1024 * 1024 });
  item.progress(100);
  item.received = 80 * 1024 * 1024;
  item.emit('updated', {}, 'progressing');
  await h.clock.advance(60_000);
  assert.equal(item.cancels, 0);
  await h.clock.advance(15_000);
  assert.equal(item.cancels, 1);
  assert.equal(h.notices.length + h.ses.requested.length, 1);
});

test('重下的那一次又失败：照常通知，点击时用原来的地址和文件名', async (t) => {
  const h = setup(t);
  const url = `${URL_A}#page=2`;
  h.names.set(URL_A, '报告.bin');
  await loseReconnect(h, { url });
  const again = answer(h);
  again.progress(200);
  again.done('interrupted');
  await h.clock.advance(10_000);
  assert.equal(h.notices.length, 1);
  h.notices[0].onClick();
  assert.equal(h.ses.requested.at(-1), url);
  assert.equal(h.names.get(URL_A), '报告.bin');
});

test('正文还没来、服务端迟迟不应答、写盘卡住、自己续传过的，都不当成内核丢了重连', async (t) => {
  const h = setup(t);
  const waiting = h.start({ file: 'waiting.bin' });
  const slow = h.start({ file: 'slow.bin' });
  slow.progress(100);
  h.beat(slow);
  const disk = h.start({ file: 'disk.bin' });
  disk.progress(100);
  disk.rate = 5000;
  const resumed = h.start({ file: 'resumed.bin' });
  resumed.progress(100);
  resumed.interrupt();
  await h.clock.advance(105_000);
  assert.equal(resumed.resumes, 1);
  assert.deepEqual([waiting, slow, disk, resumed].map((item) => item.cancels), [0, 0, 0, 0]);
  await h.clock.advance(45_000);
  assert.deepEqual([waiting, slow, disk, resumed].map((item) => item.cancels), [1, 1, 1, 1]);
  assert.equal(h.notices.length, 4);
  assert.equal(h.ses.requested.length, 0);
});

test('重下三次都丢了：不再重下，按停滞处理并通知', async (t) => {
  const h = setup(t);
  let item = await loseReconnect(h);
  for (let i = 1; i <= 3; i++) {
    assert.equal(h.ses.requested.length, i);
    item = answer(h);
    item.progress(100);
    await h.clock.advance(45_000);
  }
  assert.equal(h.ses.requested.length, 3);
  assert.equal(item.cancels, 0);
  await h.clock.advance(90_000);
  assert.equal(item.cancels, 1);
  assert.equal(fs.existsSync(item.savePath), false);
  assert.equal(h.notices.length, 1);
});

test('重下的请求一直没有应答：联网满 2 分钟后通知，迟到的应答不再写盘', async (t) => {
  const h = setup(t);
  await loseReconnect(h);
  h.state.online = false;
  await h.clock.advance(600_000);
  assert.equal(h.notices.length, 0);
  h.state.online = true;
  await h.clock.advance(120_000);
  assert.equal(h.notices.length, 1);
  const late = answer(h);
  assert.equal(late.event.defaultPrevented, true);
  assert.equal(late.savePath, '');
  await h.clock.advance(600_000);
  assert.equal(h.notices.length, 1);
  assert.equal(h.clock.pending(), 0);
});

test('重下的请求发不出去：立即按失败通知', async (t) => {
  const h = setup(t);
  h.ses.downloadURL = () => { throw new Error('destroyed'); };
  await loseReconnect(h);
  assert.equal(h.notices.length, 1);
  assert.equal(h.clock.pending(), 0);
});

test('未完成的文件删不掉：不重下，指出位置', async (t) => {
  const h = setup(t, { unlink: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
  const lost = await loseReconnect(h, { kernelDeletes: false });
  await h.clock.advance(15_000);
  assert.equal(h.ses.requested.length, 0);
  assert.equal(h.notices.length, 1);
  assert.ok(h.notices[0].body.includes(lost.savePath));
});

test('等应答期间保存位置上出现了别的文件：不覆盖它，按失败通知', async (t) => {
  const h = setup(t);
  const lost = await loseReconnect(h);
  fs.writeFileSync(lost.savePath, 'other');
  assert.equal(answer(h).event.defaultPrevented, true);
  await h.clock.advance(60_000);
  assert.equal(fs.readFileSync(lost.savePath, 'utf8'), 'other');
  assert.equal(h.notices.length, 1);
});

test('用户自己往同一位置又下了一次：由那一次负责，不再重下，也不通知', async (t) => {
  const h = setup(t);
  const lost = h.start();
  lost.progress(100);
  const second = h.start({ write: false, partial: path.join(h.dir, 'big (1).bin') });
  second.progress(500);
  h.beat(second);
  await h.clock.advance(45_000);
  assert.equal(lost.cancels, 1);
  assert.equal(h.ses.requested.length, 0);
  second.progress(1000);
  second.complete();
  await h.clock.advance(60_000);
  assert.equal(fs.statSync(second.savePath).size, 1000);
  assert.equal(h.notices.length, 0);

  // 发出重下的请求之后才自己下的，也一样
  await loseReconnect(h, { file: 'b.bin' });
  assert.equal(h.ses.requested.length, 1);
  const own = h.start({ file: 'b.bin' });
  own.progress(10);
  assert.equal(answer(h).event.defaultPrevented, true);
  await h.clock.advance(1000);
  assert.equal(fs.statSync(own.savePath).size, 10);
  assert.equal(h.notices.length, 0);
});

test('等重下的应答时退出程序：不再写盘，也不留计时器', async (t) => {
  const h = setup(t);
  await loseReconnect(h);
  const closing = h.guard.shutdown();
  await h.clock.advance(5000);
  await closing;
  assert.equal(answer(h).event.defaultPrevented, true);
  assert.equal(h.notices.length, 0);
  assert.equal(h.clock.pending(), 0);
});

test('④ 用户在保存对话框里取消：不通知，也不碰磁盘', async (t) => {
  const h = setup(t);
  const other = path.join(h.dir, 'big.bin');
  fs.writeFileSync(other, 'mine');
  const item = h.start({ file: '' });
  item.done('cancelled');
  await h.clock.advance(60_000);
  assert.equal(h.notices.length, 0);
  assert.equal(fs.readFileSync(other, 'utf8'), 'mine');
  assert.equal(h.clock.pending(), 0);
});

test('⑤ 续传时遇到 403 / 404，直接 done: interrupted：残件被删并通知', async (t) => {
  const h = setup(t);
  const item = h.start();
  item.progress(300);
  item.done('interrupted');
  await h.clock.advance(5_000);
  assert.equal(fs.existsSync(item.savePath), false);
  assert.equal(h.notices.length, 1);
});

test('⑤ 内核没能删掉时自己补删，文件被占用则退避重试', async (t) => {
  let busy = 3;
  const h = setup(t, {
    unlink: async (file) => {
      if (busy-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return fsp.unlink(file);
    },
  });
  const item = h.start({ kernelDeletes: false });
  item.progress(300);
  item.done('interrupted');
  await h.clock.advance(10_000);
  assert.equal(fs.existsSync(item.savePath), false);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].body, /已删除未完成的文件/);
});

test('残件始终删不掉时如实说明位置，不谎称已删除', async (t) => {
  const h = setup(t, { unlink: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
  const item = h.start({ kernelDeletes: false });
  item.progress(300);
  item.done('interrupted');
  await h.clock.advance(60_000);
  assert.equal(h.notices.length, 1);
  assert.ok(h.notices[0].body.includes(item.savePath));
  assert.doesNotMatch(h.notices[0].body, /已删除/);
});

// 覆盖已有文件时内核写在「名称 (1)」里，收齐才替换；用户原来的文件早于本次下载。
function overwrite(t, { kernelDeletes = true, ...options } = {}) {
  let target = '';
  const h = setup(t, { lstat: async (file, options) => {
    const st = await fsp.lstat(file, options);
    if (path.resolve(file) === target) Object.defineProperty(st, 'birthtimeMs', { value: BigInt(Date.now() - 86_400_000) });
    return st;
  } });
  target = path.join(h.dir, 'big.bin');
  fs.writeFileSync(target, 'original');
  const partial = path.join(h.dir, 'big (1).bin');
  const item = h.start({ write: false, partial, kernelDeletes, ...options });
  item.progress(300);
  return { ...h, item, target, partial };
}

test('覆盖已有文件时下载失败：用户原来的文件不许动，半成品由内核删掉', async (t) => {
  const h = overwrite(t);
  h.item.done('interrupted');
  fs.rmSync(h.partial, { force: true });
  await h.clock.advance(60_000);
  assert.equal(fs.readFileSync(h.target, 'utf8'), 'original');
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].body, /已删除未完成的文件/);
});

test('覆盖已有文件时丢了重连：重下期间原来的文件还在，下完才换掉', async (t) => {
  const h = overwrite(t);
  await h.clock.advance(45_000);
  assert.equal(h.ses.requested.length, 1);
  assert.equal(fs.readFileSync(h.target, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(h.dir), ['big.bin']);
  const again = answer(h);
  assert.equal(again.event.defaultPrevented, false);
  again.progress(1000);
  assert.equal(fs.readFileSync(h.target, 'utf8'), 'original');
  again.complete();
  await h.clock.advance(60_000);
  assert.equal(fs.statSync(h.target).size, 1000);
  assert.deepEqual(fs.readdirSync(h.dir), ['big.bin']);
  assert.equal(h.notices.length, 0);
});

test('覆盖已有文件时半成品没删成：指出「名称 (1)」的位置，不谎称已删除', async (t) => {
  const h = overwrite(t, { kernelDeletes: false });
  h.item.done('interrupted');
  await h.clock.advance(60_000);
  assert.equal(fs.readFileSync(h.target, 'utf8'), 'original');
  assert.equal(h.notices.length, 1);
  assert.doesNotMatch(h.notices[0].body, /已删除/);
  assert.ok(h.notices[0].body.includes(h.partial));
  assert.ok(!h.notices[0].body.includes(h.target));
});

test('保存对话框开着期间别的程序写下的同名文件：下载失败时不许删', async (t) => {
  const h = setup(t);
  const target = path.join(h.dir, 'big.bin');
  const partial = path.join(h.dir, 'big (1).bin');
  const item = h.start({ file: '', partial });
  fs.writeFileSync(target, 'mine');      // 出现得比下载开始晚
  item.savePath = target;
  item.progress(300);
  item.interrupt({ resumable: false });
  item.done('interrupted');
  fs.rmSync(partial);
  await h.clock.advance(60_000);
  assert.equal(fs.readFileSync(target, 'utf8'), 'mine');
  assert.equal(h.notices.length, 1);
  assert.doesNotMatch(h.notices[0].body, /已删除/);
});

test('清理途中保存位置上换成了别的文件：不许删', async (t) => {
  let h = null;
  let swapped = false;
  h = setup(t, { unlink: async (file) => {
    if (swapped) return fsp.unlink(file);
    swapped = true;
    fs.renameSync(file, `${file}.old`);
    fs.writeFileSync(file, 'mine');
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  } });
  const item = h.start({ kernelDeletes: false });
  item.progress(300);
  item.done('interrupted');
  await h.clock.advance(60_000);
  assert.equal(fs.readFileSync(item.savePath, 'utf8'), 'mine');
});

test('同一位置上另有一次下载已经完成：前一次失败不能把它删掉', async (t) => {
  const h = setup(t);
  const first = h.start({ kernelDeletes: false });
  const second = h.start({ kernelDeletes: false });
  second.progress(1000);
  second.complete();
  first.done('interrupted');
  await h.clock.advance(60_000);
  assert.equal(fs.existsSync(second.savePath), true);
  assert.equal(h.notices.length, 1);
});

test('连接提前正常收尾：内核报完成且两数相等，仍按此前声明的总长认出截断', async (t) => {
  const h = setup(t);
  const seen = h.start({ file: 'seen.bin' });
  seen.progress(600);
  seen.complete();
  const fast = h.start({ file: 'fast.bin' });    // 一次 updated 都没来得及报就收完了
  fast.received = 600;
  fast.complete();
  await h.clock.advance(5_000);
  assert.equal(fs.existsSync(seen.savePath), false);
  assert.equal(fs.existsSync(fast.savePath), false);
  assert.equal(h.notices.length, 2);
  // 内核报完成之前已经换掉同名的旧文件，通知要说到这一点；其它失败碰不到原文件，不提
  for (const n of h.notices) assert.match(n.body, /已删除未完成的文件。如保存时替换了同名文件，原文件无法恢复/);
});

test('认出截断但当时读不到文件信息：不谎称已删除，指出位置', async (t) => {
  let locked = true;
  const h = setup(t, { lstat: async (file, options) => {
    if (locked) { locked = false; throw Object.assign(new Error('busy'), { code: 'EPERM' }); }
    return fsp.lstat(file, options);
  } });
  const item = h.start();
  item.progress(600);
  item.complete();
  await h.clock.advance(5_000);
  assert.equal(h.notices.length, 1);
  assert.doesNotMatch(h.notices[0].body, /已删除/);
  assert.ok(h.notices[0].body.includes(item.savePath));
});

test('没有总长的不核对：文件夹 zip、经压缩传输的响应（内核对它们报总长 0）', async (t) => {
  const h = setup(t);
  const zip = h.start({ file: 'folder.zip', total: 0 });
  zip.progress(5);
  zip.complete();
  // 实收超过声明的总长时内核把总长改回 0，表示这个数不可信
  const over = h.start({ file: 'over.bin' });
  over.progress(900);
  over.total = 0;
  over.progress(1200);
  over.complete();
  await h.clock.advance(5_000);
  assert.equal(fs.existsSync(zip.savePath), true);
  assert.equal(fs.existsSync(over.savePath), true);
  assert.equal(h.notices.length, 0);
});

test('断线期间服务端上的文件变短了、整份重来：内核仍沿用旧总长，不能把收全的新文件当截断删掉', async (t) => {
  const h = setup(t);
  const item = h.start({ etag: '"v1"' });
  item.progress(500);
  item.interrupt();
  await h.clock.advance(1_000);
  item.etag = '"v2"';
  item.progress(0);
  item.progress(700);
  item.complete();
  await h.clock.advance(5_000);
  assert.equal(fs.existsSync(item.savePath), true);
  assert.equal(h.notices.length, 0);
});

test('⑥ 离线时提示一次并等待、不计次，恢复联网后接着续传', async (t) => {
  const h = setup(t);
  const item = h.start();
  item.progress(100);
  h.state.online = false;
  item.interrupt();
  await h.clock.advance(1_200_000);
  assert.equal(item.resumes, 0);
  assert.equal(item.cancels, 0);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].body, /等待网络恢复/);
  h.state.online = true;
  await h.clock.advance(10_000);
  assert.equal(item.resumes, 1);
  for (let i = 2; i <= 6; i++) { item.interrupt(); await h.clock.advance(20_000); }
  assert.equal(item.resumes, 6);
  assert.equal(h.notices.length, 1);
});

for (const [how, arrange] of [['报了中断', (item) => item.interrupt()], ['连接只是挂着、没有报中断', () => {}]]) {
  test(`⑥ 断网一直不恢复（${how}）：先提示，过久后按失败处理，不留残件`, async (t) => {
    const h = setup(t);
    const item = h.start();
    item.progress(100);
    h.state.online = false;
    arrange(item);
    await h.clock.advance(1_500_000);
    assert.equal(item.cancels, 0);
    assert.equal(h.notices.length, 1);
    await h.clock.advance(600_000);
    assert.equal(item.cancels, 1);
    assert.equal(fs.existsSync(item.savePath), false);
    assert.equal(h.notices.length, 2);
    assert.equal(h.notices[1].title, '下载失败');
    assert.equal(h.clock.pending(), 0);
  });
}

test('⑥ 短暂断网不打扰；有新进展后离线时长重新算', async (t) => {
  const h = setup(t);
  const item = h.start();
  for (let i = 1; i <= 3; i++) {
    item.progress(i * 100);
    h.state.online = false;
    await h.clock.advance(1_200_000);
    h.state.online = true;
  }
  assert.equal(item.cancels, 0);
  assert.equal(h.notices.length, 3);
  item.progress(400);
  h.state.online = false;
  await h.clock.advance(15_000);
  h.state.online = true;
  await h.clock.advance(15_000);
  assert.equal(h.notices.length, 3);
});

test('服务端就在本机时断网不影响续传', async (t) => {
  const h = setup(t);
  h.state.online = false;
  const item = h.start({ url: 'http://127.0.0.1:8787/api/file?path=a&dl=1' });
  item.interrupt();
  await h.clock.advance(1_000);
  assert.equal(item.resumes, 1);
});

test('点通知用原来的会话重下，并保留原来的文件名', async (t) => {
  const h = setup(t);
  const panel = new FakeSession();
  h.guard.attach(panel);
  h.names.set(URL_A, '报表.bin');
  const item = h.start({ session: panel });
  item.done('interrupted');
  await h.clock.advance(5_000);
  assert.match(h.notices[0].body, /点击可重新下载/);
  h.notices[0].onClick();
  assert.deepEqual(panel.requested, [URL_A]);
  assert.deepEqual(h.ses.requested, []);
  assert.equal(h.start({ file: '', session: panel }).dialog.defaultPath, path.join(h.dir, '报表.bin'));
});

test('页面自己收好再存盘的 blob: 不续传、不判停滞；失败时不提供重下', async (t) => {
  const h = setup(t);
  const ok = h.start({ url: 'blob:http://bridge.test/1', file: 'ok.bin' });
  await h.clock.advance(3_600_000);
  assert.equal(ok.cancels, 0);
  ok.progress(1000);
  ok.complete();
  const bad = h.start({ url: 'blob:http://bridge.test/2', file: 'bad.bin' });
  bad.done('interrupted');
  await h.clock.advance(5_000);
  assert.equal(ok.resumes + bad.resumes, 0);
  assert.equal(h.notices.length, 1);
  assert.doesNotMatch(h.notices[0].body, /点击/);
  assert.equal(h.notices[0].onClick, null);
});

test('退出程序：没下完的（含停在中断上的）取消并删净，不发通知', async (t) => {
  const h = setup(t);
  assert.equal(h.guard.busy(), false);
  const running = h.start({ file: 'a.bin' });
  running.progress(10);
  const stuck = h.start({ file: 'b.bin' });
  stuck.interrupt();
  const finished = h.start({ file: 'c.bin' });
  finished.progress(1000);
  finished.complete();
  h.start({ file: 'd.bin' }).done('interrupted');   // 退出时正好在做失败清理
  assert.equal(h.guard.busy(), true);
  const closing = h.guard.shutdown();
  await h.clock.advance(5_000);
  await closing;
  assert.equal(running.cancels + stuck.cancels, 2);
  assert.equal(fs.existsSync(running.savePath), false);
  assert.equal(fs.existsSync(stuck.savePath), false);
  assert.equal(fs.existsSync(finished.savePath), true);
  assert.equal(h.notices.length, 0);
  assert.equal(h.guard.busy(), false);
});

test('退出程序：删除迟迟不成也不会拖住退出', async (t) => {
  const h = setup(t, { unlink: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
  h.start({ kernelDeletes: false }).progress(10);
  let closed = false;
  h.guard.shutdown().then(() => { closed = true; });
  await h.clock.advance(3_000);
  assert.equal(closed, true);
});

// ── 失败通知 ──
function fakeNotifications({ supported = true } = {}) {
  const shown = [];
  class FakeNotification extends EventEmitter {
    static isSupported() { return supported; }
    constructor(options) { super(); this.options = options; }
    show() { shown.push(this); }
  }
  return { FakeNotification, shown };
}

test('失败通知：点击触发重下；系统通知发不出去时改用消息框', () => {
  const { FakeNotification, shown } = fakeNotifications();
  const boxes = [];
  const notify = createFailureNotifier({ Notification: FakeNotification, showMessage: (m) => boxes.push(m), log: () => {} });
  let clicks = 0;
  notify({ title: '下载失败', body: 'x', onClick: () => { clicks++; } });
  shown[0].emit('click');
  assert.equal(clicks, 1);
  assert.equal(boxes.length, 0);
  notify({ title: '下载失败', body: 'y', onClick: null });
  shown[1].emit('click');
  shown[1].emit('failed', {}, 'denied');
  assert.deepEqual(boxes, [{ title: '下载失败', body: 'y' }]);

  const off = fakeNotifications({ supported: false });
  createFailureNotifier({ Notification: off.FakeNotification, showMessage: (m) => boxes.push(m), log: () => {} })({ title: '下载失败', body: 'z', onClick: () => {} });
  assert.equal(off.shown.length, 0);
  assert.equal(boxes.length, 2);
});

// ── 拖出文件的长度核对 ──
test('拖出文件：只有响应带长度且没有压缩时才核对', () => {
  assert.equal(expectedBodyBytes(new Headers({ 'content-length': '12' })), 12);
  assert.equal(expectedBodyBytes(new Headers({ 'content-length': '0' })), 0);
  assert.equal(expectedBodyBytes(new Headers()), null);
  assert.equal(expectedBodyBytes(new Headers({ 'content-length': '12', 'content-encoding': 'gzip' })), null);
  assert.equal(expectedBodyBytes(new Headers({ 'content-length': 'x' })), null);
});

// ── 接线：网页看到 verifiedDownloads 就不再自己核对，两边必须同时在 ──
test('preload 声明 verifiedDownloads，主进程把看护接到主窗口与浏览器面板两个会话', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  assert.match(read('preload.cjs'), /\n {2}app: Object\.freeze\(\{[\s\S]*?verifiedDownloads: true,[\s\S]*?\n {2}\}\),/);
  const main = read('main.cjs');
  assert.match(main, /\.attach\(session\.defaultSession\)/);
  assert.match(main, /\.attach\(session\.fromPartition\(AGENT_BROWSER_PARTITION\)\)/);
  assert.doesNotMatch(main, /\.on\('will-download'/);
});
