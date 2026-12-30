'use strict';

// 独立分页窗口池（?page=<key>）：让任意 bridge 分页可以脱离主窗口独立打开、与主窗口和其他分页并存。
// 与 ?solo= 单会话轻量窗不同，独立分页窗口挂载完整 preload.cjs、WCO 自绘标题栏、同层浏览器与原生文件桥，
// 是一等公民桌面窗口。同一个分页键允许多次打开（每次新建一扇窗，级联错位）。

const fs = require('node:fs');
const path = require('node:path');

const BUILTIN_PAGES = Object.freeze(['claude', 'chatgpt', 'agy', 'harness', 'studio', 'files']);
const PAGE_ALIASES = Object.freeze({
  vertex: 'studio',
  gemini: 'studio',
  dimensio: 'harness',
  antigravity: 'harness',
  codex: 'chatgpt',
});
const APP_KEY_RE = /^app:[a-z0-9._-]{1,64}:[a-z0-9._-]{1,64}$/i;
const DEFAULT_SIZE = Object.freeze({ width: 1240, height: 860 });
const CASCADE_STEP = 36;

function normalizePageKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  const mapped = PAGE_ALIASES[low] || low;
  if (BUILTIN_PAGES.includes(mapped)) return mapped;
  if (APP_KEY_RE.test(s)) return s;
  return '';
}

function minSizeForPage(key) {
  if (key === 'files') return { width: 720, height: 520 };
  if (String(key).startsWith('app:')) return { width: 760, height: 560 };
  return { width: 860, height: 620 };
}

function defaultTitleForPage(key, tr = (s) => s) {
  switch (key) {
    case 'claude': return 'Claude';
    case 'chatgpt': return 'ChatGPT';
    case 'agy': return 'Antigravity';
    case 'harness': return 'dimensio';
    case 'studio': return 'Media Studio';
    case 'files': return tr('工作空间');
    default: return 'bridge';
  }
}

function buildPageUrl(origin, key) {
  const base = String(origin || '').replace(/\/+$/, '');
  const k = normalizePageKey(key);
  if (!base || !k) return '';
  return `${base}/?page=${encodeURIComponent(k)}`;
}

function boundsVisibleOnDisplays(b, displays) {
  if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y) || !Array.isArray(displays) || !displays.length) return false;
  const w = Math.max(200, Number(b.width) || DEFAULT_SIZE.width);
  return displays.some((d) => {
    const a = d?.workArea;
    if (!a) return false;
    return b.x + w > a.x + 40 && b.x < a.x + a.width - 40 && b.y + 40 > a.y && b.y < a.y + a.height - 40;
  });
}

function clampRectToWorkArea(rect, workArea) {
  if (!workArea) return rect;
  const width = Math.min(rect.width, workArea.width);
  const height = Math.min(rect.height, workArea.height);
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  const x = Math.min(Math.max(rect.x, workArea.x), maxX);
  const y = Math.min(Math.max(rect.y, workArea.y), maxY);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

// 计算新分页窗口的初始几何：优先沿用该分页上次保存的位置；首次打开以主窗做 +36 级联；
// 同分页开第 2、3… 扇窗时按 cascadeIndex 继续级联并钳回 workArea。
function computePageBounds({
  key,
  saved = null,
  anchorBounds = null,
  workArea = { x: 0, y: 0, width: 1920, height: 1080 },
  displays = null,
  cascadeIndex = 0,
} = {}) {
  const min = minSizeForPage(key);
  const dispList = Array.isArray(displays) && displays.length ? displays : [{ workArea }];
  let width = DEFAULT_SIZE.width;
  let height = DEFAULT_SIZE.height;
  let maximized = false;
  let x = null;
  let y = null;

  if (saved && typeof saved === 'object') {
    const sw = Math.round(Number(saved.width) || 0);
    const sh = Math.round(Number(saved.height) || 0);
    if (sw >= min.width && sh >= min.height) { width = sw; height = sh; }
    maximized = Boolean(saved.maximized) && cascadeIndex === 0;
    const sx = Math.round(Number(saved.x));
    const sy = Math.round(Number(saved.y));
    if (Number.isFinite(sx) && Number.isFinite(sy) && boundsVisibleOnDisplays({ x: sx, y: sy, width, height }, dispList)) {
      x = sx;
      y = sy;
    }
  }

  const step = Math.max(0, Number(cascadeIndex) || 0);
  if (x == null || y == null) {
    if (anchorBounds && Number.isFinite(anchorBounds.x) && Number.isFinite(anchorBounds.y)) {
      x = anchorBounds.x + CASCADE_STEP * (step + 1);
      y = anchorBounds.y + CASCADE_STEP * (step + 1);
    } else {
      x = workArea.x + Math.round((workArea.width - width) / 2) + CASCADE_STEP * step;
      y = workArea.y + Math.round((workArea.height - height) / 2) + CASCADE_STEP * step;
    }
  } else if (step > 0) {
    x += CASCADE_STEP * step;
    y += CASCADE_STEP * step;
  }

  const clamped = clampRectToWorkArea({ x, y, width, height }, workArea);
  return { ...clamped, maximized, minWidth: min.width, minHeight: min.height };
}

function pageKeyForAgentFunc(func) {
  const f = String(func || '').toLowerCase();
  if (f === 'agy' || f === 'antigravity') return 'agy';
  if (f === 'codex' || f === 'chatgpt') return 'chatgpt';
  if (f === 'dimensio' || f === 'harness') return 'harness';
  if (f === 'studio') return 'studio';
  return 'claude';
}

function pickBestPageRecord(records, key) {
  const k = normalizePageKey(key);
  if (!k || !Array.isArray(records)) return null;
  const alive = records.filter((r) => r && r.key === k && r.win && !r.win.isDestroyed());
  if (!alive.length) return null;
  alive.sort((a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0) || (b.createdAt || 0) - (a.createdAt || 0));
  return alive[0];
}

function createPageWindowManager({
  BrowserWindow,
  screen,
  shell,
  preloadPath,
  windowStatePath,
  appIconPath,
  serverOrigin,
  trustedPageUrl,
  isAttach,
  hasWco,
  wcoHeight,
  // macOS 自绘窗控（platform/mac-window-chrome.cjs）：建窗选项按平台裁、建好后接管；不给 = 原样（单测、Windows 语义不变）
  windowChrome = null,
  onWindowCreated = null,
  themeBg,
  loadJson,
  log,
  redactUrl,
  t,
  onChanged,
}) {
  const frameOptions = (opts) => (windowChrome ? windowChrome.frameOptions(opts) : opts);
  const records = new Map(); // id -> { id, key, free, win, restoredBounds, saveTimer, createdAt, lastFocusedAt, lastTitle }
  let seq = 0;

  function loadSavedPageState(key) {
    if (!key) return null;
    const all = loadJson(windowStatePath, {});
    const pages = all && typeof all.pages === 'object' ? all.pages : null;
    return pages && pages[key] && typeof pages[key] === 'object' ? pages[key] : null;
  }

  function savePageState(rec) {
    const w = rec?.win;
    if (!w || w.isDestroyed() || w.isMinimized() || rec.free || !rec.key) return;
    try {
      const maximized = w.isMaximized() || w.isFullScreen();
      const b = w.getNormalBounds ? w.getNormalBounds() : w.getBounds();
      const rb = rec.restoredBounds;
      if (rb && maximized === rb.maximized
        && ['x', 'y', 'width', 'height'].every((k) => Math.abs((b[k] ?? 0) - (rb[k] ?? b[k] ?? 0)) <= 4)) return;
      const prev = loadJson(windowStatePath, {});
      const pages = prev && typeof prev.pages === 'object' && !Array.isArray(prev.pages) ? { ...prev.pages } : {};
      pages[rec.key] = { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
      fs.mkdirSync(path.dirname(windowStatePath), { recursive: true });
      fs.writeFileSync(windowStatePath, JSON.stringify({ ...prev, pages }, null, 2));
    } catch { /* 记不住不影响使用 */ }
  }

  function scheduleSave(rec) {
    if (rec?.free || !rec?.key) return;
    clearTimeout(rec.saveTimer);
    rec.saveTimer = setTimeout(() => savePageState(rec), 500);
    rec.saveTimer.unref?.();
  }

  function list() {
    const counts = {};
    const items = [];
    for (const rec of records.values()) {
      if (!rec.shown || !rec.win || rec.win.isDestroyed()) continue;
      if (rec.key) counts[rec.key] = (counts[rec.key] || 0) + 1;
      items.push({
        id: rec.id,
        key: rec.key,
        free: Boolean(rec.free),
        title: rec.win.getTitle() || defaultTitleForPage(rec.key, t),
        focused: rec.win.isFocused(),
        visible: Boolean(rec.win.isVisible?.()),
        minimized: Boolean(rec.win.isMinimized?.()),
        lastFocusedAt: rec.lastFocusedAt || 0,
      });
    }
    return { counts, items };
  }

  function notifyChanged() {
    try { onChanged?.(list()); } catch {}
  }

  function focusWindow(w) {
    if (!w || w.isDestroyed()) return false;
    try { w.flashFrame(false); } catch {}
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    return true;
  }

  function open(sender, payload = {}, anchorWin = null) {
    const free = Boolean(payload?.free);
    const key = free ? '' : normalizePageKey(payload?.key);
    if (!free && !key) return { ok: false, error: 'invalid page key' };
    const origin = serverOrigin();
    if (!origin) return { ok: false, error: 'no server origin' };
    const url = free ? `${String(origin).replace(/\/+$/, '')}/` : buildPageUrl(origin, key);
    if (!url) return { ok: false, error: 'bad url' };

    const senderWin = sender ? BrowserWindow.fromWebContents(sender) : null;
    const refWin = (senderWin && !senderWin.isDestroyed() ? senderWin : null)
      || (anchorWin && !anchorWin.isDestroyed() ? anchorWin : null);
    const anchorBounds = refWin ? refWin.getBounds() : null;
    let workArea = { x: 0, y: 0, width: 1920, height: 1080 };
    let displays = [];
    try {
      displays = screen.getAllDisplays();
      const disp = anchorBounds
        ? screen.getDisplayMatching(anchorBounds)
        : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      if (disp?.workArea) workArea = disp.workArea;
    } catch {}

    let sameKeyCount = 0;
    for (const r of records.values()) {
      if (!r.win || r.win.isDestroyed()) continue;
      if (free ? r.free : r.key === key) sameKeyCount++;
    }

    // 自由窗口沿用源窗口尺寸并紧挨源窗做 +36 级联，不读写分页历史坐标，也不覆盖主窗位置
    const freeSaved = free && anchorBounds && Number.isFinite(anchorBounds.width) && Number.isFinite(anchorBounds.height)
      ? { width: anchorBounds.width, height: anchorBounds.height, maximized: false }
      : null;
    const bounds = computePageBounds({
      key: free ? 'free' : key,
      saved: free ? freeSaved : loadSavedPageState(key),
      anchorBounds,
      workArea,
      displays,
      cascadeIndex: free ? 0 : sameKeyCount,
    });

    const wco = Boolean(hasWco());
    const bg = /^#[0-9a-f]{6}$/i.test(String(payload?.bg || '')) ? String(payload.bg) : themeBg();
    const title = String(payload?.title || defaultTitleForPage(key, t)).slice(0, 120);
    const icon = appIconPath();
    const id = 'pg-' + (++seq);

    const pw = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: bounds.minWidth,
      minHeight: bounds.minHeight,
      show: false,
      title,
      ...(fs.existsSync(icon) ? { icon } : {}),
      backgroundColor: bg,
      autoHideMenuBar: true,
      ...(wco ? frameOptions({
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: '#00000000', symbolColor: bg === '#100f0d' || bg === '#0a0a0a' || bg === '#1f1f1e' ? '#ebe5d8' : '#5b5b57', height: wcoHeight },
      }) : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        additionalArguments: [
          ...(free ? [] : [`--bridge-page=${key}`]),
          `--bridge-page-id=${id}`,
          ...(isAttach() ? ['--bridge-attach'] : []),
          ...(wco ? ['--bridge-wco'] : []),
        ],
        // 独立分页/镜像窗口与主窗口同源共享总线与会话流（Web Locks + BroadcastChannel）：
        // 失焦或被遮挡时绝不能被 Chromium 节流，否则跨窗事件转发、直播泵与兜底轮询会一起停摆。
        backgroundThrottling: false,
      },
    });
    pw.__hasWco = wco;
    pw.__isFreeWindow = free;
    windowChrome?.attach(pw);
    pw.__pageKey = key;
    pw.__pageId = id;
    pw.removeMenu();

    const now = Date.now();
    const rec = {
      id,
      key,
      free,
      win: pw,
      shown: false,
      restoredBounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, maximized: bounds.maximized },
      saveTimer: null,
      createdAt: now,
      lastFocusedAt: now,
      lastTitle: title,
    };
    records.set(id, rec);
    try { onWindowCreated?.(pw, { id, key, free }); } catch {}

    const logTag = free ? 'free' : key;
    const guardNav = (event, navUrl) => {
      if (trustedPageUrl(navUrl)) return;
      event.preventDefault();
      if (/^https?:/i.test(navUrl)) shell.openExternal(navUrl).catch(() => {});
    };
    pw.webContents.on('will-navigate', guardNav);
    pw.webContents.on('will-redirect', guardNav);
    pw.webContents.setWindowOpenHandler(({ url: openUrl }) => {
      if (/^https?:/i.test(openUrl)) shell.openExternal(openUrl);
      return { action: 'deny' };
    });
    pw.webContents.on('did-finish-load', () => {
      try { pw.webContents.setZoomFactor(1); } catch {}
    });
    pw.webContents.on('render-process-gone', (_e, details) => {
      log(`[page-win:${logTag}] 渲染进程退出：${details?.reason}（exitCode ${details?.exitCode}）`);
    });
    pw.webContents.on('console-message', (event, ...legacy) => {
      const level = event?.level ?? legacy[0];
      if (level !== 'error' && level !== 3) return;
      const message = String(event?.message ?? legacy[1] ?? '');
      const source = String(event?.sourceId ?? legacy[3] ?? '');
      const line = event?.lineNumber ?? legacy[2] ?? '';
      log(`[page-win:${logTag}] ${redactUrl(message).slice(0, 400)}${source ? `（${redactUrl(source).slice(-80)}:${line}）` : ''}`);
    });
    pw.on('page-title-updated', (e, nextTitle) => {
      if (e?.defaultPrevented) return;
      const s = String(nextTitle || '').trim();
      if (s && s !== rec.lastTitle) {
        rec.lastTitle = s;
        notifyChanged();
      }
    });

    const emitAttention = () => {
      if (pw.isDestroyed()) return;
      if (pw.isFocused()) rec.lastFocusedAt = Date.now();
      try { pw.webContents.send('window:attention', { focused: pw.isFocused(), visible: pw.isVisible() && !pw.isMinimized() }); } catch {}
    };
    for (const ev of ['focus', 'blur', 'minimize', 'restore', 'show', 'hide']) pw.on(ev, emitAttention);
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) pw.on(ev, () => scheduleSave(rec));

    // 创建中的窗占用级联位置，但首次显示后才计入菜单。后续最小化仍算已打开。
    const startupTimer = setTimeout(() => {
      if (rec.shown || pw.isDestroyed()) return;
      log(`[page-win:${key}] 等待窗口显示超时`);
      pw.destroy();
    }, 30000);
    startupTimer.unref?.();
    pw.once('show', () => {
      clearTimeout(startupTimer);
      rec.shown = true;
      notifyChanged();
    });
    pw.on('close', () => {
      clearTimeout(rec.saveTimer);
      savePageState(rec);
    });
    pw.on('closed', () => {
      clearTimeout(startupTimer);
      clearTimeout(rec.saveTimer);
      records.delete(id);
      notifyChanged();
    });

    // 首帧事件可能漏发，文档加载完成也能亮窗。迟到的事件不能把已切走的窗抢回前台。
    const reveal = () => {
      if (rec.shown || pw.isDestroyed()) return;
      if (bounds.maximized) pw.maximize();
      pw.show();
      pw.focus();
    };
    pw.once('ready-to-show', reveal);
    pw.webContents.once('did-finish-load', reveal);
    pw.loadURL(url).catch((error) => {
      if (pw.isDestroyed()) return;
      if (error?.code === 'ERR_ABORTED' && pw.webContents.isLoading()) return;
      log(`[page-win:${logTag}] 加载失败：${error?.message || error}`);
      if (!rec.shown) pw.destroy();
    });
    return { ok: true, id, key, free };
  }

  function focusById(id) {
    const rec = records.get(String(id || ''));
    if (!rec || !rec.win || rec.win.isDestroyed()) return { ok: false };
    rec.lastFocusedAt = Date.now();
    return { ok: focusWindow(rec.win), id: rec.id };
  }

  function findById(id) {
    const rec = records.get(String(id || ''));
    return rec && rec.win && !rec.win.isDestroyed() ? rec.win : null;
  }

  function getRecords() {
    const out = [];
    for (const rec of records.values()) {
      if (rec.win && !rec.win.isDestroyed()) out.push(rec);
    }
    return out;
  }

  function focusByKey(key) {
    const k = normalizePageKey(key);
    const alive = [...records.values()].filter((r) => r.shown && r.key === k && r.win && !r.win.isDestroyed());
    if (!alive.length) return { ok: false };
    // 若最前那扇已经聚焦且有多扇同分页窗，轮换切到下一扇；否则聚焦最近活跃的一扇
    alive.sort((a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0) || (b.createdAt || 0) - (a.createdAt || 0));
    const pick = alive.length > 1 && alive[0].win.isFocused() ? alive[1] : alive[0];
    pick.lastFocusedAt = Date.now();
    return { ok: focusWindow(pick.win), id: pick.id };
  }

  function closeByKey(key) {
    const k = normalizePageKey(key);
    let closed = 0;
    for (const rec of [...records.values()]) {
      if (rec.key !== k) continue;
      if (rec.win && !rec.win.isDestroyed()) {
        try { rec.win.close(); closed++; } catch {}
      }
    }
    return { ok: true, closed };
  }

  function closeAll(reason = '') {
    if (!records.size) return;
    if (reason) log(`[page-win] 关闭全部独立分页窗口（${reason}，共 ${records.size} 扇）`);
    for (const rec of [...records.values()]) {
      clearTimeout(rec.saveTimer);
      try { if (rec.win && !rec.win.isDestroyed()) rec.win.destroy(); } catch {}
    }
    records.clear();
    notifyChanged();
  }

  function anyFocused() {
    for (const rec of records.values()) {
      const w = rec.win;
      if (w && !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused()) return true;
    }
    return false;
  }

  function findForKey(key) {
    const rec = pickBestPageRecord([...records.values()].filter((r) => r.shown), key);
    return rec ? rec.win : null;
  }

  function ownsWebContents(wc) {
    if (!wc) return false;
    for (const rec of records.values()) {
      if (rec.win && !rec.win.isDestroyed() && rec.win.webContents === wc) return true;
    }
    return false;
  }

  function isPageWindow(w) {
    if (!w) return false;
    for (const rec of records.values()) {
      if (rec.win === w && !w.isDestroyed()) return true;
    }
    return false;
  }

  function broadcast(channel, payload) {
    for (const rec of records.values()) {
      if (rec.win && !rec.win.isDestroyed()) {
        try { rec.win.webContents.send(channel, payload); } catch {}
      }
    }
  }

  function getAllWindows() {
    const out = [];
    for (const rec of records.values()) {
      if (rec.win && !rec.win.isDestroyed()) out.push(rec.win);
    }
    return out;
  }

  return {
    open,
    list,
    focusByKey,
    focusById,
    findById,
    closeByKey,
    closeAll,
    anyFocused,
    findForKey,
    ownsWebContents,
    isPageWindow,
    broadcast,
    getAllWindows,
    getRecords,
  };
}

// 有副窗口（镜像/独立分页窗）存在时关闭主窗口后台节流：主窗口通常是同源总线/会话流的 Web Lock 领头，
// 被副窗遮挡或隐藏时若被 Chromium 节流，会导致 BroadcastChannel 转发与 SSE 读泵卡死；副窗全关后再恢复节流省电。
function syncMainBackgroundThrottling(mainWin, peerCount) {
  if (!mainWin || mainWin.isDestroyed?.()) return false;
  const wc = mainWin.webContents;
  if (!wc || typeof wc.setBackgroundThrottling !== 'function') return false;
  try {
    wc.setBackgroundThrottling(!(Number(peerCount) > 0));
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  BUILTIN_PAGES,
  PAGE_ALIASES,
  normalizePageKey,
  minSizeForPage,
  defaultTitleForPage,
  buildPageUrl,
  boundsVisibleOnDisplays,
  computePageBounds,
  pageKeyForAgentFunc,
  pickBestPageRecord,
  syncMainBackgroundThrottling,
  createPageWindowManager,
};
