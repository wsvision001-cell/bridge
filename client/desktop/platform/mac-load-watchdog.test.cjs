'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dog = require('./mac-load-watchdog.cjs');

function fakeWc({ stuck = true } = {}) {
  const wc = {
    loads: [], stops: 0, stuck, dead: false, handlers: {},
    loadURL(url, options) { wc.loads.push([url, options]); return Promise.resolve(); },
    stop() { wc.stops += 1; },
    isDestroyed: () => wc.dead,
    isLoadingMainFrame: () => wc.stuck,
    isWaitingForResponse: () => wc.stuck,
    once(ev, fn) { wc.handlers[ev] = fn; },
  };
  return wc;
}

function harness(opts = {}) {
  let t = 1000;
  const logs = [];
  const app = { on(ev, fn) { app.fn = fn; }, removeListener() { app.fn = null; } };
  const w = dog.install({
    app, platform: 'darwin', log: (m) => logs.push(m), now: () => t,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {}, ...opts,
  });
  return { w, app, logs, advance: (ms) => { t += ms; }, step(ms) { t += ms; w.tick(); } };
}

test('非 macOS：不装', () => {
  const app = { on() { throw new Error('不该接事件'); } };
  assert.equal(dog.install({ app, platform: 'win32' }), null);
});

test('due：卡过按宽限，没卡过按长时限，重发次数有上限', () => {
  const entry = { at: 100, retries: 0 };
  assert.equal(dog.due(entry, { now: 100 + dog.HARD_MS - 1 }), false);
  assert.equal(dog.due(entry, { now: 100 + dog.HARD_MS }), true);
  assert.equal(dog.due(entry, { now: 5000 + dog.GRACE_MS - 1, stalledAt: 5000 }), false);
  assert.equal(dog.due(entry, { now: 5000 + dog.GRACE_MS, stalledAt: 5000 }), true);
  // 发起之前的那次卡顿不算
  assert.equal(dog.due({ at: 6000, retries: 0 }, { now: 6000 + dog.GRACE_MS, stalledAt: 5000 }), false);
  assert.equal(dog.due({ at: 100, retries: dog.MAX_RETRIES }, { now: 1e9 }), false);
  assert.equal(dog.due(null, { now: 1e9 }), false);
});

test('主进程被卡过之后还在等响应：stop 再重发同一个地址（带原来的选项）', () => {
  const h = harness();
  const wc = fakeWc();
  h.app.fn({}, { webContents: wc });
  wc.loadURL('file:///boot.html?lang=zh', { extra: 1 });
  assert.equal(wc.loads.length, 1);
  h.step(1000);                       // 正常心跳
  assert.equal(wc.stops, 0);
  h.step(50000);                      // 钥匙串弹窗卡了 50 秒
  assert.equal(wc.stops, 0, '刚卡完先宽限');
  h.step(1000); h.step(1000);
  assert.equal(wc.stops, 0);
  h.step(1000);                       // 宽限到了
  assert.equal(wc.stops, 1);
  assert.deepEqual(wc.loads[1], ['file:///boot.html?lang=zh', { extra: 1 }]);
  assert.match(h.logs[0], /重新加载（第 1 次）/);
});

test('加载正常回来了：不动', () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  wc.loadURL('http://server/');
  h.step(50000);
  wc.stuck = false;
  for (let i = 0; i < 40; i += 1) h.step(1000);
  assert.equal(wc.stops, 0);
  assert.equal(wc.loads.length, 1);
});

test('没卡过的慢加载：到长时限才重发；同一个地址最多重发 MAX_RETRIES 次', () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  wc.loadURL('http://server/');
  for (let i = 0; i < 29; i += 1) h.step(1000);
  assert.equal(wc.stops, 0);
  h.step(1000);
  assert.equal(wc.stops, 1);
  for (let i = 0; i < 200; i += 1) h.step(1000);
  assert.equal(wc.stops, dog.MAX_RETRIES);
  // 换了地址重新计数
  wc.loadURL('http://server/other');
  for (let i = 0; i < 31; i += 1) h.step(1000);
  assert.equal(wc.stops, dog.MAX_RETRIES + 1);
});

test('后来又发起了别的加载：重发的是最新那个', () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  wc.loadURL('file:///boot.html');
  h.step(50000);
  h.advance(10);
  wc.loadURL('http://server/');       // 卡完之后启动流程发起的新加载
  h.step(1000); h.step(1000); h.step(1000);
  assert.equal(wc.stops, 0, '卡顿发生在这次加载之前，不按宽限算');
  for (let i = 0; i < 30; i += 1) h.step(1000);
  assert.equal(wc.loads.at(-1)[0], 'http://server/');
});

test('窗口没了：不再碰它；同一个 webContents 只包一次；dispose 收干净', () => {
  const h = harness();
  const wc = fakeWc();
  assert.equal(h.w.watch({ webContents: wc }), true);
  assert.equal(h.w.watch({ webContents: wc }), false);
  assert.equal(h.w.watch(null), false);
  wc.loadURL('http://server/');
  wc.dead = true;
  h.step(60000); h.step(5000);
  assert.equal(wc.stops, 0);
  h.w.dispose();
  assert.equal(h.app.fn, null);
});

test('waiting：对象已销毁或抛错都当没在等', () => {
  assert.equal(dog.waiting(null), false);
  assert.equal(dog.waiting({ isDestroyed: () => true }), false);
  assert.equal(dog.waiting({ isDestroyed: () => { throw new Error('gone'); } }), false);
  assert.equal(dog.waiting(fakeWc()), true);
  assert.equal(dog.waiting(fakeWc({ stuck: false })), false);
});
