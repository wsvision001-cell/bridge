'use strict';

// macOS 滚动长截图（任意 App 均可截取，纯客户端实现，不改 web/src）：
//   1. 选区覆盖窗（透明、无边框、screen-saver 置顶、setContentProtection(true) 不进截图）：
//      铺在全部显示器上，在哪块屏左键拖选矩形就以那块屏为准并立即关闭其余屏覆盖窗，Esc / 右键 / <80×80 视为取消；
//   2. 确定选区后覆盖窗切为鼠标穿透（setIgnoreMouseEvents(true, { forward: true })）只留描边，
//      旁边起可点击的浮动控制条（同样置顶 + content-protected + focusable:false 不抢目标 App 焦点）：
//      「自动滚动」「完成」「取消」+ 实时已拼接高度；
//   3. 抓帧优先 desktopCapturer.getSources({ types:['screen'], thumbnailSize: 物理像素 }) 内存裁剪（零落盘）；
//      若不可用或连续两帧慢于 250ms 自动降级为 /usr/sbin/screencapture -x -R x,y,w,h -t png 临时文件，读完即删 + finally 兜底；
//   4. 自动滚动经 mac-scroll-inject.cjs 常驻 osascript 子进程投递像素滚轮事件，并检查「辅助功能」权限（未授权仅禁自动滚动，手动照常可用）；
//   5. 拼接经 mac-scroll-stitch.cjs 纯 JS 算法去重固定顶栏/底栏、过滤静止/回滚/低置信度帧、触顶 20000px 自动停；
//   6. 输出经 nativeImage.createFromBitmap 写入剪贴板，复用 mac-screenshot 的交付链路（自动关闭 MediaViewer 并粘贴）。
// 非 macOS 一律不注册 IPC、全部空操作。

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: nodeSpawn } = require('node:child_process');
const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');
const indicatorWindow = require('./indicator-window.cjs');
const stitchMod = require('./mac-scroll-stitch.cjs');
const injectMod = require('./mac-scroll-inject.cjs');

const MENU = 'mac-menu';
const mt = (zh, p) => i18n.tc(MENU, zh, p);

const SCREENCAPTURE_BIN = '/usr/sbin/screencapture';
const ACCESSIBILITY_PRIVACY_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const OVERLAY_HTML = path.join(__dirname, 'mac-scroll-overlay.html');
const BAR_HTML = path.join(__dirname, 'mac-scroll-bar.html');
const PRELOAD_PATH = path.join(__dirname, 'mac-scroll-preload.cjs');

const MIN_SELECTION_SIZE = 80;
const BAR_WIDTH = 420;
const BAR_HEIGHT = 46;
const DEFAULT_MANUAL_INTERVAL_MS = 150;
const DEFAULT_STABLE_POLL_MS = 80;
const DEFAULT_STABLE_MAX_WAIT_MS = 1200;
const DEFAULT_MAX_RETRY_PER_STEP = 3;
const DEFAULT_HIDE_DELAY_MS = 180;
const SLOW_FRAME_THRESHOLD_MS = 250;
const SLOW_FRAME_STREAK_TO_FALLBACK = 2;
const AUTO_STALE_LIMIT = 2;
const MAX_AUTO_STEPS = 120;
const GAIN_MIN = 0.05;
const GAIN_MAX = 5;
const GAIN_ALPHA = 0.5;
const MIN_INJECT_PX = 10;

/** 根据实测滚动增益（实际位移 / 注入量）平滑更新 gain，并夹在 [0.05, 5]。 */
function updateScrollGain(prevGain, actual, injected, {
  alpha = GAIN_ALPHA,
  min = GAIN_MIN,
  max = GAIN_MAX,
} = {}) {
  const base = Number.isFinite(prevGain) && prevGain > 0 ? Math.max(min, Math.min(max, prevGain)) : 1;
  if (!(actual > 0) || !(injected > 0)) return base;
  const sample = Math.max(min, Math.min(max, actual / injected));
  const a = Math.max(0.05, Math.min(1, Number(alpha) || GAIN_ALPHA));
  return Math.max(min, Math.min(max, base * (1 - a) + sample * a));
}

/** 按目标位移与当前增益计算下一步注入像素量（正数幅值，向下注入时取负）。 */
function computeNextInjectDistance(targetDip, gain, {
  minInject = MIN_INJECT_PX,
  maxInject = 2400,
} = {}) {
  const g = Math.max(GAIN_MIN, Math.min(GAIN_MAX, Number(gain) || 1));
  const raw = Math.round(Math.max(1, Number(targetDip) || 1) / g);
  return Math.max(minInject, Math.min(maxInject, raw));
}

/**
 * 注入滚轮后轮询等待画面停稳：每 ~80ms 抓一帧并用行签名比较，连续两帧一致即视为停稳，
 * 最长等待 ~1200ms；若期间取消/暂停（shouldStop）立即返回 null。
 */
async function waitForStableFrame({
  grab,
  waitFn,
  nowFn = () => Date.now(),
  pollMs = DEFAULT_STABLE_POLL_MS,
  maxWaitMs = DEFAULT_STABLE_MAX_WAIT_MS,
  shouldStop = () => false,
} = {}) {
  const interval = Math.max(1, Number(pollMs) || DEFAULT_STABLE_POLL_MS);
  const limit = Math.max(interval, Number(maxWaitMs) || DEFAULT_STABLE_MAX_WAIT_MS);
  const startAt = nowFn();

  await waitFn(interval);
  if (shouldStop()) return null;
  let prev = await grab();
  if (!prev || shouldStop()) {
    return prev ? { frame: prev, stable: false, polls: 1, elapsed: nowFn() - startAt } : null;
  }
  let prevSig = stitchMod.extractSignature(prev);
  let polls = 1;

  while (nowFn() - startAt < limit) {
    await waitFn(interval);
    if (shouldStop()) return null;
    const curr = await grab();
    if (!curr || shouldStop()) {
      return shouldStop() ? null : { frame: prev, stable: false, polls, elapsed: nowFn() - startAt };
    }
    polls += 1;
    const currSig = stitchMod.extractSignature(curr);
    if (curr.width === prev.width && curr.height === prev.height
      && stitchMod.frameMad(prevSig, currSig, 0, curr.height, 48) <= stitchMod.IDENTICAL_FRAME_MAD) {
      return { frame: curr, stable: true, polls, elapsed: nowFn() - startAt };
    }
    prev = curr;
    prevSig = currSig;
  }

  return { frame: prev, stable: false, polls, elapsed: nowFn() - startAt };
}

/**
 * 将覆盖窗本地 DIP 选区换算为显示器本地 DIP 与全局 DIP 坐标，裁剪在显示器范围内；小于 80×80 回 null。
 * overlayBounds 可与 displayBounds 不同（例如 macOS 刘海/菜单栏导致覆盖窗被下移 25pt 时，仍能零偏差对齐）。
 */
function localToGlobalDip(localRect, displayBounds, overlayBounds = null) {
  if (!localRect || !displayBounds) return null;
  const dw = Math.max(0, Math.round(Number(displayBounds.width) || 0));
  const dh = Math.max(0, Math.round(Number(displayBounds.height) || 0));
  const dx = Math.round(Number(displayBounds.x) || 0);
  const dy = Math.round(Number(displayBounds.y) || 0);
  const ox = overlayBounds ? Math.round(Number(overlayBounds.x) || 0) : dx;
  const oy = overlayBounds ? Math.round(Number(overlayBounds.y) || 0) : dy;
  const offX = ox - dx;
  const offY = oy - dy;
  const rawX = (Number(localRect.x) || 0) + offX;
  const rawY = (Number(localRect.y) || 0) + offY;
  const lx1 = Math.max(0, Math.min(dw, Math.round(rawX)));
  const ly1 = Math.max(0, Math.min(dh, Math.round(rawY)));
  const lx2 = Math.max(lx1, Math.min(dw, Math.round(rawX + (Number(localRect.width) || 0))));
  const ly2 = Math.max(ly1, Math.min(dh, Math.round(rawY + (Number(localRect.height) || 0))));
  const width = lx2 - lx1;
  const height = ly2 - ly1;
  if (width < MIN_SELECTION_SIZE || height < MIN_SELECTION_SIZE) return null;
  return {
    local: { x: lx1, y: ly1, width, height },
    overlay: { x: lx1 - offX, y: ly1 - offY, width, height },
    global: { x: dx + lx1, y: dy + ly1, width, height },
  };
}

/** 将显示器本地 DIP 选区按 scaleFactor（或实际缩略图尺寸）换算为物理像素裁剪矩形。 */
function selectionToPhysicalCrop(localRect, display, thumbnailSize = null) {
  const bounds = display?.bounds || { width: 1, height: 1 };
  const dw = Math.max(1, Number(bounds.width) || 1);
  const dh = Math.max(1, Number(bounds.height) || 1);
  const sf = Number(display?.scaleFactor) > 0 ? Number(display.scaleFactor) : 1;
  const fullWidth = Math.max(1, Math.round(Number(thumbnailSize?.width) || dw * sf));
  const fullHeight = Math.max(1, Math.round(Number(thumbnailSize?.height) || dh * sf));
  const scaleX = fullWidth / dw;
  const scaleY = fullHeight / dh;
  const x = Math.max(0, Math.min(fullWidth - 1, Math.round((Number(localRect.x) || 0) * scaleX)));
  const y = Math.max(0, Math.min(fullHeight - 1, Math.round((Number(localRect.y) || 0) * scaleY)));
  const width = Math.max(1, Math.min(fullWidth - x, Math.round((Number(localRect.width) || 1) * scaleX)));
  const height = Math.max(1, Math.min(fullHeight - y, Math.round((Number(localRect.height) || 1) * scaleY)));
  return { x, y, width, height, fullWidth, fullHeight, scaleX, scaleY };
}

/** 选区中心点（全局 DIP，与 CoreGraphics CGPoint 坐标系一致：主屏左上为原点、Y 向下）。 */
function selectionCenterGlobal(globalRect) {
  return {
    x: Math.round((Number(globalRect.x) || 0) + (Number(globalRect.width) || 0) / 2),
    y: Math.round((Number(globalRect.y) || 0) + (Number(globalRect.height) || 0) / 2),
  };
}

/** 计算浮动控制条在 workArea 内的落位：优先放选区下方，放不下翻到上方，全屏选区则贴底居中。 */
function computeControlBarBounds(globalRect, workArea, { width = BAR_WIDTH, height = BAR_HEIGHT, gap = 10 } = {}) {
  const wa = workArea || { x: 0, y: 0, width: 1440, height: 900 };
  const pad = 8;
  const w = Math.min(width, Math.max(260, wa.width - pad * 2));
  const h = height;
  const cx = (Number(globalRect.x) || 0) + (Number(globalRect.width) || 0) / 2;
  const x = Math.round(Math.max(wa.x + pad, Math.min(wa.x + wa.width - w - pad, cx - w / 2)));

  const belowY = Math.round((Number(globalRect.y) || 0) + (Number(globalRect.height) || 0) + gap);
  const aboveY = Math.round((Number(globalRect.y) || 0) - h - gap);
  let y;
  if (belowY + h <= wa.y + wa.height - pad) y = belowY;
  else if (aboveY >= wa.y + pad) y = aboveY;
  else y = Math.round(wa.y + wa.height - h - 16);

  return { x, y, width: w, height: h };
}

/** 判断选区是否落在某扇窗口内（用于决定是否跳过隐藏该 Bridge 窗口）。 */
function isSelectionInsideWindow(globalRect, winBounds, minOverlapRatio = 0.75) {
  if (!globalRect || !winBounds) return false;
  const sx1 = Number(globalRect.x) || 0;
  const sy1 = Number(globalRect.y) || 0;
  const sw = Math.max(0, Number(globalRect.width) || 0);
  const sh = Math.max(0, Number(globalRect.height) || 0);
  const sx2 = sx1 + sw;
  const sy2 = sy1 + sh;
  const selArea = sw * sh;
  if (selArea <= 0) return false;

  const wx1 = Number(winBounds.x) || 0;
  const wy1 = Number(winBounds.y) || 0;
  const wx2 = wx1 + Math.max(0, Number(winBounds.width) || 0);
  const wy2 = wy1 + Math.max(0, Number(winBounds.height) || 0);

  const cx = sx1 + sw / 2;
  const cy = sy1 + sh / 2;
  const centerInside = cx >= wx1 && cx <= wx2 && cy >= wy1 && cy <= wy2;
  if (!centerInside) return false;

  const ix = Math.max(0, Math.min(sx2, wx2) - Math.max(sx1, wx1));
  const iy = Math.max(0, Math.min(sy2, wy2) - Math.max(sy1, wy1));
  return (ix * iy) / selArea >= minOverlapRatio;
}

/** 筛选滚动截图期间需要隐藏的 Bridge 窗口：若选区落在该窗口内，则不隐藏那一扇窗。 */
function selectWindowsToHideForRegion(windows, globalRect) {
  const out = [];
  for (const w of Array.isArray(windows) ? windows : []) {
    if (!w || w.isDestroyed?.()) continue;
    if (!w.isVisible?.()) continue;
    if (w.isMinimized?.()) continue;
    if (w.isFullScreen?.()) continue;
    let bounds = null;
    try { bounds = typeof w.getBounds === 'function' ? w.getBounds() : null; } catch { bounds = null; }
    if (bounds && isSelectionInsideWindow(globalRect, bounds)) continue;
    out.push(w);
  }
  return out;
}

/** 构造辅助功能权限未授权时的提示框选项（与屏幕录制权限弹窗风格一致，纯数据便于单测）。 */
function accessibilityDialogOptions() {
  return {
    type: 'info',
    title: mt('需要「辅助功能」权限'),
    message: mt('需要「辅助功能」权限'),
    detail: mt('未授予「辅助功能」权限时，无法自动向下滚动其他应用，但仍可手动滚动拼接。请前往「系统设置 › 隐私与安全性 › 辅助功能」允许 Bridge。'),
    buttons: [mt('打开系统设置'), mt('手动滚动')],
    defaultId: 0,
    noLink: true,
  };
}

/** 构造 screencapture 区域抓取参数（兜底抓帧时写 tmpdir 临时文件，读完立即删除）。 */
function buildScreencaptureRegionArgs(globalRect, outPath) {
  const rx = Math.round(Number(globalRect.x) || 0);
  const ry = Math.round(Number(globalRect.y) || 0);
  const rw = Math.max(1, Math.round(Number(globalRect.width) || 1));
  const rh = Math.max(1, Math.round(Number(globalRect.height) || 1));
  return ['-x', '-R', `${rx},${ry},${rw},${rh}`, '-t', 'png', String(outPath)];
}

/** 从整屏 BGRA 位图中裁出指定子矩形（避免额外图像编码开销，也可兜底 crop 尺寸偏差）。 */
function cropBitmapRegion(bitmapBuf, fullWidth, fullHeight, rect) {
  const x = Math.max(0, Math.min(fullWidth - 1, Math.round(rect.x)));
  const y = Math.max(0, Math.min(fullHeight - 1, Math.round(rect.y)));
  const width = Math.max(1, Math.min(fullWidth - x, Math.round(rect.width)));
  const height = Math.max(1, Math.min(fullHeight - y, Math.round(rect.height)));
  const srcStride = fullWidth * 4;
  const dstStride = width * 4;
  const out = Buffer.allocUnsafe(height * dstStride);
  for (let row = 0; row < height; row += 1) {
    const srcOff = (y + row) * srcStride + x * 4;
    bitmapBuf.copy(out, row * dstStride, srcOff, srcOff + dstStride);
  }
  return { width, height, data: out };
}

/** 枚举所有可用显示器；getAllDisplays 为空时按指针或主屏兜底。 */
function listDisplays(screenMod) {
  let displays = [];
  if (typeof screenMod?.getAllDisplays === 'function') {
    const raw = screenMod.getAllDisplays();
    if (Array.isArray(raw)) {
      displays = raw.filter((d) => d && d.bounds && Number(d.bounds.width) > 0 && Number(d.bounds.height) > 0);
    }
  }
  if (!displays.length) {
    let fallback = null;
    try {
      const pt = typeof screenMod?.getCursorScreenPoint === 'function' ? screenMod.getCursorScreenPoint() : { x: 0, y: 0 };
      fallback = typeof screenMod?.getDisplayNearestPoint === 'function'
        ? screenMod.getDisplayNearestPoint(pt)
        : (typeof screenMod?.getPrimaryDisplay === 'function' ? screenMod.getPrimaryDisplay() : null);
    } catch {}
    if (fallback && fallback.bounds && Number(fallback.bounds.width) > 0 && Number(fallback.bounds.height) > 0) {
      displays = [fallback];
    }
  }
  return displays;
}

/** 格式化单块显示器摘要（供日志打印：id / bounds / scaleFactor）。 */
function formatDisplaySummary(d) {
  const b = d?.bounds || {};
  const sf = Number(d?.scaleFactor) > 0 ? Number(d.scaleFactor) : 1;
  return `id=${d?.id ?? 'unknown'} bounds=(${Math.round(Number(b.x) || 0)},${Math.round(Number(b.y) || 0)},${Math.round(Number(b.width) || 0)}x${Math.round(Number(b.height) || 0)}) scale=${sf}`;
}

/** 查找光标所在显示器 id，找不到回退第一块屏。 */
function findCursorDisplayId(screenMod, displays) {
  try {
    const pt = typeof screenMod?.getCursorScreenPoint === 'function' ? screenMod.getCursorScreenPoint() : null;
    if (pt && typeof screenMod?.getDisplayNearestPoint === 'function') {
      const nearest = screenMod.getDisplayNearestPoint(pt);
      if (nearest && nearest.id != null) return nearest.id;
    }
  } catch {}
  return displays[0]?.id ?? null;
}

/** 从 desktopCapturer.getSources 结果中匹配指定显示器。 */
function matchDisplaySource(sources, display, allDisplays = []) {
  if (!Array.isArray(sources) || !sources.length) return null;
  const targetId = display && display.id != null ? String(display.id) : '';
  const hasAnyDisplayId = sources.some((s) => s && s.display_id != null && String(s.display_id) !== '');
  if (targetId && hasAnyDisplayId) {
    const byId = sources.find((s) => s && String(s.display_id || '') === targetId);
    if (byId) return byId;
    // 多屏且源列表含 display_id 时找不到对应屏，绝不拿另一块屏的画面顶替
    if (Array.isArray(allDisplays) && allDisplays.length > 1) return null;
  }
  if (Array.isArray(allDisplays) && allDisplays.length && display) {
    const idx = allDisplays.findIndex((d) => d && d.id === display.id);
    if (idx >= 0 && sources[idx]) return sources[idx];
    if (allDisplays.length > 1) return null;
  }
  return sources[0];
}

const noopScrollCapture = () => ({
  start: async () => ({ ok: false, reason: 'unsupported' }),
  isActive: () => false,
  cancel: () => {},
});

function createMacScrollCapture({
  BrowserWindow,
  ipcMain,
  clipboard,
  nativeImage,
  dialog,
  shell: electronShell,
  systemPreferences,
  getScreen = () => null,
  getDesktopCapturer = () => null,
  spawn = nodeSpawn,
  createInjector = injectMod.createScrollInjector,
  createStitcher = stitchMod.createScrollStitcher,
  getHideOnCapture = () => false,
  getWindows = () => [],
  restoreWindows = () => {},
  deliverImage = async () => ({ ok: true, pasted: false }),
  notify = () => {},
  log = () => {},
  platform = process.platform,
  manualIntervalMs = DEFAULT_MANUAL_INTERVAL_MS,
  stablePollMs = DEFAULT_STABLE_POLL_MS,
  stableMaxWaitMs = DEFAULT_STABLE_MAX_WAIT_MS,
  maxRetryPerStep = DEFAULT_MAX_RETRY_PER_STEP,
  hideDelayMs = DEFAULT_HIDE_DELAY_MS,
  slowThresholdMs = SLOW_FRAME_THRESHOLD_MS,
  maxAutoSteps = MAX_AUTO_STEPS,
  tmpDir = os.tmpdir(),
  now = () => Date.now(),
  wait: waitOverride = null,
  grabFrame: grabFrameOverride = null,
} = {}) {
  if (!shell.isMac(platform)) return noopScrollCapture();

  let activeSession = null;
  let accessibilityPrompted = false;
  let ipcRegistered = false;

  const alive = (w) => Boolean(w) && !(typeof w.isDestroyed === 'function' && w.isDestroyed());
  const defaultWait = (ms) => (ms > 0 ? new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }) : Promise.resolve());
  const wait = typeof waitOverride === 'function' ? waitOverride : defaultWait;

  function isAccessibilityTrusted() {
    if (!systemPreferences || typeof systemPreferences.isTrustedAccessibilityClient !== 'function') return true;
    try { return Boolean(systemPreferences.isTrustedAccessibilityClient(false)); } catch { return false; }
  }

  async function requestAccessibilityPermission(targetWin) {
    if (isAccessibilityTrusted()) {
      accessibilityPrompted = false;
      return true;
    }
    try { systemPreferences?.isTrustedAccessibilityClient?.(true); } catch {}
    if (accessibilityPrompted) return false;
    accessibilityPrompted = true;
    if (!dialog || typeof dialog.showMessageBox !== 'function') return false;
    try {
      const opts = accessibilityDialogOptions();
      const res = alive(targetWin)
        ? await dialog.showMessageBox(targetWin, opts)
        : await dialog.showMessageBox(opts);
      if (res?.response === 0) {
        try { electronShell?.openExternal?.(ACCESSIBILITY_PRIVACY_URL); } catch {}
      }
    } catch (error) {
      log('[mac-scroll] 辅助功能权限弹窗失败：' + (error?.message || error));
    }
    return isAccessibilityTrusted();
  }

  function ensureIpc() {
    if (ipcRegistered || !ipcMain || typeof ipcMain.on !== 'function') return;
    ipcRegistered = true;
    ipcMain.on('mac-scroll:select', (e, rect) => {
      if (!activeSession || !activeSession.hasOverlaySender(e.sender)) return;
      activeSession.onSelect(rect, e.sender);
    });
    ipcMain.on('mac-scroll:cancel', (e) => {
      if (!activeSession) return;
      const fromOverlay = activeSession.hasOverlaySender(e.sender);
      const fromBar = alive(activeSession.barWin) && activeSession.barWin.webContents === e.sender;
      if (!fromOverlay && !fromBar) return;
      activeSession.onCancel();
    });
    ipcMain.on('mac-scroll:action', (e, name) => {
      if (!activeSession || !alive(activeSession.barWin) || activeSession.barWin.webContents !== e.sender) return;
      activeSession.onBarAction(name);
    });
  }

  function runScreencaptureToFile(globalRect, tmpFile) {
    return new Promise((resolve) => {
      const args = buildScreencaptureRegionArgs(globalRect, tmpFile);
      let child = null;
      let done = false;
      const finish = (ok, reason = '') => {
        if (done) return;
        done = true;
        resolve({ ok, reason });
      };
      try {
        child = spawn(SCREENCAPTURE_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (error) {
        finish(false, String(error?.message || error));
        return;
      }
      let stderr = '';
      child.stderr?.on?.('data', (c) => { if (stderr.length < 512) stderr += String(c || ''); });
      child.on('error', (err) => finish(false, String(err?.message || err)));
      child.on('close', (code) => finish(code === 0, stderr.trim() || `exit ${code}`));
    });
  }

  function start({ targetWin = null } = {}) {
    if (activeSession) return Promise.resolve({ ok: false, reason: 'busy' });
    const screenMod = typeof getScreen === 'function' ? getScreen() : getScreen;
    if (!BrowserWindow || !screenMod) {
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    }
    ensureIpc();

    return new Promise((resolve) => {
      let finished = false;
      const selectOverlays = [];
      let overlayWin = null;
      let barWin = null;
      let manualTimer = null;
      let autoRunning = false;
      let autoPaused = false;
      let captureBusy = false;
      let phase = 'select'; // 'select' | 'capturing' | 'finishing'
      let display = null;
      let allDisplays = [];
      let selectionLocal = null;
      let selectionOverlay = null;
      let selectionGlobal = null;
      let viewportPxHeight = 0;
      let totalAutoSteps = 0;
      let stitcher = null;
      let injector = null;
      let captureMode = 'desktopCapturer'; // 'desktopCapturer' | 'screencapture'
      let slowStreak = 0;
      let loggedTiming = false;
      let accessibilityTrusted = isAccessibilityTrusted();
      let warnState = false;
      let statusOverride = '';
      let stopNotice = '';
      const hiddenWins = [];
      const tempFiles = new Set();

      const clearTimers = () => {
        if (manualTimer) { clearTimeout(manualTimer); manualTimer = null; }
      };

      const unlinkSafe = (file) => {
        if (!file) return;
        try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch {}
        tempFiles.delete(file);
      };

      const pushOverlayState = (payload) => {
        if (!alive(overlayWin)) return;
        try { overlayWin.webContents.send('mac-scroll:state', payload); } catch {}
      };

      const barLabels = () => ({
        auto: mt('自动滚动'),
        pause: mt('暂停滚动'),
        done: mt('完成'),
        cancel: mt('取消'),
        autoDisabledTip: mt('未授予「辅助功能」权限，请手动滚动或点击授权'),
      });

      const pushBarState = () => {
        if (!alive(barWin)) return;
        const st = stitcher ? stitcher.getState() : { height: 0, reachedLimit: false };
        const heightText = `${st.height} px`;
        let statusText = statusOverride;
        if (!statusText) {
          if (st.reachedLimit) statusText = mt('已达长度上限');
          else if (autoRunning) statusText = mt('自动滚动中…');
          else if (!accessibilityTrusted) statusText = mt('手动滚动（无辅助功能权限）');
          else statusText = mt('请向下滚动，或点自动滚动');
        }
        try {
          barWin.webContents.send('mac-scroll:state', {
            heightText,
            statusText,
            autoScrolling: autoRunning,
            accessibilityTrusted,
            warn: warnState || Boolean(st.reachedLimit),
            labels: barLabels(),
          });
        } catch {}
      };

      async function captureFrameViaDesktopCapturer() {
        const dc = typeof getDesktopCapturer === 'function' ? getDesktopCapturer() : getDesktopCapturer;
        if (!dc || typeof dc.getSources !== 'function') return null;
        const sf = Number(display?.scaleFactor) > 0 ? Number(display.scaleFactor) : 1;
        const thumbSize = {
          width: Math.max(1, Math.round(display.bounds.width * sf)),
          height: Math.max(1, Math.round(display.bounds.height * sf)),
        };
        const sources = await dc.getSources({ types: ['screen'], thumbnailSize: thumbSize });
        const src = matchDisplaySource(sources, display, allDisplays);
        const thumb = src && src.thumbnail;
        if (!thumb || (typeof thumb.isEmpty === 'function' && thumb.isEmpty())) return null;
        const gotSize = typeof thumb.getSize === 'function' ? thumb.getSize() : thumbSize;
        const cropRect = selectionToPhysicalCrop(selectionLocal, display, gotSize);
        if (typeof thumb.crop === 'function') {
          const cropped = thumb.crop({ x: cropRect.x, y: cropRect.y, width: cropRect.width, height: cropRect.height });
          const cSize = typeof cropped.getSize === 'function' ? cropped.getSize() : { width: cropRect.width, height: cropRect.height };
          const bmp = cropped.toBitmap();
          if (bmp && bmp.length >= cSize.width * cSize.height * 4) {
            return { width: cSize.width, height: cSize.height, data: bmp };
          }
        }
        const fullBmp = thumb.toBitmap();
        if (!fullBmp || fullBmp.length < gotSize.width * gotSize.height * 4) return null;
        return cropBitmapRegion(fullBmp, gotSize.width, gotSize.height, cropRect);
      }

      async function captureFrameViaScreencapture() {
        if (!nativeImage || typeof nativeImage.createFromBuffer !== 'function') return null;
        const tmpFile = path.join(tmpDir, `bridge-scroll-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
        tempFiles.add(tmpFile);
        try {
          const res = await runScreencaptureToFile(selectionGlobal, tmpFile);
          if (!res.ok) return null;
          const png = fs.readFileSync(tmpFile);
          if (!png || !png.length) return null;
          const img = nativeImage.createFromBuffer(png);
          if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) return null;
          const sz = img.getSize();
          const bmp = img.toBitmap();
          if (!bmp || bmp.length < sz.width * sz.height * 4) return null;
          return { width: sz.width, height: sz.height, data: bmp };
        } catch {
          return null;
        } finally {
          unlinkSafe(tmpFile);
        }
      }

      async function grabFrame() {
        if (typeof grabFrameOverride === 'function') {
          return await grabFrameOverride({ display, selectionLocal, selectionGlobal });
        }
        const t0 = now();
        if (captureMode === 'desktopCapturer') {
          let frame = null;
          try { frame = await captureFrameViaDesktopCapturer(); } catch { frame = null; }
          const elapsed = now() - t0;
          if (!frame) {
            captureMode = 'screencapture';
            log('[mac-scroll] desktopCapturer 未取到帧，切换为 screencapture -R 兜底');
            return await captureFrameViaScreencapture();
          }
          if (!loggedTiming) {
            loggedTiming = true;
            log(`[mac-scroll] 首帧抓取方式=desktopCapturer 耗时=${elapsed}ms 尺寸=${frame.width}x${frame.height}`);
          }
          if (elapsed > slowThresholdMs) {
            slowStreak += 1;
            if (slowStreak >= SLOW_FRAME_STREAK_TO_FALLBACK) {
              captureMode = 'screencapture';
              log(`[mac-scroll] desktopCapturer 连续 ${slowStreak} 帧超过 ${slowThresholdMs}ms（${elapsed}ms），切换为 screencapture -R`);
            }
          } else {
            slowStreak = 0;
          }
          return frame;
        }
        const frame = await captureFrameViaScreencapture();
        if (!loggedTiming && frame) {
          loggedTiming = true;
          log(`[mac-scroll] 首帧抓取方式=screencapture -R 耗时=${now() - t0}ms 尺寸=${frame.width}x${frame.height}`);
        }
        return frame;
      }

      function processFrame(frame) {
        if (!frame || !stitcher) return { status: 'empty' };
        const step = stitcher.addFrame(frame);
        pushBarState();
        return step;
      }

      function scheduleManualTick() {
        clearTimers();
        if (finished || phase !== 'capturing' || autoRunning) return;
        manualTimer = setTimeout(async () => {
          manualTimer = null;
          if (finished || phase !== 'capturing' || autoRunning) return;
          if (captureBusy) { scheduleManualTick(); return; }
          captureBusy = true;
          try {
            const frame = await grabFrame();
            if (finished || phase !== 'capturing' || autoRunning) return;
            const step = processFrame(frame);
            if (step.status === 'limit-reached') {
              statusOverride = mt('已达长度上限');
              warnState = true;
              pushBarState();
              await finishSession({ save: true, reason: 'limit-reached' });
              return;
            }
            if (step.status === 'horizontal') {
              stopNotice = mt('滚动截图仅支持竖直滚动，已停止');
              warnState = true;
              statusOverride = stopNotice;
              pushBarState();
              await finishSession({ save: true, reason: 'horizontal' });
              return;
            }
            if (step.status === 'scene-changed') {
              stopNotice = mt('检测到画面变化，已停止滚动截图');
              warnState = true;
              statusOverride = stopNotice;
              pushBarState();
              await finishSession({ save: true, reason: 'scene-changed' });
              return;
            }
          } catch (error) {
            log('[mac-scroll] 手动抓帧异常：' + (error?.message || error));
          } finally {
            captureBusy = false;
          }
          scheduleManualTick();
        }, Math.max(10, Number(manualIntervalMs) || DEFAULT_MANUAL_INTERVAL_MS));
        manualTimer.unref?.();
      }

      async function runAutoScrollLoop() {
        clearTimers();
        autoRunning = true;
        autoPaused = false;
        statusOverride = '';
        warnState = false;
        pushOverlayState({ mode: 'capturing', rect: selectionOverlay || selectionLocal, autoScrolling: true });
        pushBarState();

        if (!injector) {
          injector = createInjector({ spawn, platform, log });
        }
        const center = selectionCenterGlobal(selectionGlobal);
        const targetDip = Math.abs(injectMod.computeAutoScrollDelta(selectionGlobal.height));
        const frameScaleY = (selectionGlobal.height > 0 && viewportPxHeight > 0)
          ? (viewportPxHeight / selectionGlobal.height)
          : 1;
        const maxInjectDip = Math.max(selectionGlobal.height * 4, 2400);
        const maxRetries = Math.max(0, Math.floor(Number(maxRetryPerStep) ?? DEFAULT_MAX_RETRY_PER_STEP));
        let gain = 1.0;
        let staleCount = 0;

        const shouldStopAuto = () => finished || phase !== 'capturing' || !autoRunning || autoPaused;

        // 开始自动滚动时将指针轻移至选区中心（不点击），确保 WindowServer 将滚轮送到选区下方 App
        const moved = await injector.moveCursor(center);
        if (!moved.ok) {
          log('[mac-scroll] 移动指针失败：' + (moved.reason || 'unknown'));
        }

        while (totalAutoSteps < maxAutoSteps) {
          if (shouldStopAuto()) break;
          totalAutoSteps += 1;
          const stepNum = totalAutoSteps;
          let injectMag = computeNextInjectDistance(targetDip, gain, { maxInject: maxInjectDip });

          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (shouldStopAuto()) break;
            const sc = await injector.scrollAt({ x: center.x, y: center.y, dy: -injectMag });
            if (!sc.ok) {
              log('[mac-scroll] 滚轮注入失败：' + (sc.reason || 'unknown'));
              statusOverride = mt('自动滚动失败，请手动滚动');
              warnState = true;
              autoRunning = false;
              pushOverlayState({ mode: 'capturing', rect: selectionOverlay || selectionLocal, autoScrolling: false });
              pushBarState();
              scheduleManualTick();
              return;
            }
            if (shouldStopAuto()) break;

            // 等画面稳定后再把新帧交给 stitcher.addFrame
            captureBusy = true;
            let settled = null;
            let step = { status: 'empty' };
            try {
              settled = await waitForStableFrame({
                grab: grabFrame,
                waitFn: wait,
                nowFn: now,
                pollMs: stablePollMs,
                maxWaitMs: stableMaxWaitMs,
                shouldStop: shouldStopAuto,
              });
              if (!settled || !settled.frame || shouldStopAuto()) break;
              step = processFrame(settled.frame);
            } finally {
              captureBusy = false;
            }
            if (shouldStopAuto()) break;

            const actualPx = step.rawDelta || step.delta || 0;
            const actualDip = actualPx > 0 ? (actualPx / frameScaleY) : 0;
            const retryTag = attempt > 0 ? ` 重试=${attempt}` : '';

            if (step.status === 'appended' || step.status === 'limit-reached') {
              if (actualDip > 0) gain = updateScrollGain(gain, actualDip, injectMag);
              log(`[mac-scroll] auto step=${stepNum} 注入=${injectMag} 实际=${Math.round(actualDip)} gain=${gain.toFixed(2)} 状态=${step.status}${retryTag}`);
              if (step.status === 'limit-reached') {
                statusOverride = mt('已达长度上限');
                warnState = true;
                pushBarState();
                await finishSession({ save: true, reason: 'limit-reached' });
                return;
              }
              staleCount = 0;
              break;
            }

            if (step.status === 'unchanged') {
              log(`[mac-scroll] auto step=${stepNum} 注入=${injectMag} 实际=0 gain=${gain.toFixed(2)} 状态=unchanged${retryTag}`);
              staleCount += 1;
              if (staleCount >= AUTO_STALE_LIMIT) {
                // 连续 2 帧无新内容 → 认为已到底，自动结束等同于点「完成」
                await finishSession({ save: true, reason: 'bottom-reached' });
                return;
              }
              break;
            }

            if (step.status === 'horizontal') {
              log(`[mac-scroll] auto step=${stepNum} 注入=${injectMag} 实际=0 gain=${gain.toFixed(2)} 状态=horizontal${retryTag}`);
              stopNotice = mt('滚动截图仅支持竖直滚动，已停止');
              warnState = true;
              pushBarState();
              await finishSession({ save: true, reason: 'horizontal' });
              return;
            }

            if (step.status === 'low-confidence' || step.status === 'reversed' || step.status === 'scene-changed') {
              if (attempt < maxRetries) {
                // 过冲接不上：反向注入同等量回滚，等稳定后只读确认回到上一帧，步长减半重试（回滚帧绝不 append）
                const rb = await injector.scrollAt({ x: center.x, y: center.y, dy: injectMag });
                if (shouldStopAuto()) break;
                let back = null;
                if (rb.ok) {
                  captureBusy = true;
                  try {
                    back = await waitForStableFrame({
                      grab: grabFrame,
                      waitFn: wait,
                      nowFn: now,
                      pollMs: stablePollMs,
                      maxWaitMs: stableMaxWaitMs,
                      shouldStop: shouldStopAuto,
                    });
                  } finally {
                    captureBusy = false;
                  }
                }
                if (shouldStopAuto()) break;
                const backMatched = Boolean(back && back.frame && stitcher && stitcher.matchesLastFrame(back.frame));
                if (backMatched) {
                  injectMag = Math.max(MIN_INJECT_PX, Math.round(injectMag / 2));
                  continue;
                }
                log(`[mac-scroll] auto step=${stepNum} 注入=${injectMag} 实际=0 gain=${gain.toFixed(2)} 状态=scene-changed(回滚未还原)${retryTag}`);
              } else {
                log(`[mac-scroll] auto step=${stepNum} 注入=${injectMag} 实际=0 gain=${gain.toFixed(2)} 状态=scene-changed${retryTag}`);
              }
              stopNotice = mt('检测到画面变化，已停止滚动截图');
              warnState = true;
              pushBarState();
              await finishSession({ save: true, reason: 'scene-changed' });
              return;
            }

            log(`[mac-scroll] auto step=${stepNum} 注入=${injectMag} 实际=0 gain=${gain.toFixed(2)} 状态=${step.status}${retryTag}`);
            break;
          }
        }

        // 达到最大自动步数自动完成；若只是用户点了暂停则切回手动模式继续抓帧
        if (!finished && phase === 'capturing') {
          if (autoPaused) {
            autoRunning = false;
            pushOverlayState({ mode: 'capturing', rect: selectionOverlay || selectionLocal, autoScrolling: false });
            pushBarState();
            scheduleManualTick();
          } else if (autoRunning) {
            await finishSession({ save: true, reason: 'max-steps' });
          }
        }
      }

      async function beginCapturing(rect, sender = null) {
        if (finished || phase !== 'select') return;
        const picked = (sender && selectOverlays.find((it) => alive(it.win) && it.win.webContents === sender))
          || selectOverlays.find((it) => alive(it.win))
          || null;
        if (!picked) {
          await finishSession({ save: false, reason: 'no-overlay' });
          return;
        }
        let overlayBounds = null;
        try { overlayBounds = typeof picked.win.getBounds === 'function' ? picked.win.getBounds() : null; } catch {}
        const mapped = localToGlobalDip(rect, picked.display.bounds, overlayBounds);
        if (!mapped) {
          await finishSession({ save: false, cancelled: true, reason: 'too-small' });
          return;
        }
        phase = 'capturing';
        display = picked.display;
        overlayWin = picked.win;
        selectionLocal = mapped.local;
        selectionOverlay = mapped.overlay;
        selectionGlobal = mapped.global;
        log(`[mac-scroll] 选中显示器 ${formatDisplaySummary(display)} 选区 global=(${selectionGlobal.x},${selectionGlobal.y},${selectionGlobal.width}x${selectionGlobal.height})`);

        // 0. 选定目标屏后，立即关闭其余显示器的选区覆盖窗
        for (const it of selectOverlays) {
          if (it.win === overlayWin) continue;
          if (alive(it.win)) {
            try { it.win.destroy(); } catch {}
          }
        }
        selectOverlays.length = 0;

        // 1. 选区确定：选中屏的覆盖窗立刻切为鼠标穿透，只留描边
        if (alive(overlayWin)) {
          try { overlayWin.setIgnoreMouseEvents(true, { forward: true }); } catch {}
          try { overlayWin.setFocusable?.(false); } catch {}
          pushOverlayState({ mode: 'capturing', rect: selectionOverlay, autoScrolling: false });
        }

        // 2. 按配置隐藏未落入选区的 Bridge 窗口（被截的就是某扇 Bridge 窗时保留它不隐藏）
        if (getHideOnCapture()) {
          const toHide = selectWindowsToHideForRegion(getWindows(), selectionGlobal);
          for (const w of toHide) {
            try { w.hide(); hiddenWins.push(w); } catch {}
          }
          if (hiddenWins.length) await wait(hideDelayMs);
        }
        if (finished) return;

        // 3. 启动拼接器并抓首帧（起点即当前画面，不回滚到顶）
        stitcher = createStitcher();
        captureBusy = true;
        try {
          const first = await grabFrame();
          if (!first) {
            log('[mac-scroll] 首帧抓取失败');
            try { notify(mt('截图失败，请重试')); } catch {}
            await finishSession({ save: false, reason: 'capture-failed' });
            return;
          }
          viewportPxHeight = first.height;
          stitcher.addFrame(first);
        } finally {
          captureBusy = false;
        }
        if (finished) return;

        // 4. 创建浮动控制条（content-protected、screen-saver 置顶、focusable:false 不抢目标 App 焦点）
        accessibilityTrusted = isAccessibilityTrusted();
        const barBounds = computeControlBarBounds(selectionGlobal, display.workArea || display.bounds);
        barWin = new BrowserWindow({
          ...barBounds,
          useContentSize: true,
          transparent: true,
          backgroundColor: '#00000000',
          frame: false,
          hasShadow: false,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          focusable: false,
          show: false,
          title: 'bridge-scroll-bar',
          ...indicatorWindow.extraOptions(platform),
          webPreferences: {
            preload: PRELOAD_PATH,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        indicatorWindow.pinOnTop(barWin, platform);
        try { barWin.setBounds?.(barBounds); } catch {}
        try { barWin.setContentProtection(true); } catch {}
        barWin.on('closed', () => {
          if (!finished && phase === 'capturing') finishSession({ save: false, cancelled: true, reason: 'bar-closed' }).catch(() => {});
        });
        barWin.webContents.once('did-finish-load', () => {
          pushBarState();
          if (alive(barWin)) {
            try {
              if (typeof barWin.showInactive === 'function') barWin.showInactive();
              else barWin.show();
            } catch {}
          }
        });
        barWin.loadFile(BAR_HTML).catch((err) => log('[mac-scroll] 控制条页面加载失败：' + (err?.message || err)));

        // 5. 默认进入手动模式，定时抓帧拼接
        scheduleManualTick();
      }

      async function onBarAction(name) {
        if (finished || phase !== 'capturing') return;
        if (name === 'cancel') {
          await finishSession({ save: false, cancelled: true, reason: 'cancelled' });
          return;
        }
        if (name === 'done') {
          autoRunning = false;
          autoPaused = false;
          await finishSession({ save: true, reason: 'done' });
          return;
        }
        if (name === 'auto') {
          if (autoRunning) {
            // 再次点击暂停自动滚动，回到手动模式
            autoPaused = true;
            autoRunning = false;
            pushOverlayState({ mode: 'capturing', rect: selectionOverlay || selectionLocal, autoScrolling: false });
            pushBarState();
            return;
          }
          accessibilityTrusted = isAccessibilityTrusted();
          if (!accessibilityTrusted) {
            accessibilityTrusted = await requestAccessibilityPermission(targetWin);
            pushBarState();
            if (!accessibilityTrusted) return;
          }
          runAutoScrollLoop().catch((err) => {
            log('[mac-scroll] 自动滚动异常：' + (err?.message || err));
            autoRunning = false;
            pushBarState();
            scheduleManualTick();
          });
        }
      }

      function cleanupResources() {
        clearTimers();
        autoRunning = false;
        autoPaused = false;
        if (injector) {
          try { injector.dispose(); } catch {}
          injector = null;
        }
        for (const f of [...tempFiles]) unlinkSafe(f);
        for (const it of selectOverlays) {
          if (it.win && it.win !== overlayWin && alive(it.win)) {
            try { it.win.destroy(); } catch {}
          }
        }
        selectOverlays.length = 0;
        if (alive(barWin)) {
          try { barWin.destroy(); } catch {}
        }
        barWin = null;
        if (alive(overlayWin)) {
          try { overlayWin.destroy(); } catch {}
        }
        overlayWin = null;
      }

      async function finishSession({ save = true, cancelled = false, reason = 'done' } = {}) {
        if (finished) return;
        finished = true;
        phase = 'finishing';
        activeSession = null;

        const stState = stitcher ? stitcher.getState() : { frames: 0, width: 0, height: 0 };
        // 出图兜底：除用户取消外，只要 stitcher 至少有 1 帧就出图粘贴
        const shouldSave = !cancelled && save !== false && stState.frames >= 1;
        let finalImage = null;
        let meta = null;
        try {
          if (shouldSave && stitcher) {
            const stitched = stitcher.finalize();
            if (stitched && stitched.width > 0 && stitched.height > 0 && stitched.data.length > 0 && nativeImage && typeof nativeImage.createFromBitmap === 'function') {
              finalImage = nativeImage.createFromBitmap(stitched.data, { width: stitched.width, height: stitched.height });
              meta = {
                width: stitched.width,
                height: stitched.height,
                frames: stitched.frames,
                reachedLimit: stitched.reachedLimit,
                captureMode,
              };
            }
          }
        } catch (error) {
          log('[mac-scroll] 合成长图失败：' + (error?.message || error));
          finalImage = null;
        } finally {
          if (stitcher) {
            try { stitcher.dispose(); } catch {}
            stitcher = null;
          }
          cleanupResources();
        }

        const willDeliver = Boolean(shouldSave && finalImage && !(typeof finalImage.isEmpty === 'function' && finalImage.isEmpty()));
        const logFrames = meta ? meta.frames : stState.frames;
        const logSize = meta ? `${meta.width}x${meta.height}` : '0x0';
        log(`[mac-scroll] 结束 reason=${reason} steps=${totalAutoSteps} frames=${logFrames} size=${logSize} save=${willDeliver}`);

        if (stopNotice) {
          try { notify(stopNotice); } catch {}
        }

        if (!willDeliver) {
          if (hiddenWins.length) restoreWindows(hiddenWins, targetWin, false);
          if (cancelled) {
            resolve({ ok: false, cancelled: true, reason });
          } else {
            resolve({ ok: false, reason });
          }
          return;
        }

        try {
          clipboard?.writeImage?.(finalImage);
          restoreWindows(hiddenWins, targetWin, true);
          hiddenWins.length = 0;
          const delivery = await deliverImage(targetWin, {
            fallbackNotice: mt('长截图已复制，可粘贴到会话'),
          });
          resolve({ ...delivery, scroll: meta, reason });
        } catch (error) {
          if (hiddenWins.length) restoreWindows(hiddenWins, targetWin, false);
          log('[mac-scroll] 交付长截图失败：' + (error?.message || error));
          try { notify(mt('截图失败，请重试')); } catch {}
          resolve({ ok: false, reason: String(error?.message || error) });
        }
      }

      const hasOverlaySender = (sender) => {
        if (!sender) return false;
        if (alive(overlayWin) && overlayWin.webContents === sender) return true;
        return selectOverlays.some((it) => alive(it.win) && it.win.webContents === sender);
      };

      activeSession = {
        get overlayWin() { return overlayWin || selectOverlays[0]?.win || null; },
        get barWin() { return barWin; },
        hasOverlaySender,
        onSelect: (rect, sender) => { beginCapturing(rect, sender).catch((err) => { log('[mac-scroll] 选区启动失败：' + (err?.message || err)); finishSession({ save: false, reason: 'error' }); }); },
        onCancel: () => { finishSession({ save: false, cancelled: true, reason: 'cancelled' }); },
        onBarAction: (name) => { onBarAction(name).catch((err) => log('[mac-scroll] 控制条动作失败：' + (err?.message || err))); },
        cancel: () => { finishSession({ save: false, cancelled: true, reason: 'cancelled' }); },
      };

      try {
        allDisplays = listDisplays(screenMod);
        if (!allDisplays.length) {
          throw new Error('no display available');
        }
        log(`[mac-scroll] 检测到 ${allDisplays.length} 块显示器：` + allDisplays.map(formatDisplaySummary).join(' | '));
        const cursorDisplayId = findCursorDisplayId(screenMod, allDisplays);

        for (const d of allDisplays) {
          try {
            const win = new BrowserWindow({
              ...d.bounds,
              transparent: true,
              backgroundColor: '#00000000',
              frame: false,
              hasShadow: false,
              roundedCorners: false,
              resizable: false,
              movable: false,
              minimizable: false,
              maximizable: false,
              fullscreenable: false,
              enableLargerThanScreen: true,
              skipTaskbar: true,
              alwaysOnTop: true,
              focusable: true,
              show: false,
              title: 'bridge-scroll-overlay',
              ...indicatorWindow.extraOptions(platform),
              webPreferences: {
                preload: PRELOAD_PATH,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
              },
            });
            indicatorWindow.pinOnTop(win, platform);
            try { win.setBounds?.(d.bounds); } catch {}
            try { win.setContentProtection(true); } catch {}
            const entry = { display: d, win };
            selectOverlays.push(entry);

            win.on('closed', () => {
              if (!finished && (phase === 'select' || win === overlayWin)) {
                finishSession({ save: false, cancelled: true, reason: 'overlay-closed' }).catch(() => {});
              }
            });
            win.webContents.once('did-finish-load', () => {
              if (finished || phase !== 'select' || !alive(win)) return;
              try {
                win.webContents.send('mac-scroll:state', {
                  mode: 'select',
                  minSize: MIN_SELECTION_SIZE,
                  hint: mt('拖选滚动区域 · Esc 或右键取消'),
                });
              } catch {}
              const shouldFocus = d.id === cursorDisplayId || selectOverlays[0]?.win === win && !selectOverlays.some((it) => it.display.id === cursorDisplayId);
              if (shouldFocus) {
                try { win.show(); } catch {}
                try { win.focus(); } catch {}
              } else {
                try {
                  if (typeof win.showInactive === 'function') win.showInactive();
                  else win.show();
                } catch {}
              }
            });
            win.loadFile(OVERLAY_HTML).catch((err) => {
              log(`[mac-scroll] 选区覆盖窗加载失败（${formatDisplaySummary(d)}）：` + (err?.message || err));
              const idx = selectOverlays.indexOf(entry);
              if (idx >= 0) selectOverlays.splice(idx, 1);
              if (alive(win)) { try { win.destroy(); } catch {} }
              if (!finished && phase === 'select' && selectOverlays.length === 0) {
                finishSession({ save: false, reason: 'overlay-load-failed' });
              }
            });
          } catch (err) {
            log(`[mac-scroll] 创建选区覆盖窗失败（${formatDisplaySummary(d)}）：` + (err?.message || err));
          }
        }

        if (!selectOverlays.length) {
          throw new Error('overlay-create-failed');
        }
      } catch (error) {
        log('[mac-scroll] 创建选区覆盖窗失败：' + (error?.message || error));
        finishSession({ save: false, reason: String(error?.message || error) });
      }
    });
  }

  return {
    start,
    isActive: () => Boolean(activeSession),
    cancel: () => { activeSession?.cancel?.(); },
    isAccessibilityTrusted,
    requestAccessibilityPermission,
  };
}

module.exports = {
  SCREENCAPTURE_BIN,
  ACCESSIBILITY_PRIVACY_URL,
  OVERLAY_HTML,
  BAR_HTML,
  PRELOAD_PATH,
  MIN_SELECTION_SIZE,
  SLOW_FRAME_THRESHOLD_MS,
  DEFAULT_STABLE_POLL_MS,
  DEFAULT_STABLE_MAX_WAIT_MS,
  DEFAULT_MAX_RETRY_PER_STEP,
  GAIN_MIN,
  GAIN_MAX,
  GAIN_ALPHA,
  MIN_INJECT_PX,
  updateScrollGain,
  computeNextInjectDistance,
  waitForStableFrame,
  localToGlobalDip,
  selectionToPhysicalCrop,
  selectionCenterGlobal,
  computeControlBarBounds,
  isSelectionInsideWindow,
  selectWindowsToHideForRegion,
  accessibilityDialogOptions,
  buildScreencaptureRegionArgs,
  cropBitmapRegion,
  listDisplays,
  formatDisplaySummary,
  findCursorDisplayId,
  matchDisplaySource,
  createMacScrollCapture,
};
