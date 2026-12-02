'use strict';

// macOS 原生截图并直贴会话输入框（纯客户端实现，不改 web/src，不落任何磁盘临时文件）：
//   · 调用系统 /usr/sbin/screencapture，仅写入剪贴板（框选 -i -c -x，按空格切窗口；整屏 -c -x）；
//   · 对比截图前后剪贴板图片指纹：Esc 取消或剪贴板未变时静默结束，绝不把旧图片贴进会话；
//   · 截完拉回发起截图的窗口、聚焦当前可见会话输入框并调 webContents.paste()；
//     首页 / 设置等无输入框页面时保留在剪贴板并提示「截图已复制，可粘贴到会话」；
//   · 截图前按需隐藏所有可见非全屏 Bridge 窗口并在 finally 还原，不扰乱原本隐藏的主窗或最小化窗口；
//   · 屏幕录制权限检查（systemPreferences.getMediaAccessStatus('screen')）+ 本次运行内去重弹窗；
//   · 并发互斥（同时仅允许一次截图）。非 macOS 上全部空操作。

const crypto = require('node:crypto');
const { spawn: nodeSpawn } = require('node:child_process');
const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');
const scrollCaptureMod = require('./mac-scroll-capture.cjs');
const annotateCaptureMod = require('./mac-annotate-capture.cjs');

const MENU = 'mac-menu';
const mt = (zh, p) => i18n.tc(MENU, zh, p);

const SCREENCAPTURE_BIN = '/usr/sbin/screencapture';
const SCREEN_PRIVACY_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
const DEFAULT_HIDE_DELAY_MS = 180;
const DEFAULT_PASTE_DELAY_MS = 40;
const DEFAULT_FOCUS_TIMEOUT_MS = 1400;
const VIEWER_DISMISS_MAX_MS = 800;
const VIEWER_DISMISS_MAX_ESC = 3;
const MODAL_SEL = '[role="dialog"], [aria-modal="true"], .sadm';
const VIEWER_SEL = '.mv-root, .vw-root';

/** 生成 /usr/sbin/screencapture 参数：只走 -c 剪贴板，绝不落盘。 */
function buildScreencaptureArgs(mode = 'region') {
  return mode === 'fullscreen' ? ['-c', '-x'] : ['-i', '-c', '-x'];
}

/** 计算当前剪贴板图片的确定性指纹，用于可靠识别 Esc 取消并杜绝把旧图贴进会话。 */
function clipboardImageSignature(clipboard) {
  if (!clipboard || typeof clipboard.readImage !== 'function') return { empty: true, hash: '' };
  try {
    const img = clipboard.readImage();
    if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) return { empty: true, hash: '' };
    const buf = typeof img.toPNG === 'function'
      ? img.toPNG()
      : (typeof img.toBitmap === 'function' ? img.toBitmap() : null);
    if (!buf || !buf.length) return { empty: true, hash: '' };
    const sz = typeof img.getSize === 'function' ? img.getSize() : null;
    const dim = sz && Number.isFinite(sz.width) && Number.isFinite(sz.height) ? `${sz.width}x${sz.height}:` : '';
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    return { empty: false, hash: dim + digest };
  } catch {
    return { empty: true, hash: '' };
  }
}

/**
 * 根据 screencapture 退出信息与前后剪贴板图片指纹判定结果：
 *   · captured ：剪贴板存在非空图片且与截图前不同 → 允许粘贴；
 *   · cancelled：Esc 取消或剪贴板无新图且无异常报错 → 静默不贴、不报错；
 *   · failed   ：拉起失败 / 信号终止 / 非法退出码或带 stderr 且未截出新图 → 简短失败提示。
 */
function classifyCaptureOutcome({
  code = 0, signal = null, spawnError = null, stderr = '',
  before = { empty: true, hash: '' }, after = { empty: true, hash: '' },
} = {}) {
  if (spawnError) return { status: 'failed', reason: String(spawnError.message || spawnError) };
  const errText = String(stderr || '').trim();
  const hasNewImage = Boolean(after && !after.empty && (before?.empty || after.hash !== before.hash));
  if (hasNewImage) return { status: 'captured' };
  const hardFailure = Boolean(signal) || (code !== 0 && code !== 1) || (code !== 0 && Boolean(errText));
  if (hardFailure) return { status: 'failed', reason: errText || (signal ? `signal ${signal}` : `exit ${code}`) };
  return { status: 'cancelled' };
}

/**
 * 判定 elementFromPoint 命中的节点是否构成遮挡，以及遮挡层是不是可自动关闭的媒体查看器（.mv-root / .vw-root）：
 *   · clear ：未遮挡输入框（可直接聚焦粘贴）；
 *   · viewer：被媒体查看器（或其内部子层如信息抽屉/菜单）遮挡，可先发 Esc 关闭再聚焦；
 *   · modal ：被设置弹窗、确认框等其他模态层遮挡（即使叠加在查看器之上），一律不动、保持现有行为。
 */
function classifyBlockingElement(hit, el, { modalSel = MODAL_SEL, viewerSel = VIEWER_SEL } = {}) {
  if (!hit || hit === el || el?.contains?.(hit) || hit.contains?.(el)) {
    return { blocked: false, kind: 'clear', viewer: null };
  }
  const modal = typeof hit.closest === 'function' ? hit.closest(modalSel) : null;
  const viewer = typeof hit.closest === 'function' ? hit.closest(viewerSel) : null;
  if (modal && !modal.contains?.(el)) {
    if (viewer && !viewer.contains?.(el) && (modal === viewer || viewer.contains?.(modal))) {
      return { blocked: true, kind: 'viewer', viewer };
    }
    return { blocked: true, kind: 'modal', viewer: null };
  }
  if (viewer && !viewer.contains?.(el)) {
    return { blocked: true, kind: 'viewer', viewer };
  }
  return { blocked: false, kind: 'clear', viewer: null };
}

/**
 * 渲染端聚焦当前页面会话输入框的脚本（纯 DOM、带多级降级，不改 web/src）：
 *   1. 若焦点在同源分屏 iframe（如 Claude 分屏）内且该 iframe 有可见 composer，优先聚焦它；
 *   2. 一级定位（已知会话页）：[data-sel-composer]（Claude / Antigravity / dimensio）、textarea.comp-input（Codex）、.cp-field[contenteditable="true"]（Media Studio）；
 *   3. 二级语义降级（兼容服务端改版）：可见的非代码编辑器、非弹窗/设置/定时任务表单的 textarea 或 [contenteditable="true"][role="textbox"]；
 *   4. 严格排除 .keep.dormant / [inert] / 被弹窗遮挡的隐藏输入框，避免在首页/设置页误贴进后台保活页；
 *   5. 若挡住输入框的恰好是媒体查看器（.mv-root / .vw-root），先退全屏（如有）并向其派发 Escape（最多 3 次，适配层叠 previewLayers），
 *      轮询等 DOM 卸载或 vw-closing 动画结束（上限 800ms）后再执行聚焦；设置/确认框等其他模态层一律不动。
 */
const FOCUS_COMPOSER_SCRIPT = `(async () => {
  try {
    const MODAL_SEL = ${JSON.stringify(MODAL_SEL)};
    const VIEWER_SEL = ${JSON.stringify(VIEWER_SEL)};
    const EDITOR_SEL = '.cm-editor, .CodeMirror, .monaco-editor, .ProseMirror, .ql-editor, .xterm';
    const EXCLUDE_FALLBACK_SEL = EDITOR_SEL + ', ' + MODAL_SEL + ', .rt, [role="search"]';
    const TIER1_SEL = '[data-sel-composer], textarea.comp-input, .cp-field[contenteditable="true"]';
    const TIER2_SEL = 'textarea:not([disabled]):not([readonly]), [contenteditable="true"][role="textbox"]';
    const DISMISS_MAX_MS = ${VIEWER_DISMISS_MAX_MS};
    const DISMISS_MAX_ESC = ${VIEWER_DISMISS_MAX_ESC};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const hasLayoutBox = (win, el) => {
      if (!el || el.disabled || el.readOnly) return false;
      if (el.closest && el.closest('[inert], .dormant, [aria-hidden="true"]')) return false;
      const cs = win.getComputedStyle ? win.getComputedStyle(el) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0)) return false;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r || r.width <= 0 || r.height <= 0) return false;
      if (r.bottom <= 0 || r.right <= 0 || r.top >= win.innerHeight || r.left >= win.innerWidth) return false;
      return true;
    };

    const inspectHit = (doc, win, el) => {
      if (typeof doc.elementFromPoint !== 'function') return { blocked: false, kind: 'clear', viewer: null };
      const r = el.getBoundingClientRect();
      const cx = Math.min(Math.max(r.left + r.width / 2, 1), Math.max(1, win.innerWidth - 1));
      const cy = Math.min(Math.max(r.top + r.height / 2, 1), Math.max(1, win.innerHeight - 1));
      const hit = doc.elementFromPoint(cx, cy);
      if (!hit || hit === el || (el.contains && el.contains(hit)) || (hit.contains && hit.contains(el))) {
        return { blocked: false, kind: 'clear', viewer: null };
      }
      const modal = hit.closest ? hit.closest(MODAL_SEL) : null;
      const viewer = hit.closest ? hit.closest(VIEWER_SEL) : null;
      if (modal && !(modal.contains && modal.contains(el))) {
        if (viewer && !(viewer.contains && viewer.contains(el)) && (modal === viewer || (viewer.contains && viewer.contains(modal)))) {
          return { blocked: true, kind: 'viewer', viewer };
        }
        return { blocked: true, kind: 'modal', viewer: null };
      }
      if (viewer && !(viewer.contains && viewer.contains(el))) {
        return { blocked: true, kind: 'viewer', viewer };
      }
      return { blocked: false, kind: 'clear', viewer: null };
    };

    const isVisible = (doc, win, el) => hasLayoutBox(win, el) && !inspectHit(doc, win, el).blocked;

    const candidateComposers = (doc, win) => {
      const t1 = Array.from(doc.querySelectorAll(TIER1_SEL)).filter((el) => hasLayoutBox(win, el));
      if (t1.length) return t1;
      return Array.from(doc.querySelectorAll(TIER2_SEL)).filter((el) => {
        if (!hasLayoutBox(win, el)) return false;
        if (el.closest && el.closest(EXCLUDE_FALLBACK_SEL)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 120;
      });
    };

    const findBlockingViewer = (doc, win) => {
      const list = candidateComposers(doc, win);
      let viewerHit = null;
      for (const el of list) {
        const res = inspectHit(doc, win, el);
        if (!res.blocked) return null;
        if (res.kind === 'viewer' && res.viewer && !viewerHit) viewerHit = res.viewer;
      }
      return viewerHit;
    };

    const isViewerClosing = (viewer) => {
      if (!viewer) return false;
      if (viewer.classList && typeof viewer.classList.contains === 'function') {
        return viewer.classList.contains('vw-closing');
      }
      return typeof viewer.className === 'string' && viewer.className.split(/\\s+/).includes('vw-closing');
    };

    const dispatchEscape = (win, viewer) => {
      if (!viewer || typeof viewer.dispatchEvent !== 'function') return false;
      let ev;
      if (typeof win.KeyboardEvent === 'function') {
        ev = new win.KeyboardEvent('keydown', {
          key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true,
        });
      } else {
        ev = { type: 'keydown', key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
      }
      viewer.dispatchEvent(ev);
      return true;
    };

    const dismissBlockingViewer = async (doc, win) => {
      let viewer = findBlockingViewer(doc, win);
      if (!viewer) return { dismissed: false, escCount: 0 };

      // 查看器本身处于元素全屏（如视频 / HTML 预览）时，先退全屏再发 Esc
      const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement || null;
      if (fsEl && (fsEl === viewer || (viewer.contains && viewer.contains(fsEl)) || (fsEl.contains && fsEl.contains(viewer)))) {
        try {
          if (typeof doc.exitFullscreen === 'function') await doc.exitFullscreen();
          else if (typeof doc.webkitExitFullscreen === 'function') await doc.webkitExitFullscreen();
        } catch {}
        await sleep(30);
      }

      const deadline = Date.now() + DISMISS_MAX_MS;
      let escCount = 0;
      let postLimitChecks = 0;
      while (Date.now() < deadline) {
        viewer = findBlockingViewer(doc, win);
        if (!viewer) return { dismissed: true, escCount };
        if (isViewerClosing(viewer)) {
          await sleep(40);
          continue;
        }
        if (escCount < DISMISS_MAX_ESC) {
          dispatchEscape(win, viewer);
          escCount += 1;
          await sleep(50);
          continue;
        }
        // 已派发上限次数仍未进入关闭动画，稍候一拍兜底后退出
        postLimitChecks += 1;
        if (postLimitChecks > 2) break;
        await sleep(40);
      }
      return { dismissed: !findBlockingViewer(doc, win), escCount };
    };

    const focusEl = (doc, win, el) => {
      try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
      const editable = el.isContentEditable === true || (el.getAttribute && el.getAttribute('contenteditable') === 'true');
      if (editable && doc.createRange && win.getSelection) {
        try {
          const range = doc.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          const sel = win.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(range); }
        } catch {}
      }
    };

    const tryDoc = (doc, win) => {
      if (!doc || !win) return null;
      const ae = doc.activeElement;
      const t1 = Array.from(doc.querySelectorAll(TIER1_SEL)).filter((el) => isVisible(doc, win, el));
      if (t1.length) {
        const picked = (ae && t1.includes(ae)) ? ae : t1.sort((a, b) => (b.getBoundingClientRect().bottom || 0) - (a.getBoundingClientRect().bottom || 0))[0];
        focusEl(doc, win, picked);
        return { focused: true, kind: ae === picked ? 'active-composer' : 'composer' };
      }
      const t2 = Array.from(doc.querySelectorAll(TIER2_SEL)).filter((el) => {
        if (!isVisible(doc, win, el)) return false;
        if (el.closest && el.closest(EXCLUDE_FALLBACK_SEL)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 120;
      });
      if (t2.length) {
        const picked = (ae && t2.includes(ae)) ? ae : t2.sort((a, b) => (b.getBoundingClientRect().bottom || 0) - (a.getBoundingClientRect().bottom || 0))[0];
        focusEl(doc, win, picked);
        return { focused: true, kind: 'fallback' };
      }
      return null;
    };

    const tryDocWithDismiss = async (doc, win) => {
      const immediate = tryDoc(doc, win);
      if (immediate) return immediate;
      const dismissed = await dismissBlockingViewer(doc, win);
      if (!dismissed.dismissed) return null;
      const after = tryDoc(doc, win);
      if (after) return { ...after, dismissedViewer: true, escCount: dismissed.escCount };
      return null;
    };

    // 若当前焦点落在同源分屏 iframe（例如 Claude 右侧分屏），优先试它里面的 composer
    const active = document.activeElement;
    if (active && active.tagName === 'IFRAME') {
      try {
        const subDoc = active.contentDocument;
        const subWin = active.contentWindow;
        if (subDoc && subWin) {
          const subRes = await tryDocWithDismiss(subDoc, subWin);
          if (subRes) {
            try { active.focus(); } catch {}
            return subRes;
          }
        }
      } catch {}
    }

    const res = await tryDocWithDismiss(document, window);
    return res || { focused: false, reason: 'none' };
  } catch {
    return { focused: false, reason: 'error' };
  }
})()`;

/** 标题栏截图按钮右键菜单模板（框选 / 整屏 / 滚动截图 / 隐藏窗口开关）。 */
function screenshotMenuTemplate({
  hideWindows = false,
  onRegion,
  onFullscreen,
  onScroll,
  onToggleHide,
} = {}) {
  return [
    { label: mt('框选截图（⇧⌘A）'), click: () => { if (typeof onRegion === 'function') onRegion(); } },
    { label: mt('截取整个屏幕'), click: () => { if (typeof onFullscreen === 'function') onFullscreen(); } },
    { label: mt('滚动截图（⇧⌘S）'), click: () => { if (typeof onScroll === 'function') onScroll(); } },
    { type: 'separator' },
    {
      label: mt('截图时隐藏 Bridge 窗口'),
      type: 'checkbox',
      checked: Boolean(hideWindows),
      click: () => { if (typeof onToggleHide === 'function') onToggleHide(!hideWindows); },
    },
  ];
}

/** 构造屏幕录制权限未授权时的提示弹窗选项（纯数据，便于单测）。 */
function permissionDialogOptions() {
  return {
    type: 'info',
    title: mt('需要「屏幕录制」权限'),
    message: mt('需要「屏幕录制」权限'),
    detail: mt('未授予「屏幕录制」权限时，截图看不到其他软件窗口的内容。请前往「系统设置 › 隐私与安全性 › 屏幕录制」允许 Bridge。'),
    buttons: [mt('打开系统设置'), mt('仍然截图')],
    defaultId: 0,
    noLink: true,
  };
}

/** 筛选截图前需要临时隐藏的窗口：仅取当前可见、未最小化、非原生全屏的窗口（避免黑屏 Space，不碰已隐藏主窗）。 */
function selectWindowsToHide(windows) {
  const out = [];
  for (const w of Array.isArray(windows) ? windows : []) {
    if (!w || w.isDestroyed?.()) continue;
    if (!w.isVisible?.()) continue;
    if (w.isMinimized?.()) continue;
    if (w.isFullScreen?.()) continue;
    out.push(w);
  }
  return out;
}

const noopMacScreenshot = () => ({
  capture: async () => ({ ok: false, reason: 'unsupported' }),
  captureScroll: async () => ({ ok: false, reason: 'unsupported' }),
  popupMenu: () => false,
  handleChromeAction: () => false,
  isCapturing: () => false,
  getHideWindows: () => false,
  setHideWindows: () => false,
});

function createMacScreenshot({
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  nativeImage,
  clipboard,
  dialog,
  shell: electronShell,
  systemPreferences,
  getScreen = null,
  getDesktopCapturer = null,
  createScrollCapture = scrollCaptureMod.createMacScrollCapture,
  createAnnotateCapture = annotateCaptureMod.createMacAnnotateCapture,
  spawn = nodeSpawn,
  getWindows = null,
  resolveWindow = null,
  getHideOnCapture = () => false,
  setHideOnCapture = () => {},
  notify = () => {},
  log = () => {},
  platform = process.platform,
  hideDelayMs = DEFAULT_HIDE_DELAY_MS,
  pasteDelayMs = DEFAULT_PASTE_DELAY_MS,
  focusTimeoutMs = DEFAULT_FOCUS_TIMEOUT_MS,
} = {}) {
  if (!shell.isMac(platform)) return noopMacScreenshot();

  let capturing = false;
  let permissionPrompted = false;

  const alive = (w) => Boolean(w) && !(typeof w.isDestroyed === 'function' && w.isDestroyed());
  const wait = (ms) => (ms > 0 ? new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }) : Promise.resolve());

  function getHideWindows() {
    try { return Boolean(getHideOnCapture()); } catch { return false; }
  }

  function setHideWindows(next) {
    const val = Boolean(next);
    try { setHideOnCapture(val); } catch {}
    return val;
  }

  function runScreencapture(args) {
    return new Promise((resolve) => {
      let child = null;
      let done = false;
      let stderr = '';
      const finish = (res) => {
        if (done) return;
        done = true;
        resolve(res);
      };
      try {
        child = spawn(SCREENCAPTURE_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (error) {
        finish({ code: null, signal: null, spawnError: error, stderr: '' });
        return;
      }
      child.stderr?.on?.('data', (chunk) => {
        if (stderr.length < 1024) stderr += String(chunk || '');
      });
      child.on('error', (error) => finish({ code: null, signal: null, spawnError: error, stderr }));
      child.on('close', (code, signal) => finish({ code: code ?? 0, signal: signal || null, spawnError: null, stderr }));
    });
  }

  async function focusComposer(wc) {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') return { focused: false, reason: 'no-wc' };
    let timer = null;
    try {
      const read = Promise.resolve().then(() => wc.executeJavaScript(FOCUS_COMPOSER_SCRIPT)).catch(() => null);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(20, Number(focusTimeoutMs) || DEFAULT_FOCUS_TIMEOUT_MS));
        timer.unref?.();
      });
      const got = await Promise.race([read, timeout]);
      return got && typeof got === 'object' ? got : { focused: false, reason: 'timeout' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function checkScreenPermission(targetWin) {
    if (!systemPreferences || typeof systemPreferences.getMediaAccessStatus !== 'function') return 'proceed';
    let status = '';
    try { status = String(systemPreferences.getMediaAccessStatus('screen') || ''); } catch { return 'proceed'; }
    if (!status || status === 'granted') {
      permissionPrompted = false;
      return 'proceed';
    }
    if (permissionPrompted) return 'proceed';
    permissionPrompted = true;
    if (!dialog || typeof dialog.showMessageBox !== 'function') return 'proceed';
    try {
      const opts = permissionDialogOptions();
      const res = alive(targetWin)
        ? await dialog.showMessageBox(targetWin, opts)
        : await dialog.showMessageBox(opts);
      if (res?.response === 0) {
        try { electronShell?.openExternal?.(SCREEN_PRIVACY_URL); } catch {}
        return 'open-settings';
      }
      if (res?.response === 1) return 'proceed';
      return 'dismissed';
    } catch (error) {
      log('[mac-screenshot] 屏幕录制权限提示失败：' + (error?.message || error));
      return 'proceed';
    }
  }

  function resolveTargetWindow(explicitWin = null) {
    if (alive(explicitWin)) return explicitWin;
    if (typeof resolveWindow === 'function') {
      try {
        const picked = resolveWindow();
        if (alive(picked)) return picked;
      } catch {}
    }
    try {
      const focused = BrowserWindow?.getFocusedWindow?.();
      if (alive(focused)) return focused;
    } catch {}
    return null;
  }

  function listHideableWindows() {
    if (typeof getWindows === 'function') {
      try { return selectWindowsToHide(getWindows()); } catch { return []; }
    }
    if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
      try { return selectWindowsToHide(BrowserWindow.getAllWindows()); } catch { return []; }
    }
    return [];
  }

  function restoreWindows(hiddenWins, targetWin, shouldFocusTarget) {
    for (const w of hiddenWins) {
      if (!alive(w) || w === targetWin) continue;
      try {
        if (typeof w.showInactive === 'function') w.showInactive();
        else w.show();
      } catch {}
    }
    if (alive(targetWin) && (shouldFocusTarget || hiddenWins.includes(targetWin))) {
      try { if (targetWin.isMinimized?.()) targetWin.restore(); } catch {}
      try { targetWin.show(); } catch {}
      try { app?.focus?.({ steal: true }); } catch { try { app?.focus?.(); } catch {} }
      try { targetWin.focus(); } catch {}
      try { targetWin.webContents?.focus?.(); } catch {}
    }
  }

  /** 将已写入剪贴板的截图交付到目标窗口：恢复焦点、自动关闭挡路的媒体查看器并粘贴；无输入框时降级通知。 */
  async function deliverToWindow(targetWin, { fallbackNotice = mt('截图已复制，可粘贴到会话') } = {}) {
    const wc = alive(targetWin) ? targetWin.webContents : null;
    const focused = await focusComposer(wc);
    if (focused?.focused && wc && typeof wc.paste === 'function') {
      await wait(pasteDelayMs);
      if (alive(targetWin) && !wc.isDestroyed?.()) {
        wc.paste();
        return { ok: true, pasted: true, focusKind: focused.kind };
      }
    }
    try { notify(fallbackNotice); } catch {}
    return { ok: true, pasted: false, reason: 'no-composer' };
  }

  let annotateCapture = null;
  function ensureAnnotateCapture() {
    if (!annotateCapture && typeof createAnnotateCapture === 'function') {
      annotateCapture = createAnnotateCapture({
        app,
        BrowserWindow,
        ipcMain,
        clipboard,
        nativeImage,
        getScreen,
        getDesktopCapturer,
        log,
        platform,
      });
    }
    return annotateCapture;
  }

  async function capture({ mode = 'region', sourceWin = null } = {}) {
    if (capturing) return { ok: false, reason: 'busy' };
    capturing = true;
    const targetWin = resolveTargetWindow(sourceWin);
    const hiddenWins = [];
    let shouldFocusTarget = false;
    try {
      const perm = await checkScreenPermission(targetWin);
      if (perm !== 'proceed') return { ok: false, reason: perm };

      const hide = getHideWindows();
      if (hide) {
        const list = listHideableWindows();
        for (const w of list) {
          try {
            w.hide();
            hiddenWins.push(w);
          } catch {}
        }
        if (hiddenWins.length) await wait(hideDelayMs);
      }

      // 框选截图：优先走微信式冻结屏就地标记覆盖窗；desktopCapturer 不可用或失败时无缝回退 screencapture -i -c -x
      if (mode === 'region') {
        const ann = ensureAnnotateCapture();
        if (ann && typeof ann.capture === 'function') {
          if (typeof ann.canCapture === 'function' && !ann.canCapture()) {
            log('[mac-screenshot] 框选标记回退 screencapture：desktopCapturer-unavailable');
          } else {
            const annRes = await ann.capture({ targetWin });
            if (!annRes?.fallback) {
              if (annRes?.cancelled) return { ok: false, cancelled: true, reason: 'cancelled' };
              if (!annRes?.ok) {
                log('[mac-screenshot] 框选标记截图失败：' + (annRes?.reason || 'unknown'));
                try { notify(mt('截图失败，请重试')); } catch {}
                return { ok: false, reason: annRes?.reason || 'failed' };
              }
              shouldFocusTarget = true;
              restoreWindows(hiddenWins, targetWin, true);
              hiddenWins.length = 0;
              return await deliverToWindow(targetWin);
            }
            log('[mac-screenshot] 框选标记回退 screencapture：' + (annRes.reason || 'unknown'));
          }
        }
      }

      const before = clipboardImageSignature(clipboard);
      const args = buildScreencaptureArgs(mode);
      const proc = await runScreencapture(args);
      const after = clipboardImageSignature(clipboard);
      const outcome = classifyCaptureOutcome({ ...proc, before, after });

      if (outcome.status === 'cancelled') {
        return { ok: false, cancelled: true, reason: 'cancelled' };
      }
      if (outcome.status === 'failed') {
        log('[mac-screenshot] 截图失败：' + (outcome.reason || 'unknown'));
        try { notify(mt('截图失败，请重试')); } catch {}
        return { ok: false, reason: outcome.reason || 'failed' };
      }

      // 截图成功：先恢复窗口与焦点，再聚焦会话输入框执行粘贴（若被媒体查看器挡住则先关查看器）
      shouldFocusTarget = true;
      restoreWindows(hiddenWins, targetWin, true);
      hiddenWins.length = 0;

      return await deliverToWindow(targetWin);
    } catch (error) {
      log('[mac-screenshot] 截图异常：' + (error?.message || error));
      try { notify(mt('截图失败，请重试')); } catch {}
      return { ok: false, reason: String(error?.message || error) };
    } finally {
      if (hiddenWins.length) restoreWindows(hiddenWins, targetWin, shouldFocusTarget);
      capturing = false;
    }
  }

  let scrollCapture = null;
  function ensureScrollCapture() {
    if (!scrollCapture && typeof createScrollCapture === 'function') {
      scrollCapture = createScrollCapture({
        BrowserWindow,
        ipcMain,
        clipboard,
        nativeImage,
        dialog,
        shell: electronShell,
        systemPreferences,
        getScreen,
        getDesktopCapturer,
        spawn,
        getHideOnCapture: () => getHideWindows(),
        getWindows: () => (typeof getWindows === 'function' ? getWindows() : (BrowserWindow?.getAllWindows?.() || [])),
        restoreWindows,
        deliverImage: deliverToWindow,
        notify,
        log,
        platform,
        hideDelayMs,
      });
    }
    return scrollCapture;
  }

  async function captureScroll({ sourceWin = null } = {}) {
    if (capturing) return { ok: false, reason: 'busy' };
    capturing = true;
    const targetWin = resolveTargetWindow(sourceWin);
    try {
      const perm = await checkScreenPermission(targetWin);
      if (perm !== 'proceed') return { ok: false, reason: perm };
      const ctrl = ensureScrollCapture();
      if (!ctrl || typeof ctrl.start !== 'function') return { ok: false, reason: 'unavailable' };
      return await ctrl.start({ targetWin });
    } catch (error) {
      log('[mac-screenshot] 滚动截图异常：' + (error?.message || error));
      try { notify(mt('截图失败，请重试')); } catch {}
      return { ok: false, reason: String(error?.message || error) };
    } finally {
      capturing = false;
    }
  }

  function popupMenu(targetWin, point = null) {
    if (!alive(targetWin) || !Menu || typeof Menu.buildFromTemplate !== 'function') return false;
    const tpl = screenshotMenuTemplate({
      hideWindows: getHideWindows(),
      onRegion: () => { capture({ mode: 'region', sourceWin: targetWin }).catch(() => {}); },
      onFullscreen: () => { capture({ mode: 'fullscreen', sourceWin: targetWin }).catch(() => {}); },
      onScroll: () => { captureScroll({ sourceWin: targetWin }).catch(() => {}); },
      onToggleHide: (val) => { setHideWindows(val); },
    });
    try {
      const m = Menu.buildFromTemplate(tpl);
      const opts = { window: targetWin };
      if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
        opts.x = Math.round(point.x);
        opts.y = Math.round(point.y);
      }
      m.popup(opts);
      return true;
    } catch (error) {
      log('[mac-screenshot] 弹出截图菜单失败：' + (error?.message || error));
      return false;
    }
  }

  function handleChromeAction(targetWin, action, extra) {
    if (action === 'screenshot-region') {
      capture({ mode: 'region', sourceWin: targetWin }).catch(() => {});
      return true;
    }
    if (action === 'screenshot-fullscreen') {
      capture({ mode: 'fullscreen', sourceWin: targetWin }).catch(() => {});
      return true;
    }
    if (action === 'screenshot-scroll') {
      captureScroll({ sourceWin: targetWin }).catch(() => {});
      return true;
    }
    if (action === 'screenshot-menu') {
      return popupMenu(targetWin, extra);
    }
    return false;
  }

  return {
    capture,
    captureScroll,
    popupMenu,
    handleChromeAction,
    isCapturing: () => capturing,
    getHideWindows,
    setHideWindows,
  };
}

module.exports = {
  SCREENCAPTURE_BIN,
  SCREEN_PRIVACY_URL,
  MODAL_SEL,
  VIEWER_SEL,
  VIEWER_DISMISS_MAX_MS,
  VIEWER_DISMISS_MAX_ESC,
  FOCUS_COMPOSER_SCRIPT,
  buildScreencaptureArgs,
  clipboardImageSignature,
  classifyCaptureOutcome,
  classifyBlockingElement,
  screenshotMenuTemplate,
  permissionDialogOptions,
  selectWindowsToHide,
  createMacScreenshot,
};
