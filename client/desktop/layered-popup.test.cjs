'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { wireSelectPicker, isPopupTexture } = require('./layered-popup.cjs');

function fakeContents() {
  const calls = [];
  const contents = new EventEmitter();
  contents.insertCSS = async (css) => { calls.push(['css', css]); };
  contents.executeJavaScript = async (code, gesture) => { calls.push(['main', code, gesture]); };
  return { contents, calls };
}

function fakeFrame(parent, run = async () => {}) {
  const frame = new EventEmitter();
  frame.parent = parent;
  frame.calls = [];
  frame.executeJavaScript = (...args) => { frame.calls.push(args); return run(); };
  return frame;
}

// 只有脚本用得到的那几样
function fakeDocument() {
  const doc = new EventEmitter();
  doc.adoptedStyleSheets = [];
  doc.addEventListener = (type, fn) => doc.on(type, fn);
  class CSSStyleSheet { replaceSync(css) { this.css = css; } }
  const run = (code) => vm.runInNewContext(code, { document: doc, CSSStyleSheet, window: {} });
  return { doc, run };
}

function fakeSelect(extra = {}) {
  const attrs = new Set();
  const el = new EventEmitter();
  return Object.assign(el, {
    multiple: false, size: 0, attrs,
    closest: () => el,
    hasAttribute: (n) => attrs.has(n), setAttribute: (n) => attrs.add(n), removeAttribute: (n) => attrs.delete(n),
    addEventListener: (type, fn) => el.once(type, fn),
  }, extra);
}

const frameScript = () => {
  const { contents } = fakeContents();
  wireSelectPicker(contents);
  const frame = fakeFrame({});
  contents.emit('frame-created', {}, { frame });
  frame.emit('dom-ready');
  return frame.calls[0][0];
};

test('主帧：dom-ready 时插样式、装脚本', () => {
  const { contents, calls } = fakeContents();
  wireSelectPicker(contents);
  contents.emit('dom-ready');
  assert.deepEqual(calls.map(([kind]) => kind), ['css', 'main']);
  assert.match(calls[0][1], /base-select/);
});

test('子帧：每次载入新文档都装一次，且不带用户手势；主帧不重复装', () => {
  const { contents } = fakeContents();
  wireSelectPicker(contents);
  const child = fakeFrame({});
  const main = fakeFrame(null);
  contents.emit('frame-created', {}, { frame: child });
  contents.emit('frame-created', {}, { frame: main });
  contents.emit('frame-created', {}, { frame: null });
  child.emit('dom-ready');
  child.emit('dom-ready');
  main.emit('dom-ready');
  assert.equal(child.calls.length, 2);
  assert.ok(child.calls.every((args) => args[1] !== true));
  assert.equal(main.calls.length, 0);
});

test('子帧脚本执行失败（帧刚被移除、禁了脚本）不外抛', async () => {
  const { contents } = fakeContents();
  wireSelectPicker(contents);
  const frame = fakeFrame({}, async () => { throw new Error('disposed'); });
  contents.emit('frame-created', {}, { frame });
  frame.emit('dom-ready');
  await new Promise((r) => setImmediate(r)); // 有未处理的拒绝时 node:test 会判失败
});

test('子帧脚本：点下拉框切成页内样式，失焦还原；多选与列表框不动', () => {
  const { doc, run } = fakeDocument();
  run(frameScript());
  assert.match(doc.adoptedStyleSheets[0].css, /base-select/);
  const select = fakeSelect();
  doc.emit('mousedown', { target: select });
  assert.ok(select.attrs.has('data-bridge-picker'));
  select.emit('blur');
  assert.equal(select.attrs.size, 0);
  for (const other of [fakeSelect({ multiple: true }), fakeSelect({ size: 4 })]) {
    doc.emit('mousedown', { target: other });
    assert.equal(other.attrs.size, 0);
  }
});

test('子帧脚本：同一文档装两次只算一次；页面换掉样式表后点下去会补回', () => {
  const { doc, run } = fakeDocument();
  const code = frameScript();
  run(code);
  run(code);
  assert.equal(doc.listenerCount('mousedown'), 1);
  assert.equal(doc.adoptedStyleSheets.length, 1);
  doc.adoptedStyleSheets = ['页面自己的'];
  doc.emit('mousedown', { target: fakeSelect() });
  assert.equal(doc.adoptedStyleSheets.length, 2);
  assert.equal(doc.adoptedStyleSheets[0], '页面自己的');
});

test('只有弹层纹理被认成弹层', () => {
  assert.equal(isPopupTexture({ textureInfo: { widgetType: 'popup' } }), true);
  assert.equal(isPopupTexture({ textureInfo: { widgetType: 'frame' } }), false);
  assert.equal(isPopupTexture({ textureInfo: {} }), false);
  assert.equal(isPopupTexture(undefined), false);
});
