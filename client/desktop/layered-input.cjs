'use strict';
// 画布上的输入 → 离屏页面。
//
// 指针事件先交给 oopif-input 判断落点：在独立进程的帧里就发到那个帧，其余照旧 sendInputEvent。
// 按键没有落点，看焦点：sendInputEvent 只送到主页面所在的进程，焦点进了别的进程的帧就得换成页面级 CDP——
// 插入文字与组字本来就走这条，浏览器会按焦点投递。
const { createOopifInput, cdpModifiers } = require('./oopif-input.cjs');

const MOUSE = new Set(['mouseDown', 'mouseUp', 'mouseMove', 'mouseEnter', 'mouseLeave']);
const KEY = new Set(['keyDown', 'keyUp', 'char']);
const MODS = new Set(['shift', 'control', 'alt', 'meta', 'isAutoRepeat', 'leftButtonDown', 'middleButtonDown', 'rightButtonDown', 'capsLock', 'numLock']);
const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));
const shortText = (v) => String(v || '').slice(0, 32);

const CDP_KEY_TYPE = { keyDown: 'rawKeyDown', keyUp: 'keyUp', char: 'char' };

function cdpKey(type, keyCode, modifiers, ev) {
  const vk = Math.round(clampNum(ev.vk, 0, 255));
  return {
    type: CDP_KEY_TYPE[type], key: shortText(ev.key), code: shortText(ev.code),
    windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    modifiers: cdpModifiers(modifiers), autoRepeat: modifiers.includes('isAutoRepeat'),
    ...(type === 'char' ? { text: keyCode } : {}),
  };
}

// 焦点所在的帧是不是要跨进程才到得了。看整条祖先链：主页面 → 别的站 → 又嵌回主页面同一站时，
// 最里层与主页面同进程，中间却隔着别的进程。
function focusIsRemote(contents) {
  try {
    const home = contents.mainFrame.processId;
    for (let frame = contents.focusedFrame; frame; frame = frame.parent) if (frame.processId !== home) return true;
  } catch { /* 帧刚被移除：读它的属性会抛错，按焦点在主页面算 */ }
  return false;
}

// size() → 页面逻辑视口 { width, height }。handle 收到的坐标已由 preload 换算成页面 CSS 像素，这里只做白名单与夹取。
function createLayeredInput({ contents, size, log = () => {} }) {
  const dbg = contents.debugger;
  let ready = false, lastError = '';

  const send = (method, params, sessionId) => {
    if (!dbg.isAttached()) dbg.attach('1.3');
    return dbg.sendCommand(method, params, sessionId);
  };
  // 每次移动都可能撞上同一个错，只记变化
  const onError = (message) => {
    if (message === lastError) return;
    lastError = message;
    log('[browser] 输入没送到页面：' + message);
  };
  const oopif = createOopifInput({ send, onError, remoteFocus: () => focusIsRemote(contents) });
  dbg.on('message', (_event, method, params, sessionId) => { oopif.handleEvent(method, params, sessionId); });
  dbg.on('detach', () => oopif.reset());
  contents.once('destroyed', () => oopif.dispose());

  // 排队等命中、等回包的工夫页面可能已经关掉
  const alive = (run) => (contents.isDestroyed() ? undefined : run());
  const native = (ev) => alive(() => contents.sendInputEvent(ev));
  const toFocused = (method, params) => alive(() => send(method, params));

  // 首个页面提交之后才能调：在那之前动 debugger 会把主进程弄崩（见 applyViewMetrics）
  function start() {
    ready = true;
    oopif.start();
  }

  // debugger 被摘掉过的话在这里补上；页面还没就绪就什么都不做
  function resume() {
    if (ready) oopif.start();
  }

  function pointer(ev) {
    resume();
    void oopif.pointer(ev, native);
  }

  function handle(ev) {
    const type = String(ev.type || '');
    const modifiers = Array.isArray(ev.modifiers) ? ev.modifiers.filter((m) => MODS.has(m)) : [];
    if (type === 'ime') {
      const text = String(ev.text || '').slice(0, 2000);
      void oopif.key(() => toFocused('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }));
      return;
    }
    if (type === 'insertText') {
      const text = String(ev.text || '').slice(0, 100000);
      void oopif.key(() => toFocused('Input.insertText', { text }));
      return;
    }
    if (KEY.has(type)) {
      const keyCode = shortText(ev.keyCode);
      if (!keyCode) return;
      void oopif.key(() => (focusIsRemote(contents)
        ? toFocused('Input.dispatchKeyEvent', cdpKey(type, keyCode, modifiers, ev))
        : native({ type, keyCode, modifiers })));
      return;
    }
    const { width, height } = size();
    const x = Math.round(clampNum(ev.x, 0, width - 1)), y = Math.round(clampNum(ev.y, 0, height - 1));
    if (MOUSE.has(type)) {
      const button = ['left', 'middle', 'right'].includes(ev.button) ? ev.button : 'left';
      pointer({ type, x, y, button, clickCount: Math.round(clampNum(ev.clickCount || 1, 1, 3)), modifiers });
    } else if (type === 'mouseWheel') {
      pointer({
        type, x, y, deltaX: clampNum(ev.deltaX, -10000, 10000), deltaY: clampNum(ev.deltaY, -10000, 10000),
        canScroll: true, hasPreciseScrollingDeltas: Boolean(ev.precise), modifiers,
      });
    }
  }

  return { start, resume, handle, oopif };
}

module.exports = { createLayeredInput };
