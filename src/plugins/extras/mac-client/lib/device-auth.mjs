// 认设备令牌：Mac 客户端查新版走它的「能力基址」/d/<设备令牌>/…（同 Windows 客户端的 /client/version），带的是设备令牌而不是登录态。
//
// 插件公共接口里没有「验设备令牌」这一项。不去 import 核心的设备登记表（内部接口，升级可能改），而是拿同一张令牌
// 回头问本机 bridge 的 GET /api/device/whoami——那是客户端自己也在用的线上接口，核验口径与 /d/<令牌>/… 完全一样
// （吊销、登记它的那次登录已退出、账号停用都会被拒），回的 401 原样转给客户端。
//
// 这一问用 node:http 直连、每次一个不复用的连接（agent: false），不走全局 fetch：核心给全局 fetch 装了按 HTTPS_PROXY /
// HTTP_PROXY 走代理的 dispatcher，NO_PROXY 没写本机地址时，带着设备令牌的请求会被交给代理。
// 地址也只认本机：回环，或这台机器自己网卡上的地址（服务端只听某块网卡时），别的一律不发。

import http from 'node:http';
import net from 'node:net';
import os from 'node:os';

export const DEVICE_TOKEN_RE = /^[A-Za-z0-9_-]{20,}$/;
const MAX_BODY = 64 * 1024;

const busy = () => ({ ok: false, status: 503, body: { error: '暂时核验不了设备，请稍后再试' } });

const bare = (h) => String(h || '').replace(/^\[|\]$/g, '').toLowerCase();

/** host 是不是本机：回环，或本机某块网卡的地址。ifaces 可注入（单测）。 */
export function isLocalAddress(host, ifaces = os.networkInterfaces()) {
  const h = bare(host);
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h)) return true;
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) if (bare(a.address) === h) return true;
  }
  return false;
}

// 只取 http://<本机地址>:<端口>，别的写法（https、带路径、带账号密码、外部主机）都不认
function localTarget(origin, ifaces) {
  let u;
  try { u = new URL(origin); } catch { return null; }
  if (u.protocol !== 'http:' || u.username || u.password || !isLocalAddress(u.hostname, ifaces)) return null;
  return { hostname: bare(u.hostname), port: Number(u.port) || 80 };
}

function getJson(target, path, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, path, method: 'GET', headers, agent: false }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { req.destroy(new Error('body too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        clearTimeout(timer);
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, json });
      });
      res.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end();
  });
}

/**
 * 由服务端监听地址和端口推出「自己连自己」的地址（与核心 agent-api/local-origin.mjs 同一个口径）：
 * 监听任意地址（0.0.0.0 / ::）、没写、写的是主机名：用 127.0.0.1（主机名解析到哪块网卡不知道，回环是最稳的）；
 * 回环地址（127.x / ::1）：照写；只听某块网卡的 IP：就用那个 IP（回环连不上）。没有端口回空。
 */
export function loopbackOrigin(listenHost, port) {
  if (!port) return '';
  const h = bare(listenHost);
  const kind = net.isIP(h);
  if (!h || !kind || h === '0.0.0.0' || h === '::') return `http://127.0.0.1:${port}`;
  return `http://${kind === 6 ? '[' + h + ']' : h}:${port}`;
}

/**
 * 本机 bridge 的地址（自己问自己用）：端口取 ctx.runtime.port，监听地址取 deps.listenHost()（setup 里读核心 config 的 LISTEN_HOST，
 * 见 core-info.mjs；ctx.runtime 里没有这一项）；读不到就当回环。不再经 ctx.ops.call('whoami')：核心的操作名校验要求带点，单字名恒失败。
 * 记住的值放在这个闭包里、按端口记：插件重新加载会重新建一个；连不上时 reset() 丢掉，下次重新读。
 */
export function makeLocalOrigin(ctx, deps = {}) {
  let cache = null;   // { port, origin }
  const fn = async () => {
    const port = ctx.runtime?.port || 0;
    if (cache && cache.port === port) return cache.origin;
    let host = '';
    try { host = (await deps.listenHost?.()) || ''; } catch { host = ''; }
    const origin = loopbackOrigin(host, port);
    if (origin) cache = { port, origin };
    return origin;
  };
  fn.reset = () => { cache = null; };
  return fn;
}

// 核心 NO_AUTH 本机实例的守卫（server.mjs）是一个 order 0 的中间件，插件的设备通道中间件排在它前面（order -10），
// 所以要自己按同一个标准再查一遍：Host 必须是回环；带了 Origin 的，Origin 也得是回环。
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export function noAuthRequestOk(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  if (!LOCAL_HOSTS.has(host)) return false;
  if (req.headers.origin) {
    try { return LOCAL_HOSTS.has(new URL(req.headers.origin).hostname.toLowerCase()); } catch { return false; }
  }
  return true;
}

/**
 * → async (token) => { ok: true, device } | { ok: false, status, body }
 * localOrigin：async () => 'http://127.0.0.1:<端口>' 这样的本机地址；onUnreachable：连不上时调一下（让调用方丢掉记住的地址）。
 */
export function makeDeviceAuth({ localOrigin, onUnreachable, timeoutMs = 5000, ifaces }) {
  return async function deviceAuth(token) {
    if (!DEVICE_TOKEN_RE.test(String(token || ''))) return { ok: false, status: 401, body: { error: '设备未登记或令牌已失效', reason: 'unknown' } };
    let origin = '';
    try { origin = await localOrigin(); } catch {}
    const target = origin ? localTarget(origin, ifaces) : null;
    if (!target) return busy();
    let r;
    try {
      r = await getJson(target, '/api/device/whoami', { Authorization: 'Bearer ' + token, Accept: 'application/json' }, timeoutMs);
    } catch {
      try { onUnreachable?.(); } catch {}
      return busy();
    }
    const j = r.json;
    if (r.status === 200 && j && j.device && typeof j.device.id === 'string') return { ok: true, device: j.device };
    if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, body: j || { error: '设备未登记或令牌已失效' } };
    // 设备功能关着时这条接口不在（404）：照实说没有设备通道
    if (r.status === 404) return { ok: false, status: 404, body: { error: '这台 bridge 没开设备通道' } };
    return busy();
  };
}
