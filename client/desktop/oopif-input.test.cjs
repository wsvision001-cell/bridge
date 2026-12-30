'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOopifInput, cdpModifiers } = require('./oopif-input.cjs');

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.01, `${message || ''} ${actual} ≉ ${expected}`);

// 假页面：每个会话一张文档，元素按从下到上的次序排。独立进程的帧 = 带 frameId 的元素，
// 帧里的内容放在 docs[frameId]。盒模型与 Chromium 一致：四边形是视口坐标，已含滚动与变换。
function box({ left, top, width, height, border = 2, padding = 0, scale = 1, deg = 0, ...rest }) {
  const cos = Math.cos(deg * Math.PI / 180) * scale, sin = Math.sin(deg * Math.PI / 180) * scale;
  const inset = border + padding;
  const at = (x, y) => [left + x * cos - y * sin, top + x * sin + y * cos];
  const inside = (x, y) => {
    const dx = x - left, dy = y - top, k = scale * scale;
    const lx = (dx * cos + dy * sin) / k, ly = (dy * cos - dx * sin) / k;
    return lx >= 0 && ly >= 0 && lx < width && ly < height;
  };
  const quad = (a, b, c, d) => [...at(a, b), ...at(c, b), ...at(c, d), ...at(a, d)];
  return {
    ...rest, width, height, inside,
    // 帧内坐标 → 视口坐标（未滚动时），给用例算落点
    point: (x, y) => at(inset + x, inset + y),
    border: quad(0, 0, width, height),
    content: quad(inset, inset, width - inset, height - inset),
  };
}

function fakePage(docs, options = {}) {
  const calls = [];
  const sessions = new Map([['', '']]); // sessionId → docs 的键
  const stuck = new Set();
  const page = { docs, calls, stuck, router: null, passed: [], errors: [], held: [] };
  const attached = new Set();
  const doc = (sessionId) => docs[sessions.get(sessionId || '')];
  const attach = (parent) => {
    for (const el of doc(parent)?.elements || []) {
      if (!el.frameId || el.inProcess || attached.has(el.frameId)) continue;
      attached.add(el.frameId);
      const sessionId = `S-${el.frameId}`;
      sessions.set(sessionId, el.frameId);
      page.router.handleEvent('Target.attachedToTarget', { sessionId, targetInfo: { targetId: el.frameId, type: 'iframe' }, waitingForDebugger: false }, parent);
    }
  };
  const answer = (method, params, sessionId) => {
    if (!sessions.has(sessionId)) throw new Error('Session with given id not found.');
    const { elements, scroll = [0, 0], visual = { offsetX: 0, offsetY: 0, scale: 1 } } = doc(sessionId);
    if (method === 'Target.setAutoAttach') { attach(sessionId); return {}; }
    if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { pageX: scroll[0], pageY: scroll[1], clientWidth: 1280, clientHeight: 900 }, cssVisualViewport: { ...visual, pageX: scroll[0] + visual.offsetX, pageY: scroll[1] + visual.offsetY } };
    if (method === 'DOM.getNodeForLocation') {
      if (!Number.isInteger(params.x) || !Number.isInteger(params.y)) throw new Error('Invalid parameters: int32 value expected');
      const index = elements.findLastIndex((el) => el.inside(params.x - scroll[0], params.y - scroll[1]) && (!el.pointerEventsNone || params.ignorePointerEventsNone));
      return { backendNodeId: index + 1 };
    }
    const el = elements[params.backendNodeId - 1];
    if (method === 'DOM.describeNode') return { node: { nodeName: el ? el.nodeName || (el.frameId ? 'IFRAME' : 'DIV') : 'BODY', ...(el?.frameId ? { frameId: el.frameId } : {}) } };
    // 四个角从可视视口左上角算起（没有乘放大倍数），宽高不受放大影响
    const seen = (corners) => corners.map((v, i) => v - (i % 2 ? visual.offsetY : visual.offsetX));
    if (method === 'DOM.getBoxModel') return { model: { width: el.width, height: el.height, border: seen(el.border), content: seen(el.content) } };
    return {};
  };
  page.send = (method, params = {}, sessionId = '') => {
    calls.push({ method, params, sessionId: sessionId || '' });
    if (stuck.has(sessionId || '') && method !== 'Target.setAutoAttach') return new Promise((resolve) => page.held.push(resolve));
    return new Promise((resolve, reject) => setImmediate(() => {
      try { resolve(answer(method, params, sessionId || '')); } catch (error) { reject(error); }
    }));
  };
  page.detach = (frameId) => {
    sessions.delete(`S-${frameId}`);
    attached.delete(frameId);
    page.router.handleEvent('Target.detachedFromTarget', { sessionId: `S-${frameId}`, targetId: frameId }, '');
  };
  page.pass = (ev) => { page.passed.push(ev); };
  // 派发出去的输入：[会话, 类型, x, y]
  page.sent = () => calls.filter((c) => c.method.startsWith('Input.')).map((c) => ({ sessionId: c.sessionId, ...c.params }));
  page.hits = () => calls.filter((c) => c.method === 'DOM.getNodeForLocation');
  page.router = createOopifInput({ send: page.send, onError: (m) => page.errors.push(m), ...options });
  page.start = async () => {
    page.router.start();
    await tick(20);
    // 机器忙时定时器可能抢在回包前面到点；再让出几轮，逐层附着才一定走完
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
    calls.length = 0;
  };
  return page;
}

const frame = box({ left: 360, top: 100, width: 304, height: 204, frameId: 'SB' });
const simple = (extra = {}) => ({ '': { elements: [frame], ...extra }, SB: { elements: [] } });
const mouse = (type, x, y, extra = {}) => ({ type, x, y, button: 'left', clickCount: 1, modifiers: type === 'mouseDown' ? ['leftButtonDown'] : [], ...extra });
const DRAG = { modifiers: ['leftButtonDown'] };

test('点独立进程的帧：按下与松开都进子会话，坐标是帧内坐标，页面会话收不到', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await page.router.pointer(mouse('mouseUp', 442, 142), page.pass);
  assert.deepEqual(page.sent(), [
    { sessionId: 'S-SB', type: 'mousePressed', x: 80, y: 40, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 },
    { sessionId: 'S-SB', type: 'mouseReleased', x: 80, y: 40, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 },
  ]);
  assert.deepEqual(page.passed, []);
});

test('没有独立进程的帧：同步走原路，一次 CDP 都不发', async () => {
  const page = fakePage({ '': { elements: [box({ left: 0, top: 0, width: 300, height: 200, frameId: 'SAME', inProcess: true })] } });
  await page.start();
  const events = [mouse('mouseDown', 50, 50), mouse('mouseMove', 60, 50, DRAG), mouse('mouseUp', 60, 50), mouse('mouseMove', 70, 50),
    { type: 'mouseWheel', x: 50, y: 50, deltaX: 0, deltaY: -40, modifiers: [] }, mouse('mouseLeave', 0, 0)];
  events.forEach((ev, i) => { page.router.pointer(ev, page.pass); assert.equal(page.passed.length, i + 1); });
  let keyed = false;
  page.router.key(() => { keyed = true; });
  assert.equal(keyed, true);
  await tick(20);
  assert.deepEqual(page.passed, events);
  assert.deepEqual(page.calls, []);
});

test('start 重复调用只发一次自动附着；失败后可以重来', async () => {
  const page = fakePage(simple());
  page.router.start();
  page.router.start();
  await tick(20);
  page.router.start();
  const root = page.calls.filter((c) => c.method === 'Target.setAutoAttach' && !c.sessionId);
  assert.equal(root.length, 1);
  assert.deepEqual(root[0].params, { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] });
  assert.equal(page.calls.filter((c) => c.method === 'Target.setAutoAttach' && c.sessionId === 'S-SB').length, 1);

  let fail = true, tries = 0;
  const router = createOopifInput({ send: async () => { tries++; if (fail) throw new Error('not attached'); return {}; } });
  router.start(); await tick();
  fail = false;
  router.start(); await tick();
  router.start(); await tick();
  assert.equal(tries, 2);
});

test('会话事件：自己的事件返回 true，别的返回 false', async () => {
  const page = fakePage(simple());
  await page.start();
  assert.equal(page.router.hasFrames(), true);
  assert.equal(page.router.handleEvent('Page.frameNavigated', {}, ''), false);
  assert.equal(page.router.handleEvent('Runtime.consoleAPICalled', {}, 'S-SB'), true);
  assert.equal(page.router.handleEvent('Target.targetInfoChanged', {}, ''), true);
  page.detach('SB');
  assert.equal(page.router.hasFrames(), false);
});

test('页面滚动过：命中加滚动量，换算不加；帧自己滚动过也不影响帧内坐标', async () => {
  const page = fakePage({ '': { elements: [frame], scroll: [0, 60.4] }, SB: { elements: [], scroll: [0, 300] } });
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  assert.deepEqual([page.hits()[0].params.x, page.hits()[0].params.y], [442, 202]);
  assert.deepEqual([page.sent()[0].x, page.sent()[0].y], [80, 40]);
});

test('小数坐标：命中用整数，派发保留小数', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.mouse({ type: 'mousePressed', x: 442.5, y: 142.25, button: 'left', clickCount: 1 }, page.pass);
  assert.ok(page.hits().every((c) => Number.isInteger(c.params.x) && Number.isInteger(c.params.y)));
  assert.equal(page.sent()[0].sessionId, 'S-SB');
  near(page.sent()[0].x, 80.5); near(page.sent()[0].y, 40.25);
});

test('缩放旋转过的帧、两层嵌套：坐标误差小于 0.01', async () => {
  const rot = box({ left: 700, top: 100, width: 304, height: 204, scale: 0.8, deg: 8, frameId: 'ROT' });
  const inner = box({ left: 20, top: 30, width: 200, height: 120, border: 1, padding: 3, deg: -5, frameId: 'IN' });
  const page = fakePage({ '': { elements: [rot] }, ROT: { elements: [inner] }, IN: { elements: [] } });
  await page.start();
  const [px, py] = rot.point(...inner.point(60, 30));
  await page.router.pointer(mouse('mouseDown', px, py), page.pass);
  assert.equal(page.sent()[0].sessionId, 'S-IN');
  near(page.sent()[0].x, 60); near(page.sent()[0].y, 30);

  await page.router.pointer(mouse('mouseUp', px, py), page.pass);
  const [qx, qy] = rot.point(250, 180);
  await page.router.pointer(mouse('mouseDown', qx, qy), page.pass);
  const last = page.sent().findLast((c) => c.type === 'mousePressed');
  assert.equal(last.sessionId, 'S-ROT');
  near(last.x, 250); near(last.y, 180);
});

test('盒宽是取整过的：不把小数宽度的帧当成缩放过', async () => {
  const wide = box({ left: 0, top: 0, width: 1000.4, height: 200, border: 0, frameId: 'SB' });
  wide.width = 1000;
  const page = fakePage({ '': { elements: [wide] }, SB: { elements: [] } });
  await page.start();
  await page.router.pointer(mouse('mouseDown', 900, 20), page.pass);
  near(page.sent()[0].x, 900);
});

test('盖在帧上的元素挡得住点击；pointer-events:none 的装饰层挡不住', async () => {
  const cover = box({ left: 360, top: 100, width: 304, height: 204, border: 0 });
  const page = fakePage({ '': { elements: [frame, cover] }, SB: { elements: [] } });
  await page.start();
  const ev = mouse('mouseDown', 442, 142);
  await page.router.pointer(ev, page.pass);
  assert.deepEqual(page.passed, [ev]);
  assert.deepEqual(page.sent(), []);

  const seeThrough = fakePage({ '': { elements: [frame, { ...cover, pointerEventsNone: true }] }, SB: { elements: [] } });
  await seeThrough.start();
  await seeThrough.router.pointer(ev, seeThrough.pass);
  assert.equal(seeThrough.sent()[0].sessionId, 'S-SB');
});

test('点在帧的边框或内边距上：留在外层', async () => {
  const padded = box({ left: 100, top: 100, width: 300, height: 200, border: 2, padding: 10, frameId: 'SB' });
  const page = fakePage({ '': { elements: [padded] }, SB: { elements: [] } });
  await page.start();
  for (const [x, y] of [[101, 150], [105, 150], [150, 101], [398, 150], [392, 150], [150, 295]]) {
    await page.router.pointer(mouse('mouseDown', x, y), page.pass);
    await page.router.pointer(mouse('mouseUp', x, y), page.pass);
  }
  assert.equal(page.passed.length, 12);
  assert.deepEqual(page.sent(), []);
  await page.router.pointer(mouse('mouseDown', 112, 112), page.pass);
  assert.deepEqual([page.sent()[0].x, page.sent()[0].y], [0, 0]);
});

test('object 这类非 IFRAME 的帧元素同样进得去', async () => {
  const page = fakePage({ '': { elements: [{ ...frame, nodeName: 'OBJECT' }] }, SB: { elements: [] } });
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  assert.equal(page.sent()[0].sessionId, 'S-SB');
});

test('帧里按下、拖到帧外再松开：全程同一会话，移动不再命中也不发给主页面', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  const hits = page.hits().length;
  await page.router.pointer(mouse('mouseMove', 900, 20, DRAG), page.pass);
  await page.router.pointer(mouse('mouseUp', 900, 20), page.pass);
  assert.deepEqual(page.sent().map((c) => [c.sessionId, c.type, c.x, c.y, c.button, c.buttons]), [
    ['S-SB', 'mousePressed', 80, 40, 'left', 1],
    ['S-SB', 'mouseMoved', 538, -82, 'left', 1],
    ['S-SB', 'mouseReleased', 538, -82, 'left', 0],
  ]);
  assert.equal(page.hits().length, hits);
  assert.deepEqual(page.passed, []);
});

test('主页面上按下、拖过帧：全部同步走原路，不探测悬停', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseDown', 100, 400), page.pass);
  const calls = page.calls.length;
  page.router.pointer(mouse('mouseMove', 442, 142, DRAG), page.pass);
  assert.equal(page.passed.length, 2);
  page.router.pointer(mouse('mouseUp', 442, 142), page.pass);
  assert.equal(page.passed.length, 3);
  await tick(20);
  assert.equal(page.calls.length, calls);
});

test('两个键先后按下：锁到最后一个键松开为止', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await page.router.pointer(mouse('mouseDown', 900, 20, { button: 'right', modifiers: ['leftButtonDown', 'rightButtonDown'] }), page.pass);
  await page.router.pointer(mouse('mouseUp', 900, 20, { modifiers: ['rightButtonDown'] }), page.pass);
  await page.router.pointer(mouse('mouseUp', 900, 20, { button: 'right' }), page.pass);
  assert.deepEqual(page.sent().map((c) => [c.type, c.button, c.buttons]), [
    ['mousePressed', 'left', 1], ['mousePressed', 'right', 3], ['mouseReleased', 'left', 2], ['mouseReleased', 'right', 0],
  ]);
  await page.router.pointer(mouse('mouseDown', 900, 20), page.pass);
  assert.equal(page.passed.length, 1);
});

test('松开丢了：下一次没按着键的移动、或同一个键再次按下，都会解开锁定', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await page.router.pointer(mouse('mouseDown', 900, 20), page.pass);
  assert.equal(page.passed.length, 1);
  await page.router.pointer(mouse('mouseUp', 900, 20), page.pass);
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await page.router.pointer(mouse('mouseMove', 900, 20), page.pass);
  assert.equal(page.passed.at(-1).type, 'mouseMove');
});

test('按下还没命中出来：后到的移动、松开、按键排在它后面，按序放行', async () => {
  const page = fakePage(simple());
  await page.start();
  const order = [];
  const send = page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  page.router.pointer(mouse('mouseMove', 443, 142, DRAG), page.pass);
  page.router.pointer(mouse('mouseUp', 443, 142), page.pass);
  const keyed = page.router.key(() => { order.push(page.sent().map((c) => c.type)); });
  assert.deepEqual(page.sent(), []);
  await Promise.all([send, keyed]);
  assert.deepEqual(order, [['mousePressed', 'mouseMoved', 'mouseReleased']]);
  assert.deepEqual(page.passed, []);
});

test('有独立进程的帧时，移动仍同步走原路；悬停只补给命中的帧，进出各一次', async () => {
  const page = fakePage(simple());
  await page.start();
  for (const x of [440, 441, 442, 443, 444]) {
    const before = page.passed.length;
    page.router.pointer(mouse('mouseMove', x, 142), page.pass);
    assert.equal(page.passed.length, before + 1);
  }
  await tick(30);
  assert.equal(page.hits().length, 2, '同时最多一个命中在途，中间的点跳过');
  assert.deepEqual(page.sent().map((c) => [c.sessionId, c.type, c.x, c.button, c.buttons]), [['S-SB', 'mouseMoved', 78, 'none', 0], ['S-SB', 'mouseMoved', 82, 'none', 0]]);

  page.calls.length = 0;
  page.router.pointer(mouse('mouseMove', 100, 500), page.pass);
  await tick(20);
  page.router.pointer(mouse('mouseMove', 101, 500), page.pass);
  await tick(20);
  assert.deepEqual(page.sent().map((c) => [c.sessionId, c.type, c.x, c.y]), [['S-SB', 'mouseMoved', -1, -1]]);
});

test('指针离开画布：帧里的悬停也清掉', async () => {
  const page = fakePage(simple());
  await page.start();
  page.router.pointer(mouse('mouseMove', 442, 142), page.pass);
  await tick(20);
  page.calls.length = 0;
  await page.router.pointer(mouse('mouseLeave', 0, 0), page.pass);
  assert.deepEqual(page.sent().map((c) => [c.x, c.y]), [[-1, -1]]);
  assert.equal(page.passed.at(-1).type, 'mouseLeave');
});

test('嵌套帧：指针从外层帧进到里层帧，外层帧不算离开', async () => {
  const outer = box({ left: 0, top: 0, width: 400, height: 400, border: 0, frameId: 'OUT' });
  const inner = box({ left: 100, top: 100, width: 200, height: 200, border: 0, frameId: 'IN' });
  const page = fakePage({ '': { elements: [outer] }, OUT: { elements: [inner] }, IN: { elements: [] } });
  await page.start();
  for (const at of [50, 150, 500]) { page.router.pointer(mouse('mouseMove', at, at), page.pass); await tick(20); }
  assert.deepEqual(page.sent().map((c) => [c.sessionId, c.x]), [['S-OUT', 50], ['S-IN', 50], ['S-OUT', -1], ['S-IN', -1]]);
});

test('按下抢在悬停命中之前：迟到的悬停不再派发，免得帧以为键已松开', async () => {
  const page = fakePage(simple());
  await page.start();
  page.router.pointer(mouse('mouseMove', 442, 142), page.pass);
  page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await tick(30);
  assert.deepEqual(page.sent().map((c) => c.type), ['mousePressed']);
});

test('滚轮进命中的帧，方向取反；没命中帧的走原路', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer({ type: 'mouseWheel', x: 442, y: 142, deltaX: 5, deltaY: -40, modifiers: ['shift'] }, page.pass);
  assert.deepEqual(page.sent(), [{ sessionId: 'S-SB', type: 'mouseWheel', x: 80, y: 40, button: 'none', buttons: 0, deltaX: -5, deltaY: 40, modifiers: 8 }]);
  const ev = { type: 'mouseWheel', x: 50, y: 500, deltaX: 0, deltaY: -40, modifiers: [] };
  await page.router.pointer(ev, page.pass);
  assert.deepEqual(page.passed, [ev]);
});

test('滚轮积压时同方向合并，反方向与换了修饰键的不合并', async () => {
  const page = fakePage(simple());
  await page.start();
  const wheel = (deltaY, modifiers = []) => page.router.pointer({ type: 'mouseWheel', x: 442, y: 142, deltaX: 0, deltaY, modifiers }, page.pass);
  await Promise.all([wheel(-10), wheel(-20), wheel(-30), wheel(5), wheel(5, ['shift'])]);
  assert.deepEqual(page.sent().map((c) => c.deltaY), [10, 50, -5, -5]);
});

const roll = (page, x = 442, y = 142) => page.router.pointer({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: -10, modifiers: [] }, page.pass);

test('连续滚动只等开头那次命中：主页面忙着，后面的滚轮照样立即发出', async () => {
  const page = fakePage(simple(), { hitTimeoutMs: 40 });
  await page.start();
  await roll(page);
  page.stuck.add('');
  for (let i = 1; i <= 5; i++) { void roll(page, 442 + (i % 2)); assert.equal(page.sent().length, 1 + i); }
  assert.ok(page.sent().every((c) => c.sessionId === 'S-SB'));
  // 核对没有结果（主页面还卡着）：不能拿超时当成「落点在主页面」
  await tick(60);
  void roll(page);
  assert.equal(page.sent().length, 7);
  assert.deepEqual(page.passed, []);
});

test('主页面空白处连续滚动：第一下之后同步走原路', async () => {
  const page = fakePage(simple(), { hitTimeoutMs: 40 });
  await page.start();
  page.stuck.add('');
  await roll(page, 50, 500);
  for (let i = 2; i <= 5; i++) { void roll(page, 50, 500); assert.equal(page.passed.length, i); }
});

test('连续滚动时后台核对落点：帧滑走之后滚轮跟着换目标', async () => {
  const page = fakePage(simple());
  await page.start();
  await roll(page);
  const docs = page.docs['']; docs.elements = [];
  void roll(page);
  assert.equal(page.sent().length, 2, '核对不挡这一下');
  await tick(20);
  void roll(page);
  assert.deepEqual([page.sent().length, page.passed.length], [2, 1]);
});

test('停下一阵、指针挪开、帧消失：都重新命中，不沿用旧落点', async () => {
  const other = box({ left: 700, top: 100, width: 304, height: 204, frameId: 'OK' });
  const page = fakePage({ '': { elements: [frame, other] }, SB: { elements: [] }, OK: { elements: [] } });
  await page.start();
  await roll(page);
  await roll(page, 782);
  assert.equal(page.sent().at(-1).sessionId, 'S-OK');
  page.detach('OK');
  page.docs[''].elements = [frame];
  await roll(page, 782);
  assert.equal(page.passed.length, 1);
  await roll(page);
  await tick(200);
  const hits = page.hits().length;
  const rolled = roll(page);
  assert.equal(page.sent().filter((c) => c.sessionId === 'S-SB').length, 2, '隔久了：先命中再发');
  await rolled;
  assert.equal(page.hits().length, hits + 1);
});

test('从别的进程的帧点回主页面：按键等焦点离开那个帧；点了不抢焦点的地方则到点放行', async () => {
  let remote = true;
  const page = fakePage(simple(), { keyWaitMs: 80, remoteFocus: () => remote });
  await page.start();
  await page.router.pointer(mouse('mouseDown', 50, 500), page.pass);
  void page.router.pointer(mouse('mouseUp', 50, 500), page.pass);
  const typed = [];
  page.router.key(() => typed.push(remote));
  const last = page.router.key(() => typed.push(remote));
  assert.equal(page.passed.length, 2, '松开不跟着等');
  await tick(20);
  assert.deepEqual(typed, []);
  remote = false;
  await last;
  assert.deepEqual(typed, [false, false]);

  remote = true;
  await page.router.pointer(mouse('mouseDown', 50, 500), page.pass);
  await page.router.key(() => typed.push('到点'));
  page.router.key(() => typed.push('不再等'));
  assert.deepEqual(typed.slice(2), ['到点', '不再等']);

  // 时限从按下起算：点完停一阵再打字，不另等一轮
  await page.router.pointer(mouse('mouseDown', 50, 500), page.pass);
  await tick(200);
  page.router.key(() => typed.push('停过一阵'));
  assert.equal(typed.at(-1), '停过一阵');

  await page.router.touch({ type: 'touchStart', touchPoints: [{ x: 50, y: 500 }] }, page.pass);
  await page.router.touch({ type: 'touchEnd', touchPoints: [] }, page.pass);
  const tapped = page.router.key(() => typed.push(remote), 'cdp');
  assert.equal(typed.length, 5);
  remote = false;
  await tapped;
  assert.equal(typed.at(-1), false);
});

test('双指放大过：落点按可视视口换算；画布给的是窗口像素，代理给的是页面像素', async () => {
  // 放大 4 倍、可视区从 (328,88) 开始：页面像素 (60,60) 看到的是布局视口的 (388,148)
  const page = fakePage(simple({ visual: { offsetX: 328, offsetY: 88, scale: 4 } }));
  await page.start();
  const down = { type: 'mousePressed', x: 60, y: 60, button: 'left', clickCount: 1 };
  await page.router.mouse(down, page.pass);
  await page.router.mouse({ ...down, type: 'mouseReleased' }, page.pass);
  await page.router.pointer(mouse('mouseDown', 240, 240), page.pass);
  await page.router.pointer(mouse('mouseUp', 240, 240), page.pass);
  // 帧内 (26,46)；子会话收到坐标后会自己再乘一遍放大倍数
  assert.deepEqual(page.sent().map((c) => [c.sessionId, c.x, c.y]), Array(4).fill(['S-SB', 6.5, 11.5]));
  // 没算偏移时会误判进帧的点：实际看到的是帧右边的空白
  await page.router.mouse({ ...down, x: 400, y: 142 }, page.pass);
  assert.equal(page.passed.length, 1);
});

test('带透视的帧：按四个角换算，不当成平行四边形', async () => {
  // 右边离得近：左边高 100、右边高 200。帧内 (100,50) 落在两条对角线的交点上
  const near3d = { width: 200, height: 100, frameId: 'SB', inside: () => true, border: [0, 50, 200, 0, 200, 200, 0, 150], content: [0, 50, 200, 0, 200, 200, 0, 150] };
  const page = fakePage({ '': { elements: [near3d] }, SB: { elements: [] } });
  await page.start();
  await page.router.mouse({ type: 'mousePressed', x: 200 / 3, y: 100, button: 'left', clickCount: 1 }, page.pass);
  near(page.sent()[0].x, 100); near(page.sent()[0].y, 50);
});

test('帧里卡住不回包：后面点主页面、点别的帧都照常发出', async () => {
  const other = box({ left: 700, top: 100, width: 304, height: 204, frameId: 'OK' });
  const page = fakePage({ '': { elements: [frame, other] }, SB: { elements: [] }, OK: { elements: [] } });
  await page.start();
  page.stuck.add('S-SB');
  let replied = false;
  void page.router.pointer(mouse('mouseDown', 442, 142), page.pass).then(() => { replied = true; });
  void page.router.pointer(mouse('mouseUp', 442, 142), page.pass);
  await page.router.pointer(mouse('mouseDown', 100, 500), page.pass);
  await page.router.pointer(mouse('mouseUp', 100, 500), page.pass);
  await page.router.pointer(mouse('mouseDown', 782, 142), page.pass);
  assert.equal(replied, false);
  assert.deepEqual(page.passed.map((e) => e.type), ['mouseDown', 'mouseUp']);
  assert.equal(page.sent().at(-1).sessionId, 'S-OK');
});

test('悬停补发到卡住的帧：代理的移动到点就回，不陪着等', async () => {
  const page = fakePage(simple(), { hoverWaitMs: 60 });
  await page.start();
  page.stuck.add('S-SB');
  const started = Date.now();
  assert.equal(await page.router.mouse({ type: 'mouseMoved', x: 442, y: 142 }, async () => 'page'), 'page');
  assert.ok(Date.now() - started < 1000);
  assert.equal(page.sent().at(-1).sessionId, 'S-SB');
});

test('里层命中卡住：到点就投给已经走到的那一层；主页面卡住则走原路', async () => {
  const outer = box({ left: 0, top: 0, width: 400, height: 400, border: 0, frameId: 'OUT' });
  const inner = box({ left: 100, top: 100, width: 200, height: 200, border: 0, frameId: 'IN' });
  const page = fakePage({ '': { elements: [outer] }, OUT: { elements: [inner] }, IN: { elements: [] } }, { hitTimeoutMs: 40 });
  await page.start();
  page.stuck.add('S-OUT');
  void page.router.pointer(mouse('mouseDown', 150, 150), page.pass);
  await tick(80);
  assert.deepEqual(page.sent().map((c) => [c.sessionId, c.type, c.x]), [['S-OUT', 'mousePressed', 150]]);
  void page.router.pointer(mouse('mouseUp', 150, 150), page.pass);

  page.stuck.add('');
  const ev = mouse('mouseDown', 150, 150);
  await page.router.pointer(ev, page.pass);
  assert.deepEqual(page.passed, [ev]);
});

test('命中途中帧没了：退回仍在的那一层，不抛错、不丢事件', async () => {
  const page = fakePage(simple());
  await page.start();
  const pressed = page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  page.detach('SB');
  await pressed;
  assert.deepEqual(page.sent(), []);
  assert.equal(page.passed.length, 1);
});

test('按住时帧被移除：没回的派发立即结掉，之后的移动与松开交还主页面', async () => {
  const page = fakePage(simple());
  await page.start();
  page.stuck.add('S-SB');
  const pressed = page.router.mouse({ type: 'mousePressed', x: 442, y: 142, button: 'left', buttons: 1, clickCount: 1 }, page.pass);
  await tick(20);
  assert.equal(page.sent().length, 1);
  page.detach('SB');
  assert.deepEqual(await pressed, {});
  const up = { type: 'mouseReleased', x: 442, y: 142, button: 'left', buttons: 0, clickCount: 1 };
  await page.router.mouse(up, page.pass);
  assert.deepEqual(page.passed, [up]);
});

test('外层帧被移除：里层帧的会话一并作废', async () => {
  const outer = box({ left: 0, top: 0, width: 400, height: 400, border: 0, frameId: 'OUT' });
  const inner = box({ left: 100, top: 100, width: 200, height: 200, border: 0, frameId: 'IN' });
  const page = fakePage({ '': { elements: [outer] }, OUT: { elements: [inner] }, IN: { elements: [] } });
  await page.start();
  page.detach('OUT');
  assert.equal(page.router.hasFrames(), false);
});

test('按键等上一次帧内按下的回包；等不到就按时放行，且只等一次', async () => {
  const page = fakePage(simple(), { keyWaitMs: 60 });
  await page.start();
  page.stuck.add('S-SB');
  void page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await tick(20);
  const typed = [];
  const first = page.router.key(() => typed.push('a'));
  page.router.key(() => typed.push('b'));
  assert.deepEqual(typed, []);
  page.held.shift()({});
  await first;
  assert.deepEqual(typed, ['a', 'b'], '回包一到就放行');

  void page.router.pointer(mouse('mouseUp', 442, 142), page.pass);
  void page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await tick(20);
  const started = Date.now();
  await page.router.key(() => typed.push('c'));
  assert.ok(Date.now() - started >= 40);
  page.router.key(() => typed.push('d'));
  assert.deepEqual(typed, ['a', 'b', 'c', 'd'], '超时之后不再逐个等');
});

test('点过主页面之后，按键不再等先前那个卡住的帧', async () => {
  const page = fakePage(simple());
  await page.start();
  page.stuck.add('S-SB');
  void page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  void page.router.pointer(mouse('mouseUp', 442, 142), page.pass);
  await page.router.pointer(mouse('mouseDown', 100, 500), page.pass);
  let typed = false;
  page.router.key(() => { typed = true; });
  assert.equal(typed, true);
});

test('画布与代理同时按下：各锁各的，互不抢走松开', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  await page.router.mouse({ type: 'mousePressed', x: 50, y: 500, button: 'left', clickCount: 1 }, page.pass);
  await page.router.mouse({ type: 'mouseReleased', x: 50, y: 500, button: 'left', clickCount: 1 }, page.pass);
  // 代理那边的悬停不许替画布这边「松开」正按着的帧
  await page.router.mouse({ type: 'mouseMoved', x: 442, y: 142 }, page.pass);
  await page.router.mouse({ type: 'mouseMoved', x: 50, y: 500 }, page.pass);
  await page.router.pointer(mouse('mouseUp', 442, 142), page.pass);
  assert.deepEqual(page.sent().map((c) => [c.sessionId, c.type]), [['S-SB', 'mousePressed'], ['S-SB', 'mouseReleased']]);
  assert.deepEqual(page.passed.map((c) => c.type), ['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseMoved']);
});

test('CDP 事件：只换坐标，其余字段原样；回包取自实际派发的那一路', async () => {
  const page = fakePage(simple());
  await page.start();
  assert.deepEqual(await page.router.mouse({ type: 'mousePressed', x: 442, y: 142, button: 'left', clickCount: 2, modifiers: 8, pointerType: 'mouse' }, page.pass), {});
  assert.deepEqual(page.sent()[0], { sessionId: 'S-SB', type: 'mousePressed', x: 80, y: 40, button: 'left', clickCount: 2, modifiers: 8, pointerType: 'mouse' });
  await page.router.mouse({ type: 'mouseReleased', x: 442, y: 142, button: 'left' }, page.pass);
  assert.equal(await page.router.mouse({ type: 'mousePressed', x: 5, y: 500, button: 'left' }, async () => 'page'), 'page');
  await assert.rejects(page.router.mouse({ type: 'mouseReleased', x: 5, y: 500, button: 'left' }, async () => { throw new Error('boom'); }), /boom/);
});

test('触摸：第一个点决定会话，锁到抬起；第二根手指并入同一会话', async () => {
  const page = fakePage(simple());
  await page.start();
  const touch = (type, points) => page.router.touch({ type, touchPoints: points }, page.pass);
  await touch('touchStart', [{ x: 442, y: 142 }]);
  await touch('touchEnd', []);
  await touch('touchStart', [{ x: 442, y: 142, id: 0 }]);
  await touch('touchStart', [{ x: 442, y: 142, id: 0 }, { x: 700, y: 142, id: 1 }]);
  await touch('touchMove', [{ x: 900, y: 20, id: 0 }, { x: 700, y: 142, id: 1 }]);
  await touch('touchEnd', [{ x: 900, y: 20, id: 0 }, { x: 700, y: 142, id: 1 }]);
  assert.ok(page.sent().every((c) => c.sessionId === 'S-SB'));
  assert.deepEqual(page.sent()[0].touchPoints, [{ x: 80, y: 40 }]);
  assert.deepEqual(page.sent()[4].touchPoints, [{ x: 538, y: -82, id: 0 }, { x: 338, y: 40, id: 1 }]);
  assert.equal(page.hits().length, 2);
  assert.deepEqual(page.passed, []);
  await touch('touchStart', [{ x: 50, y: 500 }]);
  await touch('touchEnd', []);
  assert.equal(page.passed.length, 2);
});

test('debugger 被摘掉：会话表清空、事件走原路；再 start 后恢复路由', async () => {
  const page = fakePage(simple());
  await page.start();
  page.stuck.add('S-SB');
  const pending = page.router.mouse({ type: 'mousePressed', x: 442, y: 142, button: 'left' }, page.pass);
  await tick(20);
  page.router.reset();
  assert.deepEqual(await pending, {});
  assert.equal(page.router.hasFrames(), false);
  const ev = mouse('mouseDown', 442, 142);
  page.router.pointer(ev, page.pass);
  page.router.pointer(mouse('mouseUp', 442, 142), page.pass);
  assert.equal(page.passed.length, 2);

  page.stuck.clear();
  page.router.start();
  page.router.handleEvent('Target.attachedToTarget', { sessionId: 'S-SB', targetInfo: { targetId: 'SB', type: 'iframe' } }, '');
  await tick(20);
  page.calls.length = 0;
  await page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  assert.equal(page.sent()[0].sessionId, 'S-SB');
});

test('dispose 之后不再附着，事件走原路', async () => {
  const page = fakePage(simple());
  await page.start();
  page.router.dispose();
  page.router.start();
  page.router.handleEvent('Target.attachedToTarget', { sessionId: 'S-SB', targetInfo: { targetId: 'SB', type: 'iframe' } }, '');
  assert.equal(page.router.hasFrames(), false);
  page.router.pointer(mouse('mouseDown', 442, 142), page.pass);
  assert.equal(page.passed.length, 1);
  assert.deepEqual(page.calls, []);
});

test('修饰键与按键位换算', async () => {
  assert.equal(cdpModifiers(['alt']), 1);
  assert.equal(cdpModifiers(['control', 'shift', 'capsLock']), 10);
  assert.equal(cdpModifiers(['meta']), 4);
  assert.equal(cdpModifiers(), 0);
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseDown', 442, 142, { button: 'middle', modifiers: ['control', 'middleButtonDown'] }), page.pass);
  const { button, buttons, modifiers } = page.sent()[0];
  assert.deepEqual({ button, buttons, modifiers }, { button: 'middle', buttons: 4, modifiers: 2 });
});

test('原路抛错：画布这边只记日志，不冒成未处理的拒绝', async () => {
  const page = fakePage(simple());
  await page.start();
  await page.router.pointer(mouse('mouseMove', 5, 500), () => { throw new Error('Object has been destroyed'); });
  await page.router.key(() => { throw new Error('gone'); });
  assert.deepEqual(page.errors, ['Object has been destroyed', 'gone']);
});
