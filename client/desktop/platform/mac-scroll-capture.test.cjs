'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const i18n = require('../i18n.cjs');
const scrollMod = require('./mac-scroll-capture.cjs');
const shotMod = require('./mac-screenshot.cjs');

const CJK = /[\u4e00-\u9fff]/;

function inLang(lang, fn) {
  const prev = i18n.getLang();
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang(prev); }
}

function makePatternBitmap(width, height, seed = 0) {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sy = y + seed;
    const h = Math.imul(sy ^ 0x9e3779b9, 2654435761) >>> 0;
    const baseB = (h >>> 16) & 0xff;
    const baseG = (h >>> 8) & 0xff;
    const baseR = h & 0xff;
    const block = Math.floor(sy / 11);
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const ink = ((x + (h & 7)) % 11) < 5;
      buf[p] = ink ? (baseB ^ 0x44) : ((baseB + (x & 31) + block * 7) & 0xff);
      buf[p + 1] = ink ? (baseG ^ 0x22) : ((baseG + ((x * 3) & 31)) & 0xff);
      buf[p + 2] = ink ? (baseR ^ 0x66) : ((baseR + ((x * 5) & 31)) & 0xff);
      buf[p + 3] = 255;
    }
  }
  return buf;
}

function makeFakeNativeImage(width, height, data) {
  return {
    isEmpty: () => !data || data.length === 0,
    getSize: () => ({ width, height }),
    toBitmap: () => data,
    crop(r) {
      const sub = scrollMod.cropBitmapRegion(data, width, height, r);
      return makeFakeNativeImage(sub.width, sub.height, sub.data);
    },
  };
}

// —— 多显示器 + scaleFactor=2 坐标换算与控制条落位 ——

test('坐标换算：多显示器（含负坐标副屏）、刘海/菜单栏偏移与 scaleFactor=2 物理裁剪', () => {
  // 副屏在主屏左侧：x = -1920, y = 100, 1920x1080 @ 2x
  const leftDisplay = { id: 202, bounds: { x: -1920, y: 100, width: 1920, height: 1080 }, scaleFactor: 2 };
  const mapped = scrollMod.localToGlobalDip({ x: 100, y: 200, width: 500, height: 400 }, leftDisplay.bounds);
  assert.deepEqual(mapped.local, { x: 100, y: 200, width: 500, height: 400 });
  assert.deepEqual(mapped.global, { x: -1820, y: 300, width: 500, height: 400 });

  // 选区中心点（供 CGEventSetLocation 用）
  assert.deepEqual(scrollMod.selectionCenterGlobal(mapped.global), { x: -1570, y: 500 });

  // 物理裁剪：scaleFactor=2 下的 3840x2160 缩略图
  const crop = scrollMod.selectionToPhysicalCrop(mapped.local, leftDisplay, { width: 3840, height: 2160 });
  assert.deepEqual(
    { x: crop.x, y: crop.y, width: crop.width, height: crop.height },
    { x: 200, y: 400, width: 1000, height: 800 },
  );

  // macOS 菜单栏/刘海使覆盖窗下移 25pt 时，overlayBounds 自动补偿零偏移
  const notchedDisplay = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, scaleFactor: 2 };
  const shiftedOverlay = { x: 0, y: 25, width: 1512, height: 957 };
  const compensated = scrollMod.localToGlobalDip({ x: 100, y: 50, width: 300, height: 200 }, notchedDisplay.bounds, shiftedOverlay);
  assert.deepEqual(compensated.local, { x: 100, y: 75, width: 300, height: 200 });
  assert.deepEqual(compensated.global, { x: 100, y: 75, width: 300, height: 200 });
  assert.deepEqual(compensated.overlay, { x: 100, y: 50, width: 300, height: 200 });

  // 小于 80x80 视为取消
  assert.equal(scrollMod.localToGlobalDip({ x: 10, y: 10, width: 79, height: 120 }, notchedDisplay.bounds), null);
  assert.equal(scrollMod.localToGlobalDip({ x: 10, y: 10, width: 120, height: 50 }, notchedDisplay.bounds), null);
});

test('computeControlBarBounds 与 selectWindowsToHideForRegion：控制条避让边缘、截 Bridge 自身时不隐藏该窗', () => {
  const wa = { x: 0, y: 25, width: 1440, height: 875 };
  // 正常选区 → 放在下方居中
  const b1 = scrollMod.computeControlBarBounds({ x: 400, y: 100, width: 600, height: 400 }, wa, { width: 400, height: 46 });
  assert.equal(b1.y, 510);
  assert.equal(b1.x, 500);
  // 选区贴底 → 自动翻到上方
  const b2 = scrollMod.computeControlBarBounds({ x: 400, y: 400, width: 600, height: 490 }, wa, { width: 400, height: 46 });
  assert.equal(b2.y, 400 - 46 - 10);
  // 全屏选区 → 贴底居中落进 workArea
  const b3 = scrollMod.computeControlBarBounds({ x: 0, y: 25, width: 1440, height: 875 }, wa, { width: 400, height: 46 });
  assert.ok(b3.y >= wa.y && b3.y + b3.height <= wa.y + wa.height);

  // 选区落在 Bridge 窗 A 内时：A 不隐藏，窗 B 隐藏
  const mkW = (id, bounds, over = {}) => ({
    id,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFullScreen: () => false,
    getBounds: () => bounds,
    ...over,
  });
  const winA = mkW('A', { x: 0, y: 0, width: 900, height: 800 });
  const winB = mkW('B', { x: 920, y: 0, width: 500, height: 800 });
  const toHide = scrollMod.selectWindowsToHideForRegion([winA, winB], { x: 100, y: 100, width: 400, height: 500 });
  assert.deepEqual(toHide.map((w) => w.id), ['B']);
});

test('createMacScrollCapture：非 macOS 一律空操作且不注册 IPC', async () => {
  let ipcCount = 0;
  for (const platform of ['win32', 'linux']) {
    const ctrl = scrollMod.createMacScrollCapture({
      platform,
      ipcMain: { on: () => { ipcCount += 1; } },
    });
    assert.equal((await ctrl.start()).ok, false);
    assert.equal(ctrl.isActive(), false);
  }
  assert.equal(ipcCount, 0);
});

// —— 端到端流程测试：权限分支、自动滚动到底结束、慢帧降级 screencapture -R、清理兜底 ——

function createMockScrollEnv({
  accessibilityTrusted = true,
  dialogResponse = 0,
  captureModeFrames = [],
  slowMs = 0,
  hideOnCapture = false,
  bridgeWindows = [],
  manualIntervalMs = 15,
} = {}) {
  const ipcHandlers = new Map();
  const ipcMain = {
    on(ch, fn) { ipcHandlers.set(ch, fn); },
  };
  const createdWindows = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.destroyed = false;
      this.contentProtected = false;
      this.ignoreMouse = null;
      this.sentStates = [];
      this.webContents = Object.assign(new EventEmitter(), {
        send: (ch, payload) => { this.sentStates.push({ ch, payload }); },
      });
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection(v) { this.contentProtected = v; }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    setIgnoreMouseEvents(v, o) { this.ignoreMouse = { v, o }; }
    setFocusable() {}
    show() {}
    showInactive() {}
    focus() {}
    destroy() { this.destroyed = true; }
    loadFile() {
      setImmediate(() => this.webContents.emit('did-finish-load'));
      return Promise.resolve();
    }
  }

  let frameCursor = 0;
  let clock = 1000;
  const dcCalls = [];
  const desktopCapturer = {
    async getSources(opts) {
      dcCalls.push(opts);
      clock += slowMs;
      const spec = captureModeFrames[Math.min(frameCursor, captureModeFrames.length - 1)];
      frameCursor += 1;
      if (!spec) return [];
      return [{ display_id: '101', thumbnail: makeFakeNativeImage(spec.width, spec.height, spec.data) }];
    },
  };

  let accTrusted = accessibilityTrusted;
  let accPromptCalls = 0;
  const dialogCalls = [];
  const openedUrls = [];
  const notices = [];
  const writtenImages = [];
  const restoredCalls = [];
  const injectorOps = [];
  let injectorDisposed = 0;

  const ctrl = scrollMod.createMacScrollCapture({
    BrowserWindow: FakeBrowserWindow,
    ipcMain,
    clipboard: { writeImage: (img) => writtenImages.push(img) },
    nativeImage: {
      createFromBitmap: (data, { width, height }) => makeFakeNativeImage(width, height, data),
      createFromBuffer: (buf) => {
        const spec = captureModeFrames[Math.min(frameCursor, captureModeFrames.length - 1)] || { width: 200, height: 160, data: buf };
        return makeFakeNativeImage(spec.width, spec.height, spec.data);
      },
    },
    dialog: {
      showMessageBox: async (_w, opts) => {
        dialogCalls.push(opts);
        return { response: dialogResponse };
      },
    },
    shell: { openExternal: (u) => openedUrls.push(u) },
    systemPreferences: {
      isTrustedAccessibilityClient(prompt) {
        if (prompt) accPromptCalls += 1;
        return accTrusted;
      },
    },
    getScreen: () => ({
      getCursorScreenPoint: () => ({ x: 500, y: 400 }),
      getAllDisplays: () => [{ id: 101, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 25, width: 1000, height: 775 }, scaleFactor: 1 }],
      getDisplayNearestPoint: () => ({ id: 101, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 25, width: 1000, height: 775 }, scaleFactor: 1 }),
    }),
    getDesktopCapturer: () => desktopCapturer,
    createInjector: () => ({
      moveCursor: async (pt) => { injectorOps.push({ op: 'move', ...pt }); return { ok: true }; },
      scrollAt: async (req) => { injectorOps.push({ op: 'scroll', ...req }); return { ok: true }; },
      dispose: () => { injectorDisposed += 1; },
      isRunning: () => injectorDisposed === 0,
    }),
    getHideOnCapture: () => hideOnCapture,
    getWindows: () => bridgeWindows,
    restoreWindows: (list, tw, focus) => restoredCalls.push({ list: [...list], tw, focus }),
    deliverImage: async (_tw, opts) => ({ ok: true, pasted: true, fallbackNotice: opts.fallbackNotice }),
    notify: (msg) => notices.push(msg),
    platform: 'darwin',
    manualIntervalMs,
    autoSettleMs: 10,
    hideDelayMs: 0,
    now: () => clock,
  });

  const emitSelect = (rect) => ipcHandlers.get('mac-scroll:select')({ sender: createdWindows[0].webContents }, rect);
  const emitBarAction = (act) => ipcHandlers.get('mac-scroll:action')({ sender: createdWindows[1].webContents }, act);

  return {
    ctrl,
    createdWindows,
    dcCalls,
    dialogCalls,
    openedUrls,
    notices,
    writtenImages,
    restoredCalls,
    injectorOps,
    getAccPromptCalls: () => accPromptCalls,
    getInjectorDisposed: () => injectorDisposed,
    setAccTrusted: (v) => { accTrusted = v; },
    emitSelect,
    emitBarAction,
  };
}

test('权限分支：无辅助功能权限时手动模式可用，点自动滚动弹去重提示并可打开系统设置，不启动滚轮注入', async () => {
  const full0 = makePatternBitmap(1000, 800, 0);
  const env = createMockScrollEnv({
    accessibilityTrusted: false,
    dialogResponse: 0,
    captureModeFrames: [{ width: 1000, height: 800, data: full0 }],
  });

  const p = env.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env.emitSelect({ x: 100, y: 100, width: 200, height: 180 });
  await new Promise((r) => setTimeout(r, 30));

  // 覆盖窗与控制条均开启 contentProtection，且控制条收到 accessibilityTrusted=false
  assert.equal(env.createdWindows[0].contentProtected, true);
  assert.equal(env.createdWindows[0].ignoreMouse.v, true);
  assert.equal(env.createdWindows[1].contentProtected, true);
  const lastBarState = env.createdWindows[1].sentStates.at(-1).payload;
  assert.equal(lastBarState.accessibilityTrusted, false);

  // 点击自动滚动 → 触发 isTrustedAccessibilityClient(true) + 弹一次提示 + 打开辅助功能设置，不创建滚轮注入器
  env.emitBarAction('auto');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(env.getAccPromptCalls(), 1);
  assert.equal(env.dialogCalls.length, 1);
  assert.deepEqual(env.openedUrls, [scrollMod.ACCESSIBILITY_PRIVACY_URL]);
  assert.deepEqual(env.injectorOps, []);

  // 再点一次自动滚动 → 对话框去重不再反复弹出
  env.emitBarAction('auto');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.dialogCalls.length, 1);

  // 手动模式点「完成」照样能输出剪贴板并清理窗口
  env.emitBarAction('done');
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.pasted, true);
  assert.equal(env.writtenImages.length, 1);
  assert.equal(env.createdWindows[0].destroyed, true);
  assert.equal(env.createdWindows[1].destroyed, true);
});

test('自动滚动到底自动完成：注入滚轮、连续 2 帧无变化自动结束、拼接正确且销毁子进程与窗口', async () => {
  // 构造 1000x800 屏幕帧，选区 200x200 区域内向下滚动 2 步后到底（连续 2 帧静止）
  const doc = makePatternBitmap(200, 600, 5);
  const placeInScreen = (scrollY) => {
    const scr = Buffer.alloc(1000 * 800 * 4);
    for (let y = 0; y < 200; y += 1) {
      doc.copy(scr, ((100 + y) * 1000 + 100) * 4, (scrollY + y) * 200 * 4, (scrollY + y + 1) * 200 * 4);
    }
    return { width: 1000, height: 800, data: scr };
  };

  const env = createMockScrollEnv({
    accessibilityTrusted: true,
    manualIntervalMs: 500,
    captureModeFrames: [
      placeInScreen(0),
      placeInScreen(100),
      placeInScreen(210),
      placeInScreen(210), // 静止第 1 帧
      placeInScreen(210), // 静止第 2 帧 → 自动完成
    ],
  });

  const p = env.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env.emitSelect({ x: 100, y: 100, width: 200, height: 200 });
  await new Promise((r) => setTimeout(r, 30));

  env.emitBarAction('auto');
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'bottom-reached');
  assert.equal(res.scroll.width, 200);
  assert.equal(res.scroll.height, 410);
  assert.equal(env.writtenImages.length, 1);
  assert.equal(env.writtenImages[0].getSize().height, 410);
  assert.equal(env.injectorOps[0].op, 'move');
  assert.deepEqual({ x: env.injectorOps[0].x, y: env.injectorOps[0].y }, { x: 200, y: 200 });
  assert.ok(env.injectorOps.some((op) => op.op === 'scroll' && op.dy < 0));
  assert.equal(env.getInjectorDisposed(), 1, '结束时必须退出常驻滚轮子进程');
  assert.equal(env.createdWindows[0].destroyed, true);
  assert.equal(env.createdWindows[1].destroyed, true);
});

test('desktopCapturer 慢帧兜底切换到 screencapture -R 且不残留临时文件', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-scroll-fallback-'));
  const spawnCalls = [];
  const doc = makePatternBitmap(200, 400, 9);
  const fullScr = Buffer.alloc(1000 * 800 * 4);
  for (let y = 0; y < 180; y += 1) {
    doc.copy(fullScr, ((100 + y) * 1000 + 100) * 4, y * 200 * 4, (y + 1) * 200 * 4);
  }
  let clock = 1000;
  const ipcHandlers = new Map();
  const wins = [];
  class FakeWin extends EventEmitter {
    constructor(o) {
      super();
      this.bounds = { x: o.x, y: o.y, width: o.width, height: o.height };
      this.destroyed = false;
      this.webContents = Object.assign(new EventEmitter(), { send() {} });
      wins.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
    setIgnoreMouseEvents() {}
    setFocusable() {}
    show() {}
    showInactive() {}
    focus() {}
    destroy() { this.destroyed = true; }
    loadFile() { setImmediate(() => this.webContents.emit('did-finish-load')); return Promise.resolve(); }
  }

  try {
    const ctrl = scrollMod.createMacScrollCapture({
      BrowserWindow: FakeWin,
      ipcMain: { on: (c, f) => ipcHandlers.set(c, f) },
      clipboard: { writeImage() {} },
      nativeImage: {
        createFromBitmap: (d, { width, height }) => makeFakeNativeImage(width, height, d),
        createFromBuffer: () => makeFakeNativeImage(200, 180, doc.subarray(0, 200 * 180 * 4)),
      },
      getScreen: () => ({
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 1 }],
        getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 1 }),
      }),
      getDesktopCapturer: () => ({
        async getSources() {
          clock += 300; // 超过 250ms 阈值
          return [{ display_id: '1', thumbnail: makeFakeNativeImage(1000, 800, fullScr) }];
        },
      }),
      spawn: (bin, args) => {
        spawnCalls.push({ bin, args });
        const outFile = args.at(-1);
        fs.writeFileSync(outFile, Buffer.from('fake-png'));
        const c = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
        setImmediate(() => c.emit('close', 0, null));
        return c;
      },
      deliverImage: async () => ({ ok: true, pasted: true }),
      platform: 'darwin',
      manualIntervalMs: 10,
      slowThresholdMs: 250,
      tmpDir,
      now: () => clock,
    });

    const p = ctrl.start({});
    await new Promise((r) => setImmediate(r));
    ipcHandlers.get('mac-scroll:select')({ sender: wins[0].webContents }, { x: 100, y: 100, width: 200, height: 180 });
    await new Promise((r) => setTimeout(r, 80));
    ipcHandlers.get('mac-scroll:action')({ sender: wins[1].webContents }, 'done');
    const res = await p;

    assert.equal(res.ok, true);
    assert.equal(res.scroll.captureMode, 'screencapture', '连续慢帧后应自动切换为 screencapture -R');
    assert.ok(spawnCalls.length >= 1);
    assert.equal(spawnCalls[0].bin, scrollMod.SCREENCAPTURE_BIN);
    assert.deepEqual(spawnCalls[0].args.slice(0, 5), ['-x', '-R', '100,100,200,180', '-t', 'png']);
    assert.deepEqual(fs.readdirSync(tmpDir), [], '读完后必须立刻删掉临时文件，磁盘零残留');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('互斥锁与菜单项英文检查：普通截图与滚动截图共用 capturing 锁，英文无中文残留', async () => {
  let releaseScroll = null;
  const ctrl = shotMod.createMacScreenshot({
    platform: 'darwin',
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    createScrollCapture: () => ({
      start: () => new Promise((r) => { releaseScroll = r; }),
      isActive: () => Boolean(releaseScroll),
      cancel: () => {},
    }),
  });

  const pScroll = ctrl.captureScroll();
  assert.equal(ctrl.isCapturing(), true);
  assert.deepEqual(await ctrl.capture({ mode: 'region' }), { ok: false, reason: 'busy' });
  assert.deepEqual(await ctrl.captureScroll(), { ok: false, reason: 'busy' });
  releaseScroll({ ok: false, cancelled: true, reason: 'cancelled' });
  await pScroll;
  assert.equal(ctrl.isCapturing(), false);

  inLang('en', () => {
    const dlg = scrollMod.accessibilityDialogOptions();
    const menu = shotMod.screenshotMenuTemplate({ hideWindows: false });
    const texts = [dlg.title, dlg.message, dlg.detail, ...dlg.buttons, ...menu.map((m) => m.label).filter(Boolean)];
    for (const s of texts) assert.ok(!CJK.test(s), s);
    assert.equal(menu[2].label, 'Scroll Capture (⇧⌘S)');
    assert.equal(dlg.buttons[0], 'Open System Settings');
    assert.equal(dlg.buttons[1], 'Scroll Manually');
  });
});
