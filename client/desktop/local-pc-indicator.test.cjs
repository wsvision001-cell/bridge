'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createLocalPcIndicator } = require('./local-pc-indicator.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeFakeBrowserWindow() {
  const created = [];
  class FakeWin extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.visible = false;
      this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 680, height: opts.height || 64 };
      this.throttled = Boolean(opts.webPreferences?.backgroundThrottling);
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.send = (ch, payload) => { this.sent.push({ ch, payload }); };
      this.webContents.setBackgroundThrottling = (v) => { this.throttled = Boolean(v); };
      created.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible && !this.destroyed; }
    setAlwaysOnTop() {}
    setIgnoreMouseEvents() {}
    setContentProtection() {}
    loadFile() {
      queueMicrotask(() => {
        if (this.destroyed) return;
        this.webContents.emit('did-finish-load');
        this.emit('ready-to-show');
      });
      return Promise.resolve();
    }
    showInactive() { if (!this.destroyed) this.visible = true; }
    moveTop() {}
    hide() { this.visible = false; }
    getContentBounds() { return { ...this.bounds }; }
    setContentBounds(b) { this.bounds = { ...b }; }
    setBounds(b) { this.bounds = { ...b }; }
    getNativeWindowHandle() { const b = Buffer.alloc(8); b.writeBigUInt64LE(12345n, 0); return b; }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }
  return { FakeWin, created };
}

test('状态条与多屏覆盖层：隐藏后开启后台节流，闲置超时彻底销毁释放进程，再次显示自动重建', async () => {
  const { FakeWin, created } = makeFakeBrowserWindow();
  const screen = new EventEmitter();
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 0, width: 2560, height: 1400 } },
    { id: 2, bounds: { x: 2560, y: 0, width: 1920, height: 1080 }, workArea: { x: 2560, y: 0, width: 1920, height: 1040 } },
  ];
  screen.getPrimaryDisplay = () => displays[0];
  screen.getAllDisplays = () => displays;
  screen.getDisplayNearestPoint = () => displays[0];
  screen.screenToDipPoint = (p) => p;
  screen.screenToDipRect = (_w, r) => r;
  screen.dipToScreenRect = (_w, r) => r;
  const ipcMain = new EventEmitter();

  const ind = createLocalPcIndicator({
    BrowserWindow: FakeWin,
    screen,
    ipcMain,
    preload: 'preload.cjs',
    idleDestroyMs: 60,
  });

  try {
    ind.show({ variant: 'local', overlay: true, mode: 'control', title: 'Claude 正在操作' });
    await sleep(10);
    // 1 个状态胶囊 + 2 块显示器的全屏覆盖层 = 3 个窗口
    assert.deepEqual(ind.stats(), { pills: 1, overlays: 2 });
    assert.equal(created.length, 3);
    assert.ok(created.every((w) => w.throttled === false && w.isVisible()));

    // 收起：260ms 淡出后应隐藏并立刻开启后台节流
    ind.hide('local');
    await sleep(280);
    assert.ok(created.every((w) => !w.isVisible() && w.throttled === true), '隐藏后应立即开启后台节流');

    // 再等闲置销毁窗口（60ms）到期：3 个隐藏渲染进程全部销毁归零
    await sleep(90);
    assert.deepEqual(ind.stats(), { pills: 0, overlays: 0 });
    assert.ok(created.every((w) => w.isDestroyed()), '闲置超时后应销毁所有隐藏窗口释放内存');

    // 再次触发（仅状态条、无覆盖层）：自动重建胶囊且不建多余的全屏覆盖层
    ind.show({ variant: 'local', overlay: false, mode: 'observe', title: '只读观察' });
    await sleep(10);
    assert.deepEqual(ind.stats(), { pills: 1, overlays: 0 });
    assert.equal(created.length, 4);
    assert.equal(created[3].isVisible(), true);
    assert.equal(created[3].throttled, false);
  } finally {
    ind.dispose();
  }
});
