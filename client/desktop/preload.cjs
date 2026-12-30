const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 连本机已有工程（attach，原「附着形态」）由主进程经 additionalArguments 标记。
// 该形态没有壳自更新（bridge 工程用 git 维护），不暴露 updates 桥，前端更新卡自然隐藏。
const IS_ATTACH = process.argv.includes('--bridge-attach');

// 这扇窗口连的是哪台服务端（同步问主进程；换服务器后重载页面就是新的）：
//   local=true —— 服务端就在这台电脑上：网页可以把本机绝对路径交给它、用本机文件系统当「工作空间」；
//   local=false —— 服务端在别处（VPS）：本机文件只能「上传」过去，网页里的工作空间是服务器上的。
// 一页只问一次（10-21 回归 T4/R2）：origin / local 在页面生命周期里不变（换服务器 = 主进程重载页面）；
// 设备 id 只在登记 / 吊销时变，跟着 'local-pc:state' 广播就地更新（见下面的监听）。没拿到（主进程忙 / 老壳）不记，下次再问。
let serverInfoCache = null;
function serverInfo() {
  if (serverInfoCache) return serverInfoCache;
  try {
    const r = ipcRenderer.sendSync('connection:sync');
    if (r && typeof r === 'object') serverInfoCache = { origin: String(r.origin || ''), local: Boolean(r.local), deviceId: String(r.deviceId || '') };
    return serverInfoCache || { origin: '', local: false, deviceId: '' };
  } catch { return { origin: '', local: false, deviceId: '' }; }
}
// 窗口 chrome v2：主进程以 frameless+WCO 创建窗口时打此标记。
// 前端据此渲染自绘标题栏/拖拽区；旧壳没有该标记，前端自然回落系统边框路径。
const IS_WCO = process.argv.includes('--bridge-wco');
// Quick Ask 浮窗（frameless 置顶输入条）与主窗共用这份 preload，靠这个标记分流。
const IS_QUICK = process.argv.includes('--bridge-quick');
// 服务控制台窗口（console.html）——bridge 停着时唯一还活着的界面，同样共用这份 preload。
const IS_CONSOLE = process.argv.includes('--bridge-console');
// 独立分页窗口（?page=<key>）：主进程通过 additionalArguments 传入，前端据此同步识别并裁剪主页/预载。
const PAGE_KEY = (() => {
  const arg = process.argv.find((a) => typeof a === 'string' && a.startsWith('--bridge-page='));
  return arg ? arg.slice('--bridge-page='.length) : '';
})();
const PAGE_ID = (() => {
  const arg = process.argv.find((a) => typeof a === 'string' && a.startsWith('--bridge-page-id='));
  return arg ? arg.slice('--bridge-page-id='.length) : '';
})();

// 界面语言（'zh' | 'en'，机制见 i18n.cjs 顶部）。页面脚本之前同步向主进程要一次：
// 本地页面（boot / connect / server-setup / console）靠 BridgeDesktop.i18n.lang() 选文案，不用等异步。
let uiLang = 'zh';
let uiLangSaved = false;
try {
  const r = ipcRenderer.sendSync('i18n:get-lang');
  if (r && (r.lang === 'zh' || r.lang === 'en')) { uiLang = r.lang; uiLangSaved = Boolean(r.saved); }
} catch { /* 老主进程没有这条通道：按中文 */ }
// 网页端（bridge 主页 / Quick Ask，本机回环）的语言偏好在它自己的 localStorage['bridge-lang']，
// 启动时还会反过来调 setLang 覆盖壳里的值。那份偏好还空着（例如刚在设置向导里选了 English、
// 主页第一次打开）时，先把壳里存过的语言种进去，免得网页按默认中文启动再把壳改回中文。
// 网页已有偏好的一律不动——它才是网页语言的真相，用户在网页里的选择也会经 setLang 同步回壳。
try {
  if (uiLangSaved && /^https?:$/.test(location.protocol)
    && location.origin === serverInfo().origin
    && !window.localStorage.getItem('bridge-lang')) {
    window.localStorage.setItem('bridge-lang', uiLang);
  }
} catch { /* 存储不可用：网页按它自己的默认走 */ }
const langListeners = new Set();
ipcRenderer.on('i18n:lang', (_event, payload) => {
  if (payload && (payload.lang === 'zh' || payload.lang === 'en')) { uiLang = payload.lang; uiLangSaved = true; }
  for (const fn of langListeners) {
    try { fn({ lang: uiLang }); } catch { /* renderer callback */ }
  }
});
// 改语言并持久化（写壳的 client.json、重建托盘、广播 'i18n:lang' 给所有窗口）。回 { ok, lang }。
function setUiLang(lang) {
  if (lang !== 'zh' && lang !== 'en') return Promise.resolve({ ok: false, lang: uiLang });
  return ipcRenderer.invoke('i18n:set-lang', lang).then((r) => {
    if (r && (r.lang === 'zh' || r.lang === 'en')) { uiLang = r.lang; uiLangSaved = true; }
    return r;
  });
}

const updateListeners = new Set();
const runtimeListeners = new Set();
const workspaceListeners = new Set();
const localPcListeners = new Set();
const indicatorListeners = new Set();
const agentListeners = new Set();
const agentOpenListeners = new Set();
const shortcutStateListeners = new Set();
const shortcutActionListeners = new Set();
const quickShowListeners = new Set();
const quickHideListeners = new Set();
const healthListeners = new Set();
const dirSizeListeners = new Set();
let updateSnapshot = { state: 'none' };

ipcRenderer.on('update:state', (_event, state) => {
  updateSnapshot = state || { state: 'none' };
  for (const fn of updateListeners) {
    try { fn(updateSnapshot); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('runtime:state', (_event, state) => {
  for (const fn of runtimeListeners) {
    try { fn(state); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('workspace:changed', (_event, event) => {
  for (const fn of workspaceListeners) {
    try { fn(event); } catch { /* renderer callback */ }
  }
});
// 文件夹大小逐个流回（workspace.dirSizes 发起）。
ipcRenderer.on('workspace:dir-size', (_event, payload) => {
  for (const fn of dirSizeListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
// 本机 Agent 指示器（顶部状态条 / 全屏覆盖层）的事件：只有那两个页面会订阅
ipcRenderer.on('local-pc:indicator', (_event, payload) => {
  for (const fn of indicatorListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('local-pc:state', (_event, state) => {
  // 设备登记 / 吊销后设备 id 变了：同步缓存跟着改（device.id() 不再每次 sendSync）
  if (serverInfoCache && state && state.device && typeof state.device === 'object') {
    serverInfoCache = { ...serverInfoCache, deviceId: String(state.device.deviceId || '') };
  }
  for (const fn of localPcListeners) {
    try { fn(state); } catch { /* renderer callback */ }
  }
});
// 主窗口 / 独立分页窗口焦点 / 可见性（失焦、最小化、藏进托盘）：前端常驻动画据此降帧
const attentionListeners = new Set();
ipcRenderer.on('window:attention', (_event, payload) => {
  for (const fn of attentionListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
// 独立分页窗口列表变化（打开 / 关闭）：主窗口 Dock 指示点与右键菜单实时跟随
const pagesChangedListeners = new Set();
ipcRenderer.on('window:pages-changed', (_event, payload) => {
  for (const fn of pagesChangedListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
// 跨窗口投递动作（如在独立工作空间窗点「发给 Claude」、或在独立窗点击其它分页的通知横幅、或镜像新窗口定位）：
// 新开窗口的 App.svelte 要等 auth 完成后才注册 onRouteAction，若动作先到则按 15s TTL 暂存，首个监听者挂上时重放。
const routeActionListeners = new Set();
const ROUTE_ACTION_TTL_MS = 15_000;
const ROUTE_ACTION_MAX = 8;
const pendingRouteActions = [];
ipcRenderer.on('window:route-action', (_event, payload) => {
  if (!routeActionListeners.size) {
    const now = Date.now();
    while (pendingRouteActions.length && now - pendingRouteActions[0].at > ROUTE_ACTION_TTL_MS) pendingRouteActions.shift();
    if (pendingRouteActions.length >= ROUTE_ACTION_MAX) pendingRouteActions.shift();
    pendingRouteActions.push({ payload, at: now });
    return;
  }
  for (const fn of routeActionListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
function subscribeRouteAction(fn) {
  const off = subscribe(routeActionListeners, fn);
  if (typeof fn === 'function' && pendingRouteActions.length) {
    const now = Date.now();
    const queued = pendingRouteActions.splice(0, pendingRouteActions.length);
    for (const item of queued) {
      if (now - item.at > ROUTE_ACTION_TTL_MS) continue;
      try { fn(item.payload); } catch { /* renderer callback */ }
    }
  }
  return off;
}
ipcRenderer.on('agent:state', (_event, state) => {
  for (const fn of agentListeners) {
    try { fn(state); } catch { /* renderer callback */ }
  }
});
// 用户点了「跑完了 / 在等你回答」的系统通知：前端把那一轮打开。
ipcRenderer.on('agent:open-session', (_event, payload) => {
  for (const fn of agentOpenListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
// 全局快捷键：注册结果（含被别的程序占用）变化，以及要前端执行的动作（如新建会话）。
ipcRenderer.on('shortcut:state', (_event, state) => {
  for (const fn of shortcutStateListeners) {
    try { fn(state); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('shortcut:action', (_event, payload) => {
  for (const fn of shortcutActionListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
// Quick Ask 浮窗被呼出 / 收起（浮窗页面自己听，主窗用不到）。
ipcRenderer.on('quick:shown', (_event, payload) => {
  for (const fn of quickShowListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('quick:hidden', (_event, payload) => {
  for (const fn of quickHideListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});
// bridge 服务掉线/恢复（主进程每 5s 探活）。控制台窗口与设置页据此更新状态。
ipcRenderer.on('server-process:health', (_event, payload) => {
  for (const fn of healthListeners) {
    try { fn(payload); } catch { /* renderer callback */ }
  }
});

function subscribe(set, fn) {
  if (typeof fn !== 'function') return () => {};
  set.add(fn);
  return () => set.delete(fn);
}

// device.refresh / sync 的参数只放行 { token: 字符串 }；没带 token 回 undefined（主进程按「老网页、只看 cookie」处理）
function devicePageAuth(opts) {
  if (!opts || typeof opts !== 'object' || !('token' in opts)) return undefined;
  return { token: typeof opts.token === 'string' ? opts.token.slice(0, 512) : '' };
}

// ── 同层浏览器（主进程 LAYERED_BROWSER 处有总说明）────────────────────────────────────────
// agent 浏览器的页面在主进程的离屏窗口里渲染，每帧 GPU 纹理经 sharedTexture 送到这里，画进面板里的
// <canvas>。画布就是 DOM 里的普通元素：被谁盖住、跟着卡片挪、圆角裁切、分页休眠，全听 CSS 的。
// 前端只需给面板元素打上 data-bridge-browser="<targetId>" 再调 browser.attach；这里自己找元素、
// 插画布、判可见性（看不见就退订帧）、把画布上的鼠标 / 滚轮 / 键盘 / 输入法换算成页面坐标送回去。
const LAYERED = (() => {
  // Quick Ask 浮窗与服务控制台绝不承载内置浏览器面板，直接短路少一次同步 IPC 与共享纹理接收器注册
  if (IS_QUICK || IS_CONSOLE) return false;
  try { return Boolean(ipcRenderer.sendSync('browser:layered')?.on); } catch { return false; }
})();

const layered = (() => {
  if (!LAYERED) return null;
  let sharedTexture = null;
  try { ({ sharedTexture } = require('electron')); } catch { /* 没有就没有 */ }
  if (!sharedTexture?.setSharedTextureReceiver) return null;

  const surfaces = new Map();      // host 元素 → surface
  const wantVp = new Map();        // targetId → 面板要的逻辑视口（attach 带来）
  const sinkState = new Map();     // targetId → 已报给主进程的 { on, vpKey, failedAt? }
  const fallbackHosts = new Map(); // targetId → 老前端（只会 mount(bounds)）用的定位层
  let retryTimer = 0;
  let rafPending = 0;
  let observing = false;
  let diagSent = false;

  const scheduleReconcile = () => {
    if (rafPending) return;
    if (document.visibilityState === 'visible' && typeof requestAnimationFrame === 'function') {
      rafPending = requestAnimationFrame(() => { rafPending = 0; reconcile(); });
    } else {
      rafPending = setTimeout(() => { rafPending = 0; reconcile(); }, 16);
    }
  };

  const resizeObs = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => scheduleReconcile())
    : null;
  const intersectObs = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(() => scheduleReconcile(), { threshold: [0, 0.01] })
    : null;
  const hasBrowserEl = (node) => node && node.nodeType === 1
    && ((node.hasAttribute && node.hasAttribute('data-bridge-browser'))
      || (node.querySelector && Boolean(node.querySelector('[data-bridge-browser]'))));
  const domObs = typeof MutationObserver === 'function'
    ? new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes') {
          if (m.attributeName === 'data-bridge-browser') { scheduleReconcile(); return; }
          // 只有某个已挂载画布的祖先改了 class / style / hidden（例如分页 .keep.dormant 休眠切换）才需要对账可见性
          if (surfaces.size && m.target && m.target.contains) {
            for (const host of surfaces.keys()) {
              if (!host.isConnected || m.target.contains(host)) { scheduleReconcile(); return; }
            }
          }
        } else if (m.type === 'childList') {
          for (const n of m.addedNodes) if (hasBrowserEl(n)) { scheduleReconcile(); return; }
          if (surfaces.size) {
            for (const host of surfaces.keys()) if (!host.isConnected) { scheduleReconcile(); return; }
          } else {
            for (const n of m.removedNodes) if (hasBrowserEl(n)) { scheduleReconcile(); return; }
          }
        }
      }
    })
    : null;

  function syncObservers(active) {
    if (!domObs) return;
    if (active && !observing && document.documentElement) {
      domObs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-bridge-browser', 'class', 'style', 'hidden'],
      });
      observing = true;
    } else if (!active && observing) {
      domObs.disconnect();
      observing = false;
    }
  }

  const CURSORS = { hand: 'pointer', ibeam: 'text', nodrop: 'no-drop', 'vertical-text': 'vertical-text', custom: 'default' };
  const cssCursor = (t) => CURSORS[t] || (/^[a-z-]+$/.test(t) && !t.startsWith('m-') ? t : 'default');

  function makeSurface(targetId, host) {
    const doc = host.ownerDocument;
    const canvas = doc.createElement('canvas');
    canvas.setAttribute('data-bridge-browser-canvas', '');
    canvas.width = 2; canvas.height = 2;
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:contain;'
      + 'border-radius:inherit;touch-action:none;user-select:none;outline:none;z-index:0';
    // 键盘与输入法的落点：一个看不见的 textarea，跟着最近一次点击挪（输入法候选窗就出在那附近）
    const sink = doc.createElement('textarea');
    sink.setAttribute('aria-hidden', 'true');
    sink.tabIndex = -1;
    sink.autocomplete = 'off';
    sink.spellcheck = false;
    sink.style.cssText = 'position:absolute;left:0;top:0;width:1px;height:1em;padding:0;border:0;margin:0;opacity:0;'
      + 'resize:none;overflow:hidden;pointer-events:none;caret-color:transparent;z-index:1;font-size:16px';
    const restorePos = getComputedStyle(host).position === 'static' ? (host.style.position = 'relative', true) : false;
    host.append(canvas, sink);
    const s = { targetId, host, canvas, sink, ctx: canvas.getContext('2d'), vw: 0, vh: 0, visible: false, restorePos, off: [] };
    try { resizeObs?.observe(host); } catch {}
    try { intersectObs?.observe(canvas); } catch {}
    wireInput(s);
    return s;
  }

  function dropSurface(s) {
    for (const off of s.off) off();
    try { resizeObs?.unobserve(s.host); } catch {}
    try { intersectObs?.unobserve(s.canvas); } catch {}
    s.canvas.remove();
    s.sink.remove();
    if (s.restorePos) s.host.style.position = '';
  }

  // 页面坐标：画布按 object-fit:contain 显示 vw×vh 的画面，反算回页面 CSS 像素
  function pagePoint(s, e) {
    const vw = s.vw || wantVp.get(s.targetId)?.width || 1280;
    const vh = s.vh || wantVp.get(s.targetId)?.height || 900;
    const r = s.canvas.getBoundingClientRect();
    const k = Math.min(r.width / vw, r.height / vh) || 1;
    const ox = r.left + (r.width - vw * k) / 2;
    const oy = r.top + (r.height - vh * k) / 2;
    const x = (e.clientX - ox) / k, y = (e.clientY - oy) / k;
    return { x, y, inside: x >= 0 && y >= 0 && x < vw && y < vh };
  }
  const BTN = ['left', 'middle', 'right'];
  // 焦点在独立进程的帧里时按键改走 CDP，那边不认 keyCode 的写法，要这三样
  const keyIdentity = (e) => ({ key: e.key, code: e.code, vk: e.keyCode });

  function mods(e, withButtons) {
    const m = [];
    if (e.shiftKey) m.push('shift');
    if (e.ctrlKey) m.push('control');
    if (e.altKey) m.push('alt');
    if (e.metaKey) m.push('meta');
    if (e.repeat) m.push('isAutoRepeat');
    if (e.getModifierState?.('CapsLock')) m.push('capsLock');
    if (withButtons) {
      if (e.buttons & 1) m.push('leftButtonDown');
      if (e.buttons & 4) m.push('middleButtonDown');
      if (e.buttons & 2) m.push('rightButtonDown');
    }
    return m;
  }
  const send = (s, ev) => ipcRenderer.send('browser:input', { targetId: s.targetId, ev });

  const NAMED = {
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', ' ': 'Space', Enter: 'Enter',
    Backspace: 'Backspace', Delete: 'Delete', Tab: 'Tab', Escape: 'Escape', Home: 'Home', End: 'End',
    PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Shift: 'Shift', Control: 'Control', Alt: 'Alt',
    Meta: 'Meta', CapsLock: 'Capslock', NumLock: 'Numlock', ScrollLock: 'Scrolllock', PrintScreen: 'PrintScreen',
  };
  function keyCodeOf(e) {
    if (NAMED[e.key]) return NAMED[e.key];
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) return e.key;
    const c = e.code || '';
    if (/^Key[A-Z]$/.test(c)) return c.slice(3);
    if (/^Digit[0-9]$/.test(c)) return c.slice(5);
    if (/^Numpad[0-9]$/.test(c)) return 'num' + c.slice(6);
    if ([...(e.key || '')].length === 1) return e.key;
    return '';
  }

  function wireInput(s) {
    const { canvas, sink } = s;
    const on = (el, type, fn, opt) => { el.addEventListener(type, fn, opt); s.off.push(() => el.removeEventListener(type, fn, opt)); };
    on(canvas, 'pointerdown', (e) => { try { canvas.setPointerCapture(e.pointerId); } catch {} });
    on(canvas, 'mousedown', (e) => {
      const p = pagePoint(s, e);
      e.preventDefault();   // 别让宿主页面选中文字 / 抢焦点；焦点交给下面的输入落点
      if (!p.inside) return;
      const hr = s.host.getBoundingClientRect();
      sink.style.left = `${Math.max(0, e.clientX - hr.left)}px`;
      sink.style.top = `${Math.max(0, e.clientY - hr.top)}px`;
      sink.focus({ preventScroll: true });
      send(s, { type: 'mouseDown', x: p.x, y: p.y, button: BTN[e.button] || 'left', clickCount: e.detail || 1, modifiers: mods(e, true) });
    });
    on(canvas, 'mouseup', (e) => {
      const p = pagePoint(s, e);
      send(s, { type: 'mouseUp', x: p.x, y: p.y, button: BTN[e.button] || 'left', clickCount: e.detail || 1, modifiers: mods(e, true) });
    });
    on(canvas, 'mousemove', (e) => {
      const p = pagePoint(s, e);
      send(s, { type: 'mouseMove', x: p.x, y: p.y, modifiers: mods(e, true) });
    });
    on(canvas, 'mouseleave', (e) => {
      if (e.buttons) return;   // 拖着出去：指针捕获期间照样收 move，不报离开
      const p = pagePoint(s, e);
      send(s, { type: 'mouseLeave', x: p.x, y: p.y, modifiers: mods(e, false) });
    });
    on(canvas, 'wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const p = pagePoint(s, e);
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? (s.vh || 900) : 1;
      // Ctrl+滚轮在页面里是缩放：离屏页面的缩放会冲掉设备指标覆盖，这里只当普通滚动
      const m = mods(e, false).filter((x) => x !== 'control');
      send(s, {
        type: 'mouseWheel', x: p.x, y: p.y, deltaX: -e.deltaX * unit, deltaY: -e.deltaY * unit,
        precise: e.deltaMode === 0 && (!Number.isInteger(e.deltaY) || !Number.isInteger(e.deltaX)), modifiers: m,
      });
    }, { passive: false });
    on(canvas, 'contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
    on(canvas, 'dragstart', (e) => e.preventDefault());
    // 键盘：落点 textarea 收，事件不再往上冒（宿主页面的快捷键不该在网页里打字时触发——和以前原生视图一样）
    on(sink, 'keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;   // 输入法在组字，交给 composition 事件
      const keyCode = keyCodeOf(e);
      if (!keyCode) return;
      e.preventDefault();
      const m = mods(e, false);
      const id = keyIdentity(e);
      send(s, { type: 'keyDown', keyCode, modifiers: m, ...id });
      const printable = [...(e.key || '')].length === 1 && !e.ctrlKey && !e.metaKey && !(e.altKey && !e.getModifierState?.('AltGraph'));
      if (printable) send(s, { type: 'char', keyCode: e.key, modifiers: m, ...id });
      else if (e.key === 'Enter') send(s, { type: 'char', keyCode: '\r', modifiers: m, ...id });
    });
    on(sink, 'keyup', (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      const keyCode = keyCodeOf(e);
      if (!keyCode) return;
      e.preventDefault();
      send(s, { type: 'keyUp', keyCode, modifiers: mods(e, false), ...keyIdentity(e) });
    });
    on(sink, 'keypress', (e) => e.stopPropagation());
    on(sink, 'compositionupdate', (e) => send(s, { type: 'ime', text: e.data || '' }));
    on(sink, 'compositionend', (e) => {
      send(s, { type: 'insertText', text: e.data || '' });
      sink.value = '';
    });
    // 不经组字直接进来的文字（Win+. 表情面板、手写板）
    on(sink, 'input', (e) => {
      if (e.isComposing) return;
      if (sink.value) send(s, { type: 'insertText', text: sink.value });
      sink.value = '';
    });
  }

  function shown(s) {
    const { host, canvas } = s;
    if (!host.isConnected || document.visibilityState !== 'visible') return false;
    if (canvas.checkVisibility && !canvas.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const r = canvas.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  }

  // 找所有打了 data-bridge-browser 的元素：新来的插画布，走掉的拆掉；再按可见性订阅 / 退订帧
  function reconcile() {
    const seen = new Set();
    for (const host of document.querySelectorAll('[data-bridge-browser]')) {
      const id = host.getAttribute('data-bridge-browser') || '';
      if (!id) continue;
      seen.add(host);
      const cur = surfaces.get(host);
      if (cur && cur.targetId === id) continue;
      if (cur) dropSurface(cur);
      surfaces.set(host, makeSurface(id, host));
    }
    for (const [host, s] of surfaces) {
      if (!seen.has(host)) { dropSurface(s); surfaces.delete(host); }
    }
    const want = new Map();
    for (const s of surfaces.values()) {
      s.visible = shown(s);
      want.set(s.targetId, (want.get(s.targetId) || false) || s.visible);
    }
    for (const id of sinkState.keys()) if (!want.has(id)) want.set(id, false);
    for (const [id, on] of want) {
      const vp = wantVp.get(id);
      const vpKey = vp ? `${vp.width}x${vp.height}` : '';
      const prev = sinkState.get(id);
      if (prev && prev.on === on && prev.vpKey === vpKey) continue;
      // 主进程不认（不是壳里的标签，例如无头浏览器的 id）：别每 300ms 问一遍，隔几秒再试
      if (prev?.failedAt && Date.now() - prev.failedAt < 3000) continue;
      if (!on && !surfaces.size && !prev?.on) { sinkState.delete(id); continue; }
      sinkState.set(id, { on, vpKey });
      ipcRenderer.invoke('browser:sink', { targetId: id, on, viewport: vp || null })
        .then((r) => {
          if (r && !r.ok) {
            sinkState.set(id, { on: !on, vpKey: '', failedAt: Date.now() });
            armFailedRetry();
          }
        })
        .catch(() => {
          sinkState.set(id, { on: !on, vpKey: '', failedAt: Date.now() });
          armFailedRetry();
        });
    }
    for (const [id, st] of sinkState) if (!st.on && ![...surfaces.values()].some((s) => s.targetId === id)) sinkState.delete(id);
    syncObservers(surfaces.size > 0 || wantVp.size > 0 || fallbackHosts.size > 0);
    armFailedRetry();
  }

  function armFailedRetry() {
    let hasFailed = false;
    for (const st of sinkState.values()) if (st?.failedAt) { hasFailed = true; break; }
    if (hasFailed && surfaces.size && document.visibilityState === 'visible') {
      if (!retryTimer) {
        retryTimer = setTimeout(() => { retryTimer = 0; scheduleReconcile(); }, 3050);
      }
    } else if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = 0;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (surfaces.size || sinkState.size) reconcile();
    else armFailedRetry();
  });
  window.addEventListener('resize', () => { if (surfaces.size) scheduleReconcile(); }, { passive: true });

  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, meta) => {
    let frame = null;
    try {
      const targets = [];
      for (const s of surfaces.values()) if (s.targetId === meta?.targetId && s.visible) targets.push(s);
      if (!targets.length) return;
      frame = importedSharedTexture.getVideoFrame();
      const w = frame.displayWidth, h = frame.displayHeight;
      for (const s of targets) {
        s.vw = Number(meta.vw) || s.vw; s.vh = Number(meta.vh) || s.vh;
        if (s.canvas.width !== w || s.canvas.height !== h) { s.canvas.width = w; s.canvas.height = h; }
        s.ctx.drawImage(frame, 0, 0, w, h);
      }
    } catch (error) {
      // 这一帧丢了就丢了；头一回出错报给主进程日志（排查用）
      if (!diagSent) { diagSent = true; ipcRenderer.send('browser:diag', '画帧出错：' + (error?.message || error)); }
    } finally {
      try { frame?.close(); } catch {}
      try { importedSharedTexture.release(); } catch {}
    }
  });

  // 主进程那边送帧连续失败、把这一页退订了：忘掉记录，下一轮 reconcile 重新订阅
  ipcRenderer.on('browser:sink-dropped', (_e, targetId) => { sinkState.delete(String(targetId || '')); });
  ipcRenderer.on('browser:cursor', (_e, targetId, type) => {
    for (const s of surfaces.values()) if (s.targetId === targetId) s.canvas.style.cursor = cssCursor(String(type || ''));
  });

  const cleanVp = (vp) => {
    const width = Math.round(Number(vp?.width) || 0), height = Math.round(Number(vp?.height) || 0);
    return width > 0 && height > 0 ? { width, height } : null;
  };
  return {
    attach(targetId, viewport) {
      const id = String(targetId || '');
      if (!id) return Promise.resolve({ ok: false });
      const vp = cleanVp(viewport);
      if (vp) wantVp.set(id, vp);
      reconcile();
      return Promise.resolve({ ok: true });
    },
    detach(targetId = '') {
      const id = String(targetId || '');
      if (id) wantVp.delete(id);
      else if (!document.querySelector('[data-bridge-browser]')) wantVp.clear();
      reconcile();
      return Promise.resolve({ ok: true });
    },
    // 老前端只会 mount(targetId, bounds) / unmount：给它一块按矩形定位的层，画布照样在 DOM 里
    mount(targetId, bounds, viewport) {
      const id = String(targetId || '');
      if (!id) return Promise.resolve({ ok: false });
      for (const [other, el] of fallbackHosts) if (other !== id) { el.remove(); fallbackHosts.delete(other); }
      let el = fallbackHosts.get(id);
      if (!el) {
        el = document.createElement('div');
        el.setAttribute('data-bridge-browser', id);
        fallbackHosts.set(id, el);
        document.body.append(el);
      }
      const n = (v) => Math.round(Number(v) || 0);
      el.style.cssText = `position:fixed;left:${n(bounds?.x)}px;top:${n(bounds?.y)}px;width:${Math.max(1, n(bounds?.width))}px;`
        + `height:${Math.max(1, n(bounds?.height))}px;z-index:2147483000;overflow:hidden;border-radius:${Math.max(0, n(bounds?.radius))}px`;
      return this.attach(id, viewport);
    },
    unmount(targetId) {
      const id = String(targetId || '');
      for (const [other, el] of fallbackHosts) if (!id || other === id) { el.remove(); fallbackHosts.delete(other); }
      reconcile();
      return Promise.resolve({ ok: true });
    },
  };
})();

contextBridge.exposeInMainWorld('BridgeDesktop', Object.freeze({
  platform: process.platform,
  // 界面语言：网页端 lib/i18n.js 每次启动与切换时调 setLang('zh'|'en')，托盘/系统通知/原生对话框跟着走。
  setLang: setUiLang,
  // 本地页面用：lang() 同步读当前语言；set 同 setLang；onChange 在别处（网页设置页、别的窗口）改了语言时回调 { lang }。
  i18n: Object.freeze({
    lang: () => uiLang,
    set: setUiLang,
    onChange: (fn) => subscribe(langListeners, fn),
  }),
  // 本窗口是不是 Quick Ask 浮窗（quick.html 据此决定自己该不该跑）。
  isQuick: IS_QUICK,
  isConsole: IS_CONSOLE,
  // 服务进程控制：**不经过 bridge 的任何 HTTP**，服务停着也照常可用。
  // 网页版服务端控制台（/api/admin/*）掉线即失效，这条桥是它的兜底与总闸。
  serverProcess: Object.freeze({
    // 进程状态（admin.ps1）主进程按场合记 3～30 秒、同时到的合并；opts.fresh：用户点「刷新」时现查
    status: (opts) => ipcRenderer.invoke('server-process:status', { fresh: Boolean(opts && opts.fresh) }),
    // { target: 'server'|'tunnel'|'watchdog'|'both'|'autostart', op: 'start'|'stop'|'restart'|'install'|'remove' }
    action: (target, op) => ipcRenderer.invoke('server-process:action', { target, op }),
    logs: () => ipcRenderer.invoke('server-process:logs'),
    open: () => ipcRenderer.invoke('server-process:open'),
    close: () => ipcRenderer.invoke('server-process:close'),
    prefs: () => ipcRenderer.invoke('server-process:prefs'),
    setPrefs: (patch) => ipcRenderer.invoke('server-process:set-prefs', patch || {}),
    focusApp: () => ipcRenderer.invoke('server-process:focus-app'),
    openPath: (target) => ipcRenderer.invoke('server-process:open-path', target),
    onHealth: (fn) => subscribe(healthListeners, fn),
  }),
  // 全局快捷键：设置页读/改键位（含占用失败与重复绑定），全站接 onAction 执行动作。
  shortcuts: Object.freeze({
    state: () => ipcRenderer.invoke('shortcut:state'),
    // accelerator 传字符串=改键，''=关掉这一条，null=恢复默认。
    set: (id, accelerator) => ipcRenderer.invoke('shortcut:set', { id, accelerator }),
    reset: () => ipcRenderer.invoke('shortcut:reset'),
    onState: (fn) => subscribe(shortcutStateListeners, fn),
    onAction: (fn) => subscribe(shortcutActionListeners, fn),
  }),
  // Quick Ask 浮窗自己用：Esc 收起、按内容高度调窗口、把这一轮交给主窗接着聊。
  quick: Object.freeze({
    close: () => ipcRenderer.invoke('quick:close'),
    resize: (height) => ipcRenderer.invoke('quick:resize', { height }),
    escalate: (sessionId, func = '') => ipcRenderer.invoke('quick:escalate', { sessionId, func }),
    onShow: (fn) => subscribe(quickShowListeners, fn),
    onHide: (fn) => subscribe(quickHideListeners, fn),
  }),
  app: Object.freeze({
    version: () => ipcRenderer.invoke('app:version'),
    showInFolder: (path) => ipcRenderer.invoke('app:show-in-folder', path),
    openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
    // 工作区协同截屏：rect=CSS 像素区域（可省=整窗），返回 PNG dataURL 或 null。
    capture: (rect) => ipcRenderer.invoke('app:capture', rect || null),
    // 原生「另存为」：{ url, name, path }。path=产物本机绝对路径（能直拷不绕 HTTP），
    // url=下载链接兜底（主进程 downloadURL + will-download 弹系统保存对话框）。
    saveAs: (payload) => ipcRenderer.invoke('app:save-as', payload),
    // 下载由壳核对、续传并清理残件（downloads.cjs）。网页据此把下载整个交给系统，不再自己在页面里收取核对。
    verifiedDownloads: true,
    // 原生右键菜单：renderer 收集 { editable, selection, link, image, x, y } 后调用。
    contextMenu: (info) => ipcRenderer.invoke('app:context-menu', info),
    // 原生消息框：替代 window.alert/confirm（{ type, message, detail, buttons, defaultId, cancelId }）。
    messageBox: (opts) => ipcRenderer.invoke('app:message-box', opts),
    // 原生「选择文件夹」——新建项目用。回的是【这台电脑】上的绝对路径：只有服务端就在这台电脑上
    // （connection.isLocal()）时服务端才认得；远端服务端的项目目录要在它自己的文件夹里选。返回 { path } 或 { canceled:true }。
    pickDirectory: (defaultPath) => ipcRenderer.invoke('app:pick-directory', { defaultPath }),
  }),
  // 窗口管理：单对话浮窗（openChat）、独立分页窗口（openPage/listPages/focusPage/closePage/focusMain/routeToPage）与窗口焦点。
  window: Object.freeze({
    pageKey: PAGE_KEY,
    pageId: PAGE_ID,
    openChat: (payload) => ipcRenderer.invoke('window:open-chat', payload || {}),
    openPage: (payload) => ipcRenderer.invoke('window:open-page', payload || {}),
    listPages: () => ipcRenderer.invoke('window:list-pages'),
    focusPage: (key) => ipcRenderer.invoke('window:focus-page', { key: String(key || '') }),
    closePage: (key) => ipcRenderer.invoke('window:close-page', { key: String(key || '') }),
    focusMain: () => ipcRenderer.invoke('window:focus-main'),
    onPagesChanged: (fn) => subscribe(pagesChangedListeners, fn),
    routeToPage: (payload) => ipcRenderer.invoke('window:route-to-page', payload || {}),
    onRouteAction: (fn) => subscribeRouteAction(fn),
    // 当前窗口 { focused, visible }；onAttention 在焦点 / 可见性变化时回调同样的对象
    attention: () => ipcRenderer.invoke('window:attention'),
    onAttention: (fn) => subscribe(attentionListeners, fn),
  }),
  // 窗口 chrome：overlay=本窗口是 frameless+WCO（需自绘标题栏）；setOverlay 同步窗控按钮配色。
  chrome: Object.freeze({
    overlay: IS_WCO,
    setOverlay: (opts) => ipcRenderer.invoke('chrome:overlay', opts),
  }),
  workspace: Object.freeze({
    // opts.fresh：用户主动刷新时跳过主进程的列表缓存
    list: (rel = '', locationId = 'primary', opts = {}) => ipcRenderer.invoke('workspace:list', { rel, locationId, fresh: Boolean(opts?.fresh) }),
    // 离开某个位置（换位置 / 关掉文件面板）时调：主进程给它挂的目录监听（整盘、侧栏位置用的是逐目录监听）排到最先淘汰
    release: (locationId = '') => ipcRenderer.invoke('workspace:release', locationId),
    locations: () => ipcRenderer.invoke('workspace:locations'),
    addLocation: () => ipcRenderer.invoke('workspace:add-location'),
    removeLocation: (locationId) => ipcRenderer.invoke('workspace:remove-location', locationId),
    mkdir: (rel, name, locationId = 'primary') => ipcRenderer.invoke('workspace:mkdir', { rel, name, locationId }),
    createFile: (rel, name, content = '', locationId = 'primary') => ipcRenderer.invoke('workspace:create-file', { rel, name, content, locationId }),
    // Windows 自带「创建存档」向导：{ rels, locationId } 或 { root, rels }；向导关闭后回 { ok, archive }
    compressWizard: (payload) => ipcRenderer.invoke('workspace:compress-wizard', payload),
    rename: (rel, name, locationId = 'primary') => ipcRenderer.invoke('workspace:rename', { rel, name, locationId }),
    trash: (rel, locationId = 'primary') => ipcRenderer.invoke('workspace:trash', { rel, locationId }),
    move: (rel, dest, locationId = 'primary') => ipcRenderer.invoke('workspace:move', { rel, dest, locationId }),
    copy: (rel, dest, locationId = 'primary') => ipcRenderer.invoke('workspace:copy', { rel, dest, locationId }),
    open: (rel, locationId = 'primary') => ipcRenderer.invoke('workspace:open', { rel, locationId }),
    openWith: (rel, locationId = 'primary') => ipcRenderer.invoke('workspace:open-with', { rel, locationId }),
    reveal: (rel, locationId = 'primary') => ipcRenderer.invoke('workspace:reveal', { rel, locationId }),
    inspect: (rel, locationId = 'primary') => ipcRenderer.invoke('workspace:inspect', { rel, locationId }),
    thumbnail: (rel, size = 64, locationId = 'primary') => ipcRenderer.invoke('workspace:thumbnail', { rel, size, locationId }),
    writeText: (rel, content, locationId = 'primary') => ipcRenderer.invoke('workspace:write-text', { rel, content, locationId }),
    // 二进制（base64）写到 rel：上级文件夹不在就建；同名已存在且没给 opts.overwrite 时自动改名。回 { ok, rel, name }（实际落点）
    writeB64: (rel, b64, locationId = 'primary', opts = {}) => ipcRenderer.invoke('workspace:write-b64', { rel, b64, locationId, overwrite: Boolean(opts?.overwrite) }),
    search: (query, locationId = 'primary') => ipcRenderer.invoke('workspace:search', { query, locationId }),
    importFiles: (rel = '', locationId = 'primary') => ipcRenderer.invoke('workspace:import-files', { rel, locationId }),
    importDirectory: (rel = '', locationId = 'primary') => ipcRenderer.invoke('workspace:import-directory', { rel, locationId }),
    importPaths: (rel, paths, locationId = 'primary') => ipcRenderer.invoke('workspace:import-paths', { rel, paths, locationId }),
    recent: (locationId = 'primary', limit = 50) => ipcRenderer.invoke('workspace:recent', { locationId, limit }),
    // OS 拖入的 File → 绝对路径（webUtils 只能在 preload 里调）。拿不到就回空串，调用方过滤。
    pathForFile: (file) => { try { return webUtils.getPathForFile(file) || ''; } catch { return ''; } },
    saveAs: (rel, locationId = 'primary') => ipcRenderer.invoke('workspace:save-as', { rel, locationId }),
    fileUrl: (rel = '', locationId = 'primary') => `bridge-workspace://local/${encodeURIComponent(locationId)}/${String(rel).split('/').map(encodeURIComponent).join('/')}`,
    onChanged: (fn) => subscribe(workspaceListeners, fn),
    // 文件夹递归大小：{ client, scope, rels, locationId } 或 { client, scope, root, rels }（云端作用域绝对根），
    // fresh=true 丢掉这些目录的缓存重算。回 { results }（缓存命中），其余经 onDirSize 逐个推：
    // { client, scope, key, size, files, partial, done }。rels 为空＝取消该 client 的作业。
    dirSizes: (payload) => ipcRenderer.invoke('workspace:dir-sizes', payload),
    onDirSize: (fn) => subscribe(dirSizeListeners, fn),
  }),
  // 系统剪贴板里的文件（CF_HDROP）：工作空间 Ctrl+C/X 写进去，Explorer/微信都能粘；Ctrl+V 能粘资源管理器复制的文件。
  clipboard: Object.freeze({
    // { rels, locationId, cut } 或 { root, rels, cut }
    writeFiles: (payload) => ipcRenderer.invoke('clipboard:write-files', payload),
    // { rel, locationId, skipOurs } → { handled, reason?, cut, items, errors }
    pasteWorkspace: (payload) => ipcRenderer.invoke('clipboard:paste-workspace', payload),
    clearOwn: () => ipcRenderer.invoke('clipboard:clear-own'),
  }),
  // 连哪台服务端：连接页与设置页「服务器」用。isLocal/origin 是同步的（网页据此决定本机路径能不能直接交给服务端）。
  connection: Object.freeze({
    state: () => ipcRenderer.invoke('connection:state'),
    probe: (origin) => ipcRenderer.invoke('connection:probe', origin),
    // { kind:'remote', origin } | { kind:'managed' }（本包自带的服务端组件）
    set: (payload) => ipcRenderer.invoke('connection:set', payload || {}),
    // 连接页「返回」：服务器没换、服务在跑就直接回主页（不重启本机服务端）
    back: () => ipcRenderer.invoke('connection:back'),
    // S1-1 地址自愈（只认当前所连服务器的页面）：{ id, pub, candidates } 记下这台服务器的身份与候选地址；
    // { origin, id } 服务器换了地址时跟过去（壳先用记下的公钥验签，设备凭据与登录态一并搬过去）
    remember: (payload) => ipcRenderer.invoke('connection:remember', payload || {}),
    follow: (payload) => ipcRenderer.invoke('connection:follow', payload || {}),
    isLocal: () => Boolean(serverInfo().local),
    origin: () => String(serverInfo().origin || ''),
  }),
  // 这台电脑当设备：服务端上的 agent 经设备通道来操作它（权限档在 localPc.setMode）。
  // id() 同步回本机在当前服务端上的设备 id（没登记是 ''）——网页发消息时带上，新会话默认连这台电脑。
  device: Object.freeze({
    id: () => String(serverInfo().deviceId || ''),
    state: () => ipcRenderer.invoke('device:state'),
    // 刚登录 / 切换账号后：{ token } = 网页此刻用的登录令牌（没有就 ''），设备跟着这个账号登记；不带参数 = 按 cookie 认（老网页）
    refresh: (opts) => ipcRenderer.invoke('device:refresh', devicePageAuth(opts)),
    // 页面启动拿到身份后报一次当前账号：归属对不上就改登记（不解除被吊销后的暂停）
    sync: (opts) => ipcRenderer.invoke('device:sync', devicePageAuth(opts) || { token: '' }),
    onState: (fn) => subscribe(localPcListeners, (st) => fn(st && st.device ? st.device : null)),
  }),
  // 本机服务端（安装时勾了「同时在本机装服务端」）的设置向导与「访问信息」（desktop/server-setup.html）。
  // 除 open 外，主进程只认本包自带的页面、且这台电脑的服务端就是本机服务端时才应答（S9）——远端网页调了只会被拒。
  serverSetup: Object.freeze({
    state: () => ipcRenderer.invoke('server:state'),
    // { port, allowLan } → { status: 'free'|'self'|'bridge'|'other', suggest? }
    probePort: (payload) => ipcRenderer.invoke('server:probe-port', payload || {}),
    // { kind: 'token'|'apiKey', value } → { verdict: 'valid'|'invalid'|'unknown'|'unchecked', error }（订阅令牌不联网验证 → unchecked）
    checkClaude: (payload) => ipcRenderer.invoke('server:check-claude', payload || {}),
    init: (payload) => ipcRenderer.invoke('server:init', payload),
    // 访问令牌、本机 / 局域网地址（完成页与「访问信息」）
    access: () => ipcRenderer.invoke('server:access'),
    // { op: 'get'|'set'|'restart', body } → 服务端 /api/admin/public-access 的回包
    publicAccess: (payload) => ipcRenderer.invoke('server:public-access', payload || {}),
    // 「手机扫码连接」（S1-2）：{ op: 'new'|'wait'|'cancel'|'revoke', id?, status? } → 服务端 /api/pair/connect* 的回包（new 带二维码 SVG 与 8 位配对码）
    pair: (payload) => ipcRenderer.invoke('server:pair', payload || {}),
    // 向导「分页」：装扩展、登各家账号。{ op, body } → 本机服务端白名单接口的回包（名单见 server-api.cjs；令牌留在主进程）
    api: (payload) => ipcRenderer.invoke('server:api', payload || {}),
    // 完成页「进入 bridge」/ 编辑形态「取消」
    enter: () => ipcRenderer.invoke('server:enter'),
    // 打开「访问信息」小窗（'access'）或在主窗口里重新配置（'edit'）
    open: (mode) => ipcRenderer.invoke('server:open', mode),
  }),
  browser: Object.freeze({
    // viewport = 期望的逻辑视口（CSS 像素）：主进程按 contain 把视图缩放居中摆进
    // bounds，页面照完整视口排版后整体缩小，而不是被面板裁掉。缺省＝老行为（视图铺满）。
    // 同层壳（layered=true）：mount / unmount 只为老前端保留，画面同样进 DOM（见上面 layered）
    mount: (targetId, bounds, viewport) => (layered ? layered.mount(targetId, bounds, viewport) : ipcRenderer.invoke('browser:mount', { targetId, bounds, viewport })),
    // targetId 缺省 = 全部隐藏；带 targetId = 只有当前挂载的正是它时才隐藏（后台面板让位）。
    unmount: (targetId = '') => (layered ? layered.unmount(targetId) : ipcRenderer.invoke('browser:unmount', { targetId })),
    // 同层浏览器：给面板元素打 data-bridge-browser="<targetId>" 后调 attach（可带逻辑视口），撤掉属性后调 detach。
    // 网页画进那个元素里的画布，层级 / 裁切 / 休眠全归 CSS，前端不用再管让位、跟踪位置、浮层计数。
    layered: Boolean(layered),
    attach: (targetId, viewport) => (layered ? layered.attach(targetId, viewport) : Promise.resolve({ ok: false })),
    detach: (targetId = '') => (layered ? layered.detach(targetId) : Promise.resolve({ ok: false })),
    // 抓视图当前画面 → { ok, url: data:image/jpeg }。面板被 DOM 层（设置页、菜单、弹窗）压住时，
    // 前端拿它定格在面板里再收走视图，网页看起来和卡片在同一个图层。
    capture: (targetId) => ipcRenderer.invoke('browser:capture', { targetId }),
  }),
  // 拖出到任意应用（native startDrag）：start=绝对路径（聊天产物卡），
  // workspace=locationId+rel（工作空间行，主进程解析校验），
  // url=只有下载链接的东西（Vertex 媒体等）——主进程先下到临时目录再拖。Windows 上 startDrag
  // 是模态拖拽——promise resolve＝这场拖拽结束，是内部拖拽态的清理时点。
  drag: Object.freeze({
    start: (paths) => ipcRenderer.invoke('drag:start', { paths }),
    workspace: (rels, locationId = 'primary') => ipcRenderer.invoke('drag:workspace', { rels, locationId }),
    url: (url, name = '', headers = {}) => ipcRenderer.invoke('drag:url', { url, name, headers }),
  }),
  ...(IS_ATTACH ? {} : {
    // macOS 不暴露 updates：网页的更新入口只认「下载 / 就绪 / 失败」，认不得壳的 manual（请手动替换）状态，会显示成「下载失败」。
    // 没有这个桥，网页就当这个壳没有自更新能力、不显示自动更新开关；新版由壳自己查并发一次系统通知（见 platform/mac-app.cjs）
    ...(process.platform === 'darwin' ? {} : { updates: Object.freeze({
      check: () => ipcRenderer.invoke('update:check'),
      download: () => ipcRenderer.invoke('update:download'),
      // opts.mode：不给 = 要问就问（托管着本机服务端、有轮在跑时问「空闲后自动更新 / 立即更新」）；'now' = 不等了，立即装
      install: (opts) => ipcRenderer.invoke('update:install', opts && typeof opts === 'object' ? { mode: opts.mode === 'now' ? 'now' : '' } : {}),
      // 正等服务端空闲去装（state 'waiting-idle'）时撤掉这次等待（服务端那边的空闲重启一并撤）
      cancelWait: () => ipcRenderer.invoke('update:cancel-wait'),
      state: () => updateSnapshot,
      refreshState: async () => {
        updateSnapshot = await ipcRenderer.invoke('update:state');
        return updateSnapshot;
      },
      onState: (fn) => subscribe(updateListeners, fn),
    }) }),
    // macOS：没有自动更新，「检查更新」由壳如实回答有没有新版、怎么手动替换（platform/mac-update.cjs）
    ...(process.platform === 'darwin' ? { macUpdate: Object.freeze({ check: () => ipcRenderer.invoke('mac-update:check') }) } : {}),
    // 开机自启（静默到托盘）。附着形态不暴露：主机台的自启由它自己的 vbs 管。
    autostart: Object.freeze({
      state: () => ipcRenderer.invoke('autostart:state'),
      set: (enabled) => ipcRenderer.invoke('autostart:set', enabled),
    }),
  }),
  runtime: Object.freeze({
    state: () => ipcRenderer.invoke('runtime:state'),
    restart: () => ipcRenderer.invoke('runtime:restart'),
    onState: (fn) => subscribe(runtimeListeners, fn),
  }),
  // 这台电脑给 agent 的权限档：off（不接入）/ observe（能看，动手前弹窗问）/ control（直接操作）。
  // 由 Electron main 持久化并在设备服务里硬拦；state() 里的 device 字段是设备通道的连接状态。
  localPc: Object.freeze({
    state: () => ipcRenderer.invoke('local-pc:state'),
    setMode: (mode) => ipcRenderer.invoke('local-pc:set-mode', mode),
    stop: () => ipcRenderer.invoke('local-pc:stop'),
    // 「控制」档下的可选项：{ scope: 'all'|'apps', pointer: 'foreground'|'background', escStop: boolean }，只传要改的那几项。
    // 把 scope 从 apps 放开成 all 会在这台电脑上弹确认框。返回新的 state()
    setOptions: (patch) => ipcRenderer.invoke('local-pc:set-options', patch),
    // 从「始终允许」的程序名单里移除一个（key 来自 state().apps）
    forgetApp: (key) => ipcRenderer.invoke('local-pc:forget-app', key),
    // 把 Web Bridge 扩展装进用户自己的 Edge / Chrome：弹窗引导（选中扩展文件夹、复制扩展页地址、拉起浏览器）
    installBrowserExtension: () => ipcRenderer.invoke('web-bridge:guide'),
    onState: (fn) => subscribe(localPcListeners, fn),
    onIndicator: (fn) => subscribe(indicatorListeners, fn),
    // 状态条：鼠标进出胶囊时切换窗口的鼠标穿透（只有胶囊本身接鼠标）
    indicatorHover: (on) => ipcRenderer.send('local-pc:indicator-hover', Boolean(on)),
  }),
  // 长任务：在跑几轮 / 几个提问等回答（主进程轮询驱动，窗口藏起来也照常），
  // 以及「任务完成 / 等你回答」的系统通知总开关与点击回跳。
  agent: Object.freeze({
    state: () => ipcRenderer.invoke('agent:state'),
    setNotify: (enabled) => ipcRenderer.invoke('agent:set-notify', enabled),
    onState: (fn) => subscribe(agentListeners, fn),
    onOpenSession: (fn) => subscribe(agentOpenListeners, fn),
  }),
}));

if (!IS_ATTACH && !IS_QUICK && !IS_CONSOLE && /^https?:$/i.test(location.protocol)) {
  ipcRenderer.invoke('update:state').then((state) => { updateSnapshot = state || { state: 'none' }; }).catch(() => {});
}
