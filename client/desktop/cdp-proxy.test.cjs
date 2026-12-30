'use strict';
// S10：broker 的 CDP 转发（cdp-proxy.cjs）。假的 debugger + 真 http 服务 + Node 自带的 WebSocket 客户端。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createCdpProxy, CLIENT_METHODS } = require('./cdp-proxy.cjs');
const { createLayeredInput } = require('./layered-input.cjs');

const SECRET = 'FAKE-DUMMY-broker-secret-0000';

function fakeContents(id, { title = 't', url = 'about:blank', reply } = {}) {
  const dbg = new EventEmitter();
  dbg.attachCount = 0;
  dbg.attached = false;
  dbg.sent = [];
  dbg.attach = () => {
    if (dbg.attached) throw new Error('already attached');
    dbg.attached = true;
    dbg.attachCount++;
  };
  dbg.detach = () => { dbg.attached = false; };
  dbg.isAttached = () => dbg.attached;
  dbg.sendCommand = async (method, params) => {
    dbg.sent.push(method);
    if (reply) return reply(method, params);
    return {};
  };
  return { id, title, url, contents: { debugger: dbg, isDestroyed: () => false } };
}

async function startBroker(t, views) {
  let port = 0;
  const proxy = createCdpProxy({
    secret: SECRET,
    port: () => port,
    listViews: () => [...views.values()].map((v) => ({ id: v.id, title: v.title, url: v.url })),
    getView: (id) => views.get(id) || null,
    versionInfo: () => ({ Browser: 'Electron/42.2.0', 'Protocol-Version': '1.3', 'User-Agent': 'UA-FAKE' }),
  });
  // 与 main.cjs 的 broker 同一路由：secret 不对一律 404，/json/* 交给 proxy
  const server = http.createServer((req, res) => {
    const leaf = proxy.leafOf(new URL(req.url, 'http://x').pathname);
    if (leaf === null || !proxy.handleHttp(req, res, leaf)) { res.writeHead(404); res.end(); }
  });
  server.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  t.after(() => { proxy.closeAll(); server.close(); });
  return { proxy, port, base: `http://127.0.0.1:${port}/${SECRET}` };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
      else inbox.push(msg);
    });
    ws.addEventListener('open', () => resolve({
      ws,
      next(pred) {
        const i = inbox.findIndex(pred);
        if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
        return new Promise((r, j) => {
          waiters.push({ pred, resolve: r });
          setTimeout(() => j(new Error('timed out waiting for a message')), 3000).unref();
        });
      },
      call(id, method, params = {}) {
        ws.send(JSON.stringify({ id, method, params }));
        return this.next((m) => m.id === id);
      },
      closed: new Promise((r) => ws.addEventListener('close', () => r())),
    }));
    ws.addEventListener('error', () => reject(new Error(`ws error: ${url}`)));
  });
}

function rawUpgrade(port, path, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(-1));
    req.end();
  });
}

test('S10 发现端点：secret 不对 404；/json/version、/json/list 只列 agent 视图，调试地址都指回 broker', async (t) => {
  const views = new Map([['AAAA11', fakeContents('AAAA11', { title: 'A', url: 'https://a.test/' })]]);
  const { port, base } = await startBroker(t, views);
  assert.equal((await fetch(`http://127.0.0.1:${port}/wrong-secret/json/list`)).status, 404);
  const version = await (await fetch(`${base}/json/version`)).json();
  assert.equal(version.webSocketDebuggerUrl, `ws://127.0.0.1:${port}/${SECRET}/devtools/browser`);
  const list = await (await fetch(`${base}/json/list`)).json();
  assert.deepEqual(list.map((p) => [p.id, p.type, p.title, p.url, p.webSocketDebuggerUrl]), [
    ['AAAA11', 'page', 'A', 'https://a.test/', `ws://127.0.0.1:${port}/${SECRET}/devtools/page/AAAA11`],
  ]);
});

test('S10 页面端点：命令经 debugger 转发、事件广播；白名单外的方法回错误；最后一条连接断开就 detach', async (t) => {
  const view = fakeContents('BBBB22', { reply: (method) => (method === 'Runtime.evaluate' ? { result: { value: 42 } } : {}) });
  const views = new Map([['BBBB22', view]]);
  const { port } = await startBroker(t, views);
  const url = `ws://127.0.0.1:${port}/${SECRET}/devtools/page/BBBB22`;
  const c1 = await connect(url);
  const c2 = await connect(url);
  const dbg = view.contents.debugger;
  assert.equal(dbg.attachCount, 1, '两条连接复用同一次 attach');

  assert.deepEqual((await c1.call(1, 'Runtime.evaluate', { expression: '6*7' })).result, { result: { value: 42 } });
  const blocked = await c1.call(2, 'Target.createTarget', { url: 'about:blank' });
  assert.match(blocked.error.message, /not allowed through the desktop broker/);
  assert.ok(!dbg.sent.includes('Target.createTarget'), '白名单外的方法根本没发给 debugger');
  assert.equal((await c1.call(3, 'Browser.getVersion')).result.userAgent, 'UA-FAKE');

  dbg.emit('message', {}, 'Page.loadEventFired', { timestamp: 1 });
  for (const c of [c1, c2]) assert.equal((await c.next((m) => m.method === 'Page.loadEventFired')).params.timestamp, 1);

  c1.ws.close();
  await c1.closed;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(dbg.attached, true, '还有一条连接：不 detach');
  c2.ws.close();
  await c2.closed;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(dbg.attached, false, '最后一条断开：detach（覆盖状态随之归零）');
});

test('S10 升级请求：带 Origin 的拒（403）；不是 agent 视图的 404；secret 不对 404', async (t) => {
  const views = new Map([['CCCC33', fakeContents('CCCC33')]]);
  const { port } = await startBroker(t, views);
  assert.equal(await rawUpgrade(port, `/${SECRET}/devtools/page/CCCC33`, { Origin: 'https://evil.example' }), 403);
  assert.equal(await rawUpgrade(port, `/${SECRET}/devtools/page/DEADBEEF`), 404);
  assert.equal(await rawUpgrade(port, `/not-the-secret/devtools/page/CCCC33`), 404);
  assert.equal(await rawUpgrade(port, `/${SECRET}/devtools/page/CCCC33`), 101);
  assert.equal(views.get('CCCC33').contents.debugger.attachCount, 1, '只有合法的那次 attach 了');
});

test('S10 浏览器端点：setDiscoverTargets 先报现有视图，之后报变化与销毁；销毁时关掉那个页面的连接；大消息完整往返', async (t) => {
  const big = 'x'.repeat(3 * 1024 * 1024);
  const views = new Map([['DDDD44', fakeContents('DDDD44', { title: 'D', reply: (m, p) => (m === 'Runtime.evaluate' ? { echo: p.expression.length, big } : {}) })]]);
  const { proxy, port } = await startBroker(t, views);
  const b = await connect(`ws://127.0.0.1:${port}/${SECRET}/devtools/browser`);
  assert.deepEqual((await b.call(1, 'Target.setDiscoverTargets', { discover: true })).result, {});
  assert.equal((await b.next((m) => m.method === 'Target.targetCreated')).params.targetInfo.targetId, 'DDDD44');
  assert.match((await b.call(2, 'Target.createTarget', { url: 'x' })).error.message, /POST \/ DELETE <broker>\/target/);

  const page = await connect(`ws://127.0.0.1:${port}/${SECRET}/devtools/page/DDDD44`);
  const res = await page.call(7, 'Runtime.evaluate', { expression: 'y'.repeat(200_000) });
  assert.equal(res.result.echo, 200_000, '客户端发的大消息（64 位长度 + 掩码）完整到达');
  assert.equal(res.result.big.length, big.length, '3MB 回复完整到达');

  proxy.notifyTarget('changed', { id: 'DDDD44', title: 'D2', url: 'https://d.test/' });
  assert.equal((await b.next((m) => m.method === 'Target.targetInfoChanged')).params.targetInfo.title, 'D2');
  proxy.notifyTarget('destroyed', { id: 'DDDD44' });
  assert.equal((await b.next((m) => m.method === 'Target.targetDestroyed')).params.targetId, 'DDDD44');
  await page.closed; // 视图没了，页面连接随之关闭
  assert.ok(CLIENT_METHODS.has('Page.captureScreenshot') && !CLIENT_METHODS.has('Target.attachToTarget'));
});

test('壳管几何的视图（带 inputScale）：吞掉客户端的设备指标覆盖、鼠标/触摸坐标乘画面比例、断开不 detach 只复位仿真', async (t) => {
  const seen = [];
  const view = fakeContents('DDDD44', { reply: (method, params) => { seen.push([method, params]); return {}; } });
  view.inputScale = () => 0.25;
  const views = new Map([['DDDD44', view]]);
  const { port } = await startBroker(t, views);
  const c = await connect(`ws://127.0.0.1:${port}/${SECRET}/devtools/page/DDDD44`);
  const dbg = view.contents.debugger;

  assert.deepEqual((await c.call(1, 'Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 2, mobile: false })).result, {});
  await c.call(2, 'Emulation.clearDeviceMetricsOverride', {});
  assert.ok(!dbg.sent.includes('Emulation.setDeviceMetricsOverride') && !dbg.sent.includes('Emulation.clearDeviceMetricsOverride'), '覆盖归壳，不转发');

  await c.call(3, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 1000, y: 700, button: 'left', clickCount: 1 });
  await c.call(4, 'Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 400, y: 80, id: 1 }] });
  await c.call(5, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: 40, y: 40, deltaX: 0, deltaY: 300 });
  await c.call(6, 'Input.dispatchDragEvent', { type: 'drop', x: 700, y: 500, data: { items: [], dragOperationsMask: 1 } });
  const got = (m, i = 0) => seen.filter(([x]) => x === m)[i][1];
  assert.deepEqual([got('Input.dispatchMouseEvent').x, got('Input.dispatchMouseEvent').y], [250, 175], '鼠标坐标 × scale');
  assert.deepEqual([got('Input.dispatchTouchEvent').touchPoints[0].x, got('Input.dispatchTouchEvent').touchPoints[0].y, got('Input.dispatchTouchEvent').touchPoints[0].id], [100, 20, 1]);
  assert.equal(got('Input.dispatchMouseEvent', 1).deltaY, 300, '滚轮距离本来就是 CSS 像素');
  assert.deepEqual([got('Input.dispatchDragEvent').x, got('Input.dispatchDragEvent').y], [700, 500], '拖放事件坐标本来就是 CSS 像素');

  c.ws.close();
  await c.closed;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(dbg.attached, true, '壳要靠这次附着维持覆盖：不 detach');
  assert.ok(dbg.sent.includes('Emulation.setTouchEmulationEnabled') && dbg.sent.includes('Input.setInterceptDrags'), '客户端留下的仿真复位');
});

// 同层（离屏）视图：接真的 createLayeredInput。页面左上角 (100,100) 起有一个 200×100、边框 0 的独立进程帧，会话 S1。
// seen 只记输入类命令：[会话, 类型或方法, x, y]
function layeredView(id, { frame = true, press = () => ({}) } = {}) {
  const seen = [];
  const opened = []; // 开过自动附着的会话
  const quad = [100, 100, 300, 100, 300, 200, 100, 200];
  const dbg = new EventEmitter();
  const contents = Object.assign(new EventEmitter(), { debugger: dbg, isDestroyed: () => false, sendInputEvent: (ev) => { seen.push(['native', ev.type, ev.x, ev.y]); } });
  const replies = {
    'Target.setAutoAttach': (_p, s) => {
      const event = { sessionId: 'S1', targetInfo: { targetId: 'F1', type: 'iframe' }, waitingForDebugger: false };
      if (frame && !s) setImmediate(() => dbg.emit('message', {}, 'Target.attachedToTarget', event, ''));
    },
    'Page.getLayoutMetrics': () => ({ cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 } }),
    'DOM.getNodeForLocation': ({ x, y }) => ({ backendNodeId: x >= 100 && x < 300 && y >= 100 && y < 200 ? 7 : 1 }),
    'DOM.describeNode': ({ backendNodeId }) => ({ node: backendNodeId === 7 ? { frameId: 'F1' } : {} }),
    'DOM.getBoxModel': () => ({ model: { border: quad, content: quad, width: 200, height: 100 } }),
  };
  let attached = false;
  Object.assign(dbg, {
    isAttached: () => attached,
    attach: () => { attached = true; },
    detach: () => { attached = false; dbg.emit('detach', {}, 'target closed'); },
    sendCommand: async (method, params, sessionId) => {
      if (!attached) throw new Error('No target available');
      if (method === 'Target.setAutoAttach') opened.push(sessionId || 'page');
      const at = params.touchPoints?.[0] || params;
      if (method.startsWith('Input.') && method !== 'Input.setInterceptDrags') seen.push([sessionId || 'page', params.type || method, at.x, at.y]);
      if (params.type === 'mousePressed') return press();
      return replies[method]?.(params, sessionId) ?? {};
    },
  });
  const input = createLayeredInput({ contents, size: () => ({ width: 800, height: 600 }) });
  return { id, title: 't', url: 'about:blank', contents, dbg, input, inputScale: () => 1, seen, opened };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

async function layeredClient(t, view) {
  const { port } = await startBroker(t, new Map([[view.id, view]]));
  return () => connect(`ws://127.0.0.1:${port}/${SECRET}/devtools/page/${view.id}`);
}

test('同层视图：远端的点击、滚轮、触摸落在独立进程的帧里就发到帧自己的会话；落在外层照旧', async (t) => {
  const view = layeredView('EEEE55');
  view.input.start();
  const c = await (await layeredClient(t, view))();
  await settle();
  const at = { x: 150, y: 130, button: 'left', clickCount: 1 };
  assert.deepEqual((await c.call(1, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at })).result, {});
  await c.call(2, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
  await c.call(3, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: 150, y: 130, deltaX: 0, deltaY: 120 });
  await c.call(4, 'Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 160, y: 140 }] });
  await c.call(5, 'Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await c.call(6, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at, x: 10, y: 20 });
  assert.deepEqual(view.seen, [
    ['S1', 'mousePressed', 50, 30], ['S1', 'mouseReleased', 50, 30], ['S1', 'mouseWheel', 50, 30],
    ['S1', 'touchStart', 60, 40], ['S1', 'touchEnd', undefined, undefined],
    ['S1', 'mouseMoved', -1, -1], ['page', 'mousePressed', 10, 20], // 离开帧时先清掉帧里的悬停
  ]);
});

test('同层视图：用户与远端同时按着，各锁各的，互不抢走松开', async (t) => {
  const view = layeredView('EEEE56');
  view.input.start();
  const c = await (await layeredClient(t, view))();
  await settle();
  view.input.handle({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1, modifiers: ['leftButtonDown'] });
  await settle();
  await c.call(1, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 150, y: 130, button: 'left', clickCount: 1 });
  view.input.handle({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1, modifiers: [] });
  await c.call(2, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: 400, y: 400, button: 'left', clickCount: 1 });
  assert.deepEqual(view.seen, [
    ['native', 'mouseDown', 10, 10], ['S1', 'mousePressed', 50, 30], ['native', 'mouseUp', 20, 20], ['S1', 'mouseReleased', 300, 300],
  ]);
});

test('同层视图：子会话的事件与 Target.* 不转给客户端，页面自己的照转；没有路由器的视图不过滤', async (t) => {
  const view = layeredView('EEEE57');
  view.input.start();
  const c = await (await layeredClient(t, view))();
  const got = [];
  c.ws.addEventListener('message', (ev) => got.push(JSON.parse(String(ev.data)).method));
  await settle();
  view.dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'F1', url: 'https://ad.test/' } }, 'S1');
  view.dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'S1', targetId: 'F1' }, '');
  view.dbg.emit('message', {}, 'Page.loadEventFired', { timestamp: 1 }, '');
  await settle();
  assert.deepEqual(got, ['Page.loadEventFired']);

  const plain = fakeContents('EEEE58');
  const p = await (await layeredClient(t, plain))();
  plain.contents.debugger.emit('message', {}, 'Page.frameNavigated', {}, 'S9');
  assert.equal((await p.next((m) => m.method === 'Page.frameNavigated')).sessionId, 'S9');
});

test('同层视图：客户端点完不等回包就打字，按键排在帧内按下之后；按键的报错照实回给客户端', async (t) => {
  let release;
  const view = layeredView('EEEE59', { press: () => new Promise((r) => { release = () => r({}); }) });
  view.input.start();
  const c = await (await layeredClient(t, view))();
  await settle();
  const pressed = c.call(1, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 150, y: 130, button: 'left', clickCount: 1 });
  const typed = c.call(2, 'Input.insertText', { text: 'a' });
  const key = c.call(3, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', text: 'b' });
  await settle();
  assert.deepEqual(view.seen.map((e) => e[1]), ['mousePressed']);
  release();
  await Promise.all([pressed, typed, key]);
  assert.deepEqual(view.seen.map((e) => `${e[0]} ${e[1]}`), ['S1 mousePressed', 'page Input.insertText', 'page keyDown']);

  const send = view.dbg.sendCommand;
  view.dbg.sendCommand = async (method, ...rest) => { if (method === 'Input.insertText') throw new Error('boom'); return send(method, ...rest); };
  assert.match((await c.call(4, 'Input.insertText', { text: 'a' })).error.message, /boom/);
});

test('同层视图：调试通道被摘掉后客户端重连，不用等用户碰画布，点击照样进帧；页面没就绪时不发附着命令', async (t) => {
  const view = layeredView('EEEE60');
  const open = await layeredClient(t, view);
  const early = await open();
  await early.call(1, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 150, y: 130, button: 'left', clickCount: 1 });
  assert.deepEqual([view.seen, view.opened], [[['page', 'mousePressed', 150, 130]], []]);
  view.input.start();
  await settle();
  view.dbg.detach();
  await early.closed;
  const c = await open();
  await settle();
  await c.call(2, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 150, y: 130, button: 'left', clickCount: 1 });
  assert.deepEqual(view.seen.at(-1), ['S1', 'mousePressed', 50, 30]);
});

test('同层视图：客户端按着没松就断开，用户在那个帧里的悬停不受影响', async (t) => {
  const view = layeredView('EEEE61');
  view.input.start();
  const c = await (await layeredClient(t, view))();
  await settle();
  await c.call(1, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 150, y: 130, button: 'left', clickCount: 1 });
  c.ws.close();
  await c.closed;
  await settle();
  view.input.handle({ type: 'mouseMove', x: 160, y: 140, button: 'left', modifiers: [] });
  await settle();
  assert.deepEqual(view.seen.slice(1), [['native', 'mouseMove', 160, 140], ['S1', 'mouseMoved', 60, 40]]);
});

test('同层视图、页面里没有独立进程的帧：参数原样转发，不多发命中命令', async (t) => {
  const view = layeredView('EEEE62', { frame: false });
  view.input.start();
  const c = await (await layeredClient(t, view))();
  await settle();
  const sent = [];
  const send = view.dbg.sendCommand;
  view.dbg.sendCommand = (method, params, sessionId) => { sent.push([method, params, sessionId]); return send(method, params, sessionId); };
  const params = { type: 'mousePressed', x: 150.5, y: 130, button: 'left', clickCount: 1 };
  await c.call(1, 'Input.dispatchMouseEvent', params);
  await c.call(2, 'Input.insertText', { text: 'a' });
  assert.deepEqual(sent, [['Input.dispatchMouseEvent', params, undefined], ['Input.insertText', { text: 'a' }, undefined]]);
});
