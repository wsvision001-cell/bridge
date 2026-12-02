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
  grabFrame = null,
  onScroll = null,
  useFakeWait = false,
  stablePollMs = 80,
  stableMaxWaitMs = 1200,
  maxRetryPerStep = 3,
  maxAutoSteps = 120,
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
  const logs = [];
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
      scrollAt: async (req) => {
        injectorOps.push({ op: 'scroll', ...req });
        if (typeof onScroll === 'function') onScroll(req);
        return { ok: true };
      },
      dispose: () => { injectorDisposed += 1; },
      isRunning: () => injectorDisposed === 0,
    }),
    getHideOnCapture: () => hideOnCapture,
    getWindows: () => bridgeWindows,
    restoreWindows: (list, tw, focus) => restoredCalls.push({ list: [...list], tw, focus }),
    deliverImage: async (_tw, opts) => ({ ok: true, pasted: true, fallbackNotice: opts.fallbackNotice }),
    notify: (msg) => notices.push(msg),
    log: (line) => logs.push(line),
    platform: 'darwin',
    manualIntervalMs,
    stablePollMs,
    stableMaxWaitMs,
    maxRetryPerStep,
    maxAutoSteps,
    hideDelayMs: 0,
    now: () => clock,
    wait: useFakeWait ? async (ms) => { clock += ms; } : null,
    grabFrame,
  });

  const emitSelect = (rect) => ipcHandlers.get('mac-scroll:select')({ sender: createdWindows[0].webContents }, rect);
  const emitBarAction = (act) => ipcHandlers.get('mac-scroll:action')({ sender: createdWindows[1].webContents }, act);
  const emitCancel = () => ipcHandlers.get('mac-scroll:cancel')({ sender: createdWindows[0].webContents });

  return {
    ctrl,
    createdWindows,
    dcCalls,
    dialogCalls,
    openedUrls,
    notices,
    logs,
    writtenImages,
    restoredCalls,
    injectorOps,
    getClock: () => clock,
    getAccPromptCalls: () => accPromptCalls,
    getInjectorDisposed: () => injectorDisposed,
    setAccTrusted: (v) => { accTrusted = v; },
    emitSelect,
    emitBarAction,
    emitCancel,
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
  // 模拟高度 410px 的可滚动文档（视口 200x200，可向下滚 210px 到底）
  const W = 200;
  const VH = 200;
  const MAX_SCROLL = 210;
  const doc = makePatternBitmap(W, VH + MAX_SCROLL, 5);
  let scrollY = 0;

  const env = createMockScrollEnv({
    accessibilityTrusted: true,
    manualIntervalMs: 5000,
    useFakeWait: true,
    onScroll: ({ dy }) => {
      // dy < 0 向下滚动，dy > 0 向上回滚
      scrollY = Math.max(0, Math.min(MAX_SCROLL, scrollY - dy));
    },
    grabFrame: async () => ({
      width: W,
      height: VH,
      data: Buffer.from(doc.subarray(scrollY * W * 4, (scrollY + VH) * W * 4)),
    }),
  });

  const p = env.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env.emitSelect({ x: 100, y: 100, width: W, height: VH });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  env.emitBarAction('auto');
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'bottom-reached');
  assert.equal(res.scroll.width, W);
  assert.equal(res.scroll.height, VH + MAX_SCROLL);
  assert.equal(env.writtenImages.length, 1);
  assert.equal(env.writtenImages[0].getSize().height, VH + MAX_SCROLL);
  assert.equal(env.injectorOps[0].op, 'move');
  assert.deepEqual({ x: env.injectorOps[0].x, y: env.injectorOps[0].y }, { x: 200, y: 200 });
  assert.ok(env.injectorOps.some((op) => op.op === 'scroll' && op.dy < 0));
  assert.equal(env.getInjectorDisposed(), 1, '结束时必须退出常驻滚轮子进程');
  assert.equal(env.createdWindows[0].destroyed, true);
  assert.equal(env.createdWindows[1].destroyed, true);
  assert.ok(env.logs.some((l) => l.includes('[mac-scroll] auto step=1')), '应记录自动滚动每步日志');
  assert.ok(env.logs.some((l) => l.includes('[mac-scroll] 结束 reason=bottom-reached') && l.includes('size=200x410')));
});

test('等待画面稳定（waitForStableFrame）：惯性减速等至连续两帧一致，不稳时到 1200ms 上限返回，全程无真 sleep', async () => {
  const W = 120;
  const H = 100;
  const doc = makePatternBitmap(W, 600, 17);
  const frameAt = (y) => ({ width: W, height: H, data: Buffer.from(doc.subarray(y * W * 4, (y + H) * W * 4)) });

  // 1. 惯性减速：前 3 次抓取仍在滑动（y=20, 45, 60），第 4 次与第 3 次一致（y=60）→ 320ms 停稳
  const seq1 = [frameAt(20), frameAt(45), frameAt(60), frameAt(60)];
  let i1 = 0;
  let clk1 = 0;
  const r1 = await scrollMod.waitForStableFrame({
    grab: async () => seq1[Math.min(i1++, seq1.length - 1)],
    waitFn: async (ms) => { clk1 += ms; },
    nowFn: () => clk1,
    pollMs: 80,
    maxWaitMs: 1200,
  });
  assert.equal(r1.stable, true);
  assert.equal(r1.polls, 4);
  assert.equal(r1.elapsed, 320);

  // 2. 画面持续变动不收敛：到达 1200ms 上限兜底返回最新帧
  let y2 = 0;
  let clk2 = 0;
  const r2 = await scrollMod.waitForStableFrame({
    grab: async () => { y2 += 15; return frameAt(y2); },
    waitFn: async (ms) => { clk2 += ms; },
    nowFn: () => clk2,
    pollMs: 80,
    maxWaitMs: 1200,
  });
  assert.equal(r2.stable, false);
  assert.ok(r2.elapsed >= 1200);
  assert.ok(r2.frame && r2.frame.height === H);
});

test('gain 自适应与闭环步长：高/低滚动增益下平滑收敛并夹在 [0.05, 5]', async () => {
  // 纯函数校验
  assert.equal(scrollMod.updateScrollGain(1.0, 200, 100), 1.5); // sample=2.0, alpha=0.5 → 1.5
  assert.equal(scrollMod.updateScrollGain(5.0, 5000, 10), 5.0);  // 上限 5
  assert.equal(scrollMod.updateScrollGain(0.05, 1, 10000), 0.05); // 下限 0.05
  assert.equal(scrollMod.computeNextInjectDistance(70, 2.0), 35);

  // 端到端：模拟真实位移 = 注入量 × 2.0（目标 35% = 70px → 初始注入 70 实际动 140 → gain 升至 1.5 → 下一步注入降至 47）
  const W = 200;
  const VH = 200;
  const MAX_SCROLL = 360;
  const doc = makePatternBitmap(W, VH + MAX_SCROLL, 23);
  let scrollY = 0;
  const downInjects = [];

  const env = createMockScrollEnv({
    accessibilityTrusted: true,
    manualIntervalMs: 5000,
    useFakeWait: true,
    onScroll: ({ dy }) => {
      if (dy < 0) downInjects.push(-dy);
      scrollY = Math.max(0, Math.min(MAX_SCROLL, scrollY - Math.round(dy * 2.0)));
    },
    grabFrame: async () => ({
      width: W,
      height: VH,
      data: Buffer.from(doc.subarray(scrollY * W * 4, (scrollY + VH) * W * 4)),
    }),
  });

  const p = env.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env.emitSelect({ x: 100, y: 100, width: W, height: VH });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  env.emitBarAction('auto');
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'bottom-reached');
  assert.equal(res.scroll.height, VH + MAX_SCROLL);
  assert.equal(downInjects[0], 70);
  assert.ok(downInjects[1] < downInjects[0], `gain 自适应应缩小第二步注入量，got ${JSON.stringify(downInjects)}`);
  assert.ok(downInjects[2] <= downInjects[1], `gain 应持续收敛，got ${JSON.stringify(downInjects)}`);
});

test('过冲回滚减半重试：单步滚过头无重叠时反向回滚确认原位（不追加）、步长减半重试并成功拼接', async () => {
  // 模拟 App 放大 4 倍：选区 200px，目标 70px，首步注入 -70 → 实际走 280px（>200 无重叠 → low-confidence）
  // 反向注入 +70 → 回到 y=0（回滚确认帧不 append）→ 减半注入 -35 → 实际走 140px（有 60px 重叠 → appended）→ gain 上调后平稳滚完
  const W = 200;
  const VH = 200;
  const MAX_SCROLL = 340;
  const doc = makePatternBitmap(W, VH + MAX_SCROLL, 31);
  let scrollY = 0;
  const scrollHistory = [];

  const env = createMockScrollEnv({
    accessibilityTrusted: true,
    manualIntervalMs: 5000,
    useFakeWait: true,
    onScroll: ({ dy }) => {
      scrollHistory.push(dy);
      scrollY = Math.max(0, Math.min(MAX_SCROLL, scrollY - dy * 4));
    },
    grabFrame: async () => ({
      width: W,
      height: VH,
      data: Buffer.from(doc.subarray(scrollY * W * 4, (scrollY + VH) * W * 4)),
    }),
  });

  const p = env.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env.emitSelect({ x: 100, y: 100, width: W, height: VH });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  env.emitBarAction('auto');
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'bottom-reached');
  assert.equal(res.scroll.height, VH + MAX_SCROLL);
  // 校验前三次滚动注入依次为：-70（过冲）→ +70（等量回滚）→ -35（减半重试）
  assert.deepEqual(scrollHistory.slice(0, 3), [-70, 70, -35]);
  assert.ok(env.logs.some((l) => l.includes('step=1') && l.includes('重试=1') && l.includes('状态=appended')));
});

test('1 帧兜底出图与取消不出图：重试 3 次仍过冲按 scene-changed 结束但仍粘贴首帧；用户取消绝不写剪贴板', async () => {
  // 场景 1：放大 30 倍，即便减半 3 次（70→35→18→10，最小步也滚 300px > 200）依然接不上 → 3 次重试后 scene-changed，仍出 1 帧图
  const W = 200;
  const VH = 200;
  const doc = makePatternBitmap(W, 2600, 41);
  let scrollY = 0;
  const scrollHistory = [];

  const env1 = createMockScrollEnv({
    accessibilityTrusted: true,
    manualIntervalMs: 5000,
    useFakeWait: true,
    onScroll: ({ dy }) => {
      scrollHistory.push(dy);
      scrollY = Math.max(0, Math.min(2400, scrollY - dy * 30));
    },
    grabFrame: async () => ({
      width: W,
      height: VH,
      data: Buffer.from(doc.subarray(scrollY * W * 4, (scrollY + VH) * W * 4)),
    }),
  });

  const p1 = env1.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env1.emitSelect({ x: 100, y: 100, width: W, height: VH });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  env1.emitBarAction('auto');
  const res1 = await p1;
  assert.equal(res1.ok, true, '非取消结束且至少 1 帧时必须兜底出图');
  assert.equal(res1.pasted, true);
  assert.equal(res1.reason, 'scene-changed');
  assert.equal(res1.scroll.frames, 1);
  assert.equal(res1.scroll.height, VH);
  assert.equal(env1.writtenImages.length, 1);
  // 初次 -70 + 回滚 +70 + 重试1(-35,+35) + 重试2(-18,+18) + 重试3(-10) 共 7 次注入
  assert.deepEqual(scrollHistory, [-70, 70, -35, 35, -18, 18, -10]);
  assert.ok(env1.logs.some((l) => l.includes('reason=scene-changed') && l.includes('frames=1') && l.includes('save=true')));

  // 场景 2：用户点「取消」→ 即使已有帧也绝不出图、不写剪贴板
  const env2 = createMockScrollEnv({
    accessibilityTrusted: true,
    manualIntervalMs: 5000,
    useFakeWait: true,
    grabFrame: async () => ({
      width: W,
      height: VH,
      data: Buffer.from(doc.subarray(0, VH * W * 4)),
    }),
  });
  const p2 = env2.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env2.emitSelect({ x: 100, y: 100, width: W, height: VH });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  env2.emitBarAction('cancel');
  const res2 = await p2;
  assert.equal(res2.ok, false);
  assert.equal(res2.cancelled, true);
  assert.equal(env2.writtenImages.length, 0, '取消时绝不能写剪贴板');
  assert.ok(env2.logs.some((l) => l.includes('reason=cancelled') && l.includes('save=false')));

  // 场景 3：切页导致回滚后也回不到上一帧 → 立刻按 scene-changed 结束并兜底出首帧，不再无谓减半重试
  const otherPage = makePatternBitmap(W, VH, 999);
  for (let i = 0; i < otherPage.length; i += 4) {
    otherPage[i] ^= 0xff;
    otherPage[i + 1] ^= 0xff;
    otherPage[i + 2] ^= 0xff;
  }
  let switched = false;
  const switchScrolls = [];
  const env3 = createMockScrollEnv({
    accessibilityTrusted: true,
    manualIntervalMs: 5000,
    useFakeWait: true,
    onScroll: ({ dy }) => {
      switchScrolls.push(dy);
      switched = true;
    },
    grabFrame: async () => ({
      width: W,
      height: VH,
      data: switched ? Buffer.from(otherPage) : Buffer.from(doc.subarray(0, VH * W * 4)),
    }),
  });
  const p3 = env3.ctrl.start({});
  await new Promise((r) => setImmediate(r));
  env3.emitSelect({ x: 100, y: 100, width: W, height: VH });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  env3.emitBarAction('auto');
  const res3 = await p3;
  assert.equal(res3.ok, true);
  assert.equal(res3.reason, 'scene-changed');
  assert.equal(res3.scroll.frames, 1);
  assert.deepEqual(switchScrolls, [-70, 70], '回滚确认不匹配时应立即停止，不再继续减半重试');
  assert.equal(env3.writtenImages.length, 1);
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

// —— 多显示器滚动截图测试：异构缩放比、负坐标副屏、菜单栏偏移、选定后即关其余屏、全屏取消 ——

test('matchDisplaySource：多屏带 display_id 时严格匹配对应屏，缺屏返回 null 绝不误用另一屏画面', () => {
  const disp1 = { id: 101, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2 };
  const disp2 = { id: 202, bounds: { x: -1200, y: -900, width: 1200, height: 900 }, scaleFactor: 1 };
  const src1 = { display_id: '101', thumbnail: makeFakeNativeImage(2000, 1600, Buffer.alloc(16)) };
  const src2 = { display_id: '202', thumbnail: makeFakeNativeImage(1200, 900, Buffer.alloc(16)) };

  assert.equal(scrollMod.matchDisplaySource([src1, src2], disp2, [disp1, disp2]), src2);
  assert.equal(scrollMod.matchDisplaySource([src1], disp2, [disp1, disp2]), null, '缺副屏源时不能拿主屏画面顶替');
  assert.equal(scrollMod.matchDisplaySource([src1], disp1, [disp1]), src1);
});

test('双屏滚动截图：主屏 2x + 负坐标副屏(x<0, y<0) 1x + 菜单栏偏移，在副屏拖选后即关主屏覆盖窗并基于副屏抓帧/注入/落控制条', async () => {
  const disp1 = { id: 101, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 25, width: 1000, height: 775 }, scaleFactor: 2 };
  const disp2 = { id: 202, bounds: { x: -1200, y: -900, width: 1200, height: 900 }, workArea: { x: -1200, y: -875, width: 1200, height: 875 }, scaleFactor: 1 };

  // 副屏滚动内容：宽 200、总高 350（视口 200，可滚 150px 到底），铺在副屏局部坐标 (100, 75)（对应覆盖窗 y=50 + 菜单栏 25pt）
  const W = 200;
  const VH = 200;
  const MAX_SCROLL = 150;
  const doc = makePatternBitmap(W, VH + MAX_SCROLL, 77);
  let scrollY = 0;

  const makeSecScreenFrame = () => {
    const scr = Buffer.alloc(1200 * 900 * 4);
    for (let y = 0; y < VH; y += 1) {
      doc.copy(scr, ((75 + y) * 1200 + 100) * 4, (scrollY + y) * W * 4, (scrollY + y + 1) * W * 4);
    }
    return scr;
  };
  const primaryScr = Buffer.alloc(2000 * 1600 * 4, 0xaa);

  const ipcHandlers = new Map();
  const createdWindows = [];
  const dcCalls = [];
  const injectorOps = [];
  const writtenImages = [];
  const restoredCalls = [];
  const logs = [];
  let clock = 1000;

  // Bridge 窗口位于主屏（选区在副屏，因此应被隐藏并在结束后恢复）
  const bridgeWin = {
    id: 'bridge-main',
    visible: true,
    isDestroyed: () => false,
    isVisible: () => bridgeWin.visible,
    isMinimized: () => false,
    isFullScreen: () => false,
    getBounds: () => ({ x: 50, y: 50, width: 800, height: 600 }),
    hide() { this.visible = false; },
  };

  class FakeDualWin extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      // 模拟副屏菜单栏使副屏选区覆盖窗下移 25pt（barWin 保留传入 bounds）
      const isSecOverlay = opts.title === 'bridge-scroll-overlay' && opts.x === disp2.bounds.x && opts.y === disp2.bounds.y;
      this.bounds = isSecOverlay
        ? { x: -1200, y: -875, width: 1200, height: 875 }
        : { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.isSecOverlay = isSecOverlay;
      this.destroyed = false;
      this.shown = false;
      this.shownInactive = false;
      this.focused = false;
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
    setBounds(b) { if (!this.isSecOverlay) this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    setIgnoreMouseEvents(v, o) { this.ignoreMouse = { v, o }; }
    setFocusable() {}
    show() { this.shown = true; }
    showInactive() { this.shown = true; this.shownInactive = true; }
    focus() { this.focused = true; }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
    loadFile() {
      setImmediate(() => this.webContents.emit('did-finish-load'));
      return Promise.resolve();
    }
  }

  const ctrl = scrollMod.createMacScrollCapture({
    BrowserWindow: FakeDualWin,
    ipcMain: { on: (ch, fn) => ipcHandlers.set(ch, fn) },
    clipboard: { writeImage: (img) => writtenImages.push(img) },
    nativeImage: { createFromBitmap: (d, { width, height }) => makeFakeNativeImage(width, height, d) },
    systemPreferences: { isTrustedAccessibilityClient: () => true },
    getScreen: () => ({
      getCursorScreenPoint: () => ({ x: 400, y: 300 }),
      getAllDisplays: () => [disp1, disp2],
      getDisplayNearestPoint: () => disp1,
    }),
    getDesktopCapturer: () => ({
      async getSources(opts) {
        dcCalls.push(opts);
        return [
          { display_id: '101', thumbnail: makeFakeNativeImage(2000, 1600, primaryScr) },
          { display_id: '202', thumbnail: makeFakeNativeImage(1200, 900, makeSecScreenFrame()) },
        ];
      },
    }),
    createInjector: () => ({
      moveCursor: async (pt) => { injectorOps.push({ op: 'move', ...pt }); return { ok: true }; },
      scrollAt: async (req) => {
        injectorOps.push({ op: 'scroll', ...req });
        scrollY = Math.max(0, Math.min(MAX_SCROLL, scrollY - req.dy));
        return { ok: true };
      },
      dispose: () => {},
    }),
    getHideOnCapture: () => true,
    getWindows: () => [bridgeWin],
    restoreWindows: (list, tw, focus) => {
      for (const w of list) w.visible = true;
      restoredCalls.push({ list: [...list], tw, focus });
    },
    deliverImage: async () => ({ ok: true, pasted: true }),
    log: (line) => logs.push(line),
    platform: 'darwin',
    manualIntervalMs: 5000,
    hideDelayMs: 0,
    now: () => clock,
    wait: async (ms) => { clock += ms; },
  });

  const p = ctrl.start({});
  await new Promise((r) => setImmediate(r));

  // 两块屏均建选区覆盖窗，主屏聚焦、副屏 showInactive
  assert.equal(createdWindows.length, 2);
  const [overlay1, overlay2] = createdWindows;
  assert.equal(overlay1.contentProtected, true);
  assert.equal(overlay2.contentProtected, true);
  assert.equal(overlay1.focused, true);
  assert.equal(overlay2.shownInactive, true);

  // 在副屏（overlay2）拖选 { x: 100, y: 50, width: 200, height: 200 }（叠加 25pt 菜单栏偏移 → local y=75, global=(-1100,-825)）
  ipcHandlers.get('mac-scroll:select')({ sender: overlay2.webContents }, { x: 100, y: 50, width: W, height: VH });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // 选定副屏后主屏覆盖窗立即关闭，副屏覆盖窗切为鼠标穿透，浮动控制条落在副屏负坐标 workArea 内
  assert.equal(overlay1.destroyed, true, '选定副屏后其余屏覆盖窗必须立即关闭');
  assert.equal(overlay2.destroyed, false);
  assert.equal(overlay2.ignoreMouse.v, true);
  assert.equal(bridgeWin.visible, false, '主屏上的 Bridge 窗应被隐藏');
  const barWin = createdWindows[2];
  assert.ok(barWin && barWin.opts.title === 'bridge-scroll-bar');
  assert.ok(barWin.bounds.x >= disp2.workArea.x && barWin.bounds.x + barWin.bounds.width <= disp2.workArea.x + disp2.workArea.width);
  assert.ok(barWin.bounds.y >= disp2.workArea.y && barWin.bounds.y + barWin.bounds.height <= disp2.workArea.y + disp2.workArea.height);
  assert.deepEqual(dcCalls[0].thumbnailSize, { width: 1200, height: 900 }, '抓帧尺寸必须按副屏 1x 计算');

  // 点自动滚动直到自然滚底完成
  ipcHandlers.get('mac-scroll:action')({ sender: barWin.webContents }, 'auto');
  const res = await p;

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'bottom-reached');
  assert.equal(res.scroll.width, W);
  assert.equal(res.scroll.height, VH + MAX_SCROLL);
  assert.equal(writtenImages.length, 1);
  assert.deepEqual(writtenImages[0].getSize(), { width: W, height: VH + MAX_SCROLL });
  // 滚轮注入落点必须在副屏负坐标选区中心 (-1100+100 = -1000, -825+100 = -725)
  assert.deepEqual(injectorOps[0], { op: 'move', x: -1000, y: -725 });
  assert.ok(injectorOps.some((op) => op.op === 'scroll' && op.x === -1000 && op.y === -725 && op.dy < 0));
  assert.equal(overlay2.destroyed, true);
  assert.equal(barWin.destroyed, true);
  assert.equal(bridgeWin.visible, true);
  assert.equal(restoredCalls.length, 1);
  assert.equal(ctrl.isActive(), false);
  assert.ok(logs.some((l) => l.includes('检测到 2 块显示器') && l.includes('id=101') && l.includes('id=202')));
  assert.ok(logs.some((l) => l.includes('选中显示器') && l.includes('id=202') && l.includes('global=(-1100,-825,200x200)')));
});

test('双屏滚动截图选区阶段取消：两扇覆盖窗一起销毁、不写剪贴板且释放活动态', async () => {
  const disp1 = { id: 101, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 25, width: 1000, height: 775 }, scaleFactor: 2 };
  const disp2 = { id: 202, bounds: { x: -1200, y: -900, width: 1200, height: 900 }, workArea: { x: -1200, y: -875, width: 1200, height: 875 }, scaleFactor: 1 };
  const ipcHandlers = new Map();
  const createdWindows = [];
  const written = [];

  class FakeWin extends EventEmitter {
    constructor(opts) {
      super();
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.destroyed = false;
      this.webContents = Object.assign(new EventEmitter(), { send() {} });
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    show() {}
    showInactive() {}
    focus() {}
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
    loadFile() { setImmediate(() => this.webContents.emit('did-finish-load')); return Promise.resolve(); }
  }

  const ctrl = scrollMod.createMacScrollCapture({
    BrowserWindow: FakeWin,
    ipcMain: { on: (ch, fn) => ipcHandlers.set(ch, fn) },
    clipboard: { writeImage: (img) => written.push(img) },
    getScreen: () => ({
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getAllDisplays: () => [disp1, disp2],
      getDisplayNearestPoint: () => disp1,
    }),
    platform: 'darwin',
  });

  const p = ctrl.start({});
  await new Promise((r) => setImmediate(r));
  assert.equal(createdWindows.length, 2);

  // 在副屏按 Esc 取消
  ipcHandlers.get('mac-scroll:cancel')({ sender: createdWindows[1].webContents });
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(written.length, 0);
  assert.equal(createdWindows[0].destroyed, true);
  assert.equal(createdWindows[1].destroyed, true);
  assert.equal(ctrl.isActive(), false);
});
