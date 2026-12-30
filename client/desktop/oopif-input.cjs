'use strict';
// 离屏页面里「独立进程的帧」（沙盒 srcdoc、跨站 iframe）的输入路由。
//
// 离屏窗口的 sendInputEvent 与页面级 CDP 输入都只交给主页面所在的进程，不做跨进程的命中分发：点在这种帧上，
// 外层页面只看到「点在 iframe 元素上」，帧里什么都收不到。这里自己命中一次，落点在独立进程的帧里就换成帧内坐标、
// 发到那个帧自己的 CDP 会话；其余一律交还 passThrough（调用方原来的发送方式）。
//
// 时序上的三条约束，都来自「帧里的脚本可以卡住任意久」：
//  - 派发只管按序发出，不等回包：否则一个卡住的广告框会让用户连主页面都点不了；
//  - 只有按键要等上一次按下把焦点换过去（抢先发会把字打进原来那个帧）：按在帧里等回包，按在主页面上没有回包、
//    等焦点离开别的进程；等不到就按时放行；
//  - 命中有总时限，到点就投给已经走到的那一层；连续滚动不逐次等命中。
//
// 不依赖 Electron：send(method, params, sessionId) → Promise 与 remoteFocus()（焦点是否在别的进程的帧里）由调用方注入，方便单测。

// 命中结果。toLocal：可视视口坐标 → 这一层的坐标；toInput：事件坐标 → 发给这一层会话的坐标（算上双指放大）
const PAGE = Object.freeze({ sessionId: '', path: [], toLocal: (x, y) => ({ x, y }) });
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] };
const MAX_DEPTH = 8;
// 滚轮间隔、位移都在这以内算同一段滚动
const SCROLL_GAP_MS = 150;
const SCROLL_DRIFT = 8;
const FOCUS_POLL_MS = 8;
const EDGE = 0.001; // 逆变换的浮点误差：正好落在内容框左上角的点不该被判成边框

const BUTTON_BIT = { left: 1, right: 2, middle: 4 };
const MODIFIER_BIT = { alt: 1, control: 2, meta: 4, shift: 8 };
const HELD_BIT = { leftButtonDown: 1, rightButtonDown: 2, middleButtonDown: 4 };
const bitsOf = (table, names) => (names || []).reduce((bits, name) => bits | (table[name] || 0), 0);
const cdpModifiers = (modifiers) => bitsOf(MODIFIER_BIT, modifiers);

const POINTER_TYPE = {
  mouseDown: ['down', 'mousePressed'], mouseUp: ['up', 'mouseReleased'], mouseMove: ['move', 'mouseMoved'],
  mouseEnter: ['move', 'mouseMoved'], mouseLeave: ['leave', 'mouseMoved'], mouseWheel: ['wheel', 'mouseWheel'],
};
const CDP_KIND = { mousePressed: 'down', mouseReleased: 'up', mouseMoved: 'move', mouseWheel: 'wheel' };

// sendInputEvent 的事件 → { kind, x, y, button, buttons, params（CDP 形状）, windowPixels }
// windowPixels：坐标是窗口像素。双指放大后它与 CDP 的坐标（页面像素）不再是一回事。
function readPointer(ev) {
  const [kind, type] = POINTER_TYPE[ev.type] || ['move', 'mouseMoved'];
  const base = { type, x: ev.x, y: ev.y, modifiers: cdpModifiers(ev.modifiers) };
  if (kind === 'wheel') {
    // sendInputEvent 向上、向左为正，CDP 相反
    return { kind, x: ev.x, y: ev.y, windowPixels: true, params: { ...base, button: 'none', buttons: 0, deltaX: 0 - (ev.deltaX || 0), deltaY: 0 - (ev.deltaY || 0) } };
  }
  let buttons = bitsOf(HELD_BIT, ev.modifiers);
  let button = ev.button || 'left';
  if (kind === 'down') buttons |= BUTTON_BIT[button] || 0;
  else if (kind === 'up') buttons &= ~(BUTTON_BIT[button] || 0);
  else button = Object.keys(BUTTON_BIT).find((name) => buttons & BUTTON_BIT[name]) || 'none';
  const clickCount = kind === 'down' || kind === 'up' ? ev.clickCount || 1 : 0;
  return { kind, x: ev.x, y: ev.y, windowPixels: true, button, buttons, params: { ...base, button, buttons, clickCount } };
}

// Input.dispatchMouseEvent 的参数。buttons 没带时保持 undefined：不知道有没有按着，不能当成「都松开了」。
function readMouse(params) {
  return { kind: CDP_KIND[params.type] || 'move', x: Number(params.x), y: Number(params.y), button: params.button || 'left', buttons: params.buttons, params };
}

// 帧元素的盒模型 → 视口坐标到帧内坐标的换算。退化的盒子返回 null。
// 按四个角算（投影逆变换），缩放、旋转、3D 透视都在内；没有透视时 g、h 为 0，就是普通的仿射逆变换。
function frameTransform(model) {
  const [ax, ay, bx, by, cx, cy, dx, dy] = model.border;
  // 盒模型的宽高取整过。差不到 1px 就当作没有缩放，否则宽 1000.4 的帧右侧会偏出近半个像素。
  const sizeOf = (ex, ey, size) => { const length = Math.hypot(ex, ey); return Math.abs(length - size) < 1 ? length : size; };
  const width = sizeOf(bx - ax, by - ay, model.width), height = sizeOf(dx - ax, dy - ay, model.height);
  // 对边不平行的那部分（远处的边更短）
  const ex = bx - cx, ey = by - cy, fx = dx - cx, fy = dy - cy, sx = ax - bx + cx - dx, sy = ay - by + cy - dy;
  const den = ex * fy - fx * ey;
  const g = (sx * fy - fx * sy) / den / width, h = (ex * sy - sx * ey) / den / height;
  const ux = (bx - ax) / width, uy = (by - ay) / width, vx = (dx - ax) / height, vy = (dy - ay) / height;
  const fromBorder = (x, y) => {
    const px = ux + g * (bx - x), py = uy + g * (by - y), qx = vx + h * (dx - x), qy = vy + h * (dy - y);
    const det = px * qy - py * qx, rx = x - ax, ry = y - ay;
    return { x: (rx * qy - ry * qx) / det, y: (px * ry - py * rx) / det };
  };
  if (!(Math.abs(den) > 1e-9) || !(Math.abs(ux * vy - uy * vx) > 1e-9)) return null;
  const from = fromBorder(model.content[0], model.content[1]), to = fromBorder(model.content[4], model.content[5]);
  return {
    toLocal: (x, y) => { const p = fromBorder(x, y); return { x: p.x - from.x, y: p.y - from.y }; },
    contains: ({ x, y }) => x >= -EDGE && y >= -EDGE && x < to.x - from.x && y < to.y - from.y,
  };
}

const attempt = (run) => { try { return Promise.resolve(run()); } catch (error) { return Promise.reject(error); } };

// 等 promise 落定，最多 ms 毫秒；成败都算落定。返回 true = 等到了。
function settledWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => { clearTimeout(timer); resolve(true); };
    promise.then(done, done);
  });
}

// 顺序队列：prepare(task) 返回 null 就立即执行 run，否则等它有了结果再执行；后来的排在后面。
// 队列空着时整个过程是同步的——没有要等的东西，就不改变原来的时序。
function enqueue(lane, prepare, run, extra) {
  const task = { prepare, run, ...extra };
  task.done = new Promise((resolve, reject) => { task.resolve = resolve; task.reject = reject; });
  lane.push(task);
  if (lane.length === 1) drain(lane);
  return task.done;
}

function drain(lane) {
  while (lane.length) {
    const wait = lane[0].prepare(lane[0]);
    if (wait) {
      void wait.then((value) => { finish(lane, value); drain(lane); });
      return;
    }
    finish(lane, null);
  }
}

function finish(lane, value) {
  const task = lane.shift();
  attempt(() => task.run(value, task)).then(task.resolve, task.reject);
}

function createOopifInput({ send, onError = () => {}, remoteFocus = () => false, hitTimeoutMs = 300, keyWaitMs = 250, hoverWaitMs = 300 }) {
  const sessions = new Map(); // sessionId → { targetId, parent, pending: Set<结掉还没回包的派发> }
  // 画布与 CDP 代理各一份：用户和 agent 会同时操作同一页，共用锁定会互相抢走松开。
  // lock = { target, held: Set<按键> }，touch = { target, held: Set<触点 id> }，press = 最近一次还没把焦点换过去的按下，
  // scroll = 当前这段滚动的落点 { target, x, y, checking }，wheelAt = 上一个滚轮到达的时刻
  const sources = new Map();
  const hover = { path: [], next: null, busy: false, epoch: 0 };
  let started = false, disposed = false, epoch = 0;

  const report = (error) => { onError(error?.message || String(error)); };
  const call = (method, params, sessionId) => attempt(() => send(method, params, sessionId || undefined));
  const hasFrames = () => sessions.size > 0;

  function sourceOf(name) {
    if (!sources.has(name)) sources.set(name, { lane: [], wheels: [], lock: null, touch: null, press: null, scroll: null, wheelAt: -Infinity });
    return sources.get(name);
  }

  // ── 会话表 ──────────────────────────────────────────────────────────────
  // 重复调用无副作用；debugger 被摘掉（reset）或上次失败之后再调会重新附着。
  function start() {
    if (started || disposed) return;
    started = true;
    const mine = epoch;
    call('Target.setAutoAttach', AUTO_ATTACH).catch((error) => {
      if (mine === epoch) started = false;
      report(error);
    });
  }

  // 返回 true = 子会话那一路的事件，页面级的客户端不该看到
  function handleEvent(method, params, sessionId) {
    if (method === 'Target.attachedToTarget' && !disposed) {
      const { sessionId: id, targetInfo } = params;
      sessions.set(id, { targetId: targetInfo.targetId, parent: sessionId || '', pending: new Set() });
      // 自动附着只管直接的子帧，更深一层要由子会话自己再开一次
      call('Target.setAutoAttach', AUTO_ATTACH, id).catch((error) => { if (sessions.has(id)) report(error); });
    } else if (method === 'Target.detachedFromTarget') {
      dropSession(params.sessionId);
    }
    return method.startsWith('Target.') || Boolean(sessionId);
  }

  function dropSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    for (const [child, { parent }] of sessions) if (parent === id) dropSession(child);
    hover.path = hover.path.filter((s) => s !== id);
    // 正按着的帧没了：剩下的移动和松开交还主页面
    for (const src of sources.values()) {
      for (const lock of [src.lock, src.touch]) if (lock?.target.sessionId === id) lock.target = PAGE;
    }
    for (const settle of session.pending) settle({});
  }

  // debugger 被摘掉：子会话全部作废，之后的事件走原路，直到再次 start()
  function reset() {
    epoch++;
    started = false;
    cancelHover();
    for (const id of [...sessions.keys()]) dropSession(id);
  }

  // 一个来源走了（远端连接断开）：它没松开的按下不再占着帧，否则别的来源在那个帧里的悬停一直被让开
  function release(source) {
    sources.delete(source);
  }

  function dispose() {
    disposed = true;
    reset();
  }

  // ── 逐层命中 ────────────────────────────────────────────────────────────
  // 双指放大后（可视视口比布局视口小）几处的口径不一样：盒模型与 CDP 输入都从可视视口左上角算起、单位是页面像素；
  // 命中用文档坐标，得加上可视视口在文档里的位置；窗口像素要先除以放大倍数；发进子会话的坐标会再被乘一遍，也要先除掉。
  async function frameAt(layer, x, y, windowPixels) {
    const { sessionId } = layer;
    // 这一层底下没有独立进程的帧就不用问它：少几次往返，也不必等一个可能正卡着的进程
    if (![...sessions.values()].some((s) => s.parent === sessionId)) return null;
    const { cssVisualViewport: view } = await call('Page.getLayoutMetrics', {}, sessionId);
    const scale = layer.scale || view.scale; // 放大的是整页，以顶层的为准
    const unit = windowPixels ? scale : 1;
    const at = layer.toLocal(x / unit, y / unit);
    // 命中只收整数；派发仍用小数
    const { backendNodeId } = await call('DOM.getNodeForLocation', { x: Math.round(at.x + view.pageX), y: Math.round(at.y + view.pageY) }, sessionId);
    const { node } = await call('DOM.describeNode', { backendNodeId }, sessionId);
    const child = node.frameId && [...sessions].findLast(([id, s]) => s.targetId === node.frameId && !layer.path.includes(id))?.[0];
    if (!child) return null;
    const { model } = await call('DOM.getBoxModel', { backendNodeId }, sessionId);
    const transform = frameTransform(model);
    // 边框和内边距属于外层页面
    if (!transform || !transform.contains(transform.toLocal(at.x, at.y))) return null;
    const toLocal = (px, py) => { const p = layer.toLocal(px, py); return transform.toLocal(p.x, p.y); };
    const toInput = (px, py) => { const p = toLocal(px / unit, py / unit); return { x: p.x / scale, y: p.y / scale }; };
    return { sessionId: child, path: [...layer.path, child], scale, toLocal, toInput };
  }

  // 落点所在的最里层会话；sessionId 为空 = 留在主页面。不会失败：命中途中出错（落点没有元素、帧正在换页）、
  // 超时或会话消失，都以已经走到且还在的那一层为准。expired = 没走完就到点了，结果只是权宜。
  async function probe({ x, y, windowPixels }) {
    const layers = [PAGE];
    let expired = false;
    const walk = async () => {
      while (layers.length <= MAX_DEPTH) {
        const next = await frameAt(layers.at(-1), x, y, windowPixels);
        if (!next || expired) return;
        layers.push(next);
      }
    };
    const finished = await settledWithin(walk(), hitTimeoutMs);
    expired = true;
    while (layers.length > 1 && !sessions.has(layers.at(-1).sessionId)) layers.pop();
    return { target: layers.at(-1), expired: !finished };
  }

  const locate = async (point) => (await probe(point)).target;

  // ── 派发 ────────────────────────────────────────────────────────────────
  // 会话中途消失时回 {}：帧已经不在，等不到真的回包
  function toFrame({ sessionId }, method, params) {
    const session = sessions.get(sessionId);
    return new Promise((resolve, reject) => {
      const settle = (result) => { session.pending.delete(settle); resolve(result); };
      session.pending.add(settle);
      call(method, params, sessionId).then(settle, (error) => { session.pending.delete(settle); reject(error); });
    });
  }

  const mouseToFrame = (target, n) => toFrame(target, 'Input.dispatchMouseEvent', { ...n.params, ...target.toInput(n.x, n.y) });

  function trackPress(src, reply) {
    const press = { reply };
    src.press = press;
    const clear = () => { if (src.press === press) src.press = null; };
    reply.then(clear, clear);
    return reply;
  }

  // 按在主页面上，而焦点还在别的进程的帧里：按键走哪条路看的就是焦点，得等它换回来。
  // 点的地方不抢焦点时它不会变，所以从按下起计时、到点作罢。
  function awaitFocusHome(src) {
    src.press = null;
    if (!remoteFocus()) return;
    const deadline = performance.now() + keyWaitMs;
    void trackPress(src, new Promise((resolve) => {
      const check = () => (remoteFocus() && performance.now() < deadline ? setTimeout(check, FOCUS_POLL_MS) : resolve());
      check();
    }));
  }

  function pressReply(src) {
    const { press } = src;
    if (!press) return null;
    return settledWithin(press.reply, keyWaitMs).then(() => { if (src.press === press) src.press = null; });
  }

  // ── 悬停 ────────────────────────────────────────────────────────────────
  // 移动照旧同步走原路，这里另外给命中的帧补一份。同时最多一个命中在途、只记最新的点：
  // 命中加派发要十几毫秒，逐个等会拖慢所有带跨站帧的普通页面。
  const lockedFrame = (id) => [...sources.values()].some((src) => src.lock?.target.sessionId === id);

  function setHover(path, modifiers = 0) {
    const keep = [];
    for (const id of hover.path) {
      if (path.includes(id)) continue;
      // 另一个来源正按着这个帧：报离开等于替它松了键，留到锁定解开后再清
      if (lockedFrame(id)) { keep.push(id); continue; }
      const params = { type: 'mouseMoved', x: -1, y: -1, button: 'none', buttons: 0, modifiers };
      toFrame({ sessionId: id }, 'Input.dispatchMouseEvent', params).catch(report);
    }
    hover.path = [...path, ...keep];
  }

  function cancelHover() {
    hover.epoch++;
    hover.next?.settle();
    hover.next = null;
  }

  function hoverAt(n) {
    if (!hasFrames()) return undefined;
    hover.next?.settle();
    return new Promise((settle) => {
      hover.next = { n, settle, epoch: hover.epoch };
      if (!hover.busy) void hoverLoop();
    });
  }

  async function hoverLoop() {
    hover.busy = true;
    while (hover.next) {
      const { n, settle, epoch: mine } = hover.next;
      hover.next = null;
      const target = await locate(n);
      let reply;
      // 命中途中按下了键：这次移动已经过时，补过去会让帧以为键松开了
      if (mine === hover.epoch) {
        setHover(target.path, n.params.modifiers);
        if (target.sessionId && !lockedFrame(target.sessionId)) reply = mouseToFrame(target, n).catch(report);
      }
      settle(reply);
    }
    hover.busy = false;
  }

  // ── 鼠标 ────────────────────────────────────────────────────────────────
  function route(n, ev, read, passThrough, src) {
    if (n.kind === 'wheel') return wheel(ev, read, passThrough, src);
    if (n.kind === 'down') cancelHover();
    const prepare = () => {
      if (n.kind !== 'down') return null;
      if (src.lock && !src.lock.held.has(n.button)) return null; // 已经按着别的键：跟着同一个目标
      src.lock = null; // 同一个键又按下 = 上次的松开丢了
      return hasFrames() ? locate(n) : null;
    };
    return enqueue(src.lane, prepare, (hit) => {
      if (n.kind === 'down') return press(n, ev, hit, passThrough, src);
      // 没按着键的移动或离开，说明松开丢了
      if (n.kind !== 'up' && n.buttons === 0) src.lock = null;
      const { lock } = src;
      if (n.kind === 'up' && lock) {
        lock.held.delete(n.button);
        if (!lock.held.size) src.lock = null;
      }
      if (lock?.target.sessionId) return n.kind === 'leave' ? undefined : mouseToFrame(lock.target, n);
      const passed = passThrough(ev);
      if (lock || n.kind === 'up') return passed;
      if (n.kind === 'leave') { cancelHover(); setHover([], n.params.modifiers); return passed; }
      const hovered = n.buttons ? undefined : hoverAt(n);
      // 等一等是为了让代理的调用方拿到回包时帧里已经处理完；帧卡住时不陪着等
      return hovered ? Promise.all([passed, settledWithin(hovered, hoverWaitMs)]).then(([result]) => result) : passed;
    });
  }

  // 按下即锁定：一直到松开都用这一次命中的会话与换算，拖出帧外也不换
  function press(n, ev, hit, passThrough, src) {
    src.lock ??= { target: hit || PAGE, held: new Set() };
    src.lock.held.add(n.button);
    const { target } = src.lock;
    setHover(target.path, n.params.modifiers);
    if (target.sessionId) return trackPress(src, mouseToFrame(target, n));
    awaitFocusHome(src);
    return passThrough(ev);
  }

  // 一段滚动只有开头那次等命中，后面的沿用上次的落点立即发出：命中要主页面的主线程回话，逐次等的话，
  // 页面里只要有一个广告框，主线程一忙整页滚动就跟着卡。沿用的同时在后台核对落点，内容滚走、换了目标的下一次跟上。
  // 帧里滚不动时浏览器会自己往外层传，不用先判断还能不能滚。
  function scrollTarget(task, read, src) {
    if (!hasFrames()) return null;
    const point = read(task.ev);
    const { scroll } = src;
    const known = scroll && (!scroll.target.sessionId || sessions.has(scroll.target.sessionId));
    if (known && task.continues && Math.hypot(point.x - scroll.x, point.y - scroll.y) <= SCROLL_DRIFT) {
      task.target = scroll.target;
      void recheck(scroll, point);
      return null;
    }
    return locate(point).then((target) => {
      src.scroll = { target, x: point.x, y: point.y, checking: false };
      return target;
    });
  }

  async function recheck(scroll, point) {
    if (scroll.checking) return;
    scroll.checking = true;
    const { target, expired } = await probe(point);
    scroll.checking = false;
    if (!expired) Object.assign(scroll, { target, x: point.x, y: point.y });
  }

  // 排队中的同方向滚动并成一次，命中慢的时候不至于越积越多。
  function wheel(ev, read, passThrough, src) {
    const now = performance.now();
    const continues = now - src.wheelAt < SCROLL_GAP_MS;
    src.wheelAt = now;
    const waiting = src.wheels.length > 1 ? src.wheels.at(-1) : null;
    const same = (a, b) => Math.sign(a || 0) === Math.sign(b || 0);
    if (waiting && same(waiting.ev.deltaX, ev.deltaX) && same(waiting.ev.deltaY, ev.deltaY)
      && String(waiting.ev.modifiers || '') === String(ev.modifiers || '')) {
      waiting.ev = { ...ev, deltaX: (waiting.ev.deltaX || 0) + (ev.deltaX || 0), deltaY: (waiting.ev.deltaY || 0) + (ev.deltaY || 0) };
      return waiting.done;
    }
    return enqueue(
      src.wheels,
      (task) => scrollTarget(task, read, src),
      (hit, task) => {
        const target = hit || task.target;
        return target?.sessionId ? mouseToFrame(target, read(task.ev)) : passThrough(task.ev);
      },
      { ev, continues },
    );
  }

  // ── 对外 ────────────────────────────────────────────────────────────────
  return {
    start,
    reset,
    release,
    dispose,
    handleEvent,
    hasFrames,
    // 画布上的鼠标与滚轮（sendInputEvent 的事件形状）。返回的 Promise 不会拒绝。
    pointer: (ev, passThrough, source = 'canvas') => route(readPointer(ev), ev, readPointer, passThrough, sourceOf(source)).catch(report),
    // 按键、插入文字、输入法组字：run 里再决定走哪条路——轮到它时焦点才是准的。返回的 Promise 不会拒绝。
    key: (run, source = 'canvas') => {
      const src = sourceOf(source);
      return enqueue(src.lane, () => pressReply(src), () => run()).catch(report);
    },
    // Input.dispatchMouseEvent 的参数；回包与报错照实返回
    mouse: (params, passThrough, source = 'cdp') => route(readMouse(params), params, readMouse, passThrough, sourceOf(source)),
    // Input.dispatchTouchEvent 的参数；第一个触点决定会话，锁到全部抬起
    touch: (params, passThrough, source = 'cdp') => touch(params, passThrough, sourceOf(source)),
  };

  function touch(params, passThrough, src) {
    const points = params.touchPoints || [];
    const ids = points.map((p, i) => p.id ?? i);
    const starting = params.type === 'touchStart';
    const prepare = () => {
      if (!starting) return null;
      if (src.touch && ids.some((id) => !src.touch.held.has(id))) return null; // 又落下一根手指
      src.touch = null;
      return hasFrames() && points.length ? locate({ x: Number(points[0].x), y: Number(points[0].y) }) : null;
    };
    return enqueue(src.lane, prepare, (hit) => {
      if (starting) {
        src.touch ??= { target: hit || PAGE, held: new Set() };
        for (const id of ids) src.touch.held.add(id);
      }
      const { target } = src.touch || { target: PAGE };
      const lifting = params.type === 'touchEnd' || params.type === 'touchCancel';
      if (src.touch && lifting) {
        for (const id of ids) src.touch.held.delete(id);
        if (!ids.length || !src.touch.held.size) src.touch = null;
      }
      // 轻点要到抬起才换焦点
      if (!target.sessionId) { if (starting || lifting) awaitFocusHome(src); return passThrough(params); }
      const touchPoints = points.map((p) => ({ ...p, ...target.toInput(Number(p.x), Number(p.y)) }));
      return trackPress(src, toFrame(target, 'Input.dispatchTouchEvent', { ...params, touchPoints }));
    });
  }
}

module.exports = { createOopifInput, cdpModifiers };
