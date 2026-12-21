'use strict';

// macOS 多窗口编排（纯客户端实现，不改 web/src，兼容服务端任意更新）：
//   · 新建窗口（⇧⌘D / 文件菜单 / Dock 右键 / 托盘面板）：经副窗口池打开自由窗口（加载 `${origin}/`，不传 `--bridge-page`），
//     从首页开始、可去任意分页、关闭即真销毁绝不影响主窗口；
//   · 复制当前窗口（⌘D / 标题栏按钮左键 / 文件菜单 / Dock 右键 / 托盘面板）：
//     通过无侵入旁听同源 `/api/ui/state`（页面）与 `/api/session` / `/api/agy/session`（会话），叠加 `__pageKey` 与 localStorage 兜底，
//     打开自由窗口并在载完后经现有 `window:route-action`（preload 带 15s 缓冲）定位到同一分页/会话；
//     即使服务端改版拿不到路由，也优雅降级为打开首页自由窗口；
//   · 动态窗口命名（页面名 / 页面名 · 会话标题、主窗口标注、同名加序号、同步 BrowserWindow.setTitle）：
//     标题栏按钮右键菜单、应用菜单「窗口」、Dock 右键、Mission Control 与 ⌘` 一致显示当前所在页面；
//   · 窗口列表菜单、标题栏按钮右键菜单、Dock 右键菜单与智能 activate 激活（主窗已收起而副窗可见时不把主窗强弹回前台）。
// 非 macOS 上所有入口均为空操作，Windows 行为一处不变。

const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');
const macApp = require('./mac-app.cjs');
const { normalizePageKey, defaultTitleForPage } = require('../page-windows.cjs');

const MENU = shell.MENU_CONTEXT;
const mt = (zh, p) => i18n.tc(MENU, zh, p);

const MAX_UPLOAD_BYTES = 64 * 1024;
const STORAGE_READ_TIMEOUT_MS = 250;
const TITLE_PROBE_TIMEOUT_MS = 220;
const TITLE_PROBE_MAX_MS = 300;
const PROBE_DELAY_MS = 350;
const MAX_DETAIL_LEN = 40;
const CRASH_LOOP_WINDOW_MS = 120_000;
const CRASH_LOOP_THRESHOLD = 2;
const CRASH_RESTORE_TTL_MS = 30_000;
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

const GENERIC_TITLES = new Set([
  'bridge',
  'the bridge',
  'bridge-client',
  'bridge desktop',
  'bridge server',
  '新对话',
  'new chat',
  'new conversation',
  '（无标题）',
  '(无标题)',
  'untitled',
  '未命名对话',
]);

function cleanSessionId(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return SESSION_ID_RE.test(s) ? s : '';
}

function normalizeRoutePage(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'home' || low === 'routines' || low === 'settings') return low;
  return normalizePageKey(s);
}

/** 折叠空白并按上限截断（超出末尾补 Unicode 省略号 `…`）。 */
function truncateTitle(raw, maxLen = MAX_DETAIL_LEN) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const limit = Math.max(4, Number(maxLen) || MAX_DETAIL_LEN);
  if (s.length <= limit) return s;
  return s.slice(0, limit - 1).trimEnd() + '…';
}

/** 是否为泛化/占位标题（如 Bridge / 新对话 / 无标题），不适合拼作会话副标题。 */
function isGenericTitle(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s) return true;
  return GENERIC_TITLES.has(s);
}

function cleanDetailTitle(raw, pageLabel = '') {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s || isGenericTitle(s)) return '';
  if (pageLabel && s.toLowerCase() === String(pageLabel).trim().toLowerCase()) return '';
  return s;
}

/** 将页面键映射为当前语言的展示名，复用 page-windows.cjs 的 defaultTitleForPage。 */
function pageLabelFor(page, appTitle = '') {
  const p = normalizeRoutePage(page);
  if (!p || p === 'home') return mt('首页');
  if (p === 'settings') return mt('设置');
  if (p === 'routines') return mt('定时任务');
  if (p.startsWith('app:')) {
    const cleanApp = cleanDetailTitle(appTitle);
    if (cleanApp) return truncateTitle(cleanApp, MAX_DETAIL_LEN);
    const parts = p.split(':');
    return parts[2] || parts[1] || mt('插件应用');
  }
  const base = defaultTitleForPage(p, (zh) => mt(zh));
  return base && base !== 'bridge' ? base : mt('首页');
}

/** 组合单扇窗口的展示名：`页面名` 或 `页面名 · 会话标题`；主窗加标注。 */
function formatWindowTitle({ page = '', pageKey = '', sessionTitle = '', appTitle = '', isMain = false } = {}) {
  const effective = normalizeRoutePage(page) || normalizeRoutePage(pageKey) || 'home';
  const base = pageLabelFor(effective, appTitle);
  const allowDetail = !effective.startsWith('app:') && effective !== 'home' && effective !== 'settings';
  const detail = allowDetail ? cleanDetailTitle(sessionTitle, base) : '';
  const core = detail ? `${base} · ${truncateTitle(detail, MAX_DETAIL_LEN)}` : base;
  return isMain ? mt('{title}（主窗口）', { title: core }) : core;
}

/** 对同名窗口加序号区分（第 1 扇保持原名，第 2、3… 扇依次加 ` (2)`、` (3)`）。 */
function disambiguateLabels(items) {
  const list = Array.isArray(items) ? items : [];
  const counts = new Map();
  const used = new Set();
  return list.map((item) => {
    if (!item || item.disambiguate === false) return item;
    const base = String(item.label || '');
    const seen = (counts.get(base) || 0) + 1;
    counts.set(base, seen);
    if (seen === 1 && !used.has(base)) {
      used.add(base);
      return { ...item, label: base };
    }
    let n = Math.max(2, seen);
    let candidate = `${base} (${n})`;
    while (used.has(candidate)) {
      n += 1;
      candidate = `${base} (${n})`;
    }
    used.add(candidate);
    return { ...item, label: candidate };
  });
}

/**
 * 在渲染进程内软探测当前会话 / 插件应用标题（带硬超时 ≤300ms，失败或超时一律降级回空串，绝不阻塞菜单）。
 * 只用浅层常见标记 + 非泛化 document.title 兜底；服务端改版导致读不到时干净回落到页面名。
 */
async function readWindowTitleHint(wc, page = '', { timeoutMs = TITLE_PROBE_TIMEOUT_MS } = {}) {
  const empty = { sessionTitle: '', appTitle: '' };
  if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') return empty;
  const eff = normalizeRoutePage(page);
  const limit = Math.min(TITLE_PROBE_MAX_MS, Math.max(20, Number(timeoutMs) || TITLE_PROBE_TIMEOUT_MS));
  const script = `(() => {
    try {
      const pick = (sels) => {
        for (const sel of sels) {
          const el = document.querySelector(sel);
          const tx = el && typeof el.textContent === 'string' ? el.textContent.replace(/\\s+/g, ' ').trim() : '';
          if (tx) return tx;
        }
        return '';
      };
      const page = ${JSON.stringify(eff)};
      let sessionTitle = '';
      let appTitle = '';
      if (page === 'claude') sessionTitle = pick(['.d-row.cur .d-title', '.d-row.cur .d-scroll']);
      else if (page === 'agy') sessionTitle = pick(['.tb-title']);
      else if (page === 'routines') sessionTitle = pick(['.dtitle']);
      else if (page.startsWith('app:')) appTitle = pick(['.ap-title']);
      const docTitle = typeof document.title === 'string' ? document.title.replace(/\\s+/g, ' ').trim() : '';
      return { sessionTitle, appTitle, docTitle };
    } catch {
      return { sessionTitle: '', appTitle: '', docTitle: '' };
    }
  })()`;

  let timer = null;
  try {
    const read = Promise.resolve().then(() => wc.executeJavaScript(script)).catch(() => null);
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), limit);
      timer.unref?.();
    });
    const got = await Promise.race([read, timeout]);
    if (!got || typeof got !== 'object') return empty;
    const doc = isGenericTitle(got.docTitle) ? '' : String(got.docTitle || '').trim();
    const appTitle = cleanDetailTitle(got.appTitle || (eff.startsWith('app:') ? doc : ''));
    const sessionTitle = cleanDetailTitle(got.sessionTitle || (!eff.startsWith('app:') ? doc : ''));
    return { sessionTitle, appTitle };
  } catch {
    return empty;
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  if (!effective || effective === 'home' || effective === 'settings') return null;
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

/** 将 route-action 规整为稳定目标键，用于判定同一页面/会话是否在短时间内连崩。 */
function routeActionKey(routeAction) {
  if (!routeAction || typeof routeAction !== 'object') return 'home';
  if (routeAction.action === 'open-session' && routeAction.func && routeAction.sessionId) {
    return `session:${routeAction.func}:${routeAction.sessionId}`;
  }
  if (routeAction.action === 'open-page' && routeAction.page) {
    return `page:${routeAction.page}`;
  }
  if (routeAction.action === 'open-routines') return 'routines';
  return `action:${String(routeAction.action || 'home')}`;
}

/** macOS ARM64 上 V8 OOM 常表现为 reason='oom' 或 SIGTRAP（reason='crashed', exitCode=5）。 */
function isLikelyMemoryCrash(details) {
  if (!details || typeof details !== 'object') return false;
  if (details.reason === 'oom') return true;
  return details.reason === 'crashed' && Number(details.exitCode) === 5;
}

/**
 * 渲染进程崩溃后的恢复策略（纯函数）：
 *   · 窗口期内首次崩溃且崩溃前在非首页：重载后自动恢复到崩溃前的页面/会话（mode='restore'）；
 *   · 窗口期内连续崩溃 ≥ threshold 次（含同目标或连续重入）：放弃原地恢复，安全停在首页防死循环（mode='stay-home'）；
 *   · 原本就在首页且首次崩溃：直接留在首页不弹打扰通知（mode='home-only'）。
 */
function decideCrashRecovery(history = [], {
  routeAction = null,
  targetLabel = '',
  details = null,
  now = Date.now(),
  windowMs = CRASH_LOOP_WINDOW_MS,
  threshold = CRASH_LOOP_THRESHOLD,
} = {}) {
  const winMs = Math.max(1000, Number(windowMs) || CRASH_LOOP_WINDOW_MS);
  const limit = Math.max(2, Number(threshold) || CRASH_LOOP_THRESHOLD);
  const targetKey = routeActionKey(routeAction);
  const pruned = (Array.isArray(history) ? history : []).filter((e) => e && typeof e.at === 'number' && now - e.at <= winMs);
  const nextHistory = [
    ...pruned,
    { at: now, targetKey, reason: String(details?.reason || ''), exitCode: details?.exitCode ?? null },
  ];
  const recentCount = nextHistory.length;
  const sameTargetCount = nextHistory.filter((e) => e.targetKey === targetKey).length;
  const memorySuspected = isLikelyMemoryCrash(details);
  const label = String(targetLabel || '').trim();

  if (recentCount >= limit || sameTargetCount >= limit) {
    return {
      mode: 'stay-home',
      targetKey,
      routeAction: null,
      label,
      memorySuspected,
      recentCount,
      sameTargetCount,
      nextHistory,
    };
  }
  if (!routeAction) {
    return {
      mode: 'home-only',
      targetKey: 'home',
      routeAction: null,
      label,
      memorySuspected,
      recentCount,
      sameTargetCount,
      nextHistory,
    };
  }
  return {
    mode: 'restore',
    targetKey,
    routeAction,
    label,
    memorySuspected,
    recentCount,
    sameTargetCount,
    nextHistory,
  };
}

/** 按崩溃恢复决策生成面向用户的系统通知文案（home-only 返回空串不打扰）。 */
function crashNoticeText(decision) {
  if (!decision || decision.mode === 'home-only') return '';
  const target = String(decision.label || '').trim();
  if (decision.mode === 'restore') {
    return target
      ? mt('页面异常重启，已自动恢复到「{target}」', { target })
      : mt('页面异常重启，已自动恢复到崩溃前位置');
  }
  if (decision.mode === 'stay-home') {
    if (decision.targetKey && decision.targetKey !== 'home' && target) {
      return decision.memorySuspected
        ? mt('「{target}」短时间内多次异常退出（可能因超长对话触发内存上限），已安全退回首页。建议新建对话继续。', { target })
        : mt('「{target}」短时间内连续异常退出，已安全退回首页。', { target });
    }
    return decision.memorySuspected
      ? mt('窗口短时间内多次异常退出（可能触发内存上限），已安全重新加载到首页。')
      : mt('窗口短时间内连续异常退出，已重新加载到首页。');
  }
  return '';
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

/** 构造所有窗口切换列表（主窗 + 全部副窗；隐藏的主窗以「显示主窗口」呈现，同名自动加序号）。 */
function windowListItems({ mainWin = null, pageItems = [], mainTitle = '', onFocusMain, onFocusPage } = {}) {
  const raw = [];
  const mainAlive = Boolean(mainWin) && !(typeof mainWin.isDestroyed === 'function' && mainWin.isDestroyed());
  if (mainAlive) {
    const mainShowing = Boolean(mainWin.isVisible?.()) && !Boolean(mainWin.isMinimized?.());
    const mainFocused = mainShowing && Boolean(mainWin.isFocused?.());
    const title = String(mainTitle || mainWin.getTitle?.() || mt('主窗口')).slice(0, 80);
    raw.push({
      label: mainShowing ? title : mt('显示主窗口'),
      disambiguate: mainShowing,
      type: mainShowing ? 'checkbox' : 'normal',
      ...(mainShowing ? { checked: mainFocused } : {}),
      click: () => { if (typeof onFocusMain === 'function') onFocusMain(); },
    });
  }
  for (const it of Array.isArray(pageItems) ? pageItems : []) {
    if (!it || !it.id) continue;
    raw.push({
      label: String(it.title || 'Bridge').slice(0, 80),
      disambiguate: true,
      type: 'checkbox',
      checked: Boolean(it.focused),
      click: () => { if (typeof onFocusPage === 'function') onFocusPage(it.id); },
    });
  }
  return disambiguateLabels(raw).map((item) => {
    const out = { ...item };
    delete out.disambiguate;
    return out;
  });
}

/** Dock 图标右键菜单模板。 */
function dockMenuTemplate({ onNewWindow, onDuplicateWindow, onScreenshot, onShowMain, hasServer = true } = {}) {
  const out = [];
  if (hasServer) {
    if (typeof onNewWindow === 'function') out.push({ label: mt('新建窗口'), click: () => onNewWindow() });
    if (typeof onDuplicateWindow === 'function') out.push({ label: mt('复制当前窗口'), click: () => onDuplicateWindow() });
    if (typeof onScreenshot === 'function') out.push({ label: mt('截图'), click: () => onScreenshot() });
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
  attachWindow: () => false,
  syncWindowTitles: () => [],
  resolveSourceWindow: () => null,
  openHomeWindow: () => ({ ok: false }),
  duplicateWindow: async () => ({ ok: false }),
  popupWindowMenu: async () => false,
  windowMenuItems: () => [],
  refreshDockMenu: () => false,
  onWindowsChanged: () => {},
  onRendererGone: () => null,
  handleActivate: () => false,
  handleChromeAction: () => false,
  getTrackedState: () => null,
});

function createMacWindows({
  app, BrowserWindow, Menu, session,
  pageWinMgr, mainWin, serverOrigin, surfaceMain,
  onScreenshot = null,
  onMenuChange = () => {},
  notify = () => {},
  log = () => {},
  now = () => Date.now(),
  platform = process.platform,
  titleProbeTimeoutMs = TITLE_PROBE_TIMEOUT_MS,
  probeDelayMs = PROBE_DELAY_MS,
  crashLoopWindowMs = CRASH_LOOP_WINDOW_MS,
  crashLoopThreshold = CRASH_LOOP_THRESHOLD,
  crashRestoreTtlMs = CRASH_RESTORE_TTL_MS,
} = {}) {
  if (!shell.isMac(platform)) return noopMacWindows();

  const tracked = new Map();       // webContentsId -> { page, claudeSessionId, agySessionId, sessionTitle, appTitle, at }
  const attached = new WeakSet();  // BrowserWindow -> 已挂接标题同步与清理监听
  const probeTimers = new Map();   // webContentsId -> timer
  const crashHistory = new Map();  // webContentsId -> Array<{ at, targetKey, reason, exitCode }>
  const pendingRestore = new Map();// webContentsId -> { routeAction, targetKey, label, seedState, at }
  const lastRestored = new Map();  // webContentsId -> { routeAction, targetKey, label, seedState, at }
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

  function isWindowOnServer(w) {
    if (!alive(w)) return false;
    try { return isServerUrl(w.webContents?.getURL?.()); } catch { return false; }
  }

  function getLiveManagedWindows() {
    const list = [];
    const m = getMain();
    if (alive(m)) list.push({ win: m, isMain: true, id: null, rec: null });
    const mgr = getMgr();
    if (mgr && typeof mgr.getRecords === 'function') {
      for (const rec of mgr.getRecords()) {
        if (rec && alive(rec.win)) list.push({ win: rec.win, isMain: false, id: rec.id, rec });
      }
    } else if (mgr && typeof mgr.list === 'function') {
      const snap = mgr.list();
      for (const it of snap?.items || []) {
        const w = typeof mgr.findById === 'function' ? mgr.findById(it.id) : null;
        if (alive(w)) list.push({ win: w, isMain: false, id: it.id, rec: it });
      }
    }
    return list;
  }

  function findWindowByWcId(wcId) {
    if (!Number.isInteger(wcId) || wcId <= 0) return null;
    for (const entry of getLiveManagedWindows()) {
      if (entry.win.webContents?.id === wcId) return entry.win;
    }
    return null;
  }

  function clearProbeTimer(wcId) {
    const t = probeTimers.get(wcId);
    if (t) {
      clearTimeout(t);
      probeTimers.delete(wcId);
    }
  }

  function effectivePageOf(w) {
    const wcId = w?.webContents?.id;
    const st = Number.isInteger(wcId) ? tracked.get(wcId) : null;
    const pageKey = typeof w?.__pageKey === 'string' ? w.__pageKey : '';
    return normalizeRoutePage(st?.page) || normalizeRoutePage(pageKey) || 'home';
  }

  async function probeWindowTitle(w, { timeoutMs = titleProbeTimeoutMs } = {}) {
    if (!alive(w) || !isWindowOnServer(w)) return false;
    const wc = w.webContents;
    const wcId = wc?.id;
    if (!Number.isInteger(wcId) || wcId <= 0) return false;
    const page = effectivePageOf(w);
    const prev = tracked.get(wcId) || { page, claudeSessionId: '', agySessionId: '', sessionTitle: '', appTitle: '', at: 0 };
    const hint = await readWindowTitleHint(wc, page, { timeoutMs });
    if (!alive(w)) return false;
    const cur = tracked.get(wcId) || prev;
    // 若探测期间页面已经切走，放弃旧页结果
    if (effectivePageOf(w) !== page) return false;
    const nextSessionTitle = hint.sessionTitle || '';
    const nextAppTitle = hint.appTitle || '';
    if (nextSessionTitle === (cur.sessionTitle || '') && nextAppTitle === (cur.appTitle || '')) return false;
    tracked.set(wcId, {
      ...cur,
      sessionTitle: nextSessionTitle,
      appTitle: nextAppTitle,
      at: Date.now(),
    });
    return true;
  }

  function scheduleProbeByWcId(wcId) {
    if (!Number.isInteger(wcId) || wcId <= 0) return;
    clearProbeTimer(wcId);
    const delay = Math.max(0, Number(probeDelayMs) || 0);
    const t = setTimeout(() => {
      probeTimers.delete(wcId);
      const w = findWindowByWcId(wcId);
      if (!alive(w) || !isWindowOnServer(w)) return;
      probeWindowTitle(w).then((changed) => {
        if (changed) {
          syncWindowTitles();
          onWindowsChanged();
        }
      }).catch(() => {});
    }, delay);
    t.unref?.();
    probeTimers.set(wcId, t);
  }

  function buildTitleEntries() {
    const raw = [];
    for (const entry of getLiveManagedWindows()) {
      const w = entry.win;
      const wcId = w.webContents?.id;
      const st = Number.isInteger(wcId) ? tracked.get(wcId) : null;
      const onServer = isWindowOnServer(w);
      let label = '';
      if (onServer) {
        label = formatWindowTitle({
          page: st?.page || '',
          pageKey: typeof w.__pageKey === 'string' ? w.__pageKey : '',
          sessionTitle: st?.sessionTitle || '',
          appTitle: st?.appTitle || '',
          isMain: entry.isMain,
        });
      } else {
        label = String(w.getTitle?.() || (entry.isMain ? mt('主窗口') : 'Bridge')).slice(0, 80);
      }
      raw.push({
        ...entry,
        onServer,
        label,
        disambiguate: true,
      });
    }
    return disambiguateLabels(raw);
  }

  /** 按当前所在页面与会话标题刷新全部受管服务端窗口的 BrowserWindow 标题（Dock / Mission Control / ⌘` 同步可见）。 */
  function syncWindowTitles() {
    const entries = buildTitleEntries();
    for (const e of entries) {
      if (!e.onServer || !alive(e.win) || typeof e.win.setTitle !== 'function') continue;
      try {
        const cur = typeof e.win.getTitle === 'function' ? e.win.getTitle() : '';
        if (cur !== e.label) e.win.setTitle(e.label);
      } catch {}
    }
    return entries;
  }

  function noteHint(wcId, hint) {
    if (!Number.isInteger(wcId) || wcId <= 0 || !hint) return;
    const prev = tracked.get(wcId) || { page: '', claudeSessionId: '', agySessionId: '', sessionTitle: '', appTitle: '', at: 0 };
    const next = { ...prev, ...hint, at: Date.now() };
    const pageChanged = Boolean(hint.page && hint.page !== prev.page);
    const sessChanged = Boolean(
      (hint.claudeSessionId && hint.claudeSessionId !== prev.claudeSessionId)
      || (hint.agySessionId && hint.agySessionId !== prev.agySessionId),
    );
    if (pageChanged) {
      next.sessionTitle = '';
      next.appTitle = '';
    } else if (sessChanged) {
      next.sessionTitle = '';
    }
    tracked.set(wcId, next);
    // 控制规模，避免长跑积累已销毁窗口的条目
    if (tracked.size > 128) {
      const oldest = [...tracked.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, tracked.size - 64);
      for (const [k] of oldest) tracked.delete(k);
    }
    if (pageChanged || sessChanged) {
      syncWindowTitles();
      onWindowsChanged();
      scheduleProbeByWcId(wcId);
    }
  }

  /** 挂接窗口生命周期：在服务端页拦截 page-title-updated 防打架并统一由壳侧设标题，关窗时清状态。 */
  function attachWindow(w, { isMain = false } = {}) {
    if (!alive(w) || attached.has(w)) return false;
    attached.add(w);
    const wc = w.webContents;
    const wcId = wc?.id;

    if (typeof w.on === 'function') {
      w.on('page-title-updated', (e, nextTitle) => {
        if (!alive(w) || !isWindowOnServer(w)) return;
        try { e?.preventDefault?.(); } catch {}
        const clean = cleanDetailTitle(nextTitle);
        if (clean && Number.isInteger(wcId) && wcId > 0) {
          const eff = effectivePageOf(w);
          const cur = tracked.get(wcId) || { page: eff, claudeSessionId: '', agySessionId: '', sessionTitle: '', appTitle: '', at: 0 };
          if (eff.startsWith('app:') && !cur.appTitle) {
            tracked.set(wcId, { ...cur, appTitle: clean, at: Date.now() });
          } else if (!eff.startsWith('app:') && eff !== 'home' && eff !== 'settings' && !cur.sessionTitle) {
            const base = pageLabelFor(eff, cur.appTitle);
            const detail = cleanDetailTitle(clean, base);
            if (detail) tracked.set(wcId, { ...cur, sessionTitle: detail, at: Date.now() });
          }
        }
        syncWindowTitles();
        onWindowsChanged();
      });

      w.on('closed', () => {
        if (Number.isInteger(wcId) && wcId > 0) {
          clearProbeTimer(wcId);
          tracked.delete(wcId);
          crashHistory.delete(wcId);
          pendingRestore.delete(wcId);
          lastRestored.delete(wcId);
        }
        onWindowsChanged();
      });
    }

    if (wc && typeof wc.on === 'function') {
      wc.on('did-finish-load', () => {
        if (!alive(w) || !isWindowOnServer(w)) return;
        if (Number.isInteger(wcId) && wcId > 0) {
          const pending = pendingRestore.get(wcId);
          if (pending) {
            pendingRestore.delete(wcId);
            const t = now();
            if (t - pending.at <= crashRestoreTtlMs && pending.routeAction) {
              if (pending.seedState) tracked.set(wcId, { ...pending.seedState, at: t });
              lastRestored.set(wcId, { ...pending, at: t });
              try {
                wc.send('window:route-action', pending.routeAction);
                log(`[mac-windows] 渲染进程重载完成，已自动恢复到 ${pending.targetKey}`);
                const msg = crashNoticeText({ mode: 'restore', label: pending.label });
                if (msg) notify(msg);
              } catch (error) {
                log('[mac-windows] 投递崩溃恢复路由失败：' + (error?.message || error));
              }
            }
          }
        }
        syncWindowTitles();
        if (Number.isInteger(wcId) && wcId > 0) scheduleProbeByWcId(wcId);
        onWindowsChanged();
      });
    }

    if (isWindowOnServer(w)) {
      syncWindowTitles();
      if (!isMain && Number.isInteger(wcId) && wcId > 0) scheduleProbeByWcId(wcId);
    }
    return true;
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
    let timer = null;
    try {
      const read = Promise.resolve().then(() => wc.executeJavaScript(
        '(() => { try { return { c: localStorage.getItem("bridge-last-session") || "", a: localStorage.getItem("bridge-agy-session") || "" }; } catch { return { c: "", a: "" }; } })()',
      )).catch(() => null);
      const timeout = new Promise((r) => {
        timer = setTimeout(() => r(null), STORAGE_READ_TIMEOUT_MS);
        timer.unref?.();
      });
      const got = await Promise.race([read, timeout]);
      return {
        lastClaudeSession: cleanSessionId(got?.c),
        lastAgySession: cleanSessionId(got?.a),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function openHomeWindow(sourceWin = null) {
    const origin = getOrigin();
    const mgr = getMgr();
    if (!origin || !mgr) return { ok: false, error: 'no server origin' };
    const src = resolveSourceWindow(sourceWin);
    const res = mgr.open(src?.webContents || null, { free: true }, getMain());
    if (res?.ok) {
      const nw = typeof mgr.findById === 'function' ? mgr.findById(res.id) : null;
      if (alive(nw) && Number.isInteger(nw.webContents?.id)) {
        tracked.set(nw.webContents.id, { page: 'home', claudeSessionId: '', agySessionId: '', sessionTitle: '', appTitle: '', at: Date.now() });
        syncWindowTitles();
      }
    }
    return res;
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
    const nw = typeof mgr.findById === 'function' ? mgr.findById(res.id) : null;
    if (alive(nw) && nw.webContents) {
      if (Number.isInteger(nw.webContents.id)) {
        const seedPage = routeAction
          ? (effective || 'home')
          : 'home';
        tracked.set(nw.webContents.id, {
          page: seedPage,
          claudeSessionId: seedPage === 'claude' ? (st?.claudeSessionId || fallback.lastClaudeSession || '') : '',
          agySessionId: seedPage === 'agy' ? (st?.agySessionId || fallback.lastAgySession || '') : '',
          sessionTitle: seedPage === effective ? (st?.sessionTitle || '') : '',
          appTitle: seedPage === effective ? (st?.appTitle || '') : '',
          at: Date.now(),
        });
        syncWindowTitles();
      }
      if (routeAction) {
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
    const entries = buildTitleEntries();
    const mainEntry = entries.find((e) => e.isMain) || null;
    const pageEntries = entries.filter((e) => !e.isMain);
    const pageItems = pageEntries.map((e) => ({
      id: e.id,
      title: e.label,
      focused: Boolean(e.win.isFocused?.()),
    }));
    return windowListItems({
      mainWin: mainEntry ? mainEntry.win : null,
      mainTitle: mainEntry ? mainEntry.label : '',
      pageItems,
      onFocusMain: () => { if (typeof surfaceMain === 'function') surfaceMain(); },
      onFocusPage: (id) => focusPageById(id),
    });
  }

  function refreshDockMenu() {
    const template = dockMenuTemplate({
      hasServer: Boolean(getOrigin()),
      onNewWindow: () => { openHomeWindow(); },
      onDuplicateWindow: () => { duplicateWindow().catch((e) => log('[mac-windows] 复制窗口失败：' + (e?.message || e))); },
      ...(typeof onScreenshot === 'function' ? { onScreenshot: () => onScreenshot() } : {}),
      onShowMain: () => { if (typeof surfaceMain === 'function') surfaceMain(); },
    });
    return macApp.installDockMenu({ Menu, app, template, platform });
  }

  function onWindowsChanged() {
    clearTimeout(menuTimer);
    menuTimer = setTimeout(() => {
      menuTimer = null;
      syncWindowTitles();
      refreshDockMenu();
      try { onMenuChange(); } catch {}
    }, 120);
    menuTimer.unref?.();
  }

  async function refreshLiveTitles({ timeoutMs = titleProbeTimeoutMs } = {}) {
    const live = getLiveManagedWindows().filter((e) => e.onServer !== false && isWindowOnServer(e.win));
    if (!live.length) return false;
    const results = await Promise.all(live.map((e) => probeWindowTitle(e.win, { timeoutMs }).catch(() => false)));
    const changed = results.some(Boolean);
    if (changed) syncWindowTitles();
    return changed;
  }

  async function popupWindowMenu(targetWin, point = null) {
    if (!alive(targetWin) || !Menu || typeof Menu.buildFromTemplate !== 'function') return false;
    try { await refreshLiveTitles({ timeoutMs: titleProbeTimeoutMs }); } catch {}
    if (!alive(targetWin)) return false;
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

  function onRendererGone(targetWin, details = null) {
    if (!alive(targetWin) || !isWindowOnServer(targetWin)) return null;
    if (details?.reason === 'clean-exit') return null;
    const wcId = targetWin.webContents?.id;
    if (!Number.isInteger(wcId) || wcId <= 0) return null;

    const t = now();
    const st = tracked.get(wcId) || null;
    const pageKey = typeof targetWin.__pageKey === 'string' ? targetWin.__pageKey : '';
    let routeAction = routeActionFromSnapshot({
      page: st?.page || '',
      pageKey,
      claudeSessionId: st?.claudeSessionId || '',
      agySessionId: st?.agySessionId || '',
    });
    let label = routeAction
      ? formatWindowTitle({
        page: st?.page || '',
        pageKey,
        sessionTitle: st?.sessionTitle || '',
        appTitle: st?.appTitle || '',
        isMain: false,
      })
      : '';
    let seedState = routeAction ? {
      page: normalizeRoutePage(st?.page) || normalizeRoutePage(pageKey) || 'home',
      claudeSessionId: st?.claudeSessionId || '',
      agySessionId: st?.agySessionId || '',
      sessionTitle: st?.sessionTitle || '',
      appTitle: st?.appTitle || '',
    } : null;

    // 若刚执行过自动恢复、页面还没来得及上报 /api/ui/state 就再次崩溃，归因到刚恢复的目标防止死循环
    if (!routeAction) {
      const recent = lastRestored.get(wcId);
      if (recent && t - recent.at <= crashRestoreTtlMs) {
        routeAction = recent.routeAction;
        label = recent.label;
        seedState = recent.seedState;
      }
    }

    const decision = decideCrashRecovery(crashHistory.get(wcId) || [], {
      routeAction,
      targetLabel: label,
      details,
      now: t,
      windowMs: crashLoopWindowMs,
      threshold: crashLoopThreshold,
    });
    crashHistory.set(wcId, decision.nextHistory);

    if (decision.mode === 'restore') {
      pendingRestore.set(wcId, {
        routeAction: decision.routeAction,
        targetKey: decision.targetKey,
        label: decision.label,
        seedState,
        at: t,
      });
      log(`[mac-windows] 渲染进程异常退出（${details?.reason || 'unknown'}），重载后将自动恢复到 ${decision.targetKey}`);
    } else if (decision.mode === 'stay-home') {
      pendingRestore.delete(wcId);
      lastRestored.delete(wcId);
      tracked.set(wcId, { page: 'home', claudeSessionId: '', agySessionId: '', sessionTitle: '', appTitle: '', at: t });
      syncWindowTitles();
      log(`[mac-windows] 渲染进程短时间内连续崩溃（${decision.recentCount} 次，目标=${decision.targetKey}），放弃原地恢复并退回首页`);
      const msg = crashNoticeText(decision);
      if (msg) {
        try { notify(msg); } catch {}
      }
    }
    return decision;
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
      popupWindowMenu(targetWin, extra).catch((e) => log('[mac-windows] 弹出窗口菜单失败：' + (e?.message || e)));
      return true;
    }
    return false;
  }

  return {
    install,
    attachWindow,
    syncWindowTitles,
    resolveSourceWindow,
    openHomeWindow,
    duplicateWindow,
    popupWindowMenu,
    windowMenuItems,
    refreshDockMenu,
    onWindowsChanged,
    onRendererGone,
    handleActivate,
    handleChromeAction,
    getTrackedState: (wcId) => tracked.get(wcId) || null,
    _noteHint: noteHint,
  };
}

module.exports = {
  REQUEST_FILTER,
  MAX_DETAIL_LEN,
  TITLE_PROBE_TIMEOUT_MS,
  truncateTitle,
  isGenericTitle,
  pageLabelFor,
  formatWindowTitle,
  disambiguateLabels,
  readWindowTitleHint,
  parseUiStateBody,
  extractRequestHint,
  routeActionFromSnapshot,
  routeActionKey,
  isLikelyMemoryCrash,
  decideCrashRecovery,
  crashNoticeText,
  CRASH_LOOP_WINDOW_MS,
  CRASH_LOOP_THRESHOLD,
  CRASH_RESTORE_TTL_MS,
  decideActivate,
  windowListItems,
  dockMenuTemplate,
  contextMenuTemplate,
  createMacWindows,
};
