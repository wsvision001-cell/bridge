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
  // 退全屏的动画结束由用例显式 emit('leave-full-screen')：不靠真实的事件循环先后，并发负载下也不会偶发
  setFullScreen(v) { this.full = v; }
  hide() { this.hides += 1; this.visible = false; }
  focus() { this.focuses += 1; }
}
function fakeApp() {
  const app = new EventEmitter();
  app.dock = {
    badge: '', bounces: [], cancelled: [], shows: 0, hides: 0,
    show() { this.shows += 1; return Promise.resolve(); },
    hide() { this.hides += 1; },
    setBadge(s) { this.badge = s; },
    bounce(kind) { this.bounces.push(kind); return this.bounces.length; },
    cancelBounce(id) { this.cancelled.push(id); },
  };
  return app;
}
// 计时一律用 node:test 的假时钟（t.mock.timers）推进；异步回调之间用真的 setImmediate 让微任务跑完
const flush = () => new Promise((r) => setImmediate(r));

test('非 macOS：每个入口都不碰 Electron、回 false / null', () => {
  const calls = [];
  const spy = new Proxy({}, { get: (_t, k) => () => { calls.push(k); } });
  assert.equal(macApp.installAppMenu({ Menu: spy, app: spy, platform: 'win32' }), false);
  assert.equal(macApp.trayImage({ nativeImage: spy, platform: 'win32' }), null);
  assert.equal(macApp.panelLogo({ nativeImage: spy, platform: 'win32' }), null);
  assert.equal(macApp.wireStatusItem({ tray: spy, panel: null, onShow() {}, fallback() {}, platform: 'win32' }), false);
  assert.deepEqual(macApp.panelWindowOptions('win32'), {});
  assert.equal(macApp.floatPanel(spy, 'win32'), false);
  assert.equal(macApp.pinLocalTitle, undefined, '本地页标题不再钉死，跟 Windows 一样随页面走');
  const dock = macApp.createDock({ app: spy, platform: 'win32' });
  assert.equal(dock.indicators({ askCount: 3 }), false);
  assert.equal(dock.attention(), false);
  const idle = macApp.watchManualUpdate({ run() { throw new Error('不该跑'); }, platform: 'win32' });
  assert.equal(typeof idle.dispose, 'function');
  idle.dispose();
  assert.deepEqual(calls, []);
});

test('hideWindow：Windows 上就是 hide，全屏也不管', () => {
  const w = new FakeWindow({ visible: true, full: true });
  macApp.hideWindow(w, 'win32');
  assert.equal(w.hides, 1);
  assert.equal(w.full, true);
});

test('hideWindow：macOS 全屏窗口先退全屏、退完再收（不在那个空间留一屏黑）', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = new FakeWindow({ visible: true, full: true });
  macApp.hideWindow(w, 'darwin', { settleMs: 20 });
  assert.equal(w.hides, 0);
  assert.equal(w.full, false);
  t.mock.timers.tick(10);
  assert.equal(w.hides, 0, '动画还没走完');
  w.emit('leave-full-screen');
  assert.equal(w.hides, 1);
  t.mock.timers.tick(30);
  assert.equal(w.hides, 1, '兜底计时不再收第二次');
  const plain = new FakeWindow({ visible: true });
  macApp.hideWindow(plain, 'darwin');
  assert.equal(plain.hides, 1);
});

test('hideWindow：退全屏没回事件也照收', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = new FakeWindow({ visible: true, full: true });
  w.setFullScreen = () => {};   // 动画半路：既没退成也没回事件
  macApp.hideWindow(w, 'darwin', { settleMs: 5 });
  t.mock.timers.tick(4);
  assert.equal(w.hides, 0);
  t.mock.timers.tick(1);
  assert.equal(w.hides, 1);
});

test('hideWindow：窗口在退全屏的动画里被叫回来（cancelHide）→ 到点不再收', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = new FakeWindow({ visible: true, full: true });
  macApp.hideWindow(w, 'darwin', { settleMs: 20 });
  macApp.cancelHide(w);   // 主窗被快捷键 / 程序坞叫回来
  w.emit('leave-full-screen');
  t.mock.timers.tick(40);
  assert.equal(w.hides, 0);
  assert.equal(w.listenerCount('leave-full-screen'), 0, '监听器也摘干净');
});

test('hideWindow：兜底计时走完要把 leave-full-screen 监听摘掉（反复关窗不攒监听器）', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = new FakeWindow({ visible: true, full: true });
  w.setFullScreen = () => {};
  for (let i = 0; i < 3; i += 1) {
    macApp.hideWindow(w, 'darwin', { settleMs: 5 });
    t.mock.timers.tick(5);
  }
  assert.equal(w.hides, 3);
  assert.equal(w.listenerCount('leave-full-screen'), 0);
});

test('hideWindow：连点两次关闭只留一份等待', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = new FakeWindow({ visible: true, full: true });
  w.setFullScreen = () => {};
  macApp.hideWindow(w, 'darwin', { settleMs: 10 });
  macApp.hideWindow(w, 'darwin', { settleMs: 10 });
  assert.equal(w.listenerCount('leave-full-screen'), 1);
  t.mock.timers.tick(30);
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
  const img = macApp.trayImage({ nativeImage: ni, platform: 'darwin' });
  assert.equal(path.basename(ni.loaded[0]), 'BridgeTrayTemplate.png');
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

test('wireStatusItem：左键显示主窗口，右键贴着图标弹面板，再点收起，面板不可用回落原生菜单', () => {
  const tray = new EventEmitter();
  tray.setIgnoreDoubleClickEvents = () => {};
  tray.getBounds = () => ({ x: 900, y: 0, width: 22, height: 24 });
  const opened = [];
  let open = false, fallbacks = 0, panelOk = true, shows = 0;
  const panel = { isOpen: () => open, open(a) { if (!panelOk) return false; opened.push(a); open = true; return true; }, hide() { open = false; } };
  assert.equal(macApp.wireStatusItem({ tray, panel: () => panel, onShow: () => { shows += 1; }, fallback: () => { fallbacks += 1; }, platform: 'darwin' }), true);
  tray.emit('click', {}, { x: 800, y: 0, width: 24, height: 24 });
  assert.equal(shows, 1, '左键 = 显示主窗口');
  assert.deepEqual(opened, [], '左键不弹面板');
  tray.emit('right-click', {}, { x: 800, y: 0, width: 24, height: 24 });
  assert.deepEqual(opened.at(-1), { x: 800, y: 0, width: 24, height: 24 });
  tray.emit('right-click', {}, { x: 800, y: 0, width: 24, height: 24 });
  assert.equal(open, false, '再点一次 = 收起');
  tray.emit('right-click', {}, { x: 0, y: 0, width: 0, height: 0 });   // 没给矩形：问 tray.getBounds()
  assert.deepEqual(opened.at(-1), { x: 900, y: 0, width: 22, height: 24 });
  tray.emit('click', {}, { x: 800, y: 0, width: 24, height: 24 });
  assert.equal(open, false, '面板开着时左键先收面板');
  assert.equal(shows, 2);
  open = false; panelOk = false;
  tray.emit('right-click', {}, { x: 800, y: 0, width: 24, height: 24 });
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

test('createDock：角标跟任务状态走（提问优先、其次运行数）、弹跳、聚焦后停跳', () => {
  const app = fakeApp();
  const dock = macApp.createDock({ app, platform: 'darwin' });
  assert.equal(dock.indicators({ askCount: 2 }), true);
  assert.equal(app.dock.badge, '?');
  dock.indicators({ askCount: 2, runCount: 3, busy: true });
  assert.equal(app.dock.badge, '?', '提问压过运行数');
  dock.indicators({ askCount: 0, runCount: 3, busy: true });
  assert.equal(app.dock.badge, '3');
  dock.indicators({ askCount: 0, runCount: 12, busy: true });
  assert.equal(app.dock.badge, '9+');
  dock.indicators({ askCount: 0, runCount: 0, busy: false });
  assert.equal(app.dock.badge, '');
  assert.equal(dock.attention(), true);
  assert.deepEqual(app.dock.bounces, ['informational']);
  app.emit('browser-window-focus');
  assert.deepEqual(app.dock.cancelled, [1]);
  dock.dispose();
});

test('createDock：程序坞图标始终在——不碰 show / hide，窗口事件也不影响它', () => {
  const app = fakeApp();
  const dock = macApp.createDock({ app, platform: 'darwin' });
  const w = new FakeWindow({ visible: true });
  app.emit('browser-window-created', {}, w);
  w.visible = false; w.emit('hide');
  w.minimized = true; w.emit('minimize');
  assert.equal(app.dock.hides, 0);
  assert.equal(app.dock.shows, 0);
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
  assert.equal(r1.error, undefined, 'manual 不是失败：不带 error');
  await macApp.manualUpdate({ check, set, current: () => state, notify: (n) => notes.push(n) });
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, /1\.1\.0/);
  const none = await macApp.manualUpdate({ check: async () => ({ available: false, current: { version: '1.1.0' }, latest: { version: '1.1.0' } }), set, current: () => state });
  assert.equal(none.state, 'none');
});

test('menubar-icon 的文件名与 nativeImage 的 @2x / Template 约定一致', () => {
  assert.deepEqual(menubarIcon.FILES.map((f) => f.name).sort(), [
    'BridgeTrayTemplate.png', 'BridgeTrayTemplate@2x.png',
  ]);
});

test('watchManualUpdate：macOS 首次延迟后查一次、之后按间隔再查；出错只记日志不中断；dispose 后停', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const logs = [];
  const w = macApp.watchManualUpdate({
    run: async () => { runs += 1; if (runs === 1) throw new Error('网络不通'); },
    log: (m) => logs.push(m), firstDelayMs: 5, everyMs: 10, platform: 'darwin',
  });
  assert.equal(runs, 0, '不在启动路径上立刻查');
  t.mock.timers.tick(4);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  await flush();                       // run 的失败落地、排下一轮
  assert.match(logs[0], /网络不通/);
  t.mock.timers.tick(10);
  assert.equal(runs, 2, '失败后下一轮照查');
  await flush();
  t.mock.timers.tick(10);
  assert.equal(runs, 3);
  await flush();
  w.dispose();
  t.mock.timers.tick(100);
  await flush();
  assert.equal(runs, 3);
});

test('watchManualUpdate：非 macOS 不排任何计时', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const w = macApp.watchManualUpdate({ run: () => { runs += 1; }, firstDelayMs: 1, platform: 'win32' });
  t.mock.timers.tick(15);
  assert.equal(runs, 0);
  w.dispose();
});

test('installDockMenu 与 installAppMenu 多窗口透传：macOS 生效，非 macOS 不碰 Electron', () => {
  const seen = { dock: null, appMenu: null };
  const Menu = { buildFromTemplate: (t) => ({ t }), setApplicationMenu: (m) => { seen.appMenu = m; } };
  const app = {
    setAboutPanelOptions() {},
    dock: { setMenu: (m) => { seen.dock = m; } },
  };
  const tpl = [{ label: '新建窗口' }, { label: '复制当前窗口' }];
  assert.equal(macApp.installDockMenu({ Menu, app, template: tpl, platform: 'win32' }), false);
  assert.equal(seen.dock, null);
  assert.equal(macApp.installDockMenu({ Menu, app, template: [], platform: 'darwin' }), false);
  assert.equal(macApp.installDockMenu({ Menu, app, template: tpl, platform: 'darwin' }), true);
  assert.deepEqual(seen.dock.t, tpl);

  assert.equal(macApp.installAppMenu({
    Menu, app, onQuit() {}, onNewWindow() {}, onDuplicateWindow() {}, windowItems: [{ label: 'Win 1' }], platform: 'darwin',
  }), true);
  assert.equal(seen.appMenu.t[1].label, '文件');
});
