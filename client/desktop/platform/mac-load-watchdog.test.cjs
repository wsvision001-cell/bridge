'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const dog = require('./mac-load-watchdog.cjs');

const abortError = () => Object.assign(new Error('ERR_ABORTED (-3) loading'), { errno: -3, code: 'ERR_ABORTED' });

// 假 webContents：loadURL 的 Promise 跟 Electron 一样——被 stop() 或新的导航顶掉时以 -3 结束，载完（finish）才兑现
function fakeWc({ stuck = true } = {}) {
  const wc = new EventEmitter();
  Object.assign(wc, {
    loads: [], stops: 0, stuck, dead: false, url: '', inflight: null,
    loadURL(url, options) {
      wc.loads.push([url, options]);
      if (wc.inflight) wc.inflight.reject(abortError());
      return new Promise((resolve, reject) => { wc.inflight = { resolve, reject }; });
    },
    stop() {
      wc.stops += 1;
      if (wc.inflight) { wc.inflight.reject(abortError()); wc.inflight = null; }
    },
    // 页面真的回来了：提交地址、载完
    finish(url = wc.loads.at(-1)?.[0] || 'file:///x') {
      wc.stuck = false;
      wc.url = url;
      wc.emit('did-navigate');
      wc.emit('did-finish-load');
      if (wc.inflight) { wc.inflight.resolve(); wc.inflight = null; }
    },
    fail(error) { if (wc.inflight) { wc.inflight.reject(error); wc.inflight = null; } },
    getURL: () => wc.url,
    isDestroyed: () => wc.dead,
    isLoadingMainFrame: () => wc.stuck,
    isWaitingForResponse: () => wc.stuck,
  });
  return wc;
}

function harness(opts = {}) {
  let t = 1000;
  const logs = [];
  const timers = { started: 0, cleared: 0 };
  const power = new EventEmitter();
  const w = dog.install({
    platform: 'darwin', log: (m) => logs.push(m), now: () => t, powerMonitor: power,
    setIntervalFn: () => { timers.started += 1; return { unref() {} }; }, clearIntervalFn: () => { timers.cleared += 1; }, ...opts,
  });
  return { w, logs, power, timers, advance: (ms) => { t += ms; }, step(ms) { t += ms; w.tick(); },
    // 正常心跳下走一段时间（每拍 1 秒，不会被当成主进程被卡）
    run(ms) { for (let i = 0; i < ms; i += 1000) { t += 1000; w.tick(); } } };
}

const flush = () => new Promise((r) => setImmediate(r));

test('非 macOS：不装', () => {
  assert.equal(dog.install({ platform: 'win32' }), null);
  assert.equal(dog.install({ platform: 'linux' }), null);
});

test('decide：卡过按宽限，没卡过按长时限，次数用完 = 放弃', () => {
  const entry = { at: 100, retries: 0 };
  assert.equal(dog.decide(entry, { now: 100 + dog.HARD_MS - 1 }), 'wait');
  assert.equal(dog.decide(entry, { now: 100 + dog.HARD_MS }), 'retry');
  assert.equal(dog.decide(entry, { now: 5000 + dog.GRACE_MS - 1, stalledAt: 5000 }), 'wait');
  assert.equal(dog.decide(entry, { now: 5000 + dog.GRACE_MS, stalledAt: 5000 }), 'retry');
  // 发起之前的那次卡顿不算
  assert.equal(dog.decide({ at: 6000, retries: 0 }, { now: 6000 + dog.GRACE_MS, stalledAt: 5000 }), 'wait');
  assert.equal(dog.decide({ at: 100, retries: dog.MAX_RETRIES }, { now: 100 + dog.HARD_MS - 1 }), 'wait');
  assert.equal(dog.decide({ at: 100, retries: dog.MAX_RETRIES }, { now: 100 + dog.HARD_MS }), 'giveup');
  assert.equal(dog.decide(null, { now: 1e9 }), 'wait');
});

test('不再挂 browser-window-created：只看显式 watch 的壳窗口（agent 浏览器窗口碰不到）', () => {
  const app = { on() { throw new Error('不该接 app 的事件'); } };
  const w = dog.install({ app, platform: 'darwin', setIntervalFn: () => ({}), clearIntervalFn: () => {} });
  assert.ok(w);
  w.dispose();
});

test('主进程被卡过之后还在等响应：stop 再重发同一个地址（带原来的选项）', () => {
  const h = harness();
  const wc = fakeWc();
  assert.equal(h.w.watch({ webContents: wc }, { name: 'main' }), true);
  wc.loadURL('file:///boot.html?lang=zh', { extra: 1 }).catch(() => {});
  h.step(1000);                       // 正常心跳
  assert.equal(wc.stops, 0);
  h.step(50000);                      // 钥匙串弹窗卡了 50 秒
  assert.equal(wc.stops, 0, '刚卡完先宽限');
  h.step(1000); h.step(1000);
  assert.equal(wc.stops, 0);
  h.step(1000);                       // 宽限到了
  assert.equal(wc.stops, 1);
  assert.deepEqual(wc.loads[1], ['file:///boot.html?lang=zh', { extra: 1 }]);
  assert.match(h.logs[0], /main 页面加载一直没有响应，重新加载（第 1 次）/);
});

test('原来那次 loadURL 不以 -3 结束：跟着重发那次的结果走（调用方的重试 / 兜底亮窗不被打断）', async () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  let settled = null;
  wc.loadURL('http://server/').then(() => { settled = 'ok'; }, (e) => { settled = e; });
  h.step(50000); h.step(3000);        // 卡过 + 宽限 → 第 1 次重发
  await flush();
  assert.equal(settled, null, '重发还没回来：原 Promise 继续等，不报 -3');
  h.run(30000);                       // 第 1 次重发也没回来 → 第 2 次
  assert.equal(wc.stops, 2);
  await flush();
  assert.equal(settled, null);
  wc.finish();
  await flush();
  assert.equal(settled, 'ok');
});

test('重发那次真失败了：原 Promise 带着那次的错误结束（不是 -3）', async () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  let err = null;
  wc.loadURL('http://server/').catch((e) => { err = e; });
  h.step(50000); h.step(3000);
  wc.fail(Object.assign(new Error('ERR_CONNECTION_REFUSED'), { errno: -102 }));
  await flush();
  assert.equal(err.errno, -102);
});

test('调用方自己发起的新导航顶掉旧的：旧的照常报 -3（那是调用方要知道的）', async () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  let err = null;
  wc.loadURL('file:///boot.html').catch((e) => { err = e; });
  wc.loadURL('http://server/').catch(() => {});
  await flush();
  assert.equal(err.errno, -3);
});

test('页面提交过导航以后永久收手：之后的刷新 / 登录跳转再慢、再卡也不碰，loadURL 还原', async () => {
  const h = harness();
  const wc = fakeWc();
  const own = wc.loadURL;
  h.w.watch({ webContents: wc });
  assert.notEqual(wc.loadURL, own, '接管期间包了一层');
  wc.loadURL('file:///boot.html').catch(() => {});
  h.step(1000);
  wc.finish();
  assert.equal(wc.loadURL, own, '收手后还原');
  assert.equal(h.w.size(), 0);
  assert.equal(h.timers.cleared, 1, '没有窗口可看了，心跳停掉');
  // 很久以后页面里自己跳转，一直在等响应，中间主进程还被卡过
  wc.stuck = true;
  wc.loadURL('http://server/login').catch(() => {});
  for (let i = 0; i < 5; i += 1) h.step(60000);
  assert.equal(wc.stops, 0);
  assert.deepEqual(wc.loads.map((l) => l[0]), ['file:///boot.html', 'http://server/login']);
});

test('事件漏了也以地址为准：getURL 不为空就收手', () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  wc.loadURL('http://server/').catch(() => {});
  wc.url = 'http://server/';           // 提交了，但事件没赶上
  h.step(50000); h.step(5000); h.step(40000);
  assert.equal(wc.stops, 0);
  assert.equal(h.w.size(), 0);
});

test('已经提交过导航的窗口不接', () => {
  const h = harness();
  const wc = fakeWc();
  wc.url = 'http://server/';
  assert.equal(h.w.watch({ webContents: wc }), false);
});

test('合盖休眠 / 唤醒不算主进程被卡：不走短宽限', () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  wc.loadURL('http://server/').catch(() => {});
  h.step(1000);
  h.power.emit('suspend');
  h.step(600000);                      // 睡了十分钟，醒来后定时器先跑了一拍
  h.power.emit('resume');
  h.step(1000); h.step(1000); h.step(1000); h.step(1000);
  assert.equal(wc.stops, 0, '睡着的那段不算卡顿，也不算等待时长');
  for (let i = 0; i < 26; i += 1) h.step(1000);
  assert.equal(wc.stops, 1, '醒来后照长时限算');
});

test('加载正常回来了：不动', () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  wc.loadURL('http://server/').catch(() => {});
  h.step(50000);
  wc.stuck = false;
  for (let i = 0; i < 40; i += 1) h.step(1000);
  assert.equal(wc.stops, 0);
  assert.equal(wc.loads.length, 1);
});

test('没卡过的慢加载：到长时限才重发；次数用完记日志、回调上层、不再碰', () => {
  const h = harness();
  const wc = fakeWc();
  let gaveUp = 0;
  h.w.watch({ webContents: wc }, { name: 'main', onGiveUp: () => { gaveUp += 1; } });
  wc.loadURL('http://server/').catch(() => {});
  for (let i = 0; i < 29; i += 1) h.step(1000);
  assert.equal(wc.stops, 0);
  h.step(1000);
  assert.equal(wc.stops, 1);
  for (let i = 0; i < 200; i += 1) h.step(1000);
  assert.equal(wc.stops, dog.MAX_RETRIES);
  assert.equal(gaveUp, 1);
  assert.match(h.logs.at(-1), /main 页面重新加载 3 次仍没有响应，不再重试/);
  assert.equal(h.w.size(), 0);
});

test('重发后页面载完：回调 onRecovered 一次（主窗口据此兜底亮窗）；没重发过不回调', () => {
  const h = harness();
  const wc = fakeWc();
  let recovered = 0;
  h.w.watch({ webContents: wc }, { onRecovered: () => { recovered += 1; } });
  wc.loadURL('file:///boot.html').catch(() => {});
  h.step(50000); h.step(3000); h.run(30000);
  assert.equal(wc.stops, 2);
  wc.finish();
  assert.equal(recovered, 1);

  const ok = fakeWc();
  let never = 0;
  h.w.watch({ webContents: ok }, { onRecovered: () => { never += 1; } });
  ok.loadURL('file:///boot.html').catch(() => {});
  ok.finish();
  assert.equal(never, 0);
});

test('后来又发起了别的加载：重发的是最新那个', () => {
  const h = harness();
  const wc = fakeWc();
  h.w.watch({ webContents: wc });
  wc.loadURL('file:///boot.html').catch(() => {});
  h.step(50000);
  h.advance(10);
  wc.loadURL('http://server/').catch(() => {});       // 卡完之后启动流程发起的新加载
  h.step(1000); h.step(1000); h.step(1000);
  assert.equal(wc.stops, 0, '卡顿发生在这次加载之前，不按宽限算');
  for (let i = 0; i < 30; i += 1) h.step(1000);
  assert.equal(wc.loads.at(-1)[0], 'http://server/');
});

test('窗口没了：不再碰它；同一个 webContents 只接一次；心跳按需起停；dispose 收干净', () => {
  const h = harness();
  const wc = fakeWc();
  assert.equal(h.timers.started, 0, '没有窗口时不跑心跳');
  assert.equal(h.w.watch({ webContents: wc }), true);
  assert.equal(h.timers.started, 1);
  assert.equal(h.w.watch({ webContents: wc }), false);
  assert.equal(h.w.watch(null), false);
  wc.loadURL('http://server/').catch(() => {});
  wc.dead = true;
  h.step(60000); h.step(5000);
  assert.equal(wc.stops, 0);
  assert.equal(h.w.size(), 0);
  const other = fakeWc();
  h.w.watch({ webContents: other });
  h.w.dispose();
  assert.equal(h.w.size(), 0);
  assert.equal(h.power.listenerCount('suspend') + h.power.listenerCount('resume'), 0);
});

test('waiting / uncommitted：对象已销毁或抛错都当「不归这里管」', () => {
  assert.equal(dog.waiting(null), false);
  assert.equal(dog.waiting({ isDestroyed: () => true }), false);
  assert.equal(dog.waiting({ isDestroyed: () => { throw new Error('gone'); } }), false);
  assert.equal(dog.waiting(fakeWc()), true);
  assert.equal(dog.waiting(fakeWc({ stuck: false })), false);
  assert.equal(dog.uncommitted(fakeWc()), true);
  assert.equal(dog.uncommitted({ isDestroyed: () => false, getURL: () => { throw new Error('x'); } }), false);
  assert.equal(dog.isAbort(abortError()), true);
  assert.equal(dog.isAbort(new Error('x')), false);
});
