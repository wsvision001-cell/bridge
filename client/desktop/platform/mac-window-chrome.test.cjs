'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createMacWindowChrome, PRELOAD_ID, PRELOAD_PATH } = require('./mac-window-chrome.cjs');

function fakeWin({ wco = true, bg = '#100f0d' } = {}) {
  const w = new EventEmitter();
  const wc = new EventEmitter();
  wc.sent = [];
  wc.send = (ch, payload) => wc.sent.push([ch, payload]);
  Object.assign(w, {
    __hasWco: wco,
    webContents: wc,
    calls: [],
    buttons: [],
    full: false,
    focused: true,
    destroyed: false,
    isDestroyed: () => w.destroyed,
    isFocused: () => w.focused,
    isFullScreen: () => w.full,
    getBackgroundColor: () => bg,
    setWindowButtonVisibility: (v) => w.buttons.push(v),
    minimize: () => w.calls.push('minimize'),
    close: () => w.calls.push('close'),
    setFullScreen: (v) => { w.calls.push('full:' + v); w.full = v; },
  });
  return w;
}

function fakeElectron(wins) {
  const on = new Map();
  const handle = new Map();
  const ipcMain = { on: (ch, fn) => on.set(ch, fn), handle: (ch, fn) => handle.set(ch, fn) };
  const BrowserWindow = { fromWebContents: (wc) => wins.find((w) => w.webContents === wc) || null };
  const session = { preloads: [], registerPreloadScript: (p) => session.preloads.push(p) };
  const sendSync = (ch, w, frame = { parent: null }) => {
    const e = { sender: w.webContents, senderFrame: frame, returnValue: undefined };
    on.get(ch)(e);
    return e.returnValue;
  };
  const send = (ch, w, ...args) => on.get(ch)({ sender: w.webContents, senderFrame: { parent: null } }, ...args);
  return { ipcMain, BrowserWindow, session, on, handle, sendSync, send };
}

test('非 macOS：不注册预载与 IPC、不接管窗口、不拦配色、建窗选项原样', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  for (const platform of ['win32', 'linux']) {
    const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform });
    assert.equal(mc.install(el.session), false);
    assert.equal(mc.attach(w), false);
    assert.equal(mc.setColors(w, { symbolColor: '#ffffff' }), false);
    const opts = { titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: '#5b5b57', height: 40 } };
    assert.equal(mc.frameOptions(opts), opts);
  }
  assert.equal(el.session.preloads.length, 0);
  assert.equal(el.on.size + el.handle.size, 0);
  assert.deepEqual(w.buttons, []);
});

test('macOS：注册会话级预载一次，四个 IPC', () => {
  const el = fakeElectron([]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin' });
  assert.equal(mc.install(el.session), true);
  assert.equal(mc.install(el.session), false);
  assert.deepEqual(el.session.preloads, [{ type: 'frame', id: PRELOAD_ID, filePath: PRELOAD_PATH }]);
  assert.deepEqual([...el.on.keys()].sort(), ['mac-chrome:action', 'mac-chrome:esc', 'mac-chrome:init']);
  assert.deepEqual([...el.handle.keys()], ['mac-chrome:sync']);
  assert.deepEqual(mc.frameOptions({ titleBarStyle: 'hidden', titleBarOverlay: {} }), { titleBarStyle: 'hidden' });
});

test('macOS：只接管无标题栏的窗口，建窗即藏红绿灯；初始化下发几何、样式、假 WCO 与状态', () => {
  const w = fakeWin();
  const plain = fakeWin({ wco: false });
  const el = fakeElectron([w, plain]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin', height: 40 });
  mc.install(el.session);
  assert.equal(mc.attach(plain), false);
  assert.equal(mc.attach(w), true);
  assert.deepEqual(w.buttons, [false]);
  assert.equal(el.sendSync('mac-chrome:init', plain), null);
  const init = el.sendSync('mac-chrome:init', w);
  assert.equal(init.inset, 138);
  assert.equal(init.height, 40);
  assert.match(init.css, /height:40px/);
  assert.match(init.fakeWco, /"inset":138,"height":40/);
  assert.equal(init.state.focused, true);
  assert.equal(init.state.fullscreen, false);
  assert.equal(init.state.palette.fg, 'rgba(235, 229, 216, 1)', '深底先配浅色图标');
  assert.equal(init.state.labels.close, '关闭');
});

test('macOS：子框架、别的窗口拿不到初始化，也指挥不动按钮', () => {
  const w = fakeWin();
  const other = fakeWin();
  const el = fakeElectron([w, other]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin' });
  mc.install(el.session);
  mc.attach(w);
  assert.equal(el.sendSync('mac-chrome:init', w, { parent: {} }), null);
  assert.equal(el.sendSync('mac-chrome:init', other), null);
  el.send('mac-chrome:action', other, 'close');
  assert.deepEqual(other.calls, []);
  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: {} } }, 'close');
  assert.deepEqual(w.calls, []);
});

test('macOS：三个动作 = 收进程序坞 / 切换全屏 / 走窗口自己的 close；未知动作不理', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin' });
  mc.install(el.session);
  mc.attach(w);
  for (const a of ['minimize', 'fullscreen', 'fullscreen', 'close', 'quit', '']) el.send('mac-chrome:action', w, a);
  assert.deepEqual(w.calls, ['minimize', 'full:true', 'full:false', 'close']);
});

test('macOS：Esc 只在全屏、页面没处理时退全屏；判断以主进程的全屏状态为准', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin' });
  mc.install(el.session);
  mc.attach(w);
  const facts = {
    fullscreen: true, trusted: true, key: 'Escape', keyCode: 27, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    repeat: false, composing: false, elementFullscreen: false, reachedWindow: true, defaultPrevented: false,
    domChanged: false, focusMoved: false, valueChanged: false,
  };
  el.send('mac-chrome:esc', w, facts);                       // 页面说全屏，窗口其实不是：不动
  assert.deepEqual(w.calls, []);
  w.full = true;
  el.send('mac-chrome:esc', w, { ...facts, defaultPrevented: true });
  el.send('mac-chrome:esc', w, { ...facts, domChanged: true });
  el.send('mac-chrome:esc', w, null);
  assert.deepEqual(w.calls, []);
  el.send('mac-chrome:esc', w, facts);
  assert.deepEqual(w.calls, ['full:false']);
});

test('macOS：配色、焦点、全屏变化推给页面；配色由 setColors 接走（不再 setTitleBarOverlay）', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin' });
  mc.install(el.session);
  mc.attach(w);
  assert.equal(mc.setColors(w, { color: '#00000000', symbolColor: '#1f1f1e', bg: '#ffffff' }), true);
  let [ch, st] = w.webContents.sent.at(-1);
  assert.equal(ch, 'mac-chrome:state');
  assert.equal(st.palette.fg, 'rgba(31, 31, 30, 1)');
  w.focused = false;
  w.emit('blur');
  [, st] = w.webContents.sent.at(-1);
  assert.equal(st.focused, false);
  w.full = true;
  w.emit('enter-full-screen');
  [, st] = w.webContents.sent.at(-1);
  assert.equal(st.fullscreen, true);
  assert.equal(st.palette.fg, 'rgba(31, 31, 30, 1)', '配色记住了');
  assert.equal(el.handle.get('mac-chrome:sync')({ sender: w.webContents, senderFrame: { parent: null } }).fullscreen, true);
});

test('macOS：页面没报到（不受信任 / 加载失败 / 崩溃）就放出红绿灯兜底，新页面报到再藏', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin' });
  mc.install(el.session);
  mc.attach(w);
  const wc = w.webContents;
  el.sendSync('mac-chrome:init', w);
  wc.emit('did-finish-load');
  assert.deepEqual(w.buttons, [false, false], '报到过的页面载完不放红绿灯');
  wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  wc.emit('did-finish-load');
  assert.deepEqual(w.buttons, [false, false], '子框架导航 / 同文档导航不算换页');
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  wc.emit('did-finish-load');                                // 新文档没报到
  assert.deepEqual(w.buttons.at(-1), true);
  el.sendSync('mac-chrome:init', w);
  assert.deepEqual(w.buttons.at(-1), false);
  wc.emit('did-fail-load', {}, -3, '', '', true);           // 主动中止：不算
  assert.deepEqual(w.buttons.at(-1), false);
  wc.emit('did-fail-load', {}, -105, '', '', false);        // 子资源：不算
  assert.deepEqual(w.buttons.at(-1), false);
  wc.emit('did-fail-load', {}, -105, '', '', true);
  assert.deepEqual(w.buttons.at(-1), true);
  el.sendSync('mac-chrome:init', w);
  wc.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(w.buttons.at(-1), true);
});

function fakeTimers() {
  const list = [];
  return {
    list,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; list.push(t); return t; },
    clearTimeoutFn: (t) => { if (t) t.cleared = true; },
    fire() { for (const t of list) if (!t.cleared && !t.fired) { t.fired = true; t.fn(); } },
  };
}

test('macOS：建窗后时限内没报到（首次加载卡住、预载没跑）先放出红绿灯，报到再藏回', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  const timers = fakeTimers();
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin', ...timers });
  mc.install(el.session);
  mc.attach(w);
  assert.deepEqual(w.buttons, [false]);
  assert.equal(timers.list.length, 1);
  assert.ok(timers.list[0].ms >= 2000 && timers.list[0].ms <= 3000, '2~3 秒量级');
  timers.fire();
  assert.deepEqual(w.buttons, [false, true], '到点没报到：放出红绿灯');
  el.sendSync('mac-chrome:init', w);
  assert.deepEqual(w.buttons.at(-1), false, '报到了再藏回去');
});

test('macOS：时限内报到了就不放红绿灯；窗口关掉时清掉计时', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  const timers = fakeTimers();
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin', ...timers });
  mc.install(el.session);
  mc.attach(w);
  el.sendSync('mac-chrome:init', w);
  assert.equal(timers.list[0].cleared, true);
  timers.fire();
  assert.deepEqual(w.buttons, [false, false]);

  const closed = fakeWin();
  const el2 = fakeElectron([closed]);
  const timers2 = fakeTimers();
  const mc2 = createMacWindowChrome({ BrowserWindow: el2.BrowserWindow, ipcMain: el2.ipcMain, platform: 'darwin', ...timers2 });
  mc2.install(el2.session);
  mc2.attach(closed);
  closed.destroyed = true;
  closed.emit('closed');
  assert.equal(timers2.list[0].cleared, true);
  timers2.fire();
  assert.deepEqual(closed.buttons, [false], '关掉的窗口不再碰');
});

test('macOS：进出原生全屏后系统可能把红绿灯重置成可见：自绘三键在场时补藏一次；没报到时不藏', () => {
  const w = fakeWin();
  const el = fakeElectron([w]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin', ...fakeTimers() });
  mc.install(el.session);
  mc.attach(w);
  el.sendSync('mac-chrome:init', w);
  const before = w.buttons.length;
  w.full = true;
  w.emit('enter-full-screen');
  w.full = false;
  w.emit('leave-full-screen');
  assert.deepEqual(w.buttons.slice(before), [false, false]);
  assert.equal(w.webContents.sent.at(-1)[1].fullscreen, false, '状态照推');

  const fresh = fakeWin();
  const el2 = fakeElectron([fresh]);
  const mc2 = createMacWindowChrome({ BrowserWindow: el2.BrowserWindow, ipcMain: el2.ipcMain, platform: 'darwin', ...fakeTimers() });
  mc2.install(el2.session);
  mc2.attach(fresh);
  fresh.emit('leave-full-screen');
  assert.deepEqual(fresh.buttons, [false], '页面没报到（没有自绘三键）时不去藏红绿灯');
});

test('fallback：页面救不回来时放出红绿灯；非 macOS / 没接管的窗口回 false', () => {
  const w = fakeWin();
  const plain = fakeWin({ wco: false });
  const el = fakeElectron([w, plain]);
  const mc = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'darwin', ...fakeTimers() });
  mc.install(el.session);
  mc.attach(w);
  el.sendSync('mac-chrome:init', w);
  assert.equal(mc.fallback(w), true);
  assert.deepEqual(w.buttons.at(-1), true);
  assert.equal(mc.fallback(plain), false);
  const win = createMacWindowChrome({ BrowserWindow: el.BrowserWindow, ipcMain: el.ipcMain, platform: 'win32' });
  assert.equal(win.fallback(w), false);
});

test('macOS 多窗口按钮与动作：服务端页 INSET=180 且转发动作，本地页 INSET=138 不显示，无 WCO 服务端页也接快捷键动作', () => {
  const w = fakeWin();
  const nonWco = fakeWin({ wco: false });
  w.webContents.getURL = () => 'file:///local/boot.html';
  nonWco.webContents.getURL = () => 'https://bridge.example.invalid/';
  const el = fakeElectron([w, nonWco]);
  const actions = [];
  const mc = createMacWindowChrome({
    BrowserWindow: el.BrowserWindow,
    ipcMain: el.ipcMain,
    platform: 'darwin',
    height: 40,
    isServerWindow: (_win, url) => String(url || '').startsWith('https://bridge.example.invalid'),
    onWindowAction: (target, name, extra) => actions.push([target, name, extra]),
    ...fakeTimers(),
  });
  mc.install(el.session);
  mc.attach(w);

  // 本地页（boot.html）：INSET=138、不显示多窗口按钮、不转发多窗口动作
  const localInit = el.sendSync('mac-chrome:init', w, { parent: null, url: 'file:///local/boot.html' });
  assert.equal(localInit.inset, 138);
  assert.equal(localInit.multiWindow, false);
  assert.equal(localInit.state.labels.duplicate, undefined);
  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: null, url: 'file:///local/boot.html' } }, 'duplicate-window');
  assert.deepEqual(actions, []);

  // 切到服务端页（以 senderFrame.url 为准，即使 webContents.getURL() 尚未切完）：INSET=180、开启多窗口按钮
  const srvInit = el.sendSync('mac-chrome:init', w, { parent: null, url: 'https://bridge.example.invalid/' });
  assert.equal(srvInit.inset, 180);
  assert.equal(srvInit.multiWindow, true);
  assert.match(srvInit.fakeWco, /"inset":180,"height":40/);
  assert.equal(srvInit.state.labels.duplicate, '复制当前窗口（右键更多）');

  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: null, url: 'https://bridge.example.invalid/' } }, 'duplicate-window');
  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: null, url: 'https://bridge.example.invalid/' } }, 'window-menu', { x: 42, y: 20 });
  // 非 WCO 服务端窗口（原生标题栏）同样接收预载发来的 ⌘D / ⇧⌘D
  el.on.get('mac-chrome:action')({ sender: nonWco.webContents, senderFrame: { parent: null, url: 'https://bridge.example.invalid/' } }, 'new-window');
  // 子框架一律拒绝
  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: {}, url: 'https://bridge.example.invalid/' } }, 'duplicate-window');

  assert.equal(actions.length, 3);
  assert.deepEqual(actions[0], [w, 'duplicate-window', undefined]);
  assert.deepEqual(actions[1], [w, 'window-menu', { x: 42, y: 20 }]);
  assert.deepEqual(actions[2], [nonWco, 'new-window', undefined]);
});

test('macOS 截图按钮与快捷键动作：开启 onScreenshotAction 时服务端页 INSET=216，本地页 138 不显示，无 WCO 也接 ⇧⌘A', () => {
  const w = fakeWin();
  const nonWco = fakeWin({ wco: false });
  const el = fakeElectron([w, nonWco]);
  const shotActions = [];
  const mc = createMacWindowChrome({
    BrowserWindow: el.BrowserWindow,
    ipcMain: el.ipcMain,
    platform: 'darwin',
    height: 40,
    isServerWindow: (_win, url) => String(url || '').startsWith('https://bridge.example.invalid'),
    onWindowAction: () => {},
    onScreenshotAction: (target, name, extra) => shotActions.push([target, name, extra]),
    ...fakeTimers(),
  });
  mc.install(el.session);
  mc.attach(w);

  const localInit = el.sendSync('mac-chrome:init', w, { parent: null, url: 'file:///local/boot.html' });
  assert.equal(localInit.inset, 138);
  assert.equal(localInit.screenshot, false);
  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: null, url: 'file:///local/boot.html' } }, 'screenshot-region');
  assert.deepEqual(shotActions, []);

  const srvInit = el.sendSync('mac-chrome:init', w, { parent: null, url: 'https://bridge.example.invalid/' });
  assert.equal(srvInit.inset, 216);
  assert.equal(srvInit.screenshot, true);
  assert.equal(srvInit.state.labels.screenshot, '截图（⇧⌘A，右键更多）');
  assert.match(srvInit.fakeWco, /"inset":216,"height":40/);

  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: null, url: 'https://bridge.example.invalid/' } }, 'screenshot-region');
  el.on.get('mac-chrome:action')({ sender: w.webContents, senderFrame: { parent: null, url: 'https://bridge.example.invalid/' } }, 'screenshot-menu', { x: 18, y: 20 });
  el.on.get('mac-chrome:action')({ sender: nonWco.webContents, senderFrame: { parent: null, url: 'https://bridge.example.invalid/' } }, 'screenshot-region');
  assert.deepEqual(shotActions, [
    [w, 'screenshot-region', undefined],
    [w, 'screenshot-menu', { x: 18, y: 20 }],
    [nonWco, 'screenshot-region', undefined],
  ]);
});
