'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const macApp = require('./mac-app.cjs');
const menubarIcon = require('./menubar-icon.cjs');

// —— 假的 Electron 对象 ——
function fakeImage(reps = []) {
  return {
    reps, template: false,
    isEmpty() { return this.reps.length === 0; },
    addRepresentation(r) { this.reps.push(r); },
    setTemplateImage(v) { this.template = v; },
  };
}
const fakeNativeImage = () => ({
  loaded: [],
  createFromPath(file) { this.loaded.push(file); return fakeImage([{ file }]); },
  createEmpty() { return fakeImage(); },
  createFromBuffer(buf) { return fakeImage([{ buf }]); },
});
class FakeWindow extends EventEmitter {
  constructor(o = {}) {
    super();
    Object.assign(this, { visible: false, minimized: false, focusable: true, top: false, focused: false, destroyed: false, full: false, hides: 0, focuses: 0 }, o);
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
  isFocusable() { return this.focusable; }
  isAlwaysOnTop() { return this.top; }
  isFocused() { return this.focused; }
  isFullScreen() { return this.full; }
  setFullScreen(v) { this.full = v; if (!v) setImmediate(() => this.emit('leave-full-screen')); }
  hide() { this.hides += 1; this.visible = false; }
  focus() { this.focuses += 1; }
}
function fakeApp() {
  const app = new EventEmitter();
  app.dock = {
    visible: true, badge: '', bounces: [], cancelled: [], shows: 0, hides: 0,
    isVisible() { return this.visible; },
    show() { this.shows += 1; this.visible = true; return Promise.resolve(); },
    hide() { this.hides += 1; this.visible = false; },
    setBadge(s) { this.badge = s; },
    bounce(kind) { this.bounces.push(kind); return this.bounces.length; },
    cancelBounce(id) { this.cancelled.push(id); },
  };
  return app;
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('非 macOS：每个入口都不碰 Electron、回 false / null', () => {
  const calls = [];
  const spy = new Proxy({}, { get: (_t, k) => () => { calls.push(k); } });
  assert.equal(macApp.installAppMenu({ Menu: spy, app: spy, platform: 'win32' }), false);
  assert.equal(macApp.trayImage({ nativeImage: spy, platform: 'win32' }), null);
  assert.equal(macApp.panelLogo({ nativeImage: spy, platform: 'win32' }), null);
  assert.equal(macApp.wireStatusItem({ tray: spy, panel: null, fallback() {}, platform: 'win32' }), false);
  assert.deepEqual(macApp.panelWindowOptions('win32'), {});
  assert.equal(macApp.floatPanel(spy, 'win32'), false);
  assert.equal(macApp.pinLocalTitle(spy, 'win32'), false);
  const dock = macApp.createDock({ app: spy, BrowserWindow: spy, platform: 'win32' });
  assert.equal(dock.indicators({ askCount: 3 }), false);
  assert.equal(dock.attention(), false);
  assert.deepEqual(calls, []);
});

test('hideWindow：Windows 上就是 hide，全屏也不管', () => {
  const w = new FakeWindow({ visible: true, full: true });
  macApp.hideWindow(w, 'win32');
  assert.equal(w.hides, 1);
  assert.equal(w.full, true);
});

test('hideWindow：macOS 全屏窗口先退全屏、退完再收（不在那个空间留一屏黑）', async () => {
  const w = new FakeWindow({ visible: true, full: true });
  macApp.hideWindow(w, 'darwin', { settleMs: 20 });
  assert.equal(w.hides, 0);
  assert.equal(w.full, false);
  await tick(10);
  assert.equal(w.hides, 1);
  await tick(30);
  assert.equal(w.hides, 1, '兜底计时不再收第二次');
  const plain = new FakeWindow({ visible: true });
  macApp.hideWindow(plain, 'darwin');
  assert.equal(plain.hides, 1);
});

test('hideWindow：退全屏没回事件也照收', async () => {
  const w = new FakeWindow({ visible: true, full: true });
  w.setFullScreen = () => {};   // 动画半路：既没退成也没回事件
  macApp.hideWindow(w, 'darwin', { settleMs: 5 });
  await tick(20);
  assert.equal(w.hides, 1);
});

test('installAppMenu：macOS 装上应用菜单与关于面板', () => {
  const seen = {};
  const Menu = { buildFromTemplate: (t) => ({ t }), setApplicationMenu: (m) => { seen.menu = m; } };
  const app = { setAboutPanelOptions: (o) => { seen.about = o; } };
  assert.equal(macApp.installAppMenu({ Menu, app, onQuit() {}, version: '1.2.3', platform: 'darwin' }), true);
  assert.equal(seen.menu.t[0].label, 'Bridge');
  assert.equal(seen.about.applicationVersion, '1.2.3');
});

test('trayImage：读提交的模板 PNG，并标成模板图', () => {
  const ni = fakeNativeImage();
  const img = macApp.trayImage({ nativeImage: ni, variant: 'attention', platform: 'darwin' });
  assert.equal(path.basename(ni.loaded[0]), 'BridgeTrayAttentionTemplate.png');
  assert.equal(img.template, true);
});

test('trayImage：包里缺文件时就地画 1x / 2x 两份', () => {
  const ni = fakeNativeImage();
  const img = macApp.trayImage({ nativeImage: ni, dir: path.join(os.tmpdir(), 'bridge-no-such-dir-' + process.pid), platform: 'darwin' });
  assert.deepEqual(ni.loaded, []);
  assert.deepEqual(img.reps.map((r) => r.scaleFactor), [1, 2]);
  assert.ok(img.reps.every((r) => Buffer.isBuffer(r.buffer)));
  assert.equal(img.template, true);
});

test('panelLogo：macOS 画一枚墨底月桥标记', () => {
  const img = macApp.panelLogo({ nativeImage: fakeNativeImage(), platform: 'darwin' });
  assert.ok(Buffer.isBuffer(img.reps[0].buf));
  assert.deepEqual([...img.reps[0].buf.subarray(1, 4)].map((c) => String.fromCharCode(c)).join(''), 'PNG');
});

test('wireStatusItem：左右键都贴着图标弹面板，再点收起，面板不可用回落原生菜单', () => {
  const tray = new EventEmitter();
  tray.setIgnoreDoubleClickEvents = () => {};
  tray.getBounds = () => ({ x: 900, y: 0, width: 22, height: 24 });
  const opened = [];
  let open = false, fallbacks = 0, panelOk = true;
  const panel = { isOpen: () => open, open(a) { if (!panelOk) return false; opened.push(a); open = true; return true; }, hide() { open = false; } };
  assert.equal(macApp.wireStatusItem({ tray, panel: () => panel, fallback: () => { fallbacks += 1; }, platform: 'darwin' }), true);
  tray.emit('click', {}, { x: 800, y: 0, width: 24, height: 24 });
  assert.deepEqual(opened.at(-1), { x: 800, y: 0, width: 24, height: 24 });
  tray.emit('click', {}, { x: 800, y: 0, width: 24, height: 24 });
  assert.equal(open, false, '再点一次 = 收起');
  tray.emit('right-click', {}, { x: 0, y: 0, width: 0, height: 0 });   // 没给矩形：问 tray.getBounds()
  assert.deepEqual(opened.at(-1), { x: 900, y: 0, width: 22, height: 24 });
  open = false; panelOk = false;
  tray.emit('click', {}, { x: 800, y: 0, width: 24, height: 24 });
  assert.equal(fallbacks, 1);
});

test('panelWindowOptions / floatPanel：macOS 是能浮在全屏幕应用上的 NSPanel', () => {
  assert.deepEqual(macApp.panelWindowOptions('darwin'), { type: 'panel' });
  let args = null;
  assert.equal(macApp.floatPanel({ setVisibleOnAllWorkspaces: (...a) => { args = a; } }, 'darwin'), true);
  assert.equal(args[0], true);
  assert.equal(args[1].visibleOnFullScreen, true);
  assert.equal(args[1].skipTransformProcessType, true);
});

test('pinLocalTitle：本地页的标题钉成应用名，服务端页面不管', () => {
  const w = new FakeWindow();
  let url = 'file:///app/boot.html', title = '';
  w.webContents = { getURL: () => url };
  w.setTitle = (s) => { title = s; };
  assert.equal(macApp.pinLocalTitle(w, 'darwin'), true);
  let prevented = false;
  w.emit('page-title-updated', { preventDefault: () => { prevented = true; } }, '连接 bridge 服务器');
  assert.equal(prevented, true);
  assert.equal(title, 'Bridge');
  url = 'http://192.168.1.20:8787/';
  prevented = false;
  w.emit('page-title-updated', { preventDefault: () => { prevented = true; } }, 'x');
  assert.equal(prevented, false);
});

test('createDock：角标、弹跳、聚焦后停跳', () => {
  const app = fakeApp();
  const dock = macApp.createDock({ app, BrowserWindow: { getAllWindows: () => [] }, platform: 'darwin' });
  assert.equal(dock.indicators({ askCount: 2 }), true);
  assert.equal(app.dock.badge, '2');
  dock.indicators({ askCount: 0 });
  assert.equal(app.dock.badge, '');
  assert.equal(dock.attention(), true);
  assert.deepEqual(app.dock.bounces, ['informational']);
  app.emit('browser-window-focus');
  assert.deepEqual(app.dock.cancelled, [1]);
  dock.dispose();
});

test('createDock：窗口都收起 → 稍后藏程序坞；窗口一出来 → 立刻露面并把它请回前面', async () => {
  const app = fakeApp();
  const windows = [];
  const dock = macApp.createDock({ app, BrowserWindow: { getAllWindows: () => windows }, platform: 'darwin', hideDelayMs: 5 });
  const main = new FakeWindow({ visible: true });
  const host = new FakeWindow({ visible: true, focusable: false });   // 屏幕外渲染宿主不算
  windows.push(main, host);
  app.emit('browser-window-created', {}, main);
  app.emit('browser-window-created', {}, host);

  main.visible = false; main.emit('hide');
  assert.equal(app.dock.hides, 0, '不立刻藏：换窗时不闪');
  await tick(20);
  assert.equal(app.dock.visible, false);

  main.visible = true; main.focused = true; main.emit('show');
  await tick(5);
  assert.equal(app.dock.shows, 1);
  assert.equal(main.focuses, 1);

  // 藏的计时还没到窗口就回来了：不藏
  main.visible = false; main.emit('hide');
  main.visible = true; main.emit('show');
  await tick(20);
  assert.equal(app.dock.hides, 1);
  dock.dispose();
});

test('createDock：最小化的窗口留着程序坞（不然点不回来）', async () => {
  const app = fakeApp();
  const main = new FakeWindow({ visible: true });
  const dock = macApp.createDock({ app, BrowserWindow: { getAllWindows: () => [main] }, platform: 'darwin', hideDelayMs: 5 });
  app.emit('browser-window-created', {}, main);
  main.visible = false; main.minimized = true; main.emit('minimize');
  await tick(20);
  assert.equal(app.dock.hides, 0);
  dock.dispose();
});

test('manualUpdate：有新版 → manual 状态 + 同一版只通知一次；没新版 → none；从不下载', async () => {
  let state = { state: 'none' };
  const notes = [];
  const set = (next) => { state = next; return state; };
  const check = async () => ({ available: true, current: { version: '1.0.0' }, latest: { version: '1.1.0', url: 'https://example.invalid/setup.exe' } });
  const r1 = await macApp.manualUpdate({ check, set, current: () => state, notify: (n) => notes.push(n) });
  assert.equal(r1.state, 'manual');
  assert.equal(r1.version, '1.1.0');
  assert.match(r1.message, /请手动替换新版应用/);
  assert.equal(r1.file, undefined);
  await macApp.manualUpdate({ check, set, current: () => state, notify: (n) => notes.push(n) });
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, /1\.1\.0/);
  const none = await macApp.manualUpdate({ check: async () => ({ available: false, current: { version: '1.1.0' }, latest: { version: '1.1.0' } }), set, current: () => state });
  assert.equal(none.state, 'none');
});

test('menubar-icon 的文件名与 nativeImage 的 @2x / Template 约定一致', () => {
  assert.deepEqual(menubarIcon.FILES.map((f) => f.name).sort(), [
    'BridgeTrayAttentionTemplate.png', 'BridgeTrayAttentionTemplate@2x.png', 'BridgeTrayTemplate.png', 'BridgeTrayTemplate@2x.png',
  ]);
});
