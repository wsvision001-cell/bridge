'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const {
  normalizePageKey,
  minSizeForPage,
  buildPageUrl,
  computePageBounds,
  pageKeyForAgentFunc,
  pickBestPageRecord,
  createPageWindowManager,
  syncMainBackgroundThrottling,
} = require('./page-windows.cjs');

test('normalizePageKey accepts builtins, aliases and valid plugin app keys', () => {
  assert.equal(normalizePageKey('claude'), 'claude');
  assert.equal(normalizePageKey('AGY'), 'agy');
  assert.equal(normalizePageKey('vertex'), 'studio');
  assert.equal(normalizePageKey('gemini'), 'studio');
  assert.equal(normalizePageKey('dimensio'), 'harness');
  assert.equal(normalizePageKey('codex'), 'chatgpt');
  assert.equal(normalizePageKey('files'), 'files');
  assert.equal(normalizePageKey('app:my-plugin:board'), 'app:my-plugin:board');

  assert.equal(normalizePageKey(''), '');
  assert.equal(normalizePageKey('home'), '');
  assert.equal(normalizePageKey('settings'), '');
  assert.equal(normalizePageKey('app:bad/id:x'), '');
  assert.equal(normalizePageKey('javascript:alert(1)'), '');
});

test('buildPageUrl encodes page key cleanly', () => {
  assert.equal(buildPageUrl('http://127.0.0.1:8787/', 'claude'), 'http://127.0.0.1:8787/?page=claude');
  assert.equal(buildPageUrl('https://bridge.example.com', 'app:demo:calc'), 'https://bridge.example.com/?page=app%3Ademo%3Acalc');
  assert.equal(buildPageUrl('http://127.0.0.1:8787', 'home'), '');
});

test('computePageBounds restores saved position and cascades additional instances inside workArea', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  const first = computePageBounds({
    key: 'claude',
    saved: { x: 200, y: 120, width: 1100, height: 780, maximized: true },
    workArea,
    cascadeIndex: 0,
  });
  assert.equal(first.x, 200);
  assert.equal(first.y, 120);
  assert.equal(first.width, 1100);
  assert.equal(first.height, 780);
  assert.equal(first.maximized, true);

  const second = computePageBounds({
    key: 'claude',
    saved: { x: 200, y: 120, width: 1100, height: 780, maximized: true },
    workArea,
    cascadeIndex: 1,
  });
  assert.equal(second.x, 236);
  assert.equal(second.y, 156);
  assert.equal(second.maximized, false);

  const offscreen = computePageBounds({
    key: 'files',
    saved: { x: 5000, y: 5000, width: 900, height: 650, maximized: false },
    anchorBounds: { x: 100, y: 80, width: 1380, height: 900 },
    workArea,
    cascadeIndex: 0,
  });
  assert.equal(offscreen.x, 136);
  assert.equal(offscreen.y, 116);
  assert.deepEqual({ w: offscreen.minWidth, h: offscreen.minHeight }, { w: minSizeForPage('files').width, h: minSizeForPage('files').height });
});

test('pageKeyForAgentFunc and pickBestPageRecord pick most recently focused live window', () => {
  assert.equal(pageKeyForAgentFunc('agy'), 'agy');
  assert.equal(pageKeyForAgentFunc('codex'), 'chatgpt');
  assert.equal(pageKeyForAgentFunc('dimensio'), 'harness');
  assert.equal(pageKeyForAgentFunc(''), 'claude');

  const live = (destroyed = false) => ({ isDestroyed: () => destroyed });
  const r1 = { id: 'pg-1', key: 'claude', win: live(false), createdAt: 10, lastFocusedAt: 100 };
  const r2 = { id: 'pg-2', key: 'claude', win: live(false), createdAt: 20, lastFocusedAt: 200 };
  const r3 = { id: 'pg-3', key: 'claude', win: live(true), createdAt: 30, lastFocusedAt: 300 };
  assert.equal(pickBestPageRecord([r1, r2, r3], 'claude'), r2);
  assert.equal(pickBestPageRecord([r3], 'claude'), null);
});

test('createPageWindowManager 自由窗口模式：加载根地址、不带 --bridge-page、不污染 counts、关副窗不影响主窗', () => {
  const createdWins = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.visible = false;
      this.minimized = false;
      this.maximized = false;
      this.focused = false;
      this.title = opts.title || 'Bridge';
      this.bounds = { x: opts.x ?? 100, y: opts.y ?? 100, width: opts.width, height: opts.height };
      this.loadedUrl = '';
      this.webContents = new EventEmitter();
      this.webContents.id = 100 + createdWins.length;
      this.webContents.setZoomFactor = () => {};
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.getURL = () => this.loadedUrl;
      createdWins.push(this);
    }
    static fromWebContents(wc) { return createdWins.find((w) => w.webContents === wc) || null; }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isMaximized() { return this.maximized; }
    isFocused() { return this.focused; }
    getBounds() { return { ...this.bounds }; }
    getTitle() { return this.title; }
    removeMenu() {}
    maximize() { this.maximized = true; }
    restore() { this.minimized = false; }
    show() { this.visible = true; }
    focus() { this.focused = true; this.emit('focus'); }
    flashFrame() {}
    loadURL(u) { this.loadedUrl = u; return Promise.resolve(); }
    close() { this.destroyed = true; this.emit('close'); this.emit('closed'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }

  const mainWin = new FakeBrowserWindow({ x: 80, y: 60, width: 1200, height: 800, title: 'Bridge' });
  mainWin.show();
  const screen = {
    getAllDisplays: () => [{ workArea: { x: 0, y: 25, width: 1920, height: 1055 } }],
    getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1920, height: 1055 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1920, height: 1055 } }),
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1920, height: 1055 } }),
  };
  const hooked = [];
  const changes = [];
  const mgr = createPageWindowManager({
    BrowserWindow: FakeBrowserWindow,
    screen,
    shell: { openExternal: () => Promise.resolve() },
    preloadPath: 'preload.cjs',
    windowStatePath: '',
    appIconPath: () => '',
    serverOrigin: () => 'https://bridge.example.invalid',
    trustedPageUrl: (u) => String(u).startsWith('https://bridge.example.invalid'),
    isAttach: () => false,
    hasWco: () => true,
    wcoHeight: 40,
    themeBg: () => '#100f0d',
    loadJson: () => ({}),
    onWindowCreated: (pw, id) => hooked.push([pw, id]),
    onChanged: (snap) => changes.push(snap),
  });

  const r1 = mgr.open(null, { free: true }, mainWin);
  assert.equal(r1.ok, true);
  assert.equal(r1.free, true);
  const w1 = mgr.findById(r1.id);
  assert.ok(w1);
  assert.equal(w1.opts.webPreferences.backgroundThrottling, false, '镜像/独立分页窗禁用后台节流以保障跨窗转发与刷新');
  assert.equal(w1.loadedUrl, 'https://bridge.example.invalid/');
  assert.ok(!w1.opts.webPreferences.additionalArguments.some((a) => a.startsWith('--bridge-page=')));
  assert.equal(w1.bounds.x, 116, '从主窗坐标错开 +36');
  assert.equal(w1.bounds.y, 96);
  assert.equal(hooked.length, 1);
  assert.deepEqual(mgr.list().counts, {}, '自由窗口不污染单分页 counts');
  assert.equal(mgr.isPageWindow(w1), true);
  assert.equal(mgr.getRecords().length, 1);

  w1.minimized = true;
  assert.equal(mgr.focusById(r1.id).ok, true);
  assert.equal(w1.minimized, false);

  // 关掉副窗只移走自己，主窗完全不受影响
  w1.close();
  assert.equal(mgr.list().items.length, 0);
  assert.equal(mgr.findById(r1.id), null);
  assert.equal(mainWin.isDestroyed(), false);
  assert.equal(mainWin.isVisible(), true);

  // 有副窗存在时关闭主窗后台节流，副窗全部关闭后恢复节流
  const throttleCalls = [];
  mainWin.webContents.setBackgroundThrottling = (v) => throttleCalls.push(v);
  assert.equal(syncMainBackgroundThrottling(mainWin, 1), true);
  assert.equal(syncMainBackgroundThrottling(mainWin, 0), true);
  assert.deepEqual(throttleCalls, [false, true]);
});

test('preload.cjs window:route-action：15s 内暂存并在首个 onRouteAction 订阅时重放，超时丢弃', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const ipcHandlers = new Map();
  let exposed = null;
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'BridgeDesktop') exposed = api; } },
    ipcRenderer: {
      on: (ch, fn) => ipcHandlers.set(ch, fn),
      send: () => {},
      sendSync: (ch) => (ch === 'i18n:get-lang' ? { lang: 'zh', saved: false } : null),
      invoke: () => Promise.resolve(null),
    },
    webUtils: { getPathForFile: () => '' },
  };
  const preloadPath = require.resolve('./preload.cjs');
  delete require.cache[preloadPath];
  const origLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return origLoad.call(this, request, parent, isMain);
  };
  const origLocation = globalThis.location;
  globalThis.location = { protocol: 'https:' };
  try {
    require(preloadPath);
  } finally {
    if (origLocation === undefined) delete globalThis.location;
    else globalThis.location = origLocation;
    Module._load = origLoad;
    delete require.cache[preloadPath];
  }

  assert.ok(exposed && exposed.window && typeof exposed.window.onRouteAction === 'function');
  const routeHandler = ipcHandlers.get('window:route-action');
  assert.ok(typeof routeHandler === 'function');

  // 动作早于订阅到达 → 暂存，10 秒后订阅仍能收到
  routeHandler({}, { action: 'open-session', func: 'claude', sessionId: 'sess-early' });
  t.mock.timers.tick(10_000);
  const got = [];
  const off = exposed.window.onRouteAction((p) => got.push(p));
  assert.deepEqual(got, [{ action: 'open-session', func: 'claude', sessionId: 'sess-early' }]);

  // 已有订阅者时实时投递
  routeHandler({}, { action: 'open-page', page: 'files' });
  assert.deepEqual(got.at(-1), { action: 'open-page', page: 'files' });
  off();

  // 退订后再到一条，超过 15 秒 TTL 后新订阅者不会收到过期动作
  routeHandler({}, { action: 'open-session', func: 'claude', sessionId: 'sess-stale' });
  t.mock.timers.tick(16_000);
  const got2 = [];
  const off2 = exposed.window.onRouteAction((p) => got2.push(p));
  assert.deepEqual(got2, []);
  off2();
});

function windowFixture() {
  const createdWins = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.visible = false;
      this.minimized = false;
      this.maximized = false;
      this.focused = false;
      this.title = opts.title || 'Bridge';
      this.bounds = { x: opts.x ?? 100, y: opts.y ?? 100, width: opts.width, height: opts.height };
      this.loadedUrl = '';
      this.webContents = new EventEmitter();
      this.webContents.id = 100 + createdWins.length;
      this.webContents.setZoomFactor = () => {};
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.getURL = () => this.loadedUrl;
      createdWins.push(this);
    }
    static fromWebContents(wc) { return createdWins.find((w) => w.webContents === wc) || null; }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isMaximized() { return this.maximized; }
    isFocused() { return this.focused; }
    getBounds() { return { ...this.bounds }; }
    getTitle() { return this.title; }
    removeMenu() {}
    maximize() { this.maximized = true; }
    restore() { this.minimized = false; }
    show() { this.visible = true; this.emit('show'); }
    focus() { this.focused = true; this.emit('focus'); }
    flashFrame() {}
    loadURL(u) { this.loadedUrl = u; return Promise.resolve(); }
    close() { this.destroyed = true; this.emit('close'); this.emit('closed'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }

  const mainWin = new FakeBrowserWindow({ x: 80, y: 60, width: 1200, height: 800, title: 'Bridge' });
  const throttleCalls = [];
  mainWin.webContents.setBackgroundThrottling = (v) => throttleCalls.push(v);
  mainWin.show();
  const screen = {
    getAllDisplays: () => [{ workArea: { x: 0, y: 25, width: 1920, height: 1055 } }],
    getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1920, height: 1055 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1920, height: 1055 } }),
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  };
  const mgr = createPageWindowManager({
    BrowserWindow: FakeBrowserWindow,
    screen,
    shell: { openExternal: () => Promise.resolve() },
    preloadPath: 'preload.cjs',
    windowStatePath: '',
    appIconPath: () => '',
    serverOrigin: () => 'https://bridge.example.invalid',
    trustedPageUrl: (u) => String(u).startsWith('https://bridge.example.invalid'),
    isAttach: () => false,
    hasWco: () => true,
    wcoHeight: 40,
    themeBg: () => '#100f0d',
    loadJson: () => ({}),
    log: () => {},
    redactUrl: (u) => u,
    t: (s) => s,
    onChanged: (snap) => syncMainBackgroundThrottling(mainWin, snap?.items?.length || 0),
  });

  return { mgr, mainWin, throttleCalls, FakeBrowserWindow };
}

test('createPageWindowManager：独立分页窗禁用 backgroundThrottling，主窗按副窗数量动态切换后台节流', () => {
  const { mgr, mainWin, throttleCalls } = windowFixture();
  const r1 = mgr.open(null, { key: 'claude' }, mainWin);
  assert.equal(r1.ok, true);
  mgr.getAllWindows()[0].emit('ready-to-show');
  const w1 = mgr.findForKey('claude');
  assert.ok(w1);
  assert.equal(w1.opts.webPreferences.backgroundThrottling, false, '独立分页/镜像窗禁用后台节流');
  assert.deepEqual(throttleCalls, [false], '存在副窗时关闭主窗后台节流');

  w1.close();
  assert.deepEqual(throttleCalls, [false, true], '副窗全部关闭后恢复主窗后台节流');
});

test('连续打开四个 Codex 窗口，乱序首帧和加载完成仅各显示一次', () => {
  const { mgr, mainWin, throttleCalls } = windowFixture();
  for (let i = 0; i < 4; i++) mgr.open(null, { key: 'chatgpt' }, mainWin);
  const windows = mgr.getAllWindows();
  assert.equal(new Set(windows.map(w => w.bounds.x)).size, 4);
  assert.equal(mgr.list().items.length, 0);
  assert.equal(mgr.focusByKey('chatgpt').ok, false);
  for (const i of [2, 0, 3, 1]) {
    const w = windows[i];
    if (i % 2) w.emit('ready-to-show');
    w.webContents.emit('did-finish-load');
    assert.ok(w.isVisible());
    w.focused = false;
    w.emit('ready-to-show');
    assert.equal(w.isFocused(), false);
  }
  assert.equal(throttleCalls.length, 4);
  windows[1].minimized = true;
  assert.equal(mgr.list().counts.chatgpt, 4);
  assert.equal(mgr.closeByKey('chatgpt').closed, 4);
  assert.deepEqual(mgr.list().counts, {});
});

test('加载失败和加载中关闭均不残留隐藏窗，迟到的首帧不复活窗口', async () => {
  const { mgr, mainWin, FakeBrowserWindow } = windowFixture();
  FakeBrowserWindow.prototype.loadURL = async () => { throw new Error('ERR_FAILED'); };
  mgr.open(null, { key: 'chatgpt' }, mainWin);
  mgr.open(null, { key: 'chatgpt' }, mainWin);
  const [a, b] = mgr.getAllWindows();
  b.close();
  await new Promise(resolve => setImmediate(resolve));
  for (const w of [a, b]) {
    w.emit('ready-to-show');
    assert.equal(w.isVisible(), false);
  }
  assert.equal(mgr.getAllWindows().length, 0);
  assert.deepEqual(mgr.list().counts, {});
});
