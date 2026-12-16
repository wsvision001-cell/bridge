'use strict';
//
// 更新包下载器（纯逻辑，不碰 electron，可单测：update-download.test.cjs）。
//
// 为什么要并发分块：安装包 200MB，回源要经服务端所在电脑的 cloudflared 隧道。实测
// （2026-07-26，一台国内 VPS）同一台机器直连 Cloudflare 边缘 3.4MB/s，一走隧道只剩
// 181KB/s——瓶颈是「大陆 → lax01 → 大陆」这条 RTT ~190ms 的跨太平洋回源，单条 TCP
// 在高 RTT + 有丢包的链路上恒被 BDP 卡死。中继（host/relay-server.mjs
// streamClientInstaller）本来就支持 Range，这里把它用起来，顺带做断点续传：
// 链路一抖不用从头再下 200MB。
//
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { createHash } = require('node:crypto');
const { t } = require('./i18n.cjs');

const DEFAULT_WORKERS = 6;
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const DEFAULT_TRIES = 4;
// 一块 30s 没吐出任何字节就判停顿——隧道抖动时连接常「不断也不动」，
// 光等 TCP 自己超时要好几分钟。
const DEFAULT_STALL_MS = 30_000;

function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('data', (c) => hash.update(c));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

function readPlan(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return null; }
}

// —— 走代理（2026-12-15）——
// Node 的 fetch(undici) 和 https.request 都不看系统代理 / Clash：直连 GitHub 不稳的网络里，实测下到一半
// 就 connect ETIMEDOUT / 连接重置。代理由调用方经 deps 传进来（deps.proxy 或 deps.proxyFor(url)，
// main.cjs 用 Electron 的 resolveProxy + 本机代理端口探测给出），这里只认 HTTP 代理，
// 用 CONNECT 隧道把每条连接（探针、每个分块、单流）都挂上去。没给代理 = 原来的直连，一行不变。

// 'http://h:p' / 'h:p' / Chromium PAC 串 'PROXY h:p; DIRECT' → { host, port }；认不出（SOCKS、HTTPS 代理、DIRECT）→ null
function parseProxy(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  const first = s.split(';')[0].trim();
  let m = /^PROXY\s+(\S+)$/i.exec(first);
  let hostPort = m ? m[1] : null;
  if (!hostPort) {
    m = /^http:\/\/([^/?#]+)\/?$/i.exec(first);
    if (m) hostPort = m[1].replace(/^[^@]*@/, '');
    else if (/^[^\s:/]+:\d+$/.test(first)) hostPort = first;
  }
  if (!hostPort) return null;
  const hp = /^\[?([^\]]+?)\]?:(\d+)$/.exec(hostPort);
  if (!hp) return null;
  const port = Number(hp[2]);
  if (!(port > 0 && port < 65536)) return null;
  return { host: hp[1], port };
}
function proxyLabel(p) { return p ? `${p.host}:${p.port}` : ''; }

// 经代理开一条到 host:port 的 CONNECT 隧道，回调拿到已打通的裸 socket
function openTunnel(proxy, host, port, timeoutMs, cb) {
  const sock = net.connect({ host: proxy.host, port: proxy.port });
  let buf = Buffer.alloc(0);
  let done = false;
  const finish = (error) => {
    if (done) return;
    done = true;
    sock.removeListener('data', onData);
    sock.setTimeout(0);
    if (error) { sock.destroy(); cb(error); } else cb(null, sock);
  };
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const at = buf.indexOf('\r\n\r\n');
    if (at < 0) { if (buf.length > 16384) finish(new Error(t('代理 CONNECT 返回 {status}', { status: '?' }))); return; }
    const status = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(buf.subarray(0, at).toString('latin1'))?.[1] || 0);
    if (status !== 200) return finish(new Error(t('代理 CONNECT 返回 {status}', { status: status || '?' })));
    const rest = buf.subarray(at + 4);
    if (rest.length) sock.unshift(rest);
    finish(null);
  };
  sock.setTimeout(timeoutMs, () => finish(new Error(t('连接代理超时'))));
  sock.once('error', (e) => finish(e));
  sock.once('close', () => finish(new Error(t('代理已断开连接'))));
  sock.on('connect', () => {
    const target = `${host.includes(':') ? `[${host}]` : host}:${port}`;
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n\r\n`);
  });
  sock.on('data', onData);
}

// 一个经代理隧道建连接的 Agent（https 目标在隧道里再握 TLS）。Agent 的 createConnection 允许走回调异步给 socket。
function makeTunnelAgent(proxy, isTls, opts = {}, timeoutMs = 20_000) {
  const Ctor = isTls ? https.Agent : http.Agent;
  const agent = new Ctor(opts);
  agent.createConnection = (options, cb) => {
    const host = options.host || options.hostname || 'localhost';
    const port = Number(options.port) || (isTls ? 443 : 80);
    openTunnel(proxy, host, port, timeoutMs, (error, sock) => {
      if (error) return cb(error);
      if (!isTls) return cb(null, sock);
      const servername = options.servername || (net.isIP(host) ? undefined : host);
      const tlsSock = tls.connect({ ...options, host, port, socket: sock, servername });
      cb(null, tlsSock);
    });
    return undefined;
  };
  return agent;
}

// 按 deps.proxy 给某个地址挑一次性 Agent（探针、单流、跨协议跳转用；分块走各自的常驻 Agent）
function oneShotAgent(u, deps) {
  if (!deps.proxy) return undefined;
  return makeTunnelAgent(deps.proxy, u.protocol === 'https:', { keepAlive: false }, deps.timeoutMs || 20_000);
}

// 经代理的 GET：跟随跳转，拿到最终应答（IncomingMessage）。idleMs 同时管连接和读数据的停顿。
function proxiedGet(url, headers, deps, idleMs, hops = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const agent = oneShotAgent(u, deps);
    const req = mod.request(u, { agent, headers });
    let settled = false;
    const fail = (error) => { if (settled) return; settled = true; req.destroy(); agent?.destroy(); reject(error); };
    req.setTimeout(idleMs, () => { const e = new Error(t('连接超时')); req.destroy(e); fail(e); });
    req.on('error', fail);
    req.on('response', (res) => {
      if (settled) return;
      const location = res.headers.location;
      if (REDIRECT_STATUSES.has(res.statusCode) && location && hops < MAX_REDIRECTS) {
        let next = null;
        try { next = new URL(location, u); } catch { /* 坏跳转按普通应答交回 */ }
        if (next && (next.protocol === 'https:' || next.protocol === 'http:')) {
          settled = true;
          res.resume();
          req.setTimeout(0);
          agent?.destroy();
          return resolve(proxiedGet(next.href, headers, deps, idleMs, hops + 1));
        }
      }
      settled = true;
      res.on('close', () => agent?.destroy());
      resolve(res);
    });
    req.end();
  });
}

/**
 * 探针：一个字节的 Range 请求。
 * 206 → 能分块，并从 Content-Range 拿权威总长；
 * 200 → 对端把 Range 吞了（body 是整包，必须立刻 cancel，别把 200MB 读进内存）。
 */
async function probeRange(url, fallbackTotal = 0, deps = {}) {
  let status; let header; let cancel;
  if (deps.proxy) {
    const res = await proxiedGet(url, { Range: 'bytes=0-0', 'Cache-Control': 'no-store', 'Accept-Encoding': 'identity' },
      deps, deps.timeoutMs || 20_000);
    status = res.statusCode;
    header = (name) => { const v = res.headers[name]; return v == null ? null : String(v); };
    cancel = async () => { res.destroy(); };
  } else {
    const doFetch = deps.fetchImpl || fetch;
    const response = await doFetch(url, {
      cache: 'no-store',
      headers: { Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(deps.timeoutMs || 20_000),
    });
    status = response.status;
    header = (name) => response.headers.get(name);
    cancel = async () => { await response.body?.cancel(); };
  }
  if (status < 200 || status > 299) {
    try { await cancel(); } catch { /* 忽略 */ }
    throw new Error(t('更新服务返回 {status}', { status }));
  }
  const cr = /\/(\d+)\s*$/.exec(header('content-range') || '');
  let total = Number(fallbackTotal) || 0;
  let ranged = false;
  if (status === 206 && cr) { ranged = true; total = Number(cr[1]) || total; }
  else if (header('content-length')) total = Number(header('content-length')) || total;
  try { await cancel(); } catch { /* 忽略 */ }
  return { ranged: ranged && total > 0, total };
}

/**
 * 每个 worker 一个 Agent、每个 Agent 一条 socket。
 *
 * **不能用 fetch 干这件事**：Node 的 fetch(undici) 在已有一条 keep-alive 连接时，会把
 * 同时发出的请求全排进那一条连接（实测：先发一个探针把连接热起来，随后 4 个并发请求
 * 峰值并发仍是 1）。HTTP/1.1 上排队 = 串行，分块就完全白做——而我们要的恰恰是「多条
 * TCP 各自跑各自的拥塞窗口」来绕开单流在高 RTT 链路上的 BDP 天花板。所以这里退回
 * node:http(s)，用 maxSockets:1 的独立 Agent 把「一路一条连接」钉死。
 */
function makeAgent(url, deps = {}) {
  const isTls = new URL(url).protocol === 'https:';
  if (deps.proxy) return makeTunnelAgent(deps.proxy, isTls, { keepAlive: true, maxSockets: 1, maxFreeSockets: 1 }, deps.timeoutMs || 20_000);
  const Ctor = isTls ? https.Agent : http.Agent;
  return new Ctor({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
}

// node:http(s) 不会自己跟随跳转，而 GitHub Release 的下载地址先回 302 到 release-assets 的签名地址
// （签名有时效，所以每块都从原地址重新跳，不缓存跳转后的地址）。
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

// 一块的下载：写进 fh 的 [start, end] 区间。
function fetchChunkInto(url, fh, start, end, onBytes, deps = {}, hops = 0) {
  if (deps.chunkImpl) return deps.chunkImpl(url, fh, start, end, onBytes, deps);
  const stallMs = deps.stallMs || DEFAULT_STALL_MS;
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    // 这一路的 Agent 是按首个地址的协议建的；跳到另一种协议就用默认 Agent（https.Agent 喂给 http.request 会直接抛错）
    // 走代理时，跨协议跳转也得经代理：临时建一个一次性的隧道 Agent，这块结束就销毁
    const own = deps.agent && (deps.agent instanceof https.Agent) === (u.protocol === 'https:') ? deps.agent : undefined;
    const temp = own ? undefined : oneShotAgent(u, deps);
    const agent = own || temp;
    if (temp) {
      const destroyTemp = () => { try { temp.destroy(); } catch { /* 忽略 */ } };
      resolve = ((r) => (v) => { destroyTemp(); r(v); })(resolve);
      reject = ((r) => (e) => { destroyTemp(); r(e); })(reject);
    }
    const req = mod.request(u, {
      agent,
      headers: {
        Range: `bytes=${start}-${end}`,
        'Cache-Control': 'no-store',
        'Accept-Encoding': 'identity',        // 别让中间层再压一遍，压了 Range 就对不上
      },
    });
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(error);
    };
    // socket 空闲计时：隧道抖动时连接常「不断也不动」，光等 TCP 自己超时要好几分钟。
    req.setTimeout(stallMs, () => fail(new Error(t('下载分块超时'))));
    req.on('error', fail);
    req.on('response', (res) => {
      const location = res.headers.location;
      if (REDIRECT_STATUSES.has(res.statusCode) && location && hops < MAX_REDIRECTS) {
        let next = null;
        try { next = new URL(location, u); } catch { /* 下面按坏跳转处理 */ }
        if (next && (next.protocol === 'https:' || next.protocol === 'http:')) {
          if (settled) return;
          settled = true;
          res.resume();                       // 把跳转应答的小 body 读干净，这条连接还能复用
          req.setTimeout(0);
          // 跳转后的那次请求有自己的停顿计时；Range 头照带
          return resolve(fetchChunkInto(next.href, fh, start, end, onBytes, deps, hops + 1));
        }
      }
      // 206 之外一律当失败：200 说明对端把 Range 吞了，整包塞进来会覆盖别的分块。
      // 跳不过去的 3xx（没有 Location / 跳太多次）也交给单流——它用 fetch，会自己跟随跳转。
      if (res.statusCode !== 206) {
        const error = new Error(t('下载分块返回 {status}', { status: res.statusCode }));
        error.noRange = res.statusCode === 200 || (res.statusCode >= 300 && res.statusCode < 400);
        res.resume();
        return fail(error);
      }
      let pos = start;
      res.on('data', (buf) => {
        if (settled) return;
        if (pos + buf.length - 1 > end) return fail(new Error(t('下载分块返回的数据超出请求范围')));
        const at = pos;
        pos += buf.length;
        res.pause();                          // 落盘期间别再收，保证写入顺序与背压
        fh.write(buf, 0, buf.length, at).then(
          () => { if (settled) return; onBytes(buf.length); res.resume(); },
          fail,
        );
      });
      res.on('aborted', () => fail(new Error(t('下载分块连接已中断'))));
      res.on('error', fail);
      res.on('end', () => {
        if (settled) return;
        if (pos !== end + 1) return fail(new Error(t('下载分块不完整（{got}/{want}）', { got: pos - start, want: end - start + 1 })));
        settled = true;
        req.setTimeout(0);                    // 别让计时器留在池化 socket 上
        resolve(pos - start);
      });
    });
    req.end();
  });
}

/**
 * 并发分块 + 断点续传。返回 { ok, resumedBytes }；ok=false 表示对端其实不支持 Range，
 * 调用方应回落单流。
 */
async function downloadRanged(url, partial, total, latest, onProgress, deps = {}) {
  const log = deps.log || (() => {});
  const workers = Math.max(1, Math.min(16, Number(deps.workers) || DEFAULT_WORKERS));
  const chunkBytes = Math.max(1 << 16, Number(deps.chunkBytes) || DEFAULT_CHUNK_BYTES);
  const tries = Math.max(1, Number(deps.tries) || DEFAULT_TRIES);
  const plan = `${partial}.json`;

  const chunks = [];
  for (let start = 0; start < total; start += chunkBytes) {
    chunks.push({ start, end: Math.min(total - 1, start + chunkBytes - 1) });
  }

  // 续传盘点：计划文件必须与这一版的 size/sha256/分块大小完全对上，否则一律推倒重来。
  let done = new Set();
  const saved = readPlan(plan);
  if (saved && saved.version === latest.version && saved.size === total
      && saved.chunkBytes === chunkBytes && String(saved.sha256 || '') === String(latest.sha256 || '')
      && Array.isArray(saved.done) && fs.existsSync(partial)) {
    done = new Set(saved.done.filter((i) => Number.isInteger(i) && i >= 0 && i < chunks.length));
  } else {
    await fsp.rm(partial, { force: true }).catch(() => {});
    await fsp.rm(plan, { force: true }).catch(() => {});
  }
  const resumedBytes = [...done].reduce((sum, i) => sum + (chunks[i].end - chunks[i].start + 1), 0);
  if (resumedBytes) log(`[update] 续传：已有 ${done.size}/${chunks.length} 块（${(resumedBytes / 1048576).toFixed(1)}MB）`);

  const fh = await fsp.open(partial, fs.existsSync(partial) ? 'r+' : 'w+');
  let received = resumedBytes;
  let noRange = false;
  let agents = [];
  try {
    await fh.truncate(total);
    // 排队写：几路同时完成时并发 writeFile 同一个文件会写花（Windows 上实测 JSON 损坏 → 续传全丢）
    let planChain = Promise.resolve();
    const savePlan = () => (planChain = planChain.then(() => fsp.writeFile(plan, JSON.stringify({
      version: latest.version, size: total, sha256: latest.sha256 || '', chunkBytes, done: [...done],
    }))).catch(() => { /* 计划文件丢了最多是不能续传 */ }));

    const queue = chunks.map((_, i) => i).filter((i) => !done.has(i));
    let cursor = 0;
    let fatal = null;
    const worker = async (_unused, slot) => {
      for (;;) {
        if (fatal) return;
        const i = queue[cursor++];
        if (i === undefined) return;
        const { start, end } = chunks[i];
        let lastError = null;
        for (let attempt = 1; attempt <= tries && !fatal; attempt++) {
          const before = received;
          try {
            await fetchChunkInto(url, fh, start, end, (n) => { received += n; onProgress(received); }, { ...deps, agent: agents[slot] });
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            received = before;                       // 这一块作废，进度退回重试前，别虚报
            onProgress(received);
            if (error.noRange) { noRange = true; fatal = error; return; }
            log(`[update] 分块 ${i} 第 ${attempt} 次失败：${error.message}`);
            if (attempt < tries) await new Promise((r) => setTimeout(r, (deps.retryDelayMs ?? 500) * attempt));
          }
        }
        if (lastError) { fatal = lastError; return; }
        done.add(i);
        await savePlan();
      }
    };
    const lanes = Math.min(workers, Math.max(1, queue.length));
    agents = Array.from({ length: lanes }, () => makeAgent(url, deps));
    await Promise.all(Array.from({ length: lanes }, worker));
    if (fatal) {
      if (noRange) return { ok: false, resumedBytes };
      throw fatal;
    }
  } finally {
    for (const a of agents) { try { a.destroy(); } catch { /* 忽略 */ } }
    await fh.close().catch(() => {});
  }
  return { ok: true, resumedBytes };
}

// 老路：一条流从头拉到尾。对端不支持 Range 时的兜底，没有续传。
async function downloadSingleStream(url, partial, total, onProgress, deps = {}) {
  if (deps.proxy) return downloadSingleStreamProxied(url, partial, total, onProgress, deps);
  const doFetch = deps.fetchImpl || fetch;
  await fsp.rm(partial, { force: true }).catch(() => {});
  const response = await doFetch(url, { cache: 'no-store' });
  if (!response.ok || !response.body) throw new Error(t('下载更新失败（{status}）', { status: String(response.status) }));
  const out = fs.createWriteStream(partial, { flags: 'wx' });
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const buffer = Buffer.from(chunk.value);
      received += buffer.length;
      if (!out.write(buffer)) await new Promise((resolve) => out.once('drain', resolve));
      onProgress(received);
    }
    await new Promise((resolve, reject) => out.end((error) => error ? reject(error) : resolve()));
  } catch (error) {
    out.destroy();
    throw error;
  }
  if (total && received !== total) throw new Error(t('下载不完整（{received}/{total}）', { received, total }));
}

// 单流的代理版：fetch 挂不上隧道，改用 node:http(s) + 隧道 Agent，语义同上（跟随跳转、失败抛错、不续传）
async function downloadSingleStreamProxied(url, partial, total, onProgress, deps) {
  await fsp.rm(partial, { force: true }).catch(() => {});
  const res = await proxiedGet(url, { 'Cache-Control': 'no-store', 'Accept-Encoding': 'identity' }, deps, deps.stallMs || DEFAULT_STALL_MS);
  if (res.statusCode < 200 || res.statusCode > 299) {
    res.destroy();
    throw new Error(t('下载更新失败（{status}）', { status: String(res.statusCode) }));
  }
  const out = fs.createWriteStream(partial, { flags: 'wx' });
  let received = 0;
  try {
    await new Promise((resolve, reject) => {
      res.on('aborted', () => reject(new Error(t('下载分块连接已中断'))));
      res.on('error', reject);
      res.on('data', (buf) => {
        received += buf.length;
        if (!out.write(buf)) { res.pause(); out.once('drain', () => res.resume()); }
        onProgress(received);
      });
      res.on('end', resolve);
      res.on('close', () => { if (!res.complete) reject(new Error(t('下载分块连接已中断'))); });
    });
    await new Promise((resolve, reject) => out.end((error) => error ? reject(error) : resolve()));
  } catch (error) {
    res.destroy();
    out.destroy();
    throw error;
  }
  if (total && received !== total) throw new Error(t('下载不完整（{received}/{total}）', { received, total }));
}

// 日志里绝不能出现设备令牌：中继地址长这样 https://…/d/<token>/client/download。
function maskUrl(u) {
  return String(u).replace(/\/d\/[A-Za-z0-9_-]{8,}/, '/d/…').replace(/\?.*$/, '');
}

// 这个源该走的代理：deps.proxyFor(url)（调用方按地址判，本机/局域网的中继会给空）优先，其次固定的 deps.proxy
async function pickProxy(url, deps) {
  let raw = deps.proxy || '';
  if (typeof deps.proxyFor === 'function') {
    try { raw = (await deps.proxyFor(url)) || ''; } catch { raw = ''; }
  }
  return typeof raw === 'object' && raw && raw.host && raw.port ? { host: raw.host, port: Number(raw.port) } : parseProxy(raw);
}

// 从一个源把包下到 partial（分块优先、必要时单流）。有代理先走代理，网络类失败再直连试一次；
// 分块进度（.partial + 计划文件）两条路共用，代理下到一半挂了，直连从断点接着下。
async function downloadFrom(url, partial, total, latest, onProgress, deps) {
  const log = deps.log || (() => {});
  const proxy = await pickProxy(url, deps);
  const routes = proxy ? [proxy, null] : [null];
  for (let i = 0; i < routes.length; i++) {
    const via = routes[i];
    try {
      if (via) log(`[update] 经代理 ${proxyLabel(via)} 下载 ${maskUrl(url)}`);
      else if (i > 0) log(`[update] 代理不通，改直连再试一次：${maskUrl(url)}`);
      return await downloadVia(url, partial, total, latest, onProgress, { ...deps, proxy: via });
    } catch (error) {
      if (error.noFallback || i === routes.length - 1) throw error;
      log(`[update] 经代理 ${proxyLabel(via)} 失败：${error.message}`);
    }
  }
  throw new Error(t('无可用的下载源'));
}

async function downloadVia(url, partial, total, latest, onProgress, deps) {
  const log = deps.log || (() => {});
  const plan = `${partial}.json`;
  const probe = await probeRange(url, total, deps);
  let ranged = probe.ranged;
  const size = probe.total || Number(total) || 0;
  // 长度对不上就别下了——多半是镜像上放的还是上一版，下完也只会 sha 不过。
  if (latest.size && size && Number(latest.size) !== size) {
    const error = new Error(t('文件大小不符（{size}，清单中为 {expected}）', { size, expected: latest.size }));
    error.noFallback = true;                    // 内容问题，换条路也一样
    throw error;
  }
  let resumedBytes = 0;
  try {
    if (ranged) {
      const out = await downloadRanged(url, partial, size, latest, onProgress, deps);
      resumedBytes = out.resumedBytes;
      if (!out.ok) { log('[update] 对端不支持 Range，回落单流下载'); ranged = false; }
    }
    if (!ranged) await downloadSingleStream(url, partial, size, onProgress, deps);
  } catch (error) {
    if (!ranged) {
      await fsp.rm(partial, { force: true }).catch(() => {});
      await fsp.rm(plan, { force: true }).catch(() => {});
    }
    throw error;
  }
  return { ranged, total: size, resumedBytes };
}

/**
 * 下载一个版本的安装包到 `partial`，按顺序试多个源。
 *
 * 多源存在的理由：包放在服务端所在的电脑上，客户端回源要经 cloudflared 隧道跨太平洋
 * （见 update-download.cjs 顶部）。把同一个包同时放一份到客户端能直连的地方（对象存储/
 * 国内镜像），清单里带上 mirrors，客户端就先走那条；镜像挂了/是旧版/内容不对，
 * 自动退回中继这条永远正确的路。
 *
 * **镜像不需要被信任**：清单（版本、size、sha256）来自带设备令牌的中继，包下完按
 * sha256 校验，对不上就整份作废换下一个源。所以镜像可以是公开 URL。
 *
 * 返回 { ranged, total, resumedBytes, source, digest }。
 */
async function downloadInstaller({ url, urls, partial, total, latest, onProgress, ...deps }) {
  const log = deps.log || (() => {});
  const plan = `${partial}.json`;
  const sources = (Array.isArray(urls) && urls.length ? urls : [url]).filter(Boolean);
  let lastError = new Error(t('无可用的下载源'));
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    const last = i === sources.length - 1;
    try {
      if (i > 0) log(`[update] 换源重试：${maskUrl(src)}`);
      const out = await downloadFrom(src, partial, total, latest, onProgress, deps);
      const digest = await fileSha256(partial);
      if (latest.sha256 && digest.toLowerCase() !== String(latest.sha256).toLowerCase()) {
        // 内容不可信：整份作废（不能留着续传，否则会一直续一个坏文件）。
        await fsp.rm(partial, { force: true }).catch(() => {});
        await fsp.rm(plan, { force: true }).catch(() => {});
        throw new Error(t('安装包校验失败（SHA-256 不符）'));
      }
      return { ...out, source: src, digest };
    } catch (error) {
      lastError = error;
      log(`[update] 源失败（${maskUrl(src)}）：${error.message}`);
      if (last) throw error;
      // 换源不清 .partial：分块是按偏移写的，同一个 sha 的包换个源可以接着下。
    }
  }
  throw lastError;
}

module.exports = {
  downloadInstaller, downloadFrom, downloadRanged, downloadSingleStream, probeRange, fileSha256, maskUrl,
  parseProxy, makeTunnelAgent,
  DEFAULT_WORKERS, DEFAULT_CHUNK_BYTES,
};
