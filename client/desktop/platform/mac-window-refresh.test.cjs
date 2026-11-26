'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const refresh = require('./mac-window-refresh.cjs');

function fakeWin({ visible = true, minimized = false, wco = true } = {}) {
  const w = new EventEmitter();
  const wc = { invalidations: 0, destroyed: false, invalidate() { this.invalidations += 1; }, isDestroyed() { return this.destroyed; } };
  Object.assign(w, {
    __hasWco: wco, webContents: wc, destroyed: false,
    isDestroyed() { return this.destroyed; }, isVisible() { return visible; }, isMinimized() { return minimized; },
  });
  return w;
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('非 macOS：回 null、不挂任何监听', () => {
  const pm = new EventEmitter();
  assert.equal(refresh.install({ getWindow: () => null, powerMonitor: pm, platform: 'win32' }), null);
  assert.equal(pm.listenerCount('resume'), 0);
  assert.equal(pm.listenerCount('unlock-screen'), 0);
});

test('窗口 show：立刻重绘一次，稍后补一次', async () => {
  const w = fakeWin();
  const r = refresh.install({ getWindow: () => w, powerMonitor: new EventEmitter(), platform: 'darwin', lateMs: 5 });
  r.watch(w);
  w.emit('show');
  assert.equal(w.webContents.invalidations, 1);
  await tick(20);
  assert.equal(w.webContents.invalidations, 2);
  r.dispose();
});

test('解锁 / 从睡眠恢复：同样重绘', () => {
  const w = fakeWin();
  const pm = new EventEmitter();
  const r = refresh.install({ getWindow: () => w, powerMonitor: pm, platform: 'darwin', lateMs: 1000 });
  pm.emit('unlock-screen');
  pm.emit('resume');
  assert.equal(w.webContents.invalidations, 2);
  r.dispose();
});

test('只管自绘窗控接管的窗口：系统标题栏窗口、没有主窗口都不动', () => {
  const pm = new EventEmitter();
  const plain = fakeWin({ wco: false });
  const r = refresh.install({ getWindow: () => plain, powerMonitor: pm, platform: 'darwin', lateMs: 1000 });
  pm.emit('resume');
  assert.equal(plain.webContents.invalidations, 0);
  r.dispose();
  const none = refresh.install({ getWindow: () => null, powerMonitor: pm, platform: 'darwin', lateMs: 1000 });
  assert.doesNotThrow(() => pm.emit('resume'));
  none.dispose();
});

test('藏着 / 最小化 / 已销毁的窗口不重绘；补的那一次遇到窗口被换掉也不重绘旧窗口', async () => {
  assert.equal(refresh.repaint(fakeWin({ visible: false })), false);
  assert.equal(refresh.repaint(fakeWin({ minimized: true })), false);
  const dead = fakeWin(); dead.destroyed = true;
  assert.equal(refresh.repaint(dead), false);
  assert.equal(refresh.repaint(null), false);
  const gone = fakeWin(); gone.webContents.destroyed = true;
  assert.equal(refresh.repaint(gone), false);

  let current = fakeWin();
  const old = current;
  const pm = new EventEmitter();
  const r = refresh.install({ getWindow: () => current, powerMonitor: pm, platform: 'darwin', lateMs: 5 });
  pm.emit('resume');
  current = fakeWin();
  await tick(20);
  assert.equal(old.webContents.invalidations, 1);
  r.dispose();
});

test('dispose：摘监听、取消补画', async () => {
  const w = fakeWin();
  const pm = new EventEmitter();
  const r = refresh.install({ getWindow: () => w, powerMonitor: pm, platform: 'darwin', lateMs: 5 });
  r.watch(w);
  pm.emit('resume');
  r.dispose();
  await tick(20);
  assert.equal(w.webContents.invalidations, 1);
  assert.equal(pm.listenerCount('resume'), 0);
  assert.equal(w.listenerCount('show'), 0);
});
