'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createTrayMenu, placeMenu, toNativeTemplate, PAD } = require('./tray-menu.cjs');

// 1920×1080、任务栏在下 48px
const WA = { x: 0, y: 0, width: 1920, height: 1032 };
const W = 348, H = 460;
const card = (b) => ({ left: b.x + PAD, top: b.y + PAD, right: b.x + b.width - PAD, bottom: b.y + b.height - PAD });

test('任务栏在下：卡片底边贴着工作区底边、横向以光标为中心', () => {
  const b = placeMenu({ cursor: { x: 1000, y: 1060 }, workArea: WA, width: W, height: H });
  assert.equal(card(b).bottom, 1032 - 6);
  assert.equal(b.x, 1000 - W / 2);
});

test('光标贴屏幕右缘：卡片整体夹回工作区', () => {
  const b = placeMenu({ cursor: { x: 1910, y: 1060 }, workArea: WA, width: W, height: H });
  assert.equal(card(b).right, 1920 - 6);
  assert.ok(card(b).bottom <= 1032);
});

test('任务栏在上 / 在右', () => {
  const top = placeMenu({ cursor: { x: 800, y: 10 }, workArea: { x: 0, y: 48, width: 1920, height: 1032 }, width: W, height: H });
  assert.equal(card(top).top, 48 + 6);
  const right = placeMenu({ cursor: { x: 1900, y: 600 }, workArea: { x: 0, y: 0, width: 1860, height: 1080 }, width: W, height: H });
  assert.equal(card(right).right, 1860 - 6);
});

test('第二块屏（负坐标）也按那块屏的工作区夹', () => {
  const wa = { x: -1280, y: 0, width: 1280, height: 984 };
  const b = placeMenu({ cursor: { x: -1275, y: 1000 }, workArea: wa, width: W, height: H });
  assert.equal(card(b).left, -1280 + 6);
  assert.equal(card(b).bottom, 984 - 6);
});

test('原生兜底：开关→checkbox、分段→同组 radio、动作回传 id 与值', () => {
  const calls = [];
  const model = {
    head: { title: 'bridge 主机', action: 'show', actionLabel: '显示 bridge 主机' },
    alerts: [{ id: 'stop-remote', label: '立即停止远程操作' }],
    sections: [
      { items: [{ id: 'console', label: '服务控制台' }] },
      { items: [
        { id: 'notify', kind: 'toggle', label: '提醒', checked: true },
        { id: 'local-pc', kind: 'segment', label: '本机 Agent', value: 'observe', options: [{ value: 'off', label: '关闭' }, { value: 'observe', label: '观察' }] },
      ] },
    ],
    quit: { id: 'quit', label: '退出' },
  };
  const items = toNativeTemplate(model, (id, value) => calls.push([id, value]));
  assert.deepEqual(items.map((i) => i.type || i.label), [
    '显示 bridge 主机', '立即停止远程操作', 'separator', '服务控制台', 'separator', 'checkbox', 'radio', 'radio', 'separator', '退出',
  ]);
  const toggle = items.find((i) => i.type === 'checkbox');
  toggle.click();
  const radios = items.filter((i) => i.type === 'radio');
  assert.equal(radios[1].checked, true);
  radios[0].click();
  assert.deepEqual(calls, [['notify', false], ['local-pc', 'off']]);
});

// —— 面板窗口的摆放与入场方向（假 BrowserWindow / screen / ipcMain）——
function fakeShell(extra = {}) {
  const { EventEmitter } = require('node:events');
  const ipcMain = new EventEmitter();
  const wins = [];
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts; this.visible = false; this.bounds = null; this.sent = [];
      this.webContents = Object.assign(new EventEmitter(), {
        send: (ch, ...args) => this.sent.push([ch, ...args]),
        setWindowOpenHandler() {},
      });
      wins.push(this);
    }
    setAlwaysOnTop() {}
    loadFile() { this.loaded = true; return Promise.resolve(); }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    show() { this.visible = true; }
    focus() {}
    hide() { this.visible = false; }
    setContentBounds(b) { this.bounds = b; }
    getContentBounds() { return this.bounds; }
    destroy() {}
  }
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const screen = {
    getCursorScreenPoint: () => ({ x: 700, y: 900 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 860 } }),
    getDisplayMatching: () => ({ workArea }),
  };
  const { createTrayMenu } = require('./tray-menu.cjs');
  const menu = createTrayMenu({ BrowserWindow, screen, ipcMain, buildModel: () => ({}), onAction() {}, ...extra });
  const showWith = (anchor) => {
    menu.open(anchor);
    const w = wins.at(-1);
    w.webContents.emit('did-finish-load');
    const seq = w.sent.filter(([ch]) => ch === 'tray-menu:model').at(-1)[1].seq;
    ipcMain.emit('tray-menu:size', { sender: w.webContents }, { seq, height: 300 });
    return w;
  };
  return { menu, showWith, wins };
}

test('createTrayMenu：带菜单栏图标矩形打开 = 贴着图标下沿、从上往下展开', () => {
  const { menu, showWith } = fakeShell();
  const w = showWith({ x: 1200, y: 0, width: 24, height: 24 });
  assert.equal(w.visible, true);
  assert.equal(w.bounds.x + w.bounds.width / 2, 1212);
  assert.equal(w.bounds.y + PAD, 25 + 4);
  assert.deepEqual(w.sent.find(([ch]) => ch === 'tray-menu:enter'), ['tray-menu:enter', { from: 'top' }]);
  menu.dispose();
});

test('createTrayMenu：不带矩形（Windows 右键）照旧按光标贴任务栏、入场不带参数', () => {
  const { menu, showWith } = fakeShell();
  const w = showWith();
  assert.deepEqual(w.bounds, placeMenu({ cursor: { x: 700, y: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 860 }, width: w.bounds.width, height: 300 + PAD * 2 }));
  assert.deepEqual(w.sent.find(([ch]) => ch === 'tray-menu:enter'), ['tray-menu:enter']);
  menu.dispose();
});

test('createTrayMenu：面板窗口建好、开始加载之前交给 onWindow（macOS 的加载看门狗要在第一次加载前接上）', () => {
  const seen = [];
  const { menu, wins } = fakeShell({ onWindow: (w) => seen.push(w.loaded === true) });
  menu.open({ x: 1200, y: 0, width: 24, height: 24 });
  assert.deepEqual(seen, [false]);
  assert.equal(wins.at(-1).loaded, true);
  menu.dispose();
});

test('托盘面板生命周期：收起后立即开启后台节流，闲置到期自动销毁进程，再次打开无缝重建', async () => {
  const wins = [];
  class FakeTrayWin extends EventEmitter {
    constructor(opts) {
      super();
      this.destroyed = false;
      this.visible = false;
      this.throttled = Boolean(opts.webPreferences?.backgroundThrottling);
      this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height };
      this.webContents = new EventEmitter();
      this.webContents.send = () => {};
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.setBackgroundThrottling = (v) => { this.throttled = Boolean(v); };
      wins.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible && !this.destroyed; }
    setAlwaysOnTop() {}
    setContentBounds(b) { this.bounds = { ...b }; }
    getContentBounds() { return { ...this.bounds }; }
    show() { this.visible = true; }
    focus() {}
    hide() { this.visible = false; }
    loadFile() {
      queueMicrotask(() => { if (!this.destroyed) this.webContents.emit('did-finish-load'); });
      return Promise.resolve();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }
  const ipcMain = new EventEmitter();
  const screen = {
    getCursorScreenPoint: () => ({ x: 900, y: 1050 }),
    getDisplayNearestPoint: () => ({ workArea: WA }),
  };
  const menu = createTrayMenu({
    BrowserWindow: FakeTrayWin,
    screen,
    ipcMain,
    buildModel: () => ({ head: { title: 'Bridge' }, sections: [] }),
    onAction: () => {},
    idleDestroyMs: 50,
  });
  try {
    assert.equal(menu.open(), true);
    assert.equal(menu.isAlive(), true);
    assert.equal(wins.length, 1);
    assert.equal(wins[0].throttled, false);

    menu.hide();
    assert.equal(wins[0].throttled, true, '隐藏后应开启后台节流');

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(menu.isAlive(), false, '闲置超时后应销毁隐藏的托盘窗口');
    assert.equal(wins[0].isDestroyed(), true);

    // 过防重开窗口（220ms）后再次打开：自动新建
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(menu.open(), true);
    assert.equal(menu.isAlive(), true);
    assert.equal(wins.length, 2);
  } finally {
    menu.dispose();
  }
});
