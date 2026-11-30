'use strict';

// macOS 多窗口编排（纯客户端实现，不改 web/src，兼容服务端任意更新）：
//   · 新建窗口（⇧⌘D / 文件菜单 / Dock 右键 / 托盘面板）：经副窗口池打开自由窗口（加载 `${origin}/`，不传 `--bridge-page`），
//     从首页开始、可去任意分页、关闭即真销毁绝不影响主窗口；
//   · 复制当前窗口（⌘D / 标题栏按钮左键 / 文件菜单 / Dock 右键 / 托盘面板）：
//     通过无侵入旁听同源 `/api/ui/state`（页面）与 `/api/session` / `/api/agy/session`（会话），叠加 `__pageKey` 与 localStorage 兜底，
//     打开自由窗口并在载完后经现有 `window:route-action`（preload 带 15s 缓冲）定位到同一分页/会话；
//     即使服务端改版拿不到路由，也优雅降级为打开首页自由窗口；
//   · 窗口列表菜单、标题栏按钮右键菜单、Dock 右键菜单与智能 activate 激活（主窗已收起而副窗可见时不把主窗强弹回前台）。
// 非 macOS 上所有入口均为空操作，Windows 行为一处不变。

const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');
const macApp = require('./mac-app.cjs');
const { normalizePageKey } = require('../page-windows.cjs');

const MENU = shell.MENU_CONTEXT;
const mt = (zh, p) => i18n.tc(MENU, zh, p);

const MAX_UPLOAD_BYTES = 64 * 1024;
const STORAGE_READ_TIMEOUT_MS = 250;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;

// 仅匹配当前页面 / 会话线索所需的接口路径，避免截获 /api/stream SSE、静态资源或内置浏览器外网请求；
// 回调内部仍严格校验同源（extractRequestHint）。
// 注意：Electron 每个 session 的 webRequest.onBeforeRequest 只允许一个监听者，后装会覆盖先装；
// 当前全仓（client/desktop/）无其它 onBeforeRequest，若未来上游在 defaultSession 新增需合并派发。
const REQUEST_FILTER = Object.freeze({
  urls: Object.freeze([
    '*://*/api/ui/state*',
    '*://*/api/session*',
    '*://*/api/chat*',
    '*://*/api/attach*',
    '*://*/api/agy/session*',
    '*://*/api/agy/chat*',
    '*://*/api/agy/attach*',
  ]),
});

function cleanSessionId(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return SESSION_ID_RE.test(s) ? s : '';
}

function normalizeRoutePage(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'home' || low === 'routines') return low;
  return normalizePageKey(s);
}

/** 解析 Chromium webRequest.onBeforeRequest 的 uploadData JSON 文本（限 64 KB，失败回 null）。 */
function parseUploadJson(uploadData) {
  if (!Array.isArray(uploadData) || !uploadData.length) return null;
  const chunks = [];
  let total = 0;
  for (const part of uploadData) {
    if (!part || !part.bytes) continue;
    const buf = Buffer.isBuffer(part.bytes) ? part.bytes : Buffer.from(part.bytes);
    total += buf.length;
    if (total > MAX_UPLOAD_BYTES) return null;
    chunks.push(buf);
  }
  if (!chunks.length) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 解析 /api/ui/state 请求体，取出当前页面键。 */
function parseUiStateBody(uploadData) {
  const body = parseUploadJson(uploadData);
  const st = body?.state;
  if (!st || typeof st !== 'object') return null;
  const page = normalizeRoutePage(st.page);
  return page ? { page } : null;
}

/**
 * 从单次同源请求中无侵入提取窗口位置线索（绝不修改、绝不阻断请求）：
 *   · POST /api/ui/state → { page }
 *   · GET /api/session?id=<sid> 或 POST /api/chat / POST /api/attach → { claudeSessionId }
 *   · GET /api/agy/session/<sid> 或 POST /api/agy/chat / POST /api/agy/attach → { agySessionId }
 */
function extractRequestHint({ url = '', method = '', uploadData = null, origin = '' } = {}) {
  if (!url || !origin) return null;
  let u, base;
  try {
    u = new URL(String(url));
    base = new URL(String(origin));
  } catch {
    return null;
  }
  if (u.origin !== base.origin) return null;
  const m = String(method || '').toUpperCase();
  const p = u.pathname;

  if (m === 'POST' && p === '/api/ui/state') {
    return parseUiStateBody(uploadData);
  }
  if (m === 'GET' && p === '/api/session') {
    const sid = cleanSessionId(u.searchParams.get('id'));
    return sid ? { claudeSessionId: sid } : null;
  }
  if (m === 'POST' && (p === '/api/chat' || p === '/api/attach')) {
    const body = parseUploadJson(uploadData);
    const ag = String(body?.agent || body?.scope || '').toLowerCase();
    const sid = cleanSessionId(body?.sessionId || body?.session);
    if (!sid) return null;
    if (!ag || ag === 'claude') return { claudeSessionId: sid };
    if (ag === 'agy' || ag === 'antigravity') return { agySessionId: sid };
    return null;
  }
  if (m === 'GET' && p.startsWith('/api/agy/session/')) {
    let raw = '';
    try { raw = decodeURIComponent(p.slice('/api/agy/session/'.length).split('/')[0] || ''); } catch { raw = ''; }
    const sid = cleanSessionId(raw);
    return sid ? { agySessionId: sid } : null;
  }
  if (m === 'POST' && (p === '/api/agy/chat' || p === '/api/agy/attach')) {
    const body = parseUploadJson(uploadData);
    const sid = cleanSessionId(body?.sessionId || body?.session);
    return sid ? { agySessionId: sid } : null;
  }
  return null;
}

/**
 * 按当前窗口的观测状态推导出要发给新自由窗口的 window:route-action 载荷。
 * 返回 null 表示停在首页（`/`）即可。
 */
function routeActionFromSnapshot({
  page = '', pageKey = '', claudeSessionId = '', agySessionId = '',
  lastClaudeSession = '', lastAgySession = '',
} = {}) {
  const effective = normalizeRoutePage(page) || normalizeRoutePage(pageKey);
  if (!effective || effective === 'home') return null;
  if (effective === 'routines') return { action: 'open-routines' };
  if (effective === 'claude') {
    const sid = cleanSessionId(claudeSessionId) || cleanSessionId(lastClaudeSession);
    return sid ? { action: 'open-session', func: 'claude', sessionId: sid } : { action: 'open-page', page: 'claude' };
  }
  if (effective === 'agy') {
    const sid = cleanSessionId(agySessionId) || cleanSessionId(lastAgySession);
    return sid ? { action: 'open-session', func: 'agy', sessionId: sid } : { action: 'open-page', page: 'agy' };
  }
  return { action: 'open-page', page: effective };
}

/**
 * macOS Dock 点击激活策略：
 *   · 若主窗可见未最小化 → 让系统激活已有可见窗（不强抢焦点）；
 *   · 若主窗已隐藏（用户点 ⌘W / × 收起），但还有副窗口存在 → 聚焦/还原最近活跃的副窗口，绝不把隐藏的主窗强弹回前台；
 *   · 若没有任何副窗口（或所有窗都收起且无副窗）→ 唤回主窗口（surfaceMain）。
 */
function decideActivate({ mainWin = null, pageWindows = [] } = {}) {
  const alive = (w) => Boolean(w) && !(typeof w.isDestroyed === 'function' && w.isDestroyed());
  const isShowing = (w) => alive(w) && Boolean(w.isVisible?.()) && !Boolean(w.isMinimized?.());
  const livePages = (Array.isArray(pageWindows) ? pageWindows : []).filter((r) => r && alive(r.win));

  if (isShowing(mainWin)) return { action: 'noop' };

  const visiblePages = livePages.filter((r) => isShowing(r.win));
  if (visiblePages.length) {
    visiblePages.sort((a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0));
    return { action: 'focus-page', win: visiblePages[0].win, id: visiblePages[0].id };
  }

  if (livePages.length) {
    livePages.sort((a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0));
    return { action: 'focus-page', win: livePages[0].win, id: livePages[0].id };
  }

  return { action: 'surface-main' };
}

/** 构造所有窗口切换列表（主窗 + 全部副窗；隐藏的主窗以「显示主窗口」呈现）。 */
function windowListItems({ mainWin = null, pageItems = [], mainTitle = '', onFocusMain, onFocusPage } = {}) {
  const items = [];
  const mainAlive = Boolean(mainWin) && !(typeof mainWin.isDestroyed === 'function' && mainWin.isDestroyed());
  if (mainAlive) {
    const mainShowing = Boolean(mainWin.isVisible?.()) && !Boolean(mainWin.isMinimized?.());
    const mainFocused = mainShowing && Boolean(mainWin.isFocused?.());
    const title = String(mainTitle || mainWin.getTitle?.() || mt('主窗口')).slice(0, 80);
    items.push({
      label: mainShowing ? title : mt('显示主窗口'),
      type: mainShowing ? 'checkbox' : 'normal',
      ...(mainShowing ? { checked: mainFocused } : {}),
      click: () => { if (typeof onFocusMain === 'function') onFocusMain(); },
    });
  }
  for (const it of Array.isArray(pageItems) ? pageItems : []) {
    if (!it || !it.id) continue;
    items.push({
      label: String(it.title || 'Bridge').slice(0, 80),
      type: 'checkbox',
      checked: Boolean(it.focused),
      click: () => { if (typeof onFocusPage === 'function') onFocusPage(it.id); },
    });
  }
  return items;
}

/** Dock 图标右键菜单模板。 */
function dockMenuTemplate({ onNewWindow, onDuplicateWindow, onShowMain, hasServer = true } = {}) {
  const out = [];
  if (hasServer) {
    if (typeof onNewWindow === 'function') out.push({ label: mt('新建窗口'), click: () => onNewWindow() });
    if (typeof onDuplicateWindow === 'function') out.push({ label: mt('复制当前窗口'), click: () => onDuplicateWindow() });
    if (out.length && typeof onShowMain === 'function') out.push({ type: 'separator' });
  }
  if (typeof onShowMain === 'function') out.push({ label: mt('显示主窗口'), click: () => onShowMain() });
  return out;
}

/** 标题栏多窗口按钮右键菜单模板。 */
function contextMenuTemplate({ onDuplicateWindow, onNewWindow, windowItems = [], hasServer = true } = {}) {
  const out = [];
  if (hasServer) {
    if (typeof onDuplicateWindow === 'function') out.push({ label: mt('复制当前窗口（⌘D）'), click: () => onDuplicateWindow() });
    if (typeof onNewWindow === 'function') out.push({ label: mt('新建窗口（⇧⌘D）'), click: () => onNewWindow() });
  }
  if (Array.isArray(windowItems) && windowItems.length) {
    if (out.length) out.push({ type: 'separator' });
    out.push(...windowItems);
  }
  return out;
}

const noopMacWindows = () => ({
  install: () => false,
  openHomeWindow: () => ({ ok: false }),
  duplicateWindow: async () => ({ ok: false }),
  popupWindowMenu: () => false,
  windowMenuItems: () => [],
  refreshDockMenu: () => false,
  onWindowsChanged: () => {},
  handleActivate: () => false,
  handleChromeAction: () => false,
  getTrackedState: () => null,
});

function createMacWindows({
  app, BrowserWindow, Menu, session,
  pageWinMgr, mainWin, serverOrigin, surfaceMain,
  onMenuChange = () => {},
  log = () => {},
  platform = process.platform,
} = {}) {
  if (!shell.isMac(platform)) return noopMacWindows();

  const tracked = new Map();   // webContentsId -> { page, claudeSessionId, agySessionId, at }
  let observerInstalled = false;
  let menuTimer = null;

  const getMain = () => (typeof mainWin === 'function' ? mainWin() : mainWin) || null;
  const getMgr = () => (typeof pageWinMgr === 'function' ? pageWinMgr() : pageWinMgr) || null;
  const getOrigin = () => String((typeof serverOrigin === 'function' ? serverOrigin() : serverOrigin) || '').trim();
  const alive = (w) => Boolean(w) && !(typeof w.isDestroyed === 'function' && w.isDestroyed());

  function isServerUrl(url) {
    const origin = getOrigin();
    if (!origin || !url) return false;
    try { return new URL(String(url)).origin === new URL(origin).origin; } catch { return false; }
  }

  function noteHint(wcId, hint) {
    if (!Number.isInteger(wcId) || wcId <= 0 || !hint) return;
    const prev = tracked.get(wcId) || { page: '', claudeSessionId: '', agySessionId: '', at: 0 };
    tracked.set(wcId, { ...prev, ...hint, at: Date.now() });
    // 控制规模，避免长跑积累已销毁窗口的条目
    if (tracked.size > 128) {
      const oldest = [...tracked.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, tracked.size - 64);
      for (const [k] of oldest) tracked.delete(k);
    }
  }

  function install() {
    if (observerInstalled) return false;
    observerInstalled = true;
    const sess = typeof session === 'function' ? session() : session;
    if (sess && sess.webRequest && typeof sess.webRequest.onBeforeRequest === 'function') {
      try {
        // Electron 每个 session 的 webRequest.onBeforeRequest 仅保留最后一个监听者（后装覆盖先装）；
        // 必须带 REQUEST_FILTER 限定路径，防止全量拦截 SSE / 静态资源 / 外网请求。
        sess.webRequest.onBeforeRequest({ urls: [...REQUEST_FILTER.urls] }, (details, callback) => {
          try {
            const origin = getOrigin();
            if (origin && details && Number.isInteger(details.webContentsId) && details.webContentsId > 0) {
              const hint = extractRequestHint({
                url: details.url,
                method: details.method,
                uploadData: details.uploadData,
                origin,
              });
              if (hint) noteHint(details.webContentsId, hint);
            }
          } catch { /* 旁听绝不干扰请求 */ } finally {
            callback({});
          }
        });
      } catch (error) {
        log('[mac-windows] 安装请求旁听失败：' + (error?.message || error));
      }
    }
    refreshDockMenu();
    return true;
  }

  function isManagedWindow(w) {
    if (!alive(w)) return false;
    if (w === getMain()) return true;
    const mgr = getMgr();
    if (mgr && typeof mgr.isPageWindow === 'function') return Boolean(mgr.isPageWindow(w));
    return true;
  }

  function resolveSourceWindow(explicitWin = null) {
    if (alive(explicitWin)) return explicitWin;
    try {
      const focused = BrowserWindow?.getFocusedWindow?.();
      if (isManagedWindow(focused) && isServerUrl(focused.webContents?.getURL?.())) return focused;
    } catch {}
    const m = getMain();
    return alive(m) ? m : null;
  }

  async function readLocalSessionFallback(wc) {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') return { lastClaudeSession: '', lastAgySession: '' };
    const read = Promise.resolve().then(() => wc.executeJavaScript(
      '(() => { try { return { c: localStorage.getItem("bridge-last-session") || "", a: localStorage.getItem("bridge-agy-session") || "" }; } catch { return { c: "", a: "" }; } })()',
    )).catch(() => null);
    const timeout = new Promise((r) => setTimeout(() => r(null), STORAGE_READ_TIMEOUT_MS));
    const got = await Promise.race([read, timeout]);
    return {
      lastClaudeSession: cleanSessionId(got?.c),
      lastAgySession: cleanSessionId(got?.a),
    };
  }

  function openHomeWindow(sourceWin = null) {
    const origin = getOrigin();
    const mgr = getMgr();
    if (!origin || !mgr) return { ok: false, error: 'no server origin' };
    const src = resolveSourceWindow(sourceWin);
    return mgr.open(src?.webContents || null, { free: true }, getMain());
  }

  async function duplicateWindow(sourceWin = null) {
    const origin = getOrigin();
    const mgr = getMgr();
    if (!origin || !mgr) return { ok: false, error: 'no server origin' };
    const src = resolveSourceWindow(sourceWin);
    const wc = src?.webContents || null;
    const wcId = wc?.id;
    const st = Number.isInteger(wcId) ? tracked.get(wcId) : null;
    const pageKey = typeof src?.__pageKey === 'string' ? src.__pageKey : '';
    const effective = normalizeRoutePage(st?.page) || normalizeRoutePage(pageKey);

    let fallback = { lastClaudeSession: '', lastAgySession: '' };
    if ((effective === 'claude' && !st?.claudeSessionId) || (effective === 'agy' && !st?.agySessionId)) {
      fallback = await readLocalSessionFallback(wc);
    }

    const routeAction = routeActionFromSnapshot({
      page: st?.page || '',
      pageKey,
      claudeSessionId: st?.claudeSessionId || '',
      agySessionId: st?.agySessionId || '',
      lastClaudeSession: fallback.lastClaudeSession,
      lastAgySession: fallback.lastAgySession,
    });

    const res = mgr.open(wc, { free: true }, getMain());
    if (!res?.ok) return res;
    if (routeAction) {
      const nw = typeof mgr.findById === 'function' ? mgr.findById(res.id) : null;
      if (alive(nw) && nw.webContents) {
        // 新窗口载完后经现有 window:route-action 投递（preload.cjs 带 15s 缓冲，等页面完成认证后重放）
        nw.webContents.once('did-finish-load', () => {
          if (!alive(nw)) return;
          try { nw.webContents.send('window:route-action', routeAction); } catch {}
        });
      }
    }
    return { ...res, routeAction };
  }

  function focusPageById(id) {
    const mgr = getMgr();
    if (!mgr || typeof mgr.focusById !== 'function') return false;
    return Boolean(mgr.focusById(id)?.ok);
  }

  function windowMenuItems() {
    const mgr = getMgr();
    const list = mgr && typeof mgr.list === 'function' ? mgr.list() : { items: [] };
    return windowListItems({
      mainWin: getMain(),
      pageItems: list.items || [],
      onFocusMain: () => { if (typeof surfaceMain === 'function') surfaceMain(); },
      onFocusPage: (id) => focusPageById(id),
    });
  }

  function refreshDockMenu() {
    const template = dockMenuTemplate({
      hasServer: Boolean(getOrigin()),
      onNewWindow: () => { openHomeWindow(); },
      onDuplicateWindow: () => { duplicateWindow().catch((e) => log('[mac-windows] 复制窗口失败：' + (e?.message || e))); },
      onShowMain: () => { if (typeof surfaceMain === 'function') surfaceMain(); },
    });
    return macApp.installDockMenu({ Menu, app, template, platform });
  }

  function onWindowsChanged() {
    clearTimeout(menuTimer);
    menuTimer = setTimeout(() => {
      menuTimer = null;
      refreshDockMenu();
      try { onMenuChange(); } catch {}
    }, 120);
    menuTimer.unref?.();
  }

  function popupWindowMenu(targetWin, point = null) {
    if (!alive(targetWin) || !Menu || typeof Menu.buildFromTemplate !== 'function') return false;
    const tpl = contextMenuTemplate({
      hasServer: Boolean(getOrigin()),
      onDuplicateWindow: () => { duplicateWindow(targetWin).catch((e) => log('[mac-windows] 复制窗口失败：' + (e?.message || e))); },
      onNewWindow: () => { openHomeWindow(targetWin); },
      windowItems: windowMenuItems(),
    });
    if (!tpl.length) return false;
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
      log('[mac-windows] 弹出窗口菜单失败：' + (error?.message || error));
      return false;
    }
  }

  function handleActivate() {
    const mgr = getMgr();
    const records = mgr && typeof mgr.getRecords === 'function'
      ? mgr.getRecords()
      : (mgr && typeof mgr.getAllWindows === 'function' ? mgr.getAllWindows().map((w, i) => ({ id: String(i), win: w, lastFocusedAt: 0 })) : []);
    const decision = decideActivate({ mainWin: getMain(), pageWindows: records });
    if (decision.action === 'noop') return true;
    if (decision.action === 'focus-page' && alive(decision.win)) {
      const w = decision.win;
      try { if (w.isMinimized?.()) w.restore(); } catch {}
      try { w.show(); w.focus(); } catch {}
      return true;
    }
    if (typeof surfaceMain === 'function') surfaceMain();
    return true;
  }

  function handleChromeAction(targetWin, action, extra) {
    if (action === 'duplicate-window') {
      duplicateWindow(targetWin).catch((e) => log('[mac-windows] 复制窗口失败：' + (e?.message || e)));
      return true;
    }
    if (action === 'new-window') {
      openHomeWindow(targetWin);
      return true;
    }
    if (action === 'window-menu') {
      return popupWindowMenu(targetWin, extra);
    }
    return false;
  }

  return {
    install,
    openHomeWindow,
    duplicateWindow,
    popupWindowMenu,
    windowMenuItems,
    refreshDockMenu,
    onWindowsChanged,
    handleActivate,
    handleChromeAction,
    getTrackedState: (wcId) => tracked.get(wcId) || null,
    _noteHint: noteHint,
  };
}

module.exports = {
  REQUEST_FILTER,
  parseUiStateBody,
  extractRequestHint,
  routeActionFromSnapshot,
  decideActivate,
  windowListItems,
  dockMenuTemplate,
  contextMenuTemplate,
  createMacWindows,
};
