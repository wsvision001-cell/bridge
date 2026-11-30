'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const i18n = require('../i18n.cjs');
const mw = require('./mac-windows.cjs');
const preload = require('./mac-window-chrome-preload.cjs');

const CJK = /[\u4e00-\u9fff]/;
const ORIGIN = 'https://bridge.example.invalid';

function inLang(lang, fn) {
  const prev = i18n.getLang();
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang(prev); }
}

const jsonUpload = (obj) => [{ bytes: Buffer.from(JSON.stringify(obj), 'utf8') }];

function fakeWin({ id = 1, url = `${ORIGIN}/`, title = 'Bridge', visible = true, minimized = false, destroyed = false, pageKey = '', storage = null } = {}) {
  const w = new EventEmitter();
  const wc = new EventEmitter();
  wc.id = id;
  wc.sent = [];
  wc.send = (ch, payload) => wc.sent.push([ch, payload]);
  wc.getURL = () => url;
  wc.isDestroyed = () => w.destroyed;
  wc.executeJavaScript = async () => storage || { c: '', a: '' };
  Object.assign(w, {
    webContents: wc,
    destroyed,
    visible,
    minimized,
    title,
    __pageKey: pageKey,
    restored: 0,
    shown: 0,
    focused: 0,
    isDestroyed: () => w.destroyed,
    isVisible: () => w.visible,
    isMinimized: () => w.minimized,
    getTitle: () => w.title,
    restore() { this.minimized = false; this.restored += 1; },
    show() { this.visible = true; this.shown += 1; },
    focus() { this.focused += 1; },
  });
  return w;
}

// —— 请求旁听纯解析 ——

test('parseUiStateBody 与 extractRequestHint：解析同源页面与会话线索，忽略异源与异常载荷', () => {
  assert.deepEqual(mw.parseUiStateBody(jsonUpload({ state: { page: 'claude' } })), { page: 'claude' });
  assert.deepEqual(mw.parseUiStateBody(jsonUpload({ state: { page: 'home' } })), { page: 'home' });
  assert.deepEqual(mw.parseUiStateBody(jsonUpload({ state: { page: 'routines' } })), { page: 'routines' });
  assert.deepEqual(mw.parseUiStateBody(jsonUpload({ state: { page: 'codex' } })), { page: 'chatgpt' });
  assert.deepEqual(mw.parseUiStateBody(jsonUpload({ state: { page: 'dimensio' } })), { page: 'harness' });
  assert.deepEqual(mw.parseUiStateBody(jsonUpload({ state: { page: 'app:demo:board' } })), { page: 'app:demo:board' });
  assert.equal(mw.parseUiStateBody([{ bytes: Buffer.from('{bad', 'utf8') }]), null);
  assert.equal(mw.parseUiStateBody([{ bytes: Buffer.alloc(70 * 1024, 65) }]), null);

  assert.deepEqual(mw.extractRequestHint({
    url: `${ORIGIN}/api/ui/state`, method: 'POST', uploadData: jsonUpload({ state: { page: 'agy' } }), origin: ORIGIN,
  }), { page: 'agy' });
  assert.deepEqual(mw.extractRequestHint({
    url: `${ORIGIN}/api/session?id=sess-1234`, method: 'GET', origin: ORIGIN,
  }), { claudeSessionId: 'sess-1234' });
  assert.deepEqual(mw.extractRequestHint({
    url: `${ORIGIN}/api/chat`, method: 'POST', uploadData: jsonUpload({ sessionId: 'sess-5678' }), origin: ORIGIN,
  }), { claudeSessionId: 'sess-5678' });
  assert.deepEqual(mw.extractRequestHint({
    url: `${ORIGIN}/api/attach`, method: 'POST', uploadData: jsonUpload({ agent: 'agy', sessionId: 'conv-0001' }), origin: ORIGIN,
  }), { agySessionId: 'conv-0001' });
  assert.deepEqual(mw.extractRequestHint({
    url: `${ORIGIN}/api/agy/session/conv-abcd-1234`, method: 'GET', origin: ORIGIN,
  }), { agySessionId: 'conv-abcd-1234' });
  assert.deepEqual(mw.extractRequestHint({
    url: `${ORIGIN}/api/agy/chat`, method: 'POST', uploadData: jsonUpload({ sessionId: 'conv-9999' }), origin: ORIGIN,
  }), { agySessionId: 'conv-9999' });

  // 异源、非法会话号、无关接口一律忽略
  assert.equal(mw.extractRequestHint({
    url: 'https://other.example.invalid/api/ui/state', method: 'POST', uploadData: jsonUpload({ state: { page: 'claude' } }), origin: ORIGIN,
  }), null);
  assert.equal(mw.extractRequestHint({
    url: `${ORIGIN}/api/session?id=../bad`, method: 'GET', origin: ORIGIN,
  }), null);
  assert.equal(mw.extractRequestHint({
    url: `${ORIGIN}/api/health`, method: 'GET', origin: ORIGIN,
  }), null);
});

// —— 路由推导与降级 ——

test('routeActionFromSnapshot：精确镜像 Claude/Agy 会话、其它页面落分页、未知/首页退回首页', () => {
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'claude', claudeSessionId: 's-1234' }), { action: 'open-session', func: 'claude', sessionId: 's-1234' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'claude', lastClaudeSession: 's-fallback' }), { action: 'open-session', func: 'claude', sessionId: 's-fallback' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'claude' }), { action: 'open-page', page: 'claude' });

  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'agy', agySessionId: 'a-1234' }), { action: 'open-session', func: 'agy', sessionId: 'a-1234' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'agy', lastAgySession: 'a-fallback' }), { action: 'open-session', func: 'agy', sessionId: 'a-fallback' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'agy' }), { action: 'open-page', page: 'agy' });

  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'studio' }), { action: 'open-page', page: 'studio' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'chatgpt' }), { action: 'open-page', page: 'chatgpt' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'files' }), { action: 'open-page', page: 'files' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'routines' }), { action: 'open-routines' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: 'app:demo:calc' }), { action: 'open-page', page: 'app:demo:calc' });
  assert.deepEqual(mw.routeActionFromSnapshot({ page: '', pageKey: 'harness' }), { action: 'open-page', page: 'harness' });

  assert.equal(mw.routeActionFromSnapshot({ page: 'home' }), null);
  assert.equal(mw.routeActionFromSnapshot({ page: 'unknown-future-page' }), null);
  assert.equal(mw.routeActionFromSnapshot({}), null);
});

// —— 智能 activate 激活 ——

test('decideActivate：主窗可见不抢焦点；主窗藏起而副窗在场优先聚焦最近副窗；无副窗才亮主窗', () => {
  const mainVis = fakeWin({ visible: true, minimized: false });
  const mainHid = fakeWin({ visible: false, minimized: false });
  const p1 = fakeWin({ id: 2, visible: true });
  const p2 = fakeWin({ id: 3, visible: true });
  const pMin = fakeWin({ id: 4, visible: true, minimized: true });

  assert.deepEqual(mw.decideActivate({ mainWin: mainVis, pageWindows: [{ id: 'pg-1', win: p1, lastFocusedAt: 200 }] }), { action: 'noop' });
  assert.deepEqual(mw.decideActivate({
    mainWin: mainHid,
    pageWindows: [{ id: 'pg-1', win: p1, lastFocusedAt: 100 }, { id: 'pg-2', win: p2, lastFocusedAt: 300 }],
  }), { action: 'focus-page', win: p2, id: 'pg-2' });
  assert.deepEqual(mw.decideActivate({
    mainWin: mainHid,
    pageWindows: [{ id: 'pg-3', win: pMin, lastFocusedAt: 100 }],
  }), { action: 'focus-page', win: pMin, id: 'pg-3' });
  assert.deepEqual(mw.decideActivate({ mainWin: mainHid, pageWindows: [] }), { action: 'surface-main' });
});

// —— 窗口列表 / Dock 菜单 / 右键菜单与双语 ——

test('windowListItems / dockMenuTemplate / contextMenuTemplate：主窗收起显示「显示主窗口」，英文无中文', () => {
  const mainHidden = fakeWin({ visible: false, title: 'Bridge' });
  const mainShown = fakeWin({ visible: true, title: 'Bridge · 主窗' });
  const clicks = [];
  const itemsHidden = mw.windowListItems({
    mainWin: mainHidden,
    pageItems: [{ id: 'pg-1', title: 'Claude 会话' }],
    onFocusMain: () => clicks.push('main'),
    onFocusPage: (id) => clicks.push(id),
  });
  assert.equal(itemsHidden[0].label, '显示主窗口');
  assert.equal(itemsHidden[1].label, 'Claude 会话');
  itemsHidden[0].click();
  itemsHidden[1].click();
  assert.deepEqual(clicks, ['main', 'pg-1']);

  const itemsShown = mw.windowListItems({ mainWin: mainShown, pageItems: [] });
  assert.equal(itemsShown[0].label, 'Bridge · 主窗');

  const dockOff = mw.dockMenuTemplate({ hasServer: false, onNewWindow() {}, onDuplicateWindow() {}, onShowMain() {} });
  assert.deepEqual(dockOff.map((x) => x.label), ['显示主窗口']);
  const dockOn = mw.dockMenuTemplate({ hasServer: true, onNewWindow() {}, onDuplicateWindow() {}, onShowMain() {} });
  assert.deepEqual(dockOn.filter((x) => x.label).map((x) => x.label), ['新建窗口', '复制当前窗口', '显示主窗口']);

  const ctx = mw.contextMenuTemplate({ hasServer: true, onDuplicateWindow() {}, onNewWindow() {}, windowItems: itemsHidden });
  assert.equal(ctx[0].label, '复制当前窗口（⌘D）');
  assert.equal(ctx[1].label, '新建窗口（⇧⌘D）');
  assert.equal(ctx[2].type, 'separator');
  assert.equal(ctx[3].label, '显示主窗口');

  inLang('en', () => {
    const enList = mw.windowListItems({ mainWin: mainHidden, pageItems: [{ id: 'pg-1', title: 'Workspace' }] });
    const enDock = mw.dockMenuTemplate({ hasServer: true, onNewWindow() {}, onDuplicateWindow() {}, onShowMain() {} });
    const enCtx = mw.contextMenuTemplate({ hasServer: true, onDuplicateWindow() {}, onNewWindow() {}, windowItems: enList });
    for (const item of [...enList, ...enDock, ...enCtx]) {
      if (item.label) assert.ok(!CJK.test(item.label), item.label);
    }
    assert.equal(enList[0].label, 'Show Main Window');
    assert.equal(enCtx[0].label, 'Duplicate Window (⌘D)');
    assert.equal(enCtx[1].label, 'New Window (⇧⌘D)');
  });
});

// —— createMacWindows 端到端集成（假 Electron） ——

test('createMacWindows：非 macOS 全部空操作', async () => {
  for (const platform of ['win32', 'linux']) {
    const ctrl = mw.createMacWindows({ platform });
    assert.equal(ctrl.install(), false);
    assert.equal(ctrl.openHomeWindow().ok, false);
    assert.equal((await ctrl.duplicateWindow()).ok, false);
    assert.equal(ctrl.popupWindowMenu({}), false);
    assert.deepEqual(ctrl.windowMenuItems(), []);
    assert.equal(ctrl.refreshDockMenu(), false);
    assert.equal(ctrl.handleActivate(), false);
    assert.equal(ctrl.handleChromeAction({}, 'duplicate-window'), false);
  }
});

test('createMacWindows：macOS 旁听请求、复制窗口镜像会话、降级首页、智能激活与右键弹窗', async () => {
  const main = fakeWin({ id: 10, url: `${ORIGIN}/`, title: 'Bridge', visible: true });
  const created = [];
  let seq = 1;
  const mgr = {
    open(_sender, opts) {
      const id = `pg-${seq++}`;
      const nw = fakeWin({ id: 100 + seq, url: `${ORIGIN}/`, title: `Win ${id}` });
      created.push({ id, opts, win: nw });
      return { ok: true, id };
    },
    findById: (id) => created.find((x) => x.id === id)?.win || null,
    focusById: (id) => {
      const w = created.find((x) => x.id === id)?.win;
      if (!w) return { ok: false };
      w.show(); w.focus();
      return { ok: true };
    },
    isPageWindow: (w) => created.some((x) => x.win === w),
    list: () => ({ items: created.map((x) => ({ id: x.id, title: x.win.title })) }),
    getRecords: () => created.map((x, idx) => ({ id: x.id, win: x.win, lastFocusedAt: (idx + 1) * 100 })),
  };

  let beforeReqFilter = null;
  let beforeReqHandler = null;
  const fakeSession = {
    webRequest: {
      onBeforeRequest: (filter, fn) => {
        beforeReqFilter = filter;
        beforeReqHandler = fn;
      },
    },
  };
  let dockTpl = null;
  const popups = [];
  const Menu = {
    buildFromTemplate: (tpl) => ({
      tpl,
      popup: (opts) => popups.push({ tpl, opts }),
    }),
  };
  const app = { dock: { setMenu: (m) => { dockTpl = m.tpl; } } };
  let focusedWin = main;
  const BrowserWindow = { getFocusedWindow: () => focusedWin };
  let surfaced = 0;

  const ctrl = mw.createMacWindows({
    app,
    BrowserWindow,
    Menu,
    session: () => fakeSession,
    pageWinMgr: () => mgr,
    mainWin: () => main,
    serverOrigin: () => ORIGIN,
    surfaceMain: () => { surfaced += 1; },
    platform: 'darwin',
  });

  assert.equal(ctrl.install(), true);
  assert.equal(ctrl.install(), false);
  assert.ok(beforeReqFilter && Array.isArray(beforeReqFilter.urls) && beforeReqFilter.urls.length > 0, '安装 onBeforeRequest 必须传路径 filter');
  assert.deepEqual(beforeReqFilter.urls, [...mw.REQUEST_FILTER.urls]);
  assert.ok(beforeReqFilter.urls.every((u) => u.startsWith('*://*/api/')));
  assert.ok(!beforeReqFilter.urls.some((u) => u.includes('/api/stream') || u === '<all_urls>'));
  assert.ok(typeof beforeReqHandler === 'function');
  assert.ok(Array.isArray(dockTpl) && dockTpl.length >= 3);

  // 旁听请求永远调用 callback({})
  let cbCount = 0;
  beforeReqHandler({ webContentsId: 10, url: `${ORIGIN}/api/ui/state`, method: 'POST', uploadData: jsonUpload({ state: { page: 'claude' } }) }, () => { cbCount += 1; });
  beforeReqHandler({ webContentsId: 10, url: `${ORIGIN}/api/session?id=sess-abcd`, method: 'GET' }, () => { cbCount += 1; });
  beforeReqHandler({ webContentsId: 10, url: 'not a url', method: 'GET' }, () => { cbCount += 1; });
  assert.equal(cbCount, 3);

  // 复制主窗口 → 自由窗口 + did-finish-load 后发 open-session
  const dup1 = await ctrl.duplicateWindow(main);
  assert.equal(dup1.ok, true);
  assert.deepEqual(created[0].opts, { free: true });
  assert.deepEqual(dup1.routeAction, { action: 'open-session', func: 'claude', sessionId: 'sess-abcd' });
  created[0].win.webContents.emit('did-finish-load');
  assert.deepEqual(created[0].win.webContents.sent, [['window:route-action', { action: 'open-session', func: 'claude', sessionId: 'sess-abcd' }]]);

  // Agy 页面未抓到会话请求时走 localStorage 兜底
  const agyWin = fakeWin({ id: 20, url: `${ORIGIN}/`, storage: { c: '', a: 'agy-conv-42' } });
  beforeReqHandler({ webContentsId: 20, url: `${ORIGIN}/api/ui/state`, method: 'POST', uploadData: jsonUpload({ state: { page: 'agy' } }) }, () => {});
  const dup2 = await ctrl.duplicateWindow(agyWin);
  assert.equal(dup2.ok, true);
  assert.deepEqual(dup2.routeAction, { action: 'open-session', func: 'agy', sessionId: 'agy-conv-42' });
  created[1].win.webContents.emit('did-finish-load');
  assert.deepEqual(created[1].win.webContents.sent, [['window:route-action', { action: 'open-session', func: 'agy', sessionId: 'agy-conv-42' }]]);

  // 首页或服务端改版不认识的页面：干净打开首页自由窗口，不发 route-action
  const homeWin = fakeWin({ id: 30, url: `${ORIGIN}/` });
  beforeReqHandler({ webContentsId: 30, url: `${ORIGIN}/api/ui/state`, method: 'POST', uploadData: jsonUpload({ state: { page: 'home' } }) }, () => {});
  const dup3 = await ctrl.duplicateWindow(homeWin);
  assert.equal(dup3.ok, true);
  assert.equal(dup3.routeAction, null);
  created[2].win.webContents.emit('did-finish-load');
  assert.deepEqual(created[2].win.webContents.sent, []);

  // 标题栏右键弹出原生菜单
  assert.equal(ctrl.handleChromeAction(main, 'window-menu', { x: 100.4, y: 19.7 }), true);
  assert.equal(popups.length, 1);
  assert.equal(popups[0].opts.x, 100);
  assert.equal(popups[0].opts.y, 20);

  // 智能 activate：主窗隐藏、副窗存在 → 聚焦最近的副窗，绝不强弹主窗
  main.visible = false;
  assert.equal(ctrl.handleActivate(), true);
  assert.equal(surfaced, 0);
  assert.equal(created[2].win.focused, 1);

  // 全部副窗销毁后 activate → 亮回主窗
  for (const c of created) c.win.destroyed = true;
  assert.equal(ctrl.handleActivate(), true);
  assert.equal(surfaced, 1);
});

// —— 预载层 ⌘D / ⇧⌘D 编辑器放行与快捷键分类 ——

function fakeEl({ cls = '', attrs = {}, editable = false, parent = null, host = null } = {}) {
  const classes = cls ? cls.split(/\s+/).filter(Boolean) : [];
  const el = {
    className: cls,
    classList: { contains: (c) => classes.includes(c) },
    isContentEditable: editable,
    parentElement: parent,
    parentNode: parent,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    getRootNode: () => (host ? { host } : el),
  };
  return el;
}

const keyEv = (over = {}) => ({
  key: 'd',
  code: 'KeyD',
  metaKey: true,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  repeat: false,
  isComposing: false,
  keyCode: 68,
  defaultPrevented: false,
  target: fakeEl({ cls: 'page-body' }),
  ...over,
});

test('classifyWindowShortcut：⌘D 复制当前窗口、⇧⌘D 新建窗口，其它组合键忽略', () => {
  assert.equal(preload.classifyWindowShortcut(keyEv()), 'duplicate-window');
  assert.equal(preload.classifyWindowShortcut(keyEv({ shiftKey: true, key: 'D' })), 'new-window');
  assert.equal(preload.classifyWindowShortcut(keyEv({ key: 'n', code: 'KeyN' })), null);
  assert.equal(preload.classifyWindowShortcut(keyEv({ metaKey: false, ctrlKey: true })), null);
  assert.equal(preload.classifyWindowShortcut(keyEv({ altKey: true })), null);
  assert.equal(preload.classifyWindowShortcut(keyEv({ repeat: true })), null);
  assert.equal(preload.classifyWindowShortcut(keyEv({ isComposing: true })), null);
  assert.equal(preload.classifyWindowShortcut(keyEv({ keyCode: 229 })), null);
  assert.equal(preload.classifyWindowShortcut(keyEv({ defaultPrevented: true })), null);
});

test('classifyWindowShortcut / isEditorTarget：.cm-editor 及各类富文本编辑器放行 ⌘D，聊天输入框仍触发多窗口', () => {
  // CodeMirror（Markdown 编辑器 .cm-editor > .cm-content > .cm-line）：放行 ⌘D（保留删除行）与 ⇧⌘D
  const cmRoot = fakeEl({ cls: 'cm-editor cm-focused' });
  const cmContent = fakeEl({ cls: 'cm-content', editable: true, parent: cmRoot });
  const cmLine = fakeEl({ cls: 'cm-line', parent: cmContent });
  assert.equal(preload.isEditorTarget(cmLine), true);
  assert.equal(preload.classifyWindowShortcut(keyEv({ target: cmLine })), null);
  assert.equal(preload.classifyWindowShortcut(keyEv({ target: cmLine, shiftKey: true })), null);
  // 即使事件 target 在 body 上但 activeElement 在 .cm-editor 内也放行
  assert.equal(preload.classifyWindowShortcut(keyEv({ target: fakeEl({ cls: 'body' }) }), cmContent), null);

  // 其它编辑器 / 终端容器一律放行
  for (const cls of ['CodeMirror', 'monaco-editor', 'ProseMirror', 'ql-editor', 'xterm']) {
    const editor = fakeEl({ cls });
    const inner = fakeEl({ cls: 'inner', parent: editor });
    assert.equal(preload.classifyWindowShortcut(keyEv({ target: inner })), null, cls);
  }

  // 通用 contenteditable 富文本编辑区放行
  const rich = fakeEl({ attrs: { contenteditable: 'true' }, editable: true });
  const richChild = fakeEl({ parent: rich });
  assert.equal(preload.classifyWindowShortcut(keyEv({ target: richChild })), null);
  const plainEdit = fakeEl({ attrs: { contenteditable: 'plaintext-only' } });
  assert.equal(preload.classifyWindowShortcut(keyEv({ target: plainEdit })), null);

  // Bridge 聊天输入框（[data-sel-composer] / .cp-field）：不绑定 ⌘D，允许直接复制/新建窗口
  const composer = fakeEl({ cls: 'field', attrs: { 'data-sel-composer': '', contenteditable: 'true' }, editable: true });
  const composerText = fakeEl({ parent: composer });
  assert.equal(preload.isEditorTarget(composerText), false);
  assert.equal(preload.classifyWindowShortcut(keyEv({ target: composerText })), 'duplicate-window');

  const studioComposer = fakeEl({ cls: 'cp-field', attrs: { contenteditable: 'true' }, editable: true });
  assert.equal(preload.classifyWindowShortcut(keyEv({ target: studioComposer })), 'duplicate-window');
});
