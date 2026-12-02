'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');

const i18n = require('../i18n.cjs');
const annMod = require('./mac-annotate-capture.cjs');
const shotMod = require('./mac-screenshot.cjs');

const CJK = /[\u4e00-\u9fff]/;

function inLang(lang, fn) {
  const prev = i18n.getLang();
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang(prev); }
}

function makeSolidBg(width, height, bgra = [30, 30, 30, 255]) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = bgra[0];
    buf[i + 1] = bgra[1];
    buf[i + 2] = bgra[2];
    buf[i + 3] = bgra[3];
  }
  return buf;
}

function pixelAt(buf, width, x, y) {
  const p = (y * width + x) * 4;
  return [buf[p], buf[p + 1], buf[p + 2], buf[p + 3]];
}

function makeFakeNativeImage(width, height, data, pngBuf = null) {
  const bmp = data || Buffer.alloc(0);
  const png = pngBuf || (bmp.length ? Buffer.from(`png-${width}x${height}-${bmp.length}`) : Buffer.alloc(0));
  return {
    isEmpty: () => bmp.length === 0 && png.length === 0,
    getSize: () => ({ width, height }),
    toBitmap: () => bmp,
    toPNG: () => png,
  };
}

function makeFakeBridgeWin({ id = 1, visible = true, focusResult = { focused: true, kind: 'composer' } } = {}) {
  const wc = Object.assign(new EventEmitter(), {
    id,
    pasted: 0,
    focused: 0,
    isDestroyed: () => w.destroyed,
    focus() { this.focused += 1; },
    paste() { this.pasted += 1; },
    executeJavaScript: async () => focusResult,
  });
  const w = Object.assign(new EventEmitter(), {
    webContents: wc,
    visible,
    minimized: false,
    full: false,
    destroyed: false,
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

function createFakeOverlayHost({
  display = { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2 },
  overlayBounds = null,
  sources = null,
  getSourcesError = null,
} = {}) {
  const ipcHandlers = new Map();
  const ipcMain = { on: (ch, fn) => ipcHandlers.set(ch, fn) };
  const overlayWins = [];
  class FakeOverlayWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.bounds = overlayBounds ? { ...overlayBounds } : { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.destroyed = false;
      this.shown = false;
      this.focused = false;
      this.contentProtected = false;
      this.sent = [];
      this.webContents = Object.assign(new EventEmitter(), {
        send: (ch, payload) => { this.sent.push({ ch, payload }); },
      });
      overlayWins.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection(v) { this.contentProtected = v; }
    setBounds(b) { if (!overlayBounds) this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    show() { this.shown = true; }
    focus() { this.focused = true; }
    destroy() { this.destroyed = true; }
    loadFile() {
      setImmediate(() => this.webContents.emit('did-finish-load'));
      return Promise.resolve();
    }
  }

  const desktopCapturer = {
    async getSources() {
      if (getSourcesError) throw getSourcesError;
      return sources || [];
    },
  };

  const screen = {
    getCursorScreenPoint: () => ({ x: display.bounds.x + 100, y: display.bounds.y + 100 }),
    getAllDisplays: () => [display],
    getDisplayNearestPoint: () => display,
  };

  const emitReady = () => ipcHandlers.get('mac-annotate:ready')({ sender: overlayWins.at(-1).webContents });
  const emitConfirm = (payload) => ipcHandlers.get('mac-annotate:confirm')({ sender: overlayWins.at(-1).webContents }, payload);
  const emitCancel = () => ipcHandlers.get('mac-annotate:cancel')({ sender: overlayWins.at(-1).webContents });

  return {
    ipcMain,
    BrowserWindow: FakeOverlayWindow,
    desktopCapturer,
    screen,
    overlayWins,
    emitReady,
    emitConfirm,
    emitCancel,
  };
}

// —— 1. 选区换算（Retina 2x、负坐标多显示器、菜单栏/刘海偏移）与工具栏定位 ——

test('overlayRectToPhysicalCrop：Retina 2x 与菜单栏/刘海 25pt 偏移准确换算到物理像素', () => {
  // 刘海屏 1512x982 @ 2x（物理图 3024x1964），macOS 菜单栏使覆盖窗下移 25pt
  const notchedDisplay = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, scaleFactor: 2 };
  const shiftedOverlay = { x: 0, y: 25, width: 1512, height: 957 };
  const mapped = annMod.overlayRectToPhysicalCrop(
    { x: 100, y: 50, width: 300, height: 200 },
    notchedDisplay,
    shiftedOverlay,
    { width: 3024, height: 1964 },
  );
  assert.deepEqual(mapped.local, { x: 100, y: 75, width: 300, height: 200 });
  assert.deepEqual(mapped.global, { x: 100, y: 75, width: 300, height: 200 });
  assert.deepEqual(mapped.physical, { x: 200, y: 150, width: 600, height: 400 });
  assert.equal(mapped.scaleX, 2);
  assert.equal(mapped.scaleY, 2);
  assert.equal(mapped.offsetY, 25);

  // 负坐标副屏（x = -1920, y = 100 @ 2x）
  const leftDisplay = { id: 2, bounds: { x: -1920, y: 100, width: 1920, height: 1080 }, scaleFactor: 2 };
  const mapped2 = annMod.overlayRectToPhysicalCrop(
    { x: 40, y: 60, width: 250, height: 150 },
    leftDisplay,
    leftDisplay.bounds,
    { width: 3840, height: 2160 },
  );
  assert.deepEqual(mapped2.global, { x: -1880, y: 160, width: 250, height: 150 });
  assert.deepEqual(mapped2.physical, { x: 80, y: 120, width: 500, height: 300 });

  // 太小选区返回 null
  assert.equal(annMod.overlayRectToPhysicalCrop({ x: 10, y: 10, width: 5, height: 50 }, notchedDisplay), null);
});

test('computeToolbarPosition：优先放选区下方，放不下翻上方，全屏选区放内部底部', () => {
  const below = annMod.computeToolbarPosition({ x: 300, y: 100, width: 400, height: 300 }, 1440, 900);
  assert.equal(below.placement, 'below');
  assert.equal(below.y, 408);

  const above = annMod.computeToolbarPosition({ x: 300, y: 500, width: 400, height: 380 }, 1440, 900);
  assert.equal(above.placement, 'above');
  assert.equal(above.y, 500 - 42 - 8);

  const inside = annMod.computeToolbarPosition({ x: 0, y: 0, width: 1440, height: 900 }, 1440, 900);
  assert.equal(inside.placement, 'inside');
  assert.ok(inside.y >= 8 && inside.y + inside.height <= 900 - 8);
});

// —— 2. 裁剪 + 物理像素标记合成尺寸与像素正确 ——

test('compositeAnnotatedBitmap：Retina 2x 下裁剪尺寸准确，矩形/箭头/序号圆按物理比例清晰落点', () => {
  const fullW = 800;
  const fullH = 600;
  const bg = makeSolidBg(fullW, fullH, [20, 20, 20, 255]);
  // 覆盖窗下移 25 DIP，scaleFactor=2 → 选区 (100, 50, 200, 150) 对应物理 (200, 150, 400, 300)
  const cropRect = { x: 200, y: 150, width: 400, height: 300 };
  const composed = annMod.compositeAnnotatedBitmap(
    bg,
    fullW,
    fullH,
    cropRect,
    [
      { type: 'rect', x: 120, y: 70, width: 60, height: 40, color: '#ef4444' }, // 相对裁剪区物理 (40,40)-(160,120)
      { type: 'arrow', x1: 200, y1: 120, x2: 260, y2: 120, color: '#22c55e' }, // 相对裁剪区物理 (200,140)→(320,140)
      { type: 'number', x: 250, y: 160, num: 1, color: '#3b82f6' },            // 相对裁剪区物理中心 (300,220)
    ],
    { scaleX: 2, scaleY: 2, offsetX: 0, offsetY: 25 },
  );

  assert.equal(composed.width, 400);
  assert.equal(composed.height, 300);
  assert.equal(composed.data.length, 400 * 300 * 4);

  // 红色矩形顶边应染成 #ef4444 (BGRA = 68,68,239,255)，矩形正中心保持底色（空心）
  assert.deepEqual(pixelAt(composed.data, 400, 100, 41), [68, 68, 239, 255]);
  assert.deepEqual(pixelAt(composed.data, 400, 100, 80), [20, 20, 20, 255]);
  // 绿色箭头杆中点应染成 #22c55e (BGRA = 94,197,34,255)
  assert.deepEqual(pixelAt(composed.data, 400, 250, 140), [94, 197, 34, 255]);
  // 蓝色实心序号圆中心应染成 #3b82f6 (BGRA = 246,130,59,255)
  assert.deepEqual(pixelAt(composed.data, 400, 300, 220), [246, 130, 59, 255]);
});

// —— 3. 序号递增与撤销 ——

test('createAnnotationState：序号 ①②③ 自动递增，撤销后正确回退计数且不影响其他标记', () => {
  const st = annMod.createAnnotationState();
  assert.equal(st.canUndo(), false);
  assert.equal(st.nextNumber(), 1);

  const n1 = st.add({ type: 'number', x: 10, y: 10, color: '#ef4444' });
  const n2 = st.add({ type: 'number', x: 20, y: 20, color: '#ef4444' });
  const n3 = st.add({ type: 'number', x: 30, y: 30, color: '#ef4444' });
  assert.deepEqual([n1.num, n2.num, n3.num], [1, 2, 3]);
  assert.equal(st.nextNumber(), 4);
  assert.equal(st.canUndo(), true);

  // 撤销 ③ → 下一个序号回退到 3
  assert.equal(st.undo().num, 3);
  assert.equal(st.nextNumber(), 3);

  // 加一个矩形再撤销矩形 → 下一个序号仍是 3
  st.add({ type: 'rect', x: 0, y: 0, width: 50, height: 50, color: '#facc15' });
  assert.equal(st.undo().type, 'rect');
  assert.equal(st.nextNumber(), 3);

  // 再放序号 → 3；全部撤销 → 回到 1
  assert.equal(st.add({ type: 'number', x: 40, y: 40 }).num, 3);
  assert.equal(st.undo().num, 3);
  assert.equal(st.undo().num, 2);
  assert.equal(st.undo().num, 1);
  assert.equal(st.undo(), null);
  assert.equal(st.canUndo(), false);
  assert.equal(st.nextNumber(), 1);
});

// —— 4. 端到端：回车直贴、取消不出图且恢复窗口、desktopCapturer 失败退回 screencapture ——

test('框选直贴（无标记回车完成 / 带标记完成）：写物理像素图到剪贴板、恢复窗口并直贴会话', async () => {
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2 };
  const fullBmp = makeSolidBg(2000, 1600, [40, 50, 60, 255]);
  const host = createFakeOverlayHost({
    display,
    overlayBounds: { x: 0, y: 25, width: 1000, height: 775 },
    sources: [{ display_id: '1', thumbnail: makeFakeNativeImage(2000, 1600, fullBmp) }],
  });

  const targetWin = makeFakeBridgeWin({ id: 10 });
  const sideWin = makeFakeBridgeWin({ id: 11 });
  const written = [];
  let spawnCalls = 0;

  const ctrl = shotMod.createMacScreenshot({
    app: { focus() {} },
    BrowserWindow: Object.assign(host.BrowserWindow, {
      getAllWindows: () => [targetWin, sideWin],
      getFocusedWindow: () => targetWin,
    }),
    ipcMain: host.ipcMain,
    nativeImage: {
      createFromBitmap: (data, { width, height }) => makeFakeNativeImage(width, height, data),
      createFromBuffer: (buf) => makeFakeNativeImage(600, 400, Buffer.alloc(600 * 400 * 4), buf),
    },
    clipboard: {
      writeImage: (img) => written.push(img),
      readImage: () => written.at(-1) || makeFakeNativeImage(0, 0),
    },
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    getScreen: () => host.screen,
    getDesktopCapturer: () => host.desktopCapturer,
    getWindows: () => [targetWin, sideWin],
    getHideOnCapture: () => true,
    spawn: () => { spawnCalls += 1; throw new Error('should not spawn screencapture'); },
    platform: 'darwin',
    hideDelayMs: 0,
    pasteDelayMs: 0,
  });

  // 1. 不标记直接确认（相当于按回车直贴）：选区 300x200 DIP @ 2x → 产出 600x400 物理像素图
  const p = ctrl.capture({ mode: 'region', sourceWin: targetWin });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // 抓屏前已隐藏 Bridge 窗口，覆盖窗已开启 setContentProtection(true) 并收到初始化数据
  assert.equal(targetWin.isVisible(), false);
  assert.equal(sideWin.isVisible(), false);
  assert.equal(host.overlayWins[0].contentProtected, true);
  assert.equal(host.overlayWins[0].sent[0].ch, 'mac-annotate:init');
  host.emitReady();
  assert.equal(host.overlayWins[0].shown, true);

  // ⌘Z 由主进程 before-input-event 拦截并转发 mac-annotate:undo，不被系统编辑菜单吞掉
  let prevented = false;
  host.overlayWins[0].webContents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, {
    type: 'keyDown', key: 'z', meta: true, control: false, shift: false, alt: false,
  });
  assert.equal(prevented, true);
  assert.equal(host.overlayWins[0].sent.at(-1).ch, 'mac-annotate:undo');

  // 并发互斥：框选进行中再次触发普通截图或滚动截图均被忽略
  assert.deepEqual(await ctrl.capture({ mode: 'region', sourceWin: targetWin }), { ok: false, reason: 'busy' });
  assert.deepEqual(await ctrl.captureScroll({ sourceWin: targetWin }), { ok: false, reason: 'busy' });

  // 回车确认（不带 pngBase64 时主进程直接按物理像素裁剪合成）
  host.emitConfirm({
    rect: { x: 100, y: 50, width: 300, height: 200 },
    annotations: [
      { type: 'rect', x: 110, y: 60, width: 80, height: 50, color: '#ef4444' },
      { type: 'number', x: 150, y: 90, num: 1, color: '#ef4444' },
    ],
  });
  const res = await p;

  assert.deepEqual(res, { ok: true, pasted: true, focusKind: 'composer' });
  assert.equal(spawnCalls, 0);
  assert.equal(written.length, 1);
  assert.deepEqual(written[0].getSize(), { width: 600, height: 400 });
  assert.equal(host.overlayWins[0].destroyed, true);
  assert.equal(targetWin.isVisible(), true);
  assert.equal(sideWin.isVisible(), true);
  assert.equal(targetWin.webContents.pasted, 1);
  assert.equal(ctrl.isCapturing(), false);
});

test('取消框选：不出图、不写剪贴板、销毁覆盖窗并恢复被隐藏的 Bridge 窗口', async () => {
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2 };
  const fullBmp = makeSolidBg(2000, 1600);
  const host = createFakeOverlayHost({
    display,
    sources: [{ display_id: '1', thumbnail: makeFakeNativeImage(2000, 1600, fullBmp) }],
  });

  const targetWin = makeFakeBridgeWin({ id: 20 });
  const sideWin = makeFakeBridgeWin({ id: 21 });
  const written = [];

  const ctrl = shotMod.createMacScreenshot({
    app: { focus() {} },
    BrowserWindow: Object.assign(host.BrowserWindow, {
      getAllWindows: () => [targetWin, sideWin],
      getFocusedWindow: () => targetWin,
    }),
    ipcMain: host.ipcMain,
    nativeImage: {
      createFromBitmap: (data, { width, height }) => makeFakeNativeImage(width, height, data),
    },
    clipboard: {
      writeImage: (img) => written.push(img),
      readImage: () => makeFakeNativeImage(0, 0),
    },
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    getScreen: () => host.screen,
    getDesktopCapturer: () => host.desktopCapturer,
    getWindows: () => [targetWin, sideWin],
    getHideOnCapture: () => true,
    platform: 'darwin',
    hideDelayMs: 0,
    pasteDelayMs: 0,
  });

  const p = ctrl.capture({ mode: 'region', sourceWin: targetWin });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(targetWin.isVisible(), false);
  assert.equal(sideWin.isVisible(), false);

  host.emitCancel();
  const res = await p;

  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(written.length, 0, '取消时绝不写剪贴板');
  assert.equal(targetWin.webContents.pasted, 0);
  assert.equal(host.overlayWins[0].destroyed, true);
  assert.equal(targetWin.isVisible(), true, '取消后必须恢复被隐藏的主窗');
  assert.equal(sideWin.isVisible(), true, '取消后必须恢复被隐藏的副窗');
  assert.equal(ctrl.isCapturing(), false);
});

test('desktopCapturer 失败时记日志并无缝退回 /usr/sbin/screencapture -i -c -x；整屏截图不受影响', async () => {
  const host = createFakeOverlayHost({
    getSourcesError: new Error('screen permission denied'),
  });
  const targetWin = makeFakeBridgeWin({ id: 30 });
  const logs = [];
  const spawnCalls = [];
  let clipImg = makeFakeNativeImage(0, 0);

  const fakeSpawn = (bin, args) => {
    spawnCalls.push({ bin, args });
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    setImmediate(() => {
      clipImg = makeFakeNativeImage(400, 300, Buffer.alloc(400 * 300 * 4), Buffer.from('shot-' + spawnCalls.length));
      child.emit('close', 0, null);
    });
    return child;
  };

  const ctrl = shotMod.createMacScreenshot({
    app: { focus() {} },
    BrowserWindow: Object.assign(host.BrowserWindow, {
      getAllWindows: () => [targetWin],
      getFocusedWindow: () => targetWin,
    }),
    ipcMain: host.ipcMain,
    nativeImage: {
      createFromBitmap: (data, { width, height }) => makeFakeNativeImage(width, height, data),
    },
    clipboard: {
      writeImage: (img) => { clipImg = img; },
      readImage: () => clipImg,
    },
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    getScreen: () => host.screen,
    getDesktopCapturer: () => host.desktopCapturer,
    spawn: fakeSpawn,
    log: (line) => logs.push(line),
    platform: 'darwin',
    hideDelayMs: 0,
    pasteDelayMs: 0,
  });

  // 框选：desktopCapturer 抛错 → 记日志并退回 screencapture -i -c -x
  const r1 = await ctrl.capture({ mode: 'region', sourceWin: targetWin });
  assert.equal(r1.ok, true);
  assert.equal(r1.pasted, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].bin, shotMod.SCREENCAPTURE_BIN);
  assert.deepEqual(spawnCalls[0].args, ['-i', '-c', '-x']);
  assert.ok(logs.some((l) => l.includes('回退 screencapture')));

  // 整屏截图：不走覆盖窗，直接走 screencapture -c -x
  const r2 = await ctrl.capture({ mode: 'fullscreen', sourceWin: targetWin });
  assert.equal(r2.ok, true);
  assert.deepEqual(spawnCalls[1].args, ['-c', '-x']);
});

test('非 macOS 空操作、英文文案无中文、覆盖窗内联脚本语法正确', async () => {
  let ipcCount = 0;
  for (const platform of ['win32', 'linux']) {
    const ctrl = annMod.createMacAnnotateCapture({
      platform,
      ipcMain: { on: () => { ipcCount += 1; } },
    });
    assert.equal((await ctrl.capture()).ok, false);
    assert.equal(ctrl.isActive(), false);
  }
  assert.equal(ipcCount, 0);

  inLang('en', () => {
    const l = annMod.annotateLabels();
    const texts = [l.selectHint, l.rect, l.arrow, l.number, l.undo, l.cancel, l.done, ...Object.values(l.colors)];
    for (const s of texts) assert.ok(!CJK.test(s), s);
  });

  // 校验覆盖窗 HTML 内联脚本语法无误
  const html = fs.readFileSync(annMod.OVERLAY_HTML, 'utf8');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m && m[1].length > 500);
  assert.doesNotThrow(() => new vm.Script(m[1], { filename: 'mac-annotate-overlay.html' }));
});
