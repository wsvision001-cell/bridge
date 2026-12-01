'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const chrome = require('./window-chrome.cjs');

const winOpts = () => ({
  titleBarStyle: 'hidden',
  titleBarOverlay: { color: '#00000000', symbolColor: '#5b5b57', height: 40 },
});

test('frameOptions：非 macOS 原样返回同一个对象（Windows 建窗选项一字不变）', () => {
  for (const platform of ['win32', 'linux']) {
    const o = winOpts();
    assert.equal(chrome.frameOptions(o, platform), o);
    assert.deepEqual(o, winOpts());
  }
});

test('frameOptions：macOS 只隐藏标题栏，不设 titleBarOverlay', () => {
  const o = winOpts();
  const mac = chrome.frameOptions(o, 'darwin');
  assert.deepEqual(mac, { titleBarStyle: 'hidden' });
  assert.deepEqual(o, winOpts(), '不改调用方的对象');
});

test('customControls：只有 macOS 且这扇窗走无标题栏时才自绘', () => {
  assert.equal(chrome.customControls('darwin', true), true);
  assert.equal(chrome.customControls('darwin', false), false);
  assert.equal(chrome.customControls('win32', true), false);
  assert.equal(chrome.customControls('linux', true), false);
});

test('几何：三键各 46 宽，共让出 138', () => {
  assert.equal(chrome.BUTTON_WIDTH, 46);
  assert.deepEqual(chrome.BUTTONS, ['minimize', 'fullscreen', 'close']);
  assert.equal(chrome.INSET, 138);
});

test('palette：图标色、悬停 0x1A、按下 0x33、关闭键红底白叉', () => {
  const p = chrome.palette({ color: '#00000000', symbolColor: '#ffffff' });
  assert.equal(p.bg, 'rgba(0, 0, 0, 0)');
  assert.equal(p.fg, 'rgba(255, 255, 255, 1)');
  assert.equal(p.hover, 'rgba(255, 255, 255, 0.102)');
  assert.equal(p.press, 'rgba(255, 255, 255, 0.2)');
  assert.equal(p.closeHover, 'rgba(232, 17, 35, 1)');
  assert.equal(p.closeFg, 'rgba(255, 255, 255, 1)');
  assert.equal(chrome.palette({ symbolColor: '#1f1f1e' }).fg, 'rgba(31, 31, 30, 1)');
  assert.equal(chrome.palette({ symbolColor: '#abc' }).fg, 'rgba(170, 187, 204, 1)');
});

test('palette / overlayColors：不合法的颜色回落默认，不让按钮消失', () => {
  const p = chrome.palette({ color: 'red; x', symbolColor: 'url(javascript:1)' });
  assert.equal(p.bg, 'rgba(0, 0, 0, 0)');
  assert.equal(p.fg, 'rgba(91, 91, 87, 1)');
  assert.deepEqual(chrome.overlayColors({ color: '#123456', symbolColor: 'nope', bg: '#ffffff', extra: 1 }), { color: '#123456', symbolColor: '#5b5b57' });
  assert.deepEqual(chrome.overlayColors(null), { color: '#00000000', symbolColor: '#5b5b57' });
});

test('initialColors：深底浅图标、浅底深灰，与 Windows 建窗时的两档一致', () => {
  for (const bg of ['#100f0d', '#0a0a0a', '#1f1f1e', '#FF100F0D']) assert.equal(chrome.initialColors(bg).symbolColor, '#ebe5d8', bg);
  for (const bg of ['#f2f0eb', '#ffffff', '', null, 'junk']) assert.equal(chrome.initialColors(bg).symbolColor, '#5b5b57', String(bg));
  assert.equal(chrome.initialColors('#100f0d').color, '#00000000');
});

test('图标：四个都是只用 currentColor 的细线描述数据', () => {
  for (const name of ['minimize', 'fullscreen', 'exitFullscreen', 'close']) {
    const parts = chrome.ICONS[name];
    assert.ok(Array.isArray(parts) && parts.length > 0, name);
    for (const p of parts) {
      assert.ok(['path', 'rect'].includes(p.tag));
      assert.equal(p.attrs.stroke, 'currentColor');
      assert.equal(p.attrs['stroke-width'], '1');
    }
  }
});

test('css：按条高出尺寸，关闭键悬停红底，整条 no-drag', () => {
  const s = chrome.css(40);
  assert.match(s, /\.bar\{display:flex;height:40px/);
  assert.match(s, /width:46px;height:40px/);
  assert.match(s, /button\.close:hover\{background:var\(--close-hover\);color:var\(--close-fg\)\}/);
  assert.match(s, /-webkit-app-region:no-drag/);
  assert.match(s, /\.bar\.blur button:not\(:hover\) svg\{opacity:\.4\}/);
});

test('labels：经 tc 按语境取文案', () => {
  const seen = [];
  const l = chrome.labels((ctx, zh) => { seen.push(ctx); return `[${zh}]`; });
  assert.deepEqual(l, { minimize: '[最小化]', fullscreen: '[进入全屏]', exitFullscreen: '[退出全屏]', close: '[关闭]' });
  assert.ok(seen.every((c) => c === 'window-controls'));
});

const escFacts = (over = {}) => ({
  fullscreen: true, trusted: true, key: 'Escape', keyCode: 27,
  altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false, composing: false,
  elementFullscreen: false, reachedWindow: true, defaultPrevented: false,
  domChanged: false, focusMoved: false, valueChanged: false,
  ...over,
});

test('Esc：页面没处理的单按 Esc 才退全屏', () => {
  assert.equal(chrome.escExitsFullscreen(escFacts()), true);
});

test('Esc：页面处理过 / 拿不准的一律不退', () => {
  const no = [
    { fullscreen: false },
    { trusted: false },
    { key: 'Enter' },
    { altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true },
    { repeat: true },
    { composing: true }, { keyCode: 229 },
    { elementFullscreen: true },
    { reachedWindow: false },
    { defaultPrevented: true },
    { domChanged: true },
    { focusMoved: true },
    { valueChanged: true },
  ];
  for (const over of no) assert.equal(chrome.escExitsFullscreen(escFacts(over)), false, JSON.stringify(over));
  assert.equal(chrome.escExitsFullscreen(null), false);
  assert.equal(chrome.escExitsFullscreen({}), false);
  assert.equal(chrome.escExitsFullscreen({ ...escFacts(), reachedWindow: 'yes' }), false);
});

// 一个够用的假页面：EventTarget / Event 用 Node 自带的，DOMRect 自己给
function fakePage(width) {
  class DOMRect { constructor(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; } }
  const win = new EventTarget();
  Object.assign(win, { innerWidth: width, navigator: {}, EventTarget, Event, DOMRect, Symbol });
  const ctx = vm.createContext({ window: win, Object, Number, Math, JSON });
  return { win, ctx };
}

test('假 WCO：可见、右侧让出 138、高 40', () => {
  const { win, ctx } = fakePage(1200);
  vm.runInContext(chrome.fakeWcoScript({ inset: 138, height: 40 }), ctx);
  const o = win.navigator.windowControlsOverlay;
  assert.ok(o);
  assert.equal(o.visible, true);
  const r = o.getTitlebarAreaRect();
  assert.deepEqual([r.x, r.y, r.width, r.height], [0, 0, 1062, 40]);
  // 页面算 --wco-right 的式子：innerWidth - (x + width)
  assert.equal(win.innerWidth - (r.x + r.width), 138);
  assert.equal(Object.prototype.toString.call(o), '[object WindowControlsOverlay]');
});

test('假 WCO：宽度变了才发 geometrychange，ongeometrychange 与 addEventListener 都收得到', () => {
  const { win, ctx } = fakePage(1000);
  vm.runInContext(chrome.fakeWcoScript({ inset: 138, height: 40 }), ctx);
  const o = win.navigator.windowControlsOverlay;
  const got = [];
  o.ongeometrychange = (e) => got.push(['on', e.titlebarAreaRect.width, e.visible]);
  o.addEventListener('geometrychange', (e) => got.push(['listener', e.titlebarAreaRect.width]));
  win.dispatchEvent(new Event('resize'));          // 宽度没变（例如只改了高）：不发
  assert.deepEqual(got, []);
  win.innerWidth = 860;
  win.dispatchEvent(new Event('resize'));
  assert.deepEqual(got, [['on', 722, true], ['listener', 722]]);
  // 页面在自己的 resize 里读到的已是新几何
  assert.equal(o.getTitlebarAreaRect().width, 722);
  o.ongeometrychange = null;
  win.innerWidth = 100;                            // 比三键还窄：宽度夹到 0，不出负数
  win.dispatchEvent(new Event('resize'));
  assert.deepEqual(got.at(-1), ['listener', 0]);
});

test('假 WCO：重复注入不叠第二份', () => {
  const { win, ctx } = fakePage(1000);
  assert.equal(vm.runInContext(chrome.fakeWcoScript(), ctx), true);
  const o = win.navigator.windowControlsOverlay;
  assert.equal(vm.runInContext(chrome.fakeWcoScript({ inset: 10 }), ctx), false);
  assert.equal(win.navigator.windowControlsOverlay, o);
  assert.equal(o.getTitlebarAreaRect().width, 1000 - chrome.INSET);
});

test('多窗口标题栏按钮：INSET=180（138+36+6）、duplicate 图标、分隔线样式与文案', () => {
  assert.equal(chrome.MULTI_WINDOW_BUTTON_WIDTH, 36);
  assert.equal(chrome.MULTI_WINDOW_SEP_WIDTH, 6);
  assert.equal(chrome.MULTI_WINDOW_INSET, 180);
  assert.ok(Array.isArray(chrome.ICONS.duplicate) && chrome.ICONS.duplicate.length >= 2);
  for (const p of chrome.ICONS.duplicate) {
    assert.equal(p.attrs.stroke, 'currentColor');
    assert.equal(p.attrs['stroke-width'], '1');
  }
  const s = chrome.css(40);
  assert.match(s, /button\.duplicate\{width:36px\}/);
  assert.match(s, /\.sep\{width:1px;height:14px/);
  const l = chrome.labels((ctx, zh) => `${ctx}:${zh}`, { multiWindow: true });
  assert.equal(l.duplicate, 'window-controls:复制当前窗口（右键更多）');
  assert.equal(l.screenshot, undefined);

  assert.equal(chrome.SCREENSHOT_BUTTON_WIDTH, 36);
  assert.equal(chrome.SERVER_TOOLS_INSET, 216);
  assert.equal(chrome.controlsInset({}), 138);
  assert.equal(chrome.controlsInset({ multiWindow: true }), 180);
  assert.equal(chrome.controlsInset({ multiWindow: true, screenshot: true }), 216);
  assert.ok(Array.isArray(chrome.ICONS.screenshot) && chrome.ICONS.screenshot.length >= 2);
  assert.match(s, /button\.screenshot\{width:36px\}/);
  const ls = chrome.labels((ctx, zh) => `${ctx}:${zh}`, { multiWindow: true, screenshot: true });
  assert.equal(ls.screenshot, 'window-controls:截图（⇧⌘A，右键更多）');
});
