'use strict';
// S10（#38、#89 方案 2）：agent 浏览器的 CDP 改走 broker 转发，不再开 Electron 的 remote-debugging-port。
//
// 以前壳开着一个不鉴权的调试端口：本机任何进程（包括 agent 自己的 Bash）找到端口就能驱动整个 app——bridge 主窗口带着
// admin 身份，等于一步提权。现在只有 broker（回环 + URL 里的随机 secret）能碰 CDP，而且只碰 broker 自己建的 agent 视图：
//   GET  /<secret>/json/version              → 与 Chrome 同形（webSocketDebuggerUrl 指回本 broker 的浏览器端点）
//   GET  /<secret>/json/list | /json          → 只列 agent 视图（webSocketDebuggerUrl 指回本 broker 的页面端点）
//   WS   /<secret>/devtools/browser           → 伪造的浏览器级端点：Target.setDiscoverTargets / activateTarget / getTargets，
//                                                只报 agent 视图的 targetCreated / targetInfoChanged / targetDestroyed
//   WS   /<secret>/devtools/page/<targetId>   → 经 webContents.debugger 转发，方法白名单（CLIENT_METHODS）
// 客户端（bridge src/runtime/cdp.mjs、harness server/cdp.ts）只需把 /json/* 的基址从调试端口换成 broker 地址。
//
// 这个模块不依赖 Electron：视图经 listViews / getView 注入（getView 返回 { contents }，contents 要有 debugger / getTitle /
// getURL），方便单测。WebSocket 是 RFC 6455 的最小服务端实现（壳没有任何 npm 依赖）：只收带掩码的客户端帧、只发文本帧、
// 不协商压缩、支持分片与 ping。带 Origin 头的升级一律拒（网页里发起的连接），CDP 客户端（Node 的 WebSocket）不带它。

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024; // 截图 / AX 树 / 响应体可以很大，但不能无上限

// 两个 CDP 客户端实际用到的页面级方法（2026-09-25 逐行核对 cdp.mjs、cdp-ax.mjs、cdp-events.mjs、harness cdp.ts）。
// 新功能要用别的方法，加在这里——不在单子上的一律回错误。
const CLIENT_METHODS = new Set([
  'Page.enable', 'Page.navigate', 'Page.reload', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry',
  'Page.captureScreenshot', 'Page.startScreencast', 'Page.stopScreencast', 'Page.screencastFrameAck',
  'Runtime.enable', 'Runtime.evaluate', 'Runtime.awaitPromise', 'Runtime.releaseObjectGroup', 'Runtime.callFunctionOn',
  'Runtime.terminateExecution',
  'DOM.enable', 'DOM.resolveNode', 'DOM.focus', 'DOM.setFileInputFiles',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText',
  // 2026-10-07 起 cdp.mjs 用到、当时漏登记（10-21 补）：触屏仿真下的点击走真触摸事件；
  // 原生 alert/confirm 当场应答——不放行的话触屏档每次点击都报错、弹窗会把页面整个挡死。
  'Input.dispatchTouchEvent', 'Page.handleJavaScriptDialog',
  // 2026-10-26 drag 动作：HTML5 拖放要先拦下系统拖放循环（否则有头视图会等真鼠标松开），再逐个发 drag 事件
  'Input.setInterceptDrags', 'Input.dispatchDragEvent',
  // 2026-10-26 桌面档把 navigator.maxTouchPoints 盖成 0（带触屏的电脑上真值是 10），新文档靠注入脚本
  'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument',
  'Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled',
  'Emulation.setEmitTouchEventsForMouse', 'Emulation.setUserAgentOverride', 'Emulation.setEmulatedMedia',
  'Browser.getVersion',
  'Accessibility.enable', 'Accessibility.getFullAXTree',
  'Log.enable',
  'Network.enable', 'Network.getResponseBody',
]);

// ── RFC 6455 最小服务端 ─────────────────────────────────────────────────────
class WsConn extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = null;
    this.closed = false;
    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => { this.buf = Buffer.concat([this.buf, chunk]); this.parse(); });
    socket.on('close', () => this.finish());
    socket.on('error', () => { try { socket.destroy(); } catch {} this.finish(); });
    if (this.buf.length) setImmediate(() => this.parse());
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  parse() {
    while (!this.closed && this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) return this.close(1009, 'message too big');
        len = Number(big);
        off = 10;
      }
      if ((b1 & 0x80) === 0) return this.close(1002, 'client frames must be masked');
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      if (opcode === 0x8) return this.close(1000);
      if (opcode === 0x9) { this.frame(0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this.emit('message', payload.toString('utf8'));
        else this.fragments = [payload];
        continue;
      }
      if (opcode === 0x0 && this.fragments) {
        this.fragments.push(payload);
        const total = this.fragments.reduce((n, f) => n + f.length, 0);
        if (total > MAX_MESSAGE_BYTES) return this.close(1009, 'message too big');
        if (fin) {
          const whole = Buffer.concat(this.fragments);
          this.fragments = null;
          this.emit('message', whole.toString('utf8'));
        }
        continue;
      }
      return this.close(1002, 'unexpected frame');
    }
  }

  frame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      head = Buffer.alloc(4);
      head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([head, payload]));
  }

  send(text) { this.frame(0x1, Buffer.from(String(text), 'utf8')); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    try { this.frame(0x8, body); } catch {}
    try { this.socket.end(); } catch {}
    setTimeout(() => { try { this.socket.destroy(); } catch {} }, 1000).unref?.();
    this.finish();
  }
}

function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    reject(socket, 400);
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new WsConn(socket, head);
}

function reject(socket, status) {
  const text = status === 404 ? 'Not Found' : status === 403 ? 'Forbidden' : 'Bad Request';
  try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {}
}

// ── CDP 转发 ─────────────────────────────────────────────────────────────────
// opts: { secret, port(): number, listViews(): [{ id, title, url }], getView(id): { contents, inputScale?(), input? } | null,
//         versionInfo(): { Browser, 'Protocol-Version', 'User-Agent', 'V8-Version'? }, log?, onActivity?(targetId, method) }
//
// getView 带 inputScale 的视图 = 壳用设备指标覆盖管几何（main.cjs applyViewMetrics，2026-10-26 起）：
//  - 覆盖归壳独有：客户端发来的 set/clearDeviceMetricsOverride 直接回成功、不转发（旧 bridge 的「只覆盖 DSF」
//    校正若照发，会把壳的布局尺寸和画面比例整个冲掉）；
//  - 覆盖带 scale 时，Input.dispatchMouseEvent / dispatchTouchEvent 的坐标按控件像素算（裸 Electron 实测：CDP 点
//    (1000,700) 落到页面 (3200,2240)），这里替客户端乘上 scale，客户端照旧给 CSS 像素；滚轮的 delta 与
//    dispatchDragEvent 的坐标本来就是 CSS 像素，不动；
//  - 最后一条连接断开不 detach（壳要靠这次附着维持覆盖），改为把客户端留下的页面级仿真复位。
//
// getView 带 input 的视图 = 同层（离屏）视图，input 是它的 createLayeredInput。离屏时页面级的指针事件到不了独立进程的帧，
// 与画布共用同一个路由器（oopif-input.cjs）判断落点；路由器为此开的子会话是壳自己的，对客户端不可见。
const METRICS_METHODS = new Set(['Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride']);
const RESET_ON_LAST_CLOSE = [
  ['Emulation.setTouchEmulationEnabled', { enabled: false }],
  ['Emulation.setEmitTouchEventsForMouse', { enabled: false }],
  ['Emulation.setEmulatedMedia', { features: [] }],
  ['Input.setInterceptDrags', { enabled: false }],
  ['Page.stopScreencast', {}],
];

function scaleInput(method, params, scale) {
  if (!(scale > 0) || scale === 1 || !params) return params;
  if (method === 'Input.dispatchMouseEvent') {
    return { ...params, x: Number(params.x) * scale, y: Number(params.y) * scale };
  }
  if (method === 'Input.dispatchTouchEvent' && Array.isArray(params.touchPoints)) {
    return { ...params, touchPoints: params.touchPoints.map((p) => ({ ...p, x: Number(p.x) * scale, y: Number(p.y) * scale })) };
  }
  return params;
}

const POINTER_ROUTE = { 'Input.dispatchMouseEvent': 'mouse', 'Input.dispatchTouchEvent': 'touch' };
const TO_FOCUS = new Set(['Input.dispatchKeyEvent', 'Input.insertText']); // 按焦点投递的输入
const INPUT_SOURCE = 'cdp'; // 按下锁定的归属：与画布分开，用户和 agent 同时操作时互不抢走松开

// 客户端的命令 → debugger。没有路由器、或客户端自己指定了会话时原样转发。
function dispatchCommand(page, method, params, sessionId) {
  // async：同步抛错（页面刚销毁）也要变成拒绝，按键那边才回得了客户端
  const forward = async (p) => page.contents.debugger.sendCommand(method, page.inputScale ? scaleInput(method, p, Number(page.inputScale()) || 1) : p, sessionId);
  const oopif = sessionId ? null : page.input?.oopif;
  const pointer = POINTER_ROUTE[method];
  if (oopif && pointer) return oopif[pointer](params, forward, INPUT_SOURCE);
  if (oopif && TO_FOCUS.has(method)) {
    return new Promise((resolve, reject) => { void oopif.key(() => forward(params).then(resolve, reject), INPUT_SOURCE); });
  }
  return forward(params);
}

function createCdpProxy(opts) {
  const log = opts.log || (() => {});
  const browserConns = new Set(); // 伪造的浏览器级端点上的连接（开了 discover 的才收事件）
  const pages = new Map(); // targetId → { contents, conns: Set, onMessage, onDetach }
  const secretBuf = Buffer.from(String(opts.secret));

  const wsBase = () => `ws://127.0.0.1:${opts.port()}/${opts.secret}`;
  const targetInfo = (v) => ({
    targetId: v.id, type: 'page', title: String(v.title || ''), url: String(v.url || ''),
    attached: pages.has(v.id), canAccessOpener: false, browserContextId: 'agent-browser',
  });

  // 路径形如 /<secret>/<leaf>；secret 按常数时间比对。不匹配返回 null。
  function leafOf(pathname) {
    const m = /^\/([^/]+)\/(.*)$/.exec(pathname);
    if (!m) return null;
    const given = Buffer.from(m[1]);
    if (given.length !== secretBuf.length || !crypto.timingSafeEqual(given, secretBuf)) return null;
    return m[2];
  }

  function handleHttp(req, res, leaf) {
    if (req.method !== 'GET') return false;
    if (leaf === 'json/version') {
      const v = opts.versionInfo();
      const body = JSON.stringify({ ...v, webSocketDebuggerUrl: `${wsBase()}/devtools/browser` });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return true;
    }
    if (leaf === 'json/list' || leaf === 'json') {
      const list = opts.listViews().map((v) => ({
        id: v.id, type: 'page', title: String(v.title || ''), url: String(v.url || ''), description: '',
        webSocketDebuggerUrl: `${wsBase()}/devtools/page/${v.id}`,
      }));
      const body = JSON.stringify(list);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return true;
    }
    return false;
  }

  function reply(conn, id, result, error) {
    if (id === undefined) return;
    conn.send(JSON.stringify(error ? { id, error: { code: -32000, message: String(error) } } : { id, result: result ?? {} }));
  }

  function browserVersion() {
    const v = opts.versionInfo();
    return { protocolVersion: v['Protocol-Version'] || '1.3', product: v.Browser || 'Electron', revision: '', userAgent: v['User-Agent'] || '', jsVersion: v['V8-Version'] || '' };
  }

  function onBrowserMessage(conn, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const { id, method, params } = msg || {};
    if (method === 'Target.setDiscoverTargets') {
      conn.discover = Boolean(params && params.discover);
      reply(conn, id, {});
      if (conn.discover) {
        for (const v of opts.listViews()) conn.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: targetInfo(v) } }));
      }
      return;
    }
    if (method === 'Target.activateTarget') return reply(conn, id, {}); // 前台切换由面板管，这里什么都不做
    if (method === 'Target.getTargets') return reply(conn, id, { targetInfos: opts.listViews().map(targetInfo) });
    if (method === 'Browser.getVersion') return reply(conn, id, browserVersion());
    reply(conn, id, null, `the desktop broker does not support ${method} on the browser endpoint (new tabs / closing go through POST / DELETE <broker>/target)`);
  }

  function detachPage(targetId) {
    const page = pages.get(targetId);
    if (!page) return;
    pages.delete(targetId);
    try { page.contents.debugger.removeListener('message', page.onMessage); } catch {}
    try { page.contents.debugger.removeListener('detach', page.onDetach); } catch {}
    page.input?.oopif.release(INPUT_SOURCE);
    if (page.owned) {
      for (const [method, params] of RESET_ON_LAST_CLOSE) page.contents.debugger.sendCommand(method, params).catch(() => {});
    } else {
      try { if (page.contents.debugger.isAttached()) page.contents.debugger.detach(); } catch {}
    }
    for (const c of page.conns) c.close(1000, 'target detached');
  }

  function attachPage(targetId) {
    const existing = pages.get(targetId);
    if (existing) return existing;
    const view = opts.getView(targetId);
    if (!view || !view.contents || view.contents.isDestroyed?.()) return null;
    const contents = view.contents;
    // 一个 webContents 只能 attach 一次：broker 持有它，多条连接复用（最后一条断开时 detach，覆盖状态随之归零——
    // 与以前「关掉这条 DevTools 连接」同一语义）。
    if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
    const inputScale = typeof view.inputScale === 'function' ? view.inputScale : null;
    const page = { id: targetId, contents, conns: new Set(), owned: Boolean(inputScale), inputScale, input: view.input || null };
    page.onMessage = (_event, method, params, sessionId) => {
      // 客户端按「只有一个页面会话」写，不看 sessionId：子帧的导航、加载事件混进去会被当成主页面的
      if (page.input && (sessionId || method.startsWith('Target.'))) return;
      const text = JSON.stringify(sessionId ? { method, params, sessionId } : { method, params });
      for (const c of page.conns) c.send(text);
    };
    page.onDetach = () => {
      if (pages.get(targetId) !== page) return;
      pages.delete(targetId);
      page.input?.oopif.release(INPUT_SOURCE);
      for (const c of page.conns) c.close(1000, 'target detached');
    };
    contents.debugger.on('message', page.onMessage);
    contents.debugger.on('detach', page.onDetach);
    pages.set(targetId, page);
    page.input?.resume(); // debugger 被摘掉过的话，子会话要重新开
    return page;
  }

  async function onPageMessage(page, conn, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const { id, method, params, sessionId } = msg || {};
    if (typeof method !== 'string') return reply(conn, id, null, 'missing method');
    if (!CLIENT_METHODS.has(method)) return reply(conn, id, null, `${method} is not allowed through the desktop broker`);
    if (method === 'Browser.getVersion') return reply(conn, id, browserVersion());
    // 谁在这个标签上发命令（设备浏览器据此决定窗口里显示哪个标签）
    try { opts.onActivity?.(page.id, method); } catch { /* 回调不许拖垮转发 */ }
    if (page.owned && METRICS_METHODS.has(method)) return reply(conn, id, {});
    try {
      reply(conn, id, await dispatchCommand(page, method, params || {}, sessionId));
    } catch (error) {
      reply(conn, id, null, (error && error.message) || String(error));
    }
  }

  function handleUpgrade(req, socket, head) {
    let url;
    try { url = new URL(req.url, 'http://broker'); } catch { return reject(socket, 400); }
    const leaf = leafOf(url.pathname);
    if (leaf === null) return reject(socket, 404);
    // 网页里发起的连接会带 Origin；CDP 客户端（Node 的 WebSocket）不带。带了就拒，别让任何网页摸到这里。
    if (req.headers.origin) return reject(socket, 403);
    if (leaf === 'devtools/browser') {
      const conn = acceptWebSocket(req, socket, head);
      if (!conn) return;
      browserConns.add(conn);
      conn.on('message', (text) => onBrowserMessage(conn, text));
      conn.on('close', () => browserConns.delete(conn));
      return;
    }
    const m = /^devtools\/page\/([A-Fa-f0-9]+)$/.exec(leaf);
    if (!m) return reject(socket, 404);
    if (!pages.has(m[1])) {
      const view = opts.getView(m[1]);
      if (!view || !view.contents || view.contents.isDestroyed?.()) return reject(socket, 404); // 只认 broker 建的 agent 视图
    }
    // 先握手、再 attach：握手失败时不会留下一个没人用的 debugger 附着
    const conn = acceptWebSocket(req, socket, head);
    if (!conn) return;
    let page;
    try {
      page = attachPage(m[1]);
    } catch (error) {
      log(`[cdp-proxy] attach ${m[1]} failed: ${error.message}`);
      conn.close(1011, 'debugger attach failed');
      return;
    }
    if (!page) {
      conn.close(1011, 'target gone');
      return;
    }
    page.conns.add(conn);
    conn.on('message', (text) => { void onPageMessage(page, conn, text); });
    conn.on('close', () => {
      page.conns.delete(conn);
      if (!page.conns.size && pages.get(m[1]) === page) detachPage(m[1]);
    });
  }

  // 壳在 agent 视图建立 / 标题或地址变化 / 销毁时调用：只报给开了 discover 的浏览器级连接
  function notifyTarget(kind, view) {
    if (kind === 'destroyed') detachPage(view.id);
    const text = kind === 'destroyed'
      ? JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId: view.id } })
      : JSON.stringify({ method: kind === 'created' ? 'Target.targetCreated' : 'Target.targetInfoChanged', params: { targetInfo: targetInfo(view) } });
    for (const c of browserConns) if (c.discover) c.send(text);
  }

  function closeAll() {
    for (const id of [...pages.keys()]) detachPage(id);
    for (const c of browserConns) c.close(1001, 'broker shutting down');
    browserConns.clear();
  }

  return { leafOf, handleHttp, handleUpgrade, notifyTarget, closeAll, CLIENT_METHODS };
}

module.exports = { scaleInput, createCdpProxy, acceptWebSocket, CLIENT_METHODS, MAX_MESSAGE_BYTES };
