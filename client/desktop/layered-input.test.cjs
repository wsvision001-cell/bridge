'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createLayeredInput } = require('./layered-input.cjs');

// 假的离屏页面：800×600，左上角 (100,100) 起有一个 200×100、边框 0 的独立进程帧。
// log 按真实发出的先后记录两条通道：['native', 事件] 与 ['cdp', 方法, 参数, 会话]
function fakePage({ frame = true, press = async () => ({}) } = {}) {
  const log = [];
  const contents = new EventEmitter();
  const dbg = contents.debugger = new EventEmitter();
  let attached = false, destroyed = false;
  const main = { processId: 1, parent: null };
  const child = { processId: 2, parent: main };
  Object.assign(contents, {
    mainFrame: main,
    focusedFrame: main,
    isDestroyed: () => destroyed,
    sendInputEvent: (ev) => { log.push(['native', ev]); },
  });
  const quad = (x, y, w, h) => [x, y, x + w, y, x + w, y + h, x, y + h];
  const replies = {
    'Target.setAutoAttach': (_p, s) => {
      const event = { sessionId: 'S1', targetInfo: { targetId: 'F1', type: 'iframe' } };
      if (frame && !s) setImmediate(() => dbg.emit('message', {}, 'Target.attachedToTarget', event, ''));
    },
    'Page.getLayoutMetrics': () => ({ cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 } }),
    'DOM.getNodeForLocation': ({ x, y }) => ({ backendNodeId: x >= 100 && x < 300 && y >= 100 && y < 200 ? 7 : 1 }),
    'DOM.describeNode': ({ backendNodeId }) => ({ node: backendNodeId === 7 ? { frameId: 'F1' } : {} }),
    'DOM.getBoxModel': () => ({ model: { border: quad(100, 100, 200, 100), content: quad(100, 100, 200, 100), width: 200, height: 100 } }),
  };
  Object.assign(dbg, {
    isAttached: () => attached,
    attach: () => { attached = true; },
    drop: () => { attached = false; dbg.emit('detach', {}, 'target closed'); },
    sendCommand: async (method, params, sessionId) => {
      if (!attached) throw new Error('No target available');
      if (method.startsWith('Input.')) log.push(['cdp', method, params, sessionId]);
      if (params.type === 'mousePressed') return press();
      return replies[method]?.(params, sessionId) ?? {};
    },
  });
  const errors = [];
  const input = createLayeredInput({ contents, size: () => ({ width: 800, height: 600 }), log: (m) => errors.push(m) });
  return { contents, dbg, main, child, log, errors, input, destroy: () => { destroyed = true; contents.emit('destroyed'); } };
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const at = (type, x, y, extra) => ({ type, x, y, modifiers: [], ...extra });
const brief = (log) => log.map((e) => (e[0] === 'native' ? `native ${e[1].type}` : `${e[3] || 'page'} ${e[2].type || e[1]}`));

test('点独立进程的帧：按下与松开发到帧自己的会话，坐标是帧内坐标', async () => {
  const p = fakePage();
  p.input.start();
  await settle();
  p.input.handle(at('mouseDown', 150, 130, { button: 'left', clickCount: 1, modifiers: ['leftButtonDown'] }));
  p.input.handle(at('mouseUp', 150, 130, { button: 'left', clickCount: 1 }));
  await settle();
  assert.deepEqual(brief(p.log), ['S1 mousePressed', 'S1 mouseReleased']);
  assert.deepEqual([p.log[0][2].x, p.log[0][2].y], [50, 30]);
});

test('滚轮停在独立进程的帧上：投给帧，方向换成 CDP 的', async () => {
  const p = fakePage();
  p.input.start();
  await settle();
  p.input.handle(at('mouseWheel', 150, 130, { deltaX: 0, deltaY: -120 }));
  await settle();
  assert.deepEqual(brief(p.log), ['S1 mouseWheel']);
  assert.equal(p.log[0][2].deltaY, 120);
});

test('没有独立进程帧的页面：每个事件都同步走 sendInputEvent，参数与原来一致，零次输入类 CDP 调用', async () => {
  const p = fakePage({ frame: false });
  p.input.start();
  await settle();
  p.input.handle(at('mouseDown', 150.4, 130.6, { button: 'left', clickCount: 9, modifiers: ['leftButtonDown', 'bogus'] }));
  p.input.handle(at('mouseMove', 5000, -3, { modifiers: ['leftButtonDown'] }));
  p.input.handle(at('mouseUp', 150, 130, { button: 'weird', clickCount: 1 }));
  p.input.handle(at('mouseWheel', 1, 2, { deltaX: 0, deltaY: 99999, precise: true }));
  p.input.handle({ type: 'keyDown', keyCode: 'A', key: 'a', code: 'KeyA', vk: 65, modifiers: ['shift'] });
  p.input.handle({ type: 'char', keyCode: 'A', key: 'a', code: 'KeyA', vk: 65, modifiers: [] });
  p.input.handle({ type: 'nonsense' });
  assert.deepEqual(p.log.map((e) => e[1]), [
    { type: 'mouseDown', x: 150, y: 131, button: 'left', clickCount: 3, modifiers: ['leftButtonDown'] },
    { type: 'mouseMove', x: 799, y: 0, button: 'left', clickCount: 1, modifiers: ['leftButtonDown'] },
    { type: 'mouseUp', x: 150, y: 130, button: 'left', clickCount: 1, modifiers: [] },
    { type: 'mouseWheel', x: 1, y: 2, deltaX: 0, deltaY: 10000, canScroll: true, hasPreciseScrollingDeltas: true, modifiers: [] },
    { type: 'keyDown', keyCode: 'A', modifiers: ['shift'] },
    { type: 'char', keyCode: 'A', modifiers: [] },
  ]);
});

test('有独立进程帧、但点在外层页面上：仍走 sendInputEvent；移动同步放行', async () => {
  const p = fakePage();
  p.input.start();
  await settle();
  p.input.handle(at('mouseMove', 10, 10));
  assert.deepEqual(brief(p.log), ['native mouseMove']);
  p.input.handle(at('mouseDown', 10, 10, { modifiers: ['leftButtonDown'] }));
  p.input.handle(at('mouseUp', 10, 10));
  await settle();
  assert.deepEqual(brief(p.log), ['native mouseMove', 'native mouseDown', 'native mouseUp']);
});

test('焦点在独立进程的帧里：按键改走页面级 CDP，由浏览器按焦点投递', async () => {
  const p = fakePage();
  p.contents.focusedFrame = p.child;
  p.input.handle({ type: 'keyDown', keyCode: 'A', key: 'A', code: 'KeyA', vk: 65, modifiers: ['shift', 'isAutoRepeat'] });
  p.input.handle({ type: 'char', keyCode: 'A', key: 'A', code: 'KeyA', vk: 65, modifiers: ['shift'] });
  p.input.handle({ type: 'keyUp', keyCode: 'A', key: 'A', code: 'KeyA', vk: 65, modifiers: [] });
  p.input.handle({ type: 'char', keyCode: '\r', key: 'Enter', code: 'Enter', vk: 13, modifiers: [] });
  await settle();
  const common = { key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 };
  assert.deepEqual(p.log.map((e) => [e[1], e[2], e[3]]), [
    ['Input.dispatchKeyEvent', { ...common, type: 'rawKeyDown', modifiers: 8, autoRepeat: true }, undefined],
    ['Input.dispatchKeyEvent', { ...common, type: 'char', modifiers: 8, autoRepeat: false, text: 'A' }, undefined],
    ['Input.dispatchKeyEvent', { ...common, type: 'keyUp', modifiers: 0, autoRepeat: false }, undefined],
    ['Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0, autoRepeat: false, text: '\r' }, undefined],
  ]);
});

test('焦点判断看整条祖先链：同进程的子帧走原路，隔着别的进程又回到同一进程的帧走 CDP', async () => {
  const p = fakePage();
  const key = { type: 'keyDown', keyCode: 'A', key: 'a', code: 'KeyA', vk: 65 };
  p.contents.focusedFrame = { processId: 1, parent: p.main };
  p.input.handle(key);
  p.contents.focusedFrame = { processId: 1, parent: p.child };
  p.input.handle(key);
  p.contents.focusedFrame = null;
  p.input.handle(key);
  // 帧刚被移除时读它的属性会抛错
  p.contents.focusedFrame = { get processId() { throw new Error('disposed'); }, parent: p.main };
  p.input.handle(key);
  await settle();
  assert.deepEqual(brief(p.log), ['native keyDown', 'page rawKeyDown', 'native keyDown', 'native keyDown']);
});

test('点进帧里马上打字：按键、插入文字与组字都等按下回包，且按最新焦点投递', async () => {
  let answer;
  const p = fakePage({ press: () => new Promise((r) => { answer = r; }) });
  p.input.start();
  await settle();
  p.input.handle(at('mouseDown', 150, 130, { modifiers: ['leftButtonDown'] }));
  p.input.handle({ type: 'keyDown', keyCode: 'A', key: 'a', code: 'KeyA', vk: 65 });
  p.input.handle({ type: 'ime', text: 'ni' });
  p.input.handle({ type: 'insertText', text: '你' });
  await settle();
  assert.deepEqual(brief(p.log), ['S1 mousePressed']);
  p.contents.focusedFrame = p.child;
  answer({});
  await settle();
  assert.deepEqual(brief(p.log), ['S1 mousePressed', 'page rawKeyDown', 'page Input.imeSetComposition', 'page Input.insertText']);
  assert.deepEqual(p.log[2][2], { text: 'ni', selectionStart: 2, selectionEnd: 2 });
});

test('从帧里点回主页面的输入框马上打字：等焦点真的回来再发，不送给旧帧', async () => {
  const p = fakePage();
  p.input.start();
  await settle();
  p.contents.focusedFrame = p.child;
  p.input.handle(at('mouseDown', 10, 10, { modifiers: ['leftButtonDown'] }));
  p.input.handle(at('mouseUp', 10, 10));
  p.input.handle({ type: 'keyDown', keyCode: 'A', key: 'a', code: 'KeyA', vk: 65 });
  p.input.handle({ type: 'insertText', text: '你' });
  await settle();
  assert.deepEqual(brief(p.log), ['native mouseDown', 'native mouseUp']);
  p.contents.focusedFrame = p.main;
  await settle();
  assert.deepEqual(brief(p.log), ['native mouseDown', 'native mouseUp', 'native keyDown', 'page Input.insertText']);
});

test('首个页面就绪之前不碰 debugger；就绪后没附着上的，下一次指针事件时补上', async () => {
  const p = fakePage();
  p.input.handle(at('mouseMove', 10, 10));
  await settle();
  assert.equal(p.dbg.isAttached(), false);
  p.input.start();
  await settle();
  p.dbg.drop();
  p.input.handle(at('mouseDown', 150, 130, { modifiers: ['leftButtonDown'] })); // 会话表已清空：这一次走原路
  assert.deepEqual(brief(p.log).slice(-1), ['native mouseDown']);
  p.input.handle(at('mouseUp', 150, 130));
  await settle();
  p.input.handle(at('mouseDown', 150, 130, { modifiers: ['leftButtonDown'] }));
  await settle();
  assert.deepEqual(brief(p.log).slice(-1), ['S1 mousePressed']);
});

test('页面销毁后：迟到的事件不发也不抛，日志不刷屏', async () => {
  const p = fakePage();
  p.input.start();
  await settle();
  p.input.handle(at('mouseDown', 10, 10, { modifiers: ['leftButtonDown'] }));
  p.destroy();
  await settle();
  p.input.handle({ type: 'keyDown', keyCode: 'A', key: 'a', code: 'KeyA', vk: 65 });
  await settle();
  assert.deepEqual(p.log, []);
  assert.deepEqual(p.errors, []);
});

test('同样的报错只记一次', async () => {
  const p = fakePage();
  p.contents.sendInputEvent = () => { throw new Error('boom'); };
  for (let i = 0; i < 5; i++) p.input.handle(at('mouseMove', 10, 10));
  await settle();
  assert.equal(p.errors.length, 1);
});
