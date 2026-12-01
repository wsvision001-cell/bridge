'use strict';

// macOS 自绘窗控的渲染端。会话级预载（mac-window-chrome.cjs 只在 macOS 上注册），与 preload.cjs 同在沙箱里的隔离世界跑，
// 每次换文档都会重跑。只做三件事：
//   1. 给页面主世界装假的 navigator.windowControlsOverlay（脚本由主进程给，见 window-chrome.cjs 的 installFakeWco），
//      页面按 Windows 的同一套代码让出右上 138×40；
//   2. 在页面右上画三键（封闭 Shadow DOM，挂在 <html> 最后），点击经 IPC 交给主进程执行；
//   3. 全屏中收集 Esc 分发后的事实交给主进程判断要不要退全屏（规则见 window-chrome.cjs 的 escExitsFullscreen）。
// 不往页面暴露任何东西：页面拿不到这个部件，也没有新的 IPC 入口；主进程只回应自绘窗主框架里受信任页面的请求。

// 三键的宿主必须是 <html> 的最后一个元素：拖拽区按文档顺序叠加、同 z-index 时后来者盖在上面，
// 后挂到 <html> 末尾的节点（比如主窗口切服务端页面时的入场覆盖层，同样是最大 z-index）会把三键整个盖住。
// 但页面里若还有一个也想当「最后一个」的节点，两边互相往后挪就是死循环：同一时间窗里挪的次数有上限，用完就让一让，
// 过了时间窗再争一次——最坏也只是低频地来回，不会卡住页面。
const MOUNT_MAX_MOVES = 6;
const MOUNT_WINDOW_MS = 1000;

/**
 * 判定按键焦点是否落在代码/富文本编辑器或终端内：
 *   · .cm-editor（CodeMirror Markdown / 代码视图，含内部单元格与胶囊）、.CodeMirror、.monaco-editor、.ProseMirror、.ql-editor、.xterm 一律视为编辑器，放行 ⌘D / ⇧⌘D；
 *   · 其余 contenteditable 富文本编辑区也放行（排除 Bridge 聊天输入框 [data-sel-composer] / .cp-field，免得在 Claude / Studio 聊天框里按 ⌘D 没反应）。
 * 纯函数（兼容沙箱预载与 node --test 假 DOM 节点）。
 */
const EDITOR_CLASSES = ['cm-editor', 'CodeMirror', 'monaco-editor', 'ProseMirror', 'ql-editor', 'xterm'];
function nodeHasClass(el, cls) {
  if (!el) return false;
  if (el.classList && typeof el.classList.contains === 'function') return el.classList.contains(cls);
  const raw = typeof el.className === 'string' ? el.className : '';
  return raw ? raw.split(/\s+/).includes(cls) : false;
}
function isChatComposerNode(el) {
  if (!el) return false;
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('data-sel-composer')) return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('data-sel-composer') != null) return true;
  if (nodeHasClass(el, 'cp-field')) return true;
  return false;
}
function isContentEditableNode(el) {
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === 'function') {
    const v = el.getAttribute('contenteditable');
    if (v === '' || v === 'true' || v === 'plaintext-only') return true;
  }
  return false;
}
function walkEditorCheck(start) {
  let cur = start;
  let editableHit = false;
  let composerHit = false;
  for (let i = 0; cur && i < 64; i += 1) {
    if (EDITOR_CLASSES.some((c) => nodeHasClass(cur, c))) return true;
    if (isChatComposerNode(cur)) composerHit = true;
    if (isContentEditableNode(cur)) editableHit = true;
    const next = cur.parentElement || cur.parentNode || null;
    if (next && next !== cur) {
      cur = next.host ? next.host : next;
    } else if (typeof cur.getRootNode === 'function') {
      const root = cur.getRootNode();
      cur = root && root.host && root.host !== cur ? root.host : null;
    } else {
      cur = null;
    }
  }
  return editableHit && !composerHit;
}
function isEditorTarget(target, activeElement = null) {
  return walkEditorCheck(target) || (activeElement && activeElement !== target ? walkEditorCheck(activeElement) : false);
}

/**
 * 判定 ⌘D（复制当前窗口）/ ⇧⌘D（新建窗口）/ ⇧⌘A（框选截图）/ ⇧⌘S（滚动截图）：
 * 焦点在编辑器内、组合键不对、重复连发、组字中或已被页面拦截时一律回 null（放行）。
 */
function classifyWindowShortcut(e, activeElement = null) {
  if (!e || typeof e !== 'object') return null;
  if (e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229) return null;
  if (!e.metaKey || e.ctrlKey || e.altKey) return null;
  const k = typeof e.key === 'string' ? e.key.toLowerCase() : '';
  const isD = k === 'd' || e.code === 'KeyD';
  const isShiftA = Boolean(e.shiftKey) && (k === 'a' || e.code === 'KeyA');
  const isShiftS = Boolean(e.shiftKey) && (k === 's' || e.code === 'KeyS');
  if (!isD && !isShiftA && !isShiftS) return null;
  if (isEditorTarget(e.target, activeElement)) return null;
  if (isShiftA) return 'screenshot-region';
  if (isShiftS) return 'screenshot-scroll';
  return e.shiftKey ? 'new-window' : 'duplicate-window';
}

/**
 * 让 host 当 html 的最后一个元素。纯逻辑（DOM 节点与时钟由调用方给，单测用假节点）。
 * moves：最近挪过的时刻（调用方持有，跨调用累计）。回 'ok' 已经是最后一个 | 'moved' 刚挪过去 | 'yield' 这一阵挪得太多，先让着。
 */
function keepLast({ html, host, moves, now, maxMoves = MOUNT_MAX_MOVES, windowMs = MOUNT_WINDOW_MS }) {
  if (!html || !host) return 'ok';
  if (host.parentNode === html && html.lastElementChild === host) return 'ok';
  while (moves.length && now - moves[0] >= windowMs) moves.shift();
  if (moves.length >= maxMoves) return 'yield';
  moves.push(now);
  html.appendChild(host);
  return 'moved';
}

(function macWindowChrome() {
  if (process.platform !== 'darwin') return;
  try { if (window.top !== window) return; } catch { return; }

  const { ipcRenderer, webFrame } = require('electron');

  // ⌘D（复制当前窗口）与 ⇧⌘D（新建窗口）：macOS 上菜单 registerAccelerator:false 无效，菜单项不绑 accelerator，
  // 统一在会话级预载捕获阶段监听：编辑器内放行给页面（如 CodeMirror Mod-d 删行），其余地方拦下通知主进程。
  // 即使服务端未开启 WCO（走系统原生标题栏），这里同样生效；本地 file:// 页由协议与主进程双道守卫放过。
  window.addEventListener('keydown', (e) => {
    try { if (!/^https?:$/i.test(String(window.location?.protocol || ''))) return; } catch { return; }
    const action = classifyWindowShortcut(e, document.activeElement);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.send('mac-chrome:action', action);
  }, true);

  if (!process.argv.includes('--bridge-wco')) return;

  let init = null;
  try { init = ipcRenderer.sendSync('mac-chrome:init'); } catch { init = null; }
  if (!init || typeof init !== 'object' || !init.state) return;

  // 预载阶段主世界还没跑任何页面脚本，这里注入能保证页面第一次读 navigator.windowControlsOverlay 时它已在
  try { webFrame.executeJavaScript(String(init.fakeWco || '')).catch(() => {}); } catch { /* 页面已在卸载 */ }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const hasScreenshot = Boolean(init.screenshot);
  const hasMultiWindow = Boolean(init.multiWindow);
  const TOOLS = [...(hasScreenshot ? ['screenshot'] : []), ...(hasMultiWindow ? ['duplicate'] : [])];
  const NAMES = [...TOOLS, 'minimize', 'fullscreen', 'close'];
  const lastTool = TOOLS.length ? TOOLS[TOOLS.length - 1] : '';
  let state = init.state;

  // 宿主元素在页面的轻 DOM 里：用自定义标签名，页面的元素选择器碰不到；关键样式全部 !important。
  // 它自己也是 no-drag：哪怕 Shadow 里的样式没被算进拖拽区，整块窗控区仍从页面的拖拽条里挖掉。
  const host = document.createElement('bridge-window-controls');
  host.style.cssText = [
    'all:initial', 'position:fixed', 'top:0', 'right:0', 'z-index:2147483647', 'display:block',
    `width:${Number(init.inset) || 138}px`, `height:${Number(init.height) || 40}px`, '-webkit-app-region:no-drag', 'contain:layout paint',
  ].map((d) => d + ' !important').join(';');
  const shadow = host.attachShadow({ mode: 'closed' });
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(String(init.css || ''));
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    const style = document.createElement('style');
    style.textContent = String(init.css || '');
    shadow.appendChild(style);
  }

  const bar = document.createElement('div');
  bar.className = 'bar';
  // 系统窗控的点击不会变成页面事件：这里也全部截住，页面的「点外面关弹层」等逻辑不会被窗控触发
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'pointermove', 'mousemove', 'wheel']) {
    bar.addEventListener(type, (e) => {
      e.stopPropagation();
      // 按下不抢页面焦点（输入框里的光标、选区都留着）
      if (type === 'mousedown' || type === 'pointerdown' || type === 'contextmenu') e.preventDefault();
    });
  }
  const buttons = {};
  for (const name of NAMES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = name;
    b.tabIndex = -1;
    if (name === 'screenshot') {
      b.addEventListener('click', () => ipcRenderer.send('mac-chrome:action', 'screenshot-region'));
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ipcRenderer.send('mac-chrome:action', 'screenshot-menu', { x: Math.round(e.clientX), y: Math.round(e.clientY) });
      });
    } else if (name === 'duplicate') {
      b.addEventListener('click', () => ipcRenderer.send('mac-chrome:action', 'duplicate-window'));
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ipcRenderer.send('mac-chrome:action', 'window-menu', { x: Math.round(e.clientX), y: Math.round(e.clientY) });
      });
    } else {
      b.addEventListener('click', () => ipcRenderer.send('mac-chrome:action', name));
    }
    bar.appendChild(b);
    buttons[name] = b;
    if (lastTool && name === lastTool) {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.setAttribute('aria-hidden', 'true');
      bar.appendChild(sep);
    }
  }
  shadow.appendChild(bar);

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 10 10');
    svg.setAttribute('aria-hidden', 'true');
    for (const part of (init.icons && init.icons[name]) || []) {
      const el = document.createElementNS(SVG_NS, String(part.tag));
      for (const [k, v] of Object.entries(part.attrs || {})) el.setAttribute(k, String(v));
      svg.appendChild(el);
    }
    return svg;
  }

  let drawnIcons = '';
  function apply(next) {
    if (!next || typeof next !== 'object') return;
    state = next;
    const p = state.palette || {};
    const vars = { '--bg': p.bg, '--fg': p.fg, '--hover': p.hover, '--press': p.press, '--close-hover': p.closeHover, '--close-press': p.closePress, '--close-fg': p.closeFg };
    for (const [k, v] of Object.entries(vars)) if (v) bar.style.setProperty(k, String(v));
    bar.classList.toggle('blur', !state.focused);
    const full = Boolean(state.fullscreen);
    const key = full ? 'exit' : 'enter';
    if (drawnIcons !== key) {
      drawnIcons = key;
      if (buttons.screenshot) buttons.screenshot.replaceChildren(icon('screenshot'));
      if (buttons.duplicate) buttons.duplicate.replaceChildren(icon('duplicate'));
      buttons.minimize.replaceChildren(icon('minimize'));
      buttons.fullscreen.replaceChildren(icon(full ? 'exitFullscreen' : 'fullscreen'));
      buttons.close.replaceChildren(icon('close'));
    }
    const l = state.labels || {};
    const text = { screenshot: l.screenshot, duplicate: l.duplicate, minimize: l.minimize, fullscreen: full ? l.exitFullscreen : l.fullscreen, close: l.close };
    for (const name of NAMES) {
      buttons[name].title = String(text[name] || '');
      buttons[name].setAttribute('aria-label', String(text[name] || ''));
    }
  }
  apply(state);

  // 挂到 <html> 的最后一个元素：拖拽区按文档顺序叠加，排在页面拖拽条之后的 no-drag 才挖得掉它（规则见 keepLast）。
  // 等解析完再挂，否则解析器会把 <body> 接在它后面。页面若整个换掉 <html>、把它摘掉、或在它后面又挂了节点，再挪回最后。
  const keeper = new MutationObserver(() => mount());
  const moves = [];
  let retry = null;
  function mount() {
    const html = document.documentElement;
    if (!html) return;
    // 让着的那一阵过去后再争一次（有别的节点在跟它抢时，频率也被时间窗压住）
    if (keepLast({ html, host, moves, now: Date.now() }) === 'yield' && !retry) {
      retry = setTimeout(() => { retry = null; mount(); }, MOUNT_WINDOW_MS);
    }
    keeper.observe(html, { childList: true });
  }
  const start = () => {
    mount();
    keeper.observe(document, { childList: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  ipcRenderer.on('mac-chrome:state', (_e, next) => apply(next));
  ipcRenderer.on('i18n:lang', () => {
    ipcRenderer.invoke('mac-chrome:sync').then(apply).catch(() => {});
  });

  // ── Esc：只收集事实，判断在主进程 ──
  // 捕获阶段的监听在页面任何监听之前注册，于是最先看到这次按键；冒泡阶段同理最先在 window 上看到——能到这里说明没被 stopPropagation。
  // 页面在后面的监听里 preventDefault、或在随后的微任务里改了 DOM，都要等到下一个宏任务才看得全，所以 setTimeout(0) 再报。
  let pending = null;
  const fieldValue = (el) => {
    try { return el && 'value' in el ? String(el.value) : null; } catch { return null; }
  };
  window.addEventListener('keydown', (e) => {
    if (!state.fullscreen || e.key !== 'Escape') return;
    const focus = document.activeElement;
    const value = fieldValue(focus);
    const p = { event: e, reached: false, domChanged: false, elementFullscreen: Boolean(document.fullscreenElement) };
    const watch = new MutationObserver((records) => { if (records.length) p.domChanged = true; });
    try { watch.observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); } catch { p.domChanged = true; }
    pending = p;
    setTimeout(() => {
      try { if (watch.takeRecords().length) p.domChanged = true; } catch { /* 已断开 */ }
      watch.disconnect();
      if (pending === p) pending = null;
      ipcRenderer.send('mac-chrome:esc', {
        trusted: e.isTrusted,
        key: e.key,
        keyCode: e.keyCode,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        repeat: e.repeat,
        composing: e.isComposing,
        elementFullscreen: p.elementFullscreen,
        reachedWindow: p.reached,
        defaultPrevented: e.defaultPrevented,
        domChanged: p.domChanged,
        focusMoved: document.activeElement !== focus,
        valueChanged: fieldValue(focus) !== value,
      });
    }, 0);
  }, true);
  window.addEventListener('keydown', (e) => {
    if (pending && pending.event === e) pending.reached = true;
  });
})();

// 单测用（沙箱预载里没有 module 时什么都不做）
if (typeof module === 'object' && module && module.exports) {
  module.exports = { keepLast, MOUNT_MAX_MOVES, MOUNT_WINDOW_MS, isEditorTarget, classifyWindowShortcut };
}
