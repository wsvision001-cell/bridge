'use strict';

// 无标题栏窗口的窗控约定（纯逻辑，不 require electron，平台一律当参数传）。
//
// Windows：系统标题栏换成 Windows Controls Overlay（titleBarOverlay），右上三键由系统画，页面经 navigator.windowControlsOverlay
// 知道要让出多宽。这一路在本文件里只有 frameOptions() 一个入口，且对非 macOS 原样返回调用方给的选项——Windows 一处不变。
//
// macOS：Electron 的 WCO 在 macOS 上只会让出左侧红绿灯那一块（隐藏红绿灯后干脆不报几何），没法表达「右上留一条按钮」。
// 所以 macOS 上不设 titleBarOverlay，只隐藏标题栏与红绿灯，由壳在页面右上自绘三键（Windows 11 的样子），
// 再给页面主世界装一个假的 navigator.windowControlsOverlay，几何与 Windows 一致：右侧让出 INSET 宽、高 height。
// 页面因此按与 Windows 完全相同的代码路径排版（--wco-right、拖拽条、右上避让），网页端一行不用改。

const isMac = (platform) => platform === 'darwin';

// 与 Windows 11 系统窗控同尺寸：每键 46 宽，三键共 138；高度跟着 WCO 条高（main 的 WCO_HEIGHT）。
// 服务端页面额外在最小化钮左侧摆功能钮（各 36 宽 + 1 条 6 宽分隔线）：
//   · 仅多窗口钮：138 + 36 + 6 = 180；
//   · 截图钮 + 多窗口钮：138 + 36 + 36 + 6 = 216（≤ Workbench 的 240 上限）。
const BUTTON_WIDTH = 46;
const BUTTONS = Object.freeze(['minimize', 'fullscreen', 'close']);
const INSET = BUTTON_WIDTH * BUTTONS.length;
const MULTI_WINDOW_BUTTON_WIDTH = 36;
const SCREENSHOT_BUTTON_WIDTH = 36;
const MULTI_WINDOW_SEP_WIDTH = 6;
const MULTI_WINDOW_EXTRA = MULTI_WINDOW_BUTTON_WIDTH + MULTI_WINDOW_SEP_WIDTH;
const MULTI_WINDOW_INSET = INSET + MULTI_WINDOW_EXTRA;
const SERVER_TOOLS_INSET = INSET + SCREENSHOT_BUTTON_WIDTH + MULTI_WINDOW_BUTTON_WIDTH + MULTI_WINDOW_SEP_WIDTH;

function controlsInset({ multiWindow = false, screenshot = false } = {}) {
  const extra = (multiWindow ? MULTI_WINDOW_BUTTON_WIDTH : 0) + (screenshot ? SCREENSHOT_BUTTON_WIDTH : 0);
  return extra ? INSET + extra + MULTI_WINDOW_SEP_WIDTH : INSET;
}

/** 这扇窗要不要由壳自绘窗控：只有 macOS，且这扇窗走了无标题栏（WCO 开、服务端声明 caps.wco）。 */
const customControls = (platform, wco) => isMac(platform) && Boolean(wco);

/**
 * 建窗选项。调用方照旧写 Windows 那份（titleBarStyle:'hidden' + titleBarOverlay），这里按平台裁：
 * 非 macOS 原样返回同一个对象；macOS 去掉 titleBarOverlay（会把红绿灯区域报成 WCO，且 setTitleBarOverlay 在 macOS 上不可用），
 * 只留隐藏标题栏——内容铺满整窗，圆角、阴影、边缘缩放仍是系统标准窗口的。
 */
function frameOptions(opts, platform) {
  if (!isMac(platform) || !opts || typeof opts !== 'object') return opts;
  const { titleBarOverlay, ...rest } = opts;
  return rest;
}

// ── 配色：沿用页面经 chrome.setOverlay 给 Windows 的那组数据 ───────────────────────────
// color = 按钮条底色（通常全透明，浮在页面之上），symbolColor = 图标色。
// 悬停 / 按下的底色照 Chromium 在 Windows 上画 WCO 的口径：图标色叠 0x1A / 0x33 的透明度；
// 关闭键悬停 #E81123 底、白色叉，按下同色略淡。
const DEFAULT_COLOR = '#00000000';
const DEFAULT_SYMBOL = '#5b5b57';
const CLOSE_RED = '#e81123';

function parseHex(value) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(String(value || '').trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = (i) => parseInt(h.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
}

const round3 = (x) => Math.round(x * 1000) / 1000;
const rgba = ({ r, g, b }, a) => `rgba(${r}, ${g}, ${b}, ${round3(a)})`;

/** 页面给的颜色 → 三键要用的一组 CSS 颜色。不合法的值回落到本地页的浅色默认，不让按钮消失。 */
function palette(opts = {}) {
  const bg = parseHex(opts.color) || parseHex(DEFAULT_COLOR);
  const fg = parseHex(opts.symbolColor) || parseHex(DEFAULT_SYMBOL);
  const red = parseHex(CLOSE_RED);
  return {
    bg: rgba(bg, bg.a),
    fg: rgba(fg, fg.a),
    hover: rgba(fg, (0x1a / 255) * fg.a),
    press: rgba(fg, (0x33 / 255) * fg.a),
    closeHover: rgba(red, 1),
    closePress: rgba(red, 0x98 / 255),
    closeFg: 'rgba(255, 255, 255, 1)',
  };
}

/**
 * 页面还没报配色之前（刚建窗、本地页的脚本还没跑）按窗口底色先定一组：深底配浅色图标，否则深灰。
 * 与 Windows 建窗时按 themeBg 选 symbolColor 的那两档同色。底色可能是 #RRGGBB 或带 alpha 的 #AARRGGBB（Electron 回读的格式）。
 */
function initialColors(bg) {
  const s = String(bg || '').trim();
  const c = parseHex(/^#[0-9a-f]{8}$/i.test(s) ? '#' + s.slice(3) : s);
  const dark = c ? (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255 < 0.5 : false;
  return { color: DEFAULT_COLOR, symbolColor: dark ? '#ebe5d8' : DEFAULT_SYMBOL };
}

/** setOverlay 收到的参数里只留颜色两项（别的字段不往渲染端带）。 */
function overlayColors(opts) {
  return {
    color: parseHex(opts?.color) ? String(opts.color) : DEFAULT_COLOR,
    symbolColor: parseHex(opts?.symbolColor) ? String(opts.symbolColor) : DEFAULT_SYMBOL,
  };
}

// ── 图标：10×10 的细线（Windows 11 窗控的线宽与比例），全部是内联 SVG 的描述数据，渲染端用 createElementNS 拼 ──
// 不用 innerHTML：页面若开了 Trusted Types，innerHTML 会被拦。
const STROKE = { fill: 'none', stroke: 'currentColor', 'stroke-width': '1' };
const ICONS = Object.freeze({
  minimize: [{ tag: 'path', attrs: { d: 'M0 5.5H10', ...STROKE } }],
  // 进入全屏用 Windows 的「最大化」方框：全屏在这里扮演 Windows 最大化的角色
  fullscreen: [{ tag: 'rect', attrs: { x: '0.5', y: '0.5', width: '9', height: '9', rx: '1', ...STROKE } }],
  // 全屏中用 Windows 的「向下还原」双框
  exitFullscreen: [
    { tag: 'rect', attrs: { x: '0.5', y: '2.5', width: '7', height: '7', rx: '1', ...STROKE } },
    { tag: 'path', attrs: { d: 'M2.5 2.5V1.5A1 1 0 0 1 3.5 0.5H8.5A1 1 0 0 1 9.5 1.5V6.5A1 1 0 0 1 8.5 7.5H7.5', ...STROKE } },
  ],
  close: [{ tag: 'path', attrs: { d: 'M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5', ...STROKE } }],
  // 双重叠窗口：单击复制当前窗口、右键弹出多窗口菜单
  duplicate: [
    { tag: 'rect', attrs: { x: '0.5', y: '2.5', width: '7', height: '7', rx: '1.2', ...STROKE } },
    { tag: 'path', attrs: { d: 'M2.5 2.5V1.7A1.2 1.2 0 0 1 3.7 0.5H8.3A1.2 1.2 0 0 1 9.5 1.7V6.3A1.2 1.2 0 0 1 8.3 7.5H7.5', ...STROKE } },
  ],
  // 相机线稿：单击框选截图、右键弹出截图选项菜单
  screenshot: [
    { tag: 'path', attrs: { d: 'M0.7 3.3A1 1 0 0 1 1.7 2.3H3.1L3.7 1.3A0.6 0.6 0 0 1 4.2 1H5.8A0.6 0.6 0 0 1 6.3 1.3L6.9 2.3H8.3A1 1 0 0 1 9.3 3.3V7.8A1 1 0 0 1 8.3 8.8H1.7A1 1 0 0 1 0.7 7.8Z', ...STROKE } },
    { tag: 'circle', attrs: { cx: '5', cy: '5.5', r: '1.7', ...STROKE } },
  ],
});

/** 三键（及可选截图 / 多窗口钮）的样式（挂在封闭的 Shadow DOM 里，页面样式进不来、也碰不到）。颜色走 CSS 变量，换主题 / 失焦只改变量。 */
function css(height) {
  const h = Math.max(1, Math.round(Number(height) || 40));
  return [
    ':host{all:initial}',
    `.bar{display:flex;height:${h}px;align-items:center;background:var(--bg);-webkit-app-region:no-drag;`
      + 'font:12px system-ui,-apple-system,sans-serif;-webkit-user-select:none;user-select:none;cursor:default}',
    `button{all:unset;box-sizing:border-box;display:flex;align-items:center;justify-content:center;width:${BUTTON_WIDTH}px;height:${h}px;`
      + 'color:var(--fg);background:transparent;-webkit-app-region:no-drag;transition:background-color .1s linear}',
    `button.duplicate{width:${MULTI_WINDOW_BUTTON_WIDTH}px}`,
    `button.screenshot{width:${SCREENSHOT_BUTTON_WIDTH}px}`,
    '.sep{width:1px;height:14px;margin:0 2px 0 3px;background:var(--fg);opacity:.18;flex:none;pointer-events:none}',
    'button:hover{background:var(--hover)}',
    'button:active{background:var(--press)}',
    'button.close:hover{background:var(--close-hover);color:var(--close-fg)}',
    'button.close:active{background:var(--close-press);color:var(--close-fg)}',
    'svg{width:10px;height:10px;overflow:visible;pointer-events:none}',
    'button.duplicate svg,button.screenshot svg{width:11px;height:11px}',
    // 窗口失焦：图标变淡（Windows 上失焦的窗控同样发灰）；悬停时恢复，按钮仍可点
    '.bar.blur button:not(:hover) svg{opacity:.4}',
  ].join('\n');
}

/** 提示文字（悬停 title / 读屏 aria-label），按当前界面语言出。tc 由调用方给（i18n.cjs 的 tc）。 */
function labels(tc, { multiWindow = false, screenshot = false } = {}) {
  return {
    minimize: tc('window-controls', '最小化'),
    fullscreen: tc('window-controls', '进入全屏'),
    exitFullscreen: tc('window-controls', '退出全屏'),
    close: tc('window-controls', '关闭'),
    ...(multiWindow ? { duplicate: tc('window-controls', '复制当前窗口（右键更多）') } : {}),
    ...(screenshot ? { screenshot: tc('window-controls', '截图（⇧⌘A，右键更多）') } : {}),
  };
}

// ── Esc 退出全屏的规则 ──────────────────────────────────────────────────────────────
// 原生全屏里 Esc 本来什么都不做，但用户期待它能退出全屏（Windows 上浏览器 / 很多应用如此）。
// 页面自己也大量用 Esc（关弹窗、取消输入、停止生成……），两件事不能同时发生。规则：
// 只有「页面没处理这一下 Esc」时才退全屏，判断全部按事件分发完之后的事实，拿不准一律不退：
//   · 真的是全屏中、真键盘事件、单按 Esc（无修饰键、非长按连发、不在输入法组字中）；
//   · 当时没有元素级全屏（document.fullscreenElement：那种 Esc 归 Chromium 退元素全屏）；
//   · 事件一路冒泡到了 window（中途没被 stopPropagation）且没被 preventDefault；
//   · 分发期间（含紧随其后的微任务）页面 DOM 没变、焦点没挪、输入框的值没变——页面用 Esc 关了东西多半会留下这些痕迹。
// 拿不准的代价只是这一下不退，按钮与菜单（⌃⌘F）始终能退。
function escExitsFullscreen(f) {
  if (!f || typeof f !== 'object') return false;
  return f.fullscreen === true
    && f.trusted === true
    && f.key === 'Escape'
    && !f.altKey && !f.ctrlKey && !f.metaKey && !f.shiftKey
    && !f.repeat && !f.composing && f.keyCode !== 229
    && !f.elementFullscreen
    && f.reachedWindow === true
    && !f.defaultPrevented
    && !f.domChanged && !f.focusMoved && !f.valueChanged;
}

// ── 假的 navigator.windowControlsOverlay ───────────────────────────────────────────
// 以字符串注入页面主世界（在页面任何脚本之前），所以这个函数必须自包含：不引用外部变量。
// 与 Chromium 的真实现对齐页面实际会用到的部分：visible、getTitlebarAreaRect()、geometrychange 事件与 ongeometrychange。
// 几何按 CSS 像素实时算（innerWidth 已含页面缩放），宽度变了才发事件；resize 监听先于页面注册，页面在自己的 resize 里读到的已是新值。
/* eslint-disable no-var */
function installFakeWco(cfg) {
  var w = window;
  var nav = w.navigator;
  if (!nav || Object.prototype.hasOwnProperty.call(nav, 'windowControlsOverlay')) return false;
  var inset = Number(cfg && cfg.inset) || 0;
  var height = Number(cfg && cfg.height) || 0;
  var overlay = new w.EventTarget();
  var handler = null;
  var rect = function () {
    return new w.DOMRect(0, 0, Math.max(0, (Number(w.innerWidth) || 0) - inset), height);
  };
  Object.defineProperties(overlay, {
    visible: { get: function () { return true; }, enumerable: true },
    getTitlebarAreaRect: { value: function getTitlebarAreaRect() { return rect(); } },
    ongeometrychange: {
      get: function () { return handler; },
      set: function (fn) { handler = typeof fn === 'function' ? fn : null; },
      enumerable: true,
    },
  });
  try { Object.defineProperty(overlay, w.Symbol.toStringTag, { value: 'WindowControlsOverlay' }); } catch (e) { /* 老引擎 */ }
  overlay.addEventListener('geometrychange', function (ev) { if (handler) handler.call(overlay, ev); });
  var lastWidth = rect().width;
  w.addEventListener('resize', function () {
    var r = rect();
    if (r.width === lastWidth) return;
    lastWidth = r.width;
    var ev = new w.Event('geometrychange');
    Object.defineProperty(ev, 'titlebarAreaRect', { value: r, enumerable: true });
    Object.defineProperty(ev, 'visible', { value: true, enumerable: true });
    overlay.dispatchEvent(ev);
  });
  Object.defineProperty(nav, 'windowControlsOverlay', { get: function () { return overlay; }, configurable: true, enumerable: true });
  return true;
}
/* eslint-enable no-var */

/** 注入页面主世界的那段脚本（webFrame.executeJavaScript 用）。 */
function fakeWcoScript({ inset = INSET, height = 40 } = {}) {
  return `(${installFakeWco.toString()})(${JSON.stringify({ inset: Number(inset) || 0, height: Number(height) || 0 })});`;
}

module.exports = {
  BUTTON_WIDTH,
  BUTTONS,
  INSET,
  MULTI_WINDOW_BUTTON_WIDTH,
  SCREENSHOT_BUTTON_WIDTH,
  MULTI_WINDOW_SEP_WIDTH,
  MULTI_WINDOW_EXTRA,
  MULTI_WINDOW_INSET,
  SERVER_TOOLS_INSET,
  controlsInset,
  customControls,
  frameOptions,
  palette,
  initialColors,
  overlayColors,
  ICONS,
  css,
  labels,
  escExitsFullscreen,
  installFakeWco,
  fakeWcoScript,
};
