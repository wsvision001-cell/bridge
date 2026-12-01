'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const i18n = require('../i18n.cjs');
const shot = require('./mac-screenshot.cjs');
const preload = require('./mac-window-chrome-preload.cjs');
const mw = require('./mac-windows.cjs');

const CJK = /[\u4e00-\u9fff]/;

function inLang(lang, fn) {
  const prev = i18n.getLang();
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang(prev); }
}

function fakeImage(pngData, { width = 100, height = 60 } = {}) {
  const buf = pngData ? Buffer.from(pngData) : Buffer.alloc(0);
  return {
    isEmpty: () => buf.length === 0,
    toPNG: () => buf,
    getSize: () => ({ width, height }),
  };
}

function fakeClipboard(initial = null) {
  let current = initial;
  return {
    set(img) { current = img; },
    readImage: () => current || fakeImage(null),
  };
}

function fakeWin({
  id = 1, visible = true, minimized = false, full = false, destroyed = false,
  focusResult = { focused: true, kind: 'composer' },
} = {}) {
  const wc = new EventEmitter();
  wc.id = id;
  wc.pasted = 0;
  wc.focused = 0;
  wc.isDestroyed = () => w.destroyed;
  wc.focus = () => { wc.focused += 1; };
  wc.paste = () => { wc.pasted += 1; };
  wc.executeJavaScript = async () => (typeof focusResult === 'function' ? focusResult() : focusResult);
  const w = Object.assign(new EventEmitter(), {
    webContents: wc,
    visible,
    minimized,
    full,
    destroyed,
    ops: [],
    isDestroyed: () => w.destroyed,
    isVisible: () => w.visible,
    isMinimized: () => w.minimized,
    isFullScreen: () => w.full,
    hide() { this.visible = false; this.ops.push('hide'); },
    show() { this.visible = true; this.ops.push('show'); },
    showInactive() { this.visible = true; this.ops.push('showInactive'); },
    restore() { this.minimized = false; this.ops.push('restore'); },
    focus() { this.ops.push('focus'); },
  });
  return w;
}

// —— 参数拼装（纯剪贴板、不落盘）——

test('buildScreencaptureArgs：框选与整屏只用 -c 剪贴板，不带任何临时文件路径', () => {
  assert.deepEqual(shot.buildScreencaptureArgs(), ['-i', '-c', '-x']);
  assert.deepEqual(shot.buildScreencaptureArgs('region'), ['-i', '-c', '-x']);
  assert.deepEqual(shot.buildScreencaptureArgs('fullscreen'), ['-c', '-x']);
  for (const mode of ['region', 'fullscreen']) {
    const args = shot.buildScreencaptureArgs(mode);
    assert.ok(args.includes('-c'), '必须只写剪贴板');
    assert.ok(args.every((a) => a.startsWith('-')), '不得传文件路径参数');
  }
});

// —— 剪贴板指纹与取消 / 失败判定 ——

test('clipboardImageSignature 与 classifyCaptureOutcome：Esc 取消绝不误贴旧图片，异常才报失败', () => {
  const emptySig = shot.clipboardImageSignature(fakeClipboard(null));
  assert.deepEqual(emptySig, { empty: true, hash: '' });

  const oldSig = shot.clipboardImageSignature(fakeClipboard(fakeImage('old-png-bytes', { width: 80, height: 40 })));
  const sameOldSig = shot.clipboardImageSignature(fakeClipboard(fakeImage('old-png-bytes', { width: 80, height: 40 })));
  const newSig = shot.clipboardImageSignature(fakeClipboard(fakeImage('new-png-bytes', { width: 80, height: 40 })));
  assert.equal(oldSig.empty, false);
  assert.equal(oldSig.hash, sameOldSig.hash);
  assert.notEqual(oldSig.hash, newSig.hash);

  // 空剪贴板 + Esc（exit 0 或 exit 1）→ cancelled
  assert.deepEqual(shot.classifyCaptureOutcome({ code: 0, before: emptySig, after: emptySig }), { status: 'cancelled' });
  assert.deepEqual(shot.classifyCaptureOutcome({ code: 1, before: emptySig, after: emptySig }), { status: 'cancelled' });

  // 剪贴板里原本就有旧图 + Esc（exit 0 或 exit 1）→ cancelled，绝不贴旧图
  assert.deepEqual(shot.classifyCaptureOutcome({ code: 0, before: oldSig, after: sameOldSig }), { status: 'cancelled' });
  assert.deepEqual(shot.classifyCaptureOutcome({ code: 1, before: oldSig, after: sameOldSig }), { status: 'cancelled' });

  // 截出新图（原空或原图不同）→ captured
  assert.deepEqual(shot.classifyCaptureOutcome({ code: 0, before: emptySig, after: newSig }), { status: 'captured' });
  assert.deepEqual(shot.classifyCaptureOutcome({ code: 0, before: oldSig, after: newSig }), { status: 'captured' });

  // 拉起失败 / 非法退出码 / 带 stderr 报错 → failed
  assert.equal(shot.classifyCaptureOutcome({ spawnError: new Error('ENOENT'), before: emptySig, after: emptySig }).status, 'failed');
  assert.equal(shot.classifyCaptureOutcome({ code: 2, before: emptySig, after: emptySig }).status, 'failed');
  assert.equal(shot.classifyCaptureOutcome({ code: 1, stderr: 'could not create image', before: oldSig, after: sameOldSig }).status, 'failed');
  assert.equal(shot.classifyCaptureOutcome({ code: null, signal: 'SIGKILL', before: emptySig, after: emptySig }).status, 'failed');
});

// —— 非 macOS 全部空操作 ——

test('createMacScreenshot：非 macOS 全部空操作', async () => {
  for (const platform of ['win32', 'linux']) {
    const ctrl = shot.createMacScreenshot({ platform });
    assert.equal((await ctrl.capture()).ok, false);
    assert.equal(ctrl.popupMenu({}), false);
    assert.equal(ctrl.handleChromeAction({}, 'screenshot-region'), false);
    assert.equal(ctrl.isCapturing(), false);
  }
});

// —— 端到端流程：成功粘贴、取消不贴旧图、无输入框降级、失败提示、并发互斥 ——

test('createMacScreenshot：成功截屏直贴输入框；无输入框降级提示；Esc 取消绝不误贴旧图；并发忽略重复触发', async () => {
  const cb = fakeClipboard(fakeImage('pre-existing-image'));
  const target = fakeWin({ id: 10, focusResult: { focused: true, kind: 'composer' } });
  const notices = [];
  const spawnCalls = [];
  let appFocusCalls = 0;

  let nextBehavior = 'capture';
  let holdChild = null;
  const fakeSpawn = (bin, args) => {
    spawnCalls.push({ bin, args });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    if (nextBehavior === 'hold') {
      holdChild = child;
      return child;
    }
    setImmediate(() => {
      if (nextBehavior === 'capture') {
        cb.set(fakeImage('fresh-shot-' + spawnCalls.length));
        child.emit('close', 0, null);
      } else if (nextBehavior === 'cancel') {
        // Esc 取消：剪贴板仍留着旧图，什么都不改
        child.emit('close', 1, null);
      } else if (nextBehavior === 'fail') {
        child.stderr.emit('data', 'screencapture error');
        child.emit('close', 1, null);
      }
    });
    return child;
  };

  const ctrl = shot.createMacScreenshot({
    app: { focus: () => { appFocusCalls += 1; } },
    BrowserWindow: { getFocusedWindow: () => target, getAllWindows: () => [target] },
    clipboard: cb,
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    spawn: fakeSpawn,
    notify: (msg) => notices.push(msg),
    platform: 'darwin',
    hideDelayMs: 0,
    pasteDelayMs: 0,
  });

  // 1. 框选成功 → 拉回前台、聚焦输入框、执行 paste，无降级提示
  const r1 = await ctrl.capture({ mode: 'region', sourceWin: target });
  assert.deepEqual(r1, { ok: true, pasted: true, focusKind: 'composer' });
  assert.equal(spawnCalls[0].bin, shot.SCREENCAPTURE_BIN);
  assert.deepEqual(spawnCalls[0].args, ['-i', '-c', '-x']);
  assert.equal(target.webContents.pasted, 1);
  assert.equal(appFocusCalls, 1);
  assert.deepEqual(notices, []);

  // 2. Esc 取消（剪贴板还留着刚才那张旧图）→ 不 paste、不报错
  nextBehavior = 'cancel';
  const r2 = await ctrl.capture({ mode: 'region', sourceWin: target });
  assert.equal(r2.ok, false);
  assert.equal(r2.cancelled, true);
  assert.equal(target.webContents.pasted, 1, '取消时绝不能把旧剪贴板图片贴进去');
  assert.deepEqual(notices, []);

  // 3. 无输入框页（首页 / 设置）→ 整屏截完不 paste、保留剪贴板、弹降级提示
  const homeWin = fakeWin({ id: 20, focusResult: { focused: false, reason: 'none' } });
  nextBehavior = 'capture';
  const r3 = await ctrl.capture({ mode: 'fullscreen', sourceWin: homeWin });
  assert.deepEqual(r3, { ok: true, pasted: false, reason: 'no-composer' });
  assert.deepEqual(spawnCalls.at(-1).args, ['-c', '-x']);
  assert.equal(homeWin.webContents.pasted, 0);
  assert.equal(notices.at(-1), '截图已复制，可粘贴到会话');

  // 4. 失败提示
  nextBehavior = 'fail';
  const r4 = await ctrl.capture({ mode: 'region', sourceWin: target });
  assert.equal(r4.ok, false);
  assert.equal(notices.at(-1), '截图失败，请重试');

  // 5. 并发互斥：进行中再次点击直接忽略
  nextBehavior = 'hold';
  const beforeCount = spawnCalls.length;
  const pFirst = ctrl.capture({ mode: 'region', sourceWin: target });
  assert.equal(ctrl.isCapturing(), true);
  const rBusy = await ctrl.capture({ mode: 'region', sourceWin: target });
  assert.deepEqual(rBusy, { ok: false, reason: 'busy' });
  assert.equal(spawnCalls.length, beforeCount + 1, '并发重复点击不能再起第二个 screencapture');
  holdChild.emit('close', 1, null);
  await pFirst;
  assert.equal(ctrl.isCapturing(), false);
});

// —— 隐藏 / 恢复窗口与持久化开关 ——

test('隐藏/恢复 Bridge 窗口：默认不勾；勾上后只藏可见非全屏窗、截完或取消必还原，不惊动已隐藏主窗与最小化窗', async () => {
  let persistedHide = false;
  const cb = fakeClipboard(null);
  const hiddenMain = fakeWin({ id: 1, visible: false });
  const visibleSec = fakeWin({ id: 2, visible: true });
  const otherSec = fakeWin({ id: 3, visible: true });
  const minimizedSec = fakeWin({ id: 4, visible: true, minimized: true });
  const fullscreenSec = fakeWin({ id: 5, visible: true, full: true });
  const allWins = [hiddenMain, visibleSec, otherSec, minimizedSec, fullscreenSec];

  let modeResult = 'capture';
  let visibleDuringSpawn = null;
  const fakeSpawn = () => {
    visibleDuringSpawn = allWins.map((w) => [w.webContents.id, w.isVisible()]);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (modeResult === 'capture') cb.set(fakeImage('hidden-shot-' + Math.random()));
      child.emit('close', modeResult === 'capture' ? 0 : 1, null);
    });
    return child;
  };

  const popups = [];
  const Menu = { buildFromTemplate: (tpl) => ({ tpl, popup: (opts) => popups.push({ tpl, opts }) }) };
  const ctrl = shot.createMacScreenshot({
    app: { focus() {} },
    BrowserWindow: { getAllWindows: () => allWins, getFocusedWindow: () => visibleSec },
    Menu,
    clipboard: cb,
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    spawn: fakeSpawn,
    getWindows: () => allWins,
    getHideOnCapture: () => persistedHide,
    setHideOnCapture: (v) => { persistedHide = v; },
    platform: 'darwin',
    hideDelayMs: 0,
    pasteDelayMs: 0,
  });

  // 默认不隐藏
  assert.equal(ctrl.getHideWindows(), false);
  await ctrl.capture({ mode: 'region', sourceWin: visibleSec });
  assert.deepEqual(visibleDuringSpawn, [[1, false], [2, true], [3, true], [4, true], [5, true]]);

  // 通过右键菜单勾上「截图时隐藏 Bridge 窗口」并持久化
  assert.equal(ctrl.popupMenu(visibleSec, { x: 10, y: 20 }), true);
  const toggleItem = popups[0].tpl.find((x) => x.type === 'checkbox');
  assert.equal(toggleItem.label, '截图时隐藏 Bridge 窗口');
  assert.equal(toggleItem.checked, false);
  toggleItem.click();
  assert.equal(persistedHide, true);
  assert.equal(ctrl.getHideWindows(), true);

  // 勾上后截图成功：仅藏 id=2,3；id=1 原隐藏不动、id=4 最小化不动、id=5 全屏不动
  hiddenMain.ops.length = 0;
  visibleSec.ops.length = 0;
  otherSec.ops.length = 0;
  minimizedSec.ops.length = 0;
  fullscreenSec.ops.length = 0;
  await ctrl.capture({ mode: 'region', sourceWin: visibleSec });
  assert.deepEqual(visibleDuringSpawn, [[1, false], [2, false], [3, false], [4, true], [5, true]]);
  assert.deepEqual(hiddenMain.ops, [], '原本隐藏的主窗绝不能被唤出');
  assert.deepEqual(minimizedSec.ops, [], '最小化窗口不动');
  assert.deepEqual(fullscreenSec.ops, [], '原生全屏窗口不强行 hide');
  assert.equal(visibleSec.isVisible(), true);
  assert.equal(otherSec.isVisible(), true);
  assert.ok(otherSec.ops.includes('showInactive'), '非目标副窗用 showInactive 还原不抢焦点');

  // Esc 取消时也必须还原被隐藏的窗口
  modeResult = 'cancel';
  otherSec.ops.length = 0;
  visibleSec.ops.length = 0;
  const cancelled = await ctrl.capture({ mode: 'region', sourceWin: visibleSec });
  assert.equal(cancelled.cancelled, true);
  assert.equal(visibleSec.isVisible(), true);
  assert.equal(otherSec.isVisible(), true);
  assert.deepEqual(hiddenMain.ops, []);
});

// —— 屏幕录制权限检查与去重 ——

test('屏幕录制权限未授权：弹一次说明框，支持打开系统设置 / 仍然截图，且本次运行去重不反复弹', async () => {
  let permStatus = 'denied';
  let dialogResponse = 0; // 0 = 打开系统设置, 1 = 仍然截图
  const dialogCalls = [];
  const openedUrls = [];
  let spawnCount = 0;
  const cb = fakeClipboard(null);
  const win = fakeWin({ id: 10 });

  const fakeSpawn = () => {
    spawnCount += 1;
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      cb.set(fakeImage('perm-shot-' + spawnCount));
      child.emit('close', 0, null);
    });
    return child;
  };

  const ctrl = shot.createMacScreenshot({
    app: { focus() {} },
    BrowserWindow: { getFocusedWindow: () => win },
    clipboard: cb,
    dialog: {
      showMessageBox: async (_w, opts) => {
        dialogCalls.push(opts);
        return { response: dialogResponse };
      },
    },
    shell: { openExternal: (u) => openedUrls.push(u) },
    systemPreferences: { getMediaAccessStatus: () => permStatus },
    spawn: fakeSpawn,
    platform: 'darwin',
    hideDelayMs: 0,
    pasteDelayMs: 0,
  });

  // 第一次未授权 → 弹窗，选「打开系统设置」→ 打开隐私设置、不跑 screencapture
  const r1 = await ctrl.capture({ mode: 'region', sourceWin: win });
  assert.deepEqual(r1, { ok: false, reason: 'open-settings' });
  assert.equal(dialogCalls.length, 1);
  assert.deepEqual(dialogCalls[0].buttons, ['打开系统设置', '仍然截图']);
  assert.deepEqual(openedUrls, [shot.SCREEN_PRIVACY_URL]);
  assert.equal(spawnCount, 0);

  // 第二次仍未授权 → 已提示过，去重不再弹，直接放行截图
  const r2 = await ctrl.capture({ mode: 'region', sourceWin: win });
  assert.equal(r2.ok, true);
  assert.equal(dialogCalls.length, 1);
  assert.equal(spawnCount, 1);

  // 授权后状态复位；若未来再次被撤销会重新提示一次；点「仍然截图」直接继续截
  permStatus = 'granted';
  await ctrl.capture({ mode: 'region', sourceWin: win });
  assert.equal(dialogCalls.length, 1);
  permStatus = 'denied';
  dialogResponse = 1;
  const r3 = await ctrl.capture({ mode: 'region', sourceWin: win });
  assert.equal(r3.ok, true);
  assert.equal(dialogCalls.length, 2);
  assert.equal(spawnCount, 3);
});

// —— 快捷键 ⇧⌘A 放行规则（与 ⌘D 一致）——

function fakeEl({ cls = '', attrs = {}, editable = false, parent = null } = {}) {
  const classes = cls ? cls.split(/\s+/).filter(Boolean) : [];
  return {
    className: cls,
    classList: { contains: (c) => classes.includes(c) },
    isContentEditable: editable,
    parentElement: parent,
    parentNode: parent,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    getRootNode: () => ({}),
  };
}

test('classifyWindowShortcut：⇧⌘A 触发框选截图、⇧⌘S 触发滚动截图；普通 ⌘A / ⌘S 保持放行；编辑器内放行、聊天输入框触发', () => {
  const ev = (over = {}) => ({
    key: 'A',
    code: 'KeyA',
    metaKey: true,
    shiftKey: true,
    ctrlKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 65,
    defaultPrevented: false,
    target: fakeEl({ cls: 'page-body' }),
    ...over,
  });

  assert.equal(preload.classifyWindowShortcut(ev()), 'screenshot-region');
  assert.equal(preload.classifyWindowShortcut(ev({ key: 'S', code: 'KeyS', keyCode: 83 })), 'screenshot-scroll');
  // 普通 ⌘A（全选）与 ⌘S（保存）不拦截
  assert.equal(preload.classifyWindowShortcut(ev({ shiftKey: false, key: 'a' })), null);
  assert.equal(preload.classifyWindowShortcut(ev({ shiftKey: false, key: 's', code: 'KeyS', keyCode: 83 })), null);
  assert.equal(preload.classifyWindowShortcut(ev({ metaKey: false, ctrlKey: true })), null);
  assert.equal(preload.classifyWindowShortcut(ev({ altKey: true })), null);
  assert.equal(preload.classifyWindowShortcut(ev({ repeat: true })), null);

  // CodeMirror 等编辑器内放行
  const cmRoot = fakeEl({ cls: 'cm-editor cm-focused' });
  const cmLine = fakeEl({ cls: 'cm-line', parent: cmRoot });
  assert.equal(preload.classifyWindowShortcut(ev({ target: cmLine })), null);
  assert.equal(preload.classifyWindowShortcut(ev({ key: 'S', code: 'KeyS', target: cmLine })), null);
  for (const cls of ['CodeMirror', 'monaco-editor', 'ProseMirror', 'ql-editor', 'xterm']) {
    const ed = fakeEl({ cls });
    assert.equal(preload.classifyWindowShortcut(ev({ target: fakeEl({ parent: ed }) })), null, cls);
  }
  const rich = fakeEl({ attrs: { contenteditable: 'true' }, editable: true });
  assert.equal(preload.classifyWindowShortcut(ev({ target: rich })), null);

  // Bridge 聊天输入框触发截图与滚动截图
  const claudeComposer = fakeEl({ cls: 'field', attrs: { 'data-sel-composer': '', contenteditable: 'true' }, editable: true });
  assert.equal(preload.classifyWindowShortcut(ev({ target: claudeComposer })), 'screenshot-region');
  assert.equal(preload.classifyWindowShortcut(ev({ key: 'S', code: 'KeyS', target: claudeComposer })), 'screenshot-scroll');
  const studioComposer = fakeEl({ cls: 'cp-field', attrs: { contenteditable: 'true' }, editable: true });
  assert.equal(preload.classifyWindowShortcut(ev({ target: studioComposer })), 'screenshot-region');
});

// —— FOCUS_COMPOSER_SCRIPT 沙箱 DOM 验证（各会话页定位、降级与媒体查看器关闭）——

async function runFocusScript({
  tier1 = [], tier2 = [], activeElement = null, hitOverride = null,
  fullscreenElement = null, exitFullscreen = null,
} = {}) {
  const makeNode = (spec) => {
    const n = {
      tagName: (spec.tag || 'DIV').toUpperCase(),
      disabled: Boolean(spec.disabled),
      readOnly: Boolean(spec.readOnly),
      isContentEditable: Boolean(spec.editable),
      focused: false,
      _ancestors: spec.ancestors || [],
      getAttribute: (k) => (k === 'contenteditable' && spec.editable ? 'true' : null),
      closest(sel) {
        const tokens = sel.split(',').map((s) => s.trim());
        for (const a of this._ancestors) {
          if (tokens.includes(a)) return { contains: () => false };
        }
        return null;
      },
      contains: (other) => other === n,
      getBoundingClientRect: () => spec.rect || { left: 100, top: 600, right: 700, bottom: 680, width: 600, height: 80 },
      focus() { this.focused = true; },
    };
    return n;
  };
  const t1Nodes = tier1.map((s) => makeNode(s));
  const t2Nodes = tier2.map((s) => makeNode(s));
  const doc = {
    activeElement,
    fullscreenElement,
    exitFullscreen,
    querySelectorAll(sel) {
      if (sel.includes('data-sel-composer')) return t1Nodes;
      return t2Nodes;
    },
    elementFromPoint: (x, y) => (typeof hitOverride === 'function' ? hitOverride(x, y) : hitOverride),
  };
  class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    KeyboardEvent: FakeKeyboardEvent,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  const raw = await vm.runInNewContext(shot.FOCUS_COMPOSER_SCRIPT, { document: doc, window: win, setTimeout, Date });
  const res = raw && typeof raw === 'object' ? { ...raw } : raw;
  return { res, t1Nodes, t2Nodes, doc };
}

function makeFakeViewer({
  classes = ['vw-root', 'mv-root'],
  onEscape = () => {},
} = {}) {
  const cls = new Set(classes);
  const viewer = {
    events: [],
    classList: {
      contains: (c) => cls.has(c),
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
    },
    get className() { return [...cls].join(' '); },
    closest(sel) {
      const tokens = sel.split(',').map((s) => s.trim());
      if (tokens.some((t) => (t === '.mv-root' && cls.has('mv-root'))
        || (t === '.vw-root' && cls.has('vw-root'))
        || t === '[role="dialog"]' || t === '[aria-modal="true"]')) return viewer;
      return null;
    },
    contains(other) { return other === viewer; },
    dispatchEvent(ev) {
      viewer.events.push(ev);
      if (ev && ev.key === 'Escape') onEscape(ev, viewer);
      return true;
    },
  };
  return viewer;
}

test('classifyBlockingElement：精准区分媒体查看器与设置/确认弹窗', () => {
  const composer = { contains: (x) => x === composer };
  const viewer = makeFakeViewer();
  assert.deepEqual(shot.classifyBlockingElement(null, composer), { blocked: false, kind: 'clear', viewer: null });
  assert.deepEqual(shot.classifyBlockingElement(composer, composer), { blocked: false, kind: 'clear', viewer: null });
  assert.deepEqual(shot.classifyBlockingElement(viewer, composer), { blocked: true, kind: 'viewer', viewer });

  // 查看器内部子元素（如图片舞台或信息抽屉）也归为 viewer
  const innerDialog = {
    contains: () => false,
    closest: (sel) => (sel.includes('.mv-root') ? viewer : sel.includes('[role="dialog"]') ? innerDialog : null),
  };
  viewer.contains = (x) => x === viewer || x === innerDialog;
  assert.deepEqual(shot.classifyBlockingElement(innerDialog, composer), { blocked: true, kind: 'viewer', viewer });

  // 普通设置 / 确认弹窗 → modal，不可自动关
  const settings = {
    contains: () => false,
    closest: (sel) => (sel.includes('[role="dialog"]') || sel.includes('.sadm') ? settings : null),
  };
  assert.deepEqual(shot.classifyBlockingElement(settings, composer), { blocked: true, kind: 'modal', viewer: null });

  // 确认框叠在查看器之上（elementFromPoint 命中确认框，不在查看器内）→ modal，不动
  const confirmOverViewer = {
    contains: () => false,
    closest: (sel) => (sel.includes('[role="dialog"]') ? confirmOverViewer : null),
  };
  assert.deepEqual(shot.classifyBlockingElement(confirmOverViewer, composer), { blocked: true, kind: 'modal', viewer: null });
});

test('FOCUS_COMPOSER_SCRIPT：忽略后台 dormant/inert 页与代码编辑器/弹窗，命中会话输入框并支持语义降级', async () => {
  // 首页（无任何输入框）→ focused: false
  assert.deepEqual((await runFocusScript({})).res, { focused: false, reason: 'none' });

  // 后台保活页（.dormant / [inert]）中的 composer 不误聚焦
  const dormant = await runFocusScript({ tier1: [{ ancestors: ['.dormant', '[inert]'] }] });
  assert.deepEqual(dormant.res, { focused: false, reason: 'none' });
  assert.equal(dormant.t1Nodes[0].focused, false);

  // 可见会话页 composer（Claude / Agy / Codex / Studio）→ 正常聚焦
  const activeChat = await runFocusScript({ tier1: [{ editable: true }] });
  assert.deepEqual(activeChat.res, { focused: true, kind: 'composer' });
  assert.equal(activeChat.t1Nodes[0].focused, true);

  // 设置弹窗遮住底层 composer → 不误贴进底层会话，也不发 Esc
  let modalEscCount = 0;
  const coveredByModal = await runFocusScript({
    tier1: [{ editable: true }],
    hitOverride: {
      closest: (sel) => (sel.includes('[role="dialog"]') ? { contains: () => false } : null),
      contains: () => false,
      dispatchEvent: () => { modalEscCount += 1; },
    },
  });
  assert.deepEqual(coveredByModal.res, { focused: false, reason: 'none' });
  assert.equal(modalEscCount, 0);

  // 服务端改版去掉已知类名后，二级语义降级命中可见 textarea，但排除 .cm-editor
  const fallback = await runFocusScript({
    tier2: [
      { tag: 'textarea', ancestors: ['.cm-editor'] },
      { tag: 'textarea', ancestors: [] },
    ],
  });
  assert.deepEqual(fallback.res, { focused: true, kind: 'fallback' });
  assert.equal(fallback.t2Nodes[0].focused, false);
  assert.equal(fallback.t2Nodes[1].focused, true);
});

test('FOCUS_COMPOSER_SCRIPT：媒体查看器（.mv-root / .vw-root）挡住输入框时先发 Esc 等关闭动画结束再聚焦', async () => {
  // 1. 单层 .mv-root：收到 Esc 后进入 vw-closing，动画 90ms 后卸载 → 自动聚焦输入框
  let open = true;
  const viewer = makeFakeViewer({
    onEscape: (_ev, v) => {
      v.classList.add('vw-closing');
      setTimeout(() => { open = false; }, 90);
    },
  });
  const r1 = await runFocusScript({
    tier1: [{ editable: true }],
    hitOverride: () => (open ? viewer : null),
  });
  assert.equal(r1.res.focused, true);
  assert.equal(r1.res.kind, 'composer');
  assert.equal(r1.res.dismissedViewer, true);
  assert.equal(r1.res.escCount, 1, '进入 vw-closing 后不重复发多余 Esc');
  assert.equal(r1.t1Nodes[0].focused, true);
  assert.equal(viewer.events.length, 1);
  assert.equal(viewer.events[0].key, 'Escape');
  assert.equal(viewer.events[0].bubbles, true);

  // 2. 查看器处于 document.fullscreenElement：先 exitFullscreen 再发 Esc（兼容 .vw-root）
  let fsOpen = true;
  const order = [];
  const fsViewer = makeFakeViewer({
    classes: ['vw-root'],
    onEscape: () => {
      order.push('esc');
      fsOpen = false;
    },
  });
  let fsEl = fsViewer;
  const r2 = await runFocusScript({
    tier1: [{ editable: true }],
    hitOverride: () => (fsOpen ? fsViewer : null),
    fullscreenElement: fsEl,
    exitFullscreen: async () => {
      order.push('exitFullscreen');
      fsEl = null;
    },
  });
  assert.equal(r2.res.focused, true);
  assert.deepEqual(order, ['exitFullscreen', 'esc']);

  // 3. 层叠 previewLayers（需按 3 次 Esc 才完全关掉，最后一次带 vw-closing 动画）
  let layers = 3;
  const stacked = makeFakeViewer({
    onEscape: (_ev, v) => {
      layers -= 1;
      if (layers === 0) {
        v.classList.add('vw-closing');
        setTimeout(() => { layers = -1; }, 60);
      }
    },
  });
  const r3 = await runFocusScript({
    tier1: [{ editable: true }],
    hitOverride: () => (layers >= 0 ? stacked : null),
  });
  assert.equal(r3.res.focused, true);
  assert.equal(r3.res.escCount, 3);
  assert.equal(stacked.events.length, 3);

  // 4. 关不掉的查看器：最多发 3 次 Esc 后干净放弃，不卡死
  const stubborn = makeFakeViewer({ onEscape: () => {} });
  const r4 = await runFocusScript({
    tier1: [{ editable: true }],
    hitOverride: () => stubborn,
  });
  assert.deepEqual(r4.res, { focused: false, reason: 'none' });
  assert.equal(stubborn.events.length, 3);
});

// —— 英文文案无残留中文 ——

test('英文文案：截图菜单、权限对话框、提示文案与 Dock 菜单均无中文', async () => {
  inLang('en', () => {
    const menu = shot.screenshotMenuTemplate({ hideWindows: false });
    const dlg = shot.permissionDialogOptions();
    const dock = mw.dockMenuTemplate({ hasServer: true, onNewWindow() {}, onDuplicateWindow() {}, onScreenshot() {}, onShowMain() {} });
    const texts = [
      ...menu.map((x) => x.label).filter(Boolean),
      dlg.title,
      dlg.message,
      dlg.detail,
      ...dlg.buttons,
      ...dock.map((x) => x.label).filter(Boolean),
    ];
    for (const s of texts) assert.ok(!CJK.test(s), s);
    assert.equal(menu[0].label, 'Capture Selection (⇧⌘A)');
    assert.equal(menu[1].label, 'Capture Entire Screen');
    assert.equal(menu[2].label, 'Scroll Capture (⇧⌘S)');
    assert.equal(menu[4].label, 'Hide Bridge Windows While Capturing');
    assert.equal(dlg.buttons[0], 'Open System Settings');
    assert.equal(dlg.buttons[1], 'Capture Anyway');
    assert.ok(dock.some((x) => x.label === 'Screenshot'));
  });
});
