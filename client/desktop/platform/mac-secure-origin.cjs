'use strict';

// macOS 局域网 HTTP 服务端安全源开关（纯逻辑，不 require electron，便于单测）。
//
// 背景：客户端通过 http://<局域网IP>:<端口>（HTTP/1.1）连接服务端时，浏览器上下文不是
// Secure Context，前端 web/src/lib/bus.js 拿不到 navigator.locks，多窗口无法经
// Web Locks + BroadcastChannel 共享唯一一条 /api/stream，会退化成每扇窗口各自建流，
// 叠加 /api/attach 等长连接后占满 Chromium 对同主机 6 条 HTTP/1.1 的连接池上限。
//
// 解法：仅在 macOS 上、app.whenReady() 之前同步读取已配置的服务器地址（含备用候选地址），
// 过滤出合法 http: origin 并一次性追加 Chromium 开关：
//   --unsafely-treat-insecure-origin-as-secure=<origin1>,<origin2>
// 非 macOS 一律空操作，不改变 Windows / Linux 客户端行为。

const fs = require('node:fs');
const path = require('node:path');

const SWITCH_NAME = 'unsafely-treat-insecure-origin-as-secure';

/**
 * 规范化单个不安全 HTTP origin：
 * - 仅接受 http: 协议（https: 无需加入；空值与其它协议跳过）；
 * - 使用 new URL().origin 规范化并保留端口；
 * - 拒绝含通配符、逗号、空白、反斜杠、凭据、路径（尾部单个根斜杠除外）、查询串或片段的异常值。
 * 返回规范化后的 origin 字符串；不合法或非 http: 返回 ''。
 */
function normalizeInsecureOrigin(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (/[\x00-\x1f\x7f\s,*\\?#]/.test(raw)) return '';
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd < 0) return '';
  const afterScheme = raw.slice(schemeEnd + 3);
  if (!afterScheme || afterScheme.includes('@')) return '';
  const slash = afterScheme.indexOf('/');
  // 仅允许无路径或末尾单独一个根斜杠，拒绝 /foo、/..、// 等任何路径形态
  if (slash !== -1 && slash !== afterScheme.length - 1) return '';
  let u;
  try { u = new URL(raw); } catch { return ''; }
  if (u.protocol !== 'http:') return '';
  if (!u.hostname || u.hostname.includes('*')) return '';
  if (u.username || u.password || u.search || u.hash) return '';
  if (u.pathname !== '/') return '';
  if (!u.origin || u.origin === 'null') return '';
  return u.origin;
}

/** 同步读取 <clientHome>/config/client.json，不存在或损坏时回 {}。 */
function readClientConfig(clientHome, readFileSync = fs.readFileSync) {
  if (!clientHome || typeof clientHome !== 'string') return {};
  try {
    const file = path.join(clientHome, 'config', 'client.json');
    const parsed = JSON.parse(String(readFileSync(file, 'utf8')).replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 同步收集客户端已配置的全部 http: 服务器 origin（去重保序）：
 * 1. 环境变量 BRIDGE_SERVER_ORIGIN（与 server-link.cjs 的覆盖顺序一致）；
 * 2. client.json 的 server.origin（仅 remote 形态）；
 * 3. client.json 的 server.address.candidates（S1-1 地址自愈记下的备用候选地址）。
 */
function collectInsecureOrigins({ clientHome = '', env = process.env, config = null, readFileSync = fs.readFileSync } = {}) {
  const cfg = config && typeof config === 'object' ? config : readClientConfig(clientHome, readFileSync);
  const rawList = [];
  if (env && typeof env.BRIDGE_SERVER_ORIGIN === 'string' && env.BRIDGE_SERVER_ORIGIN) {
    rawList.push(env.BRIDGE_SERVER_ORIGIN);
  }
  const server = cfg && cfg.server && typeof cfg.server === 'object' ? cfg.server : null;
  if (server && (!server.kind || server.kind === 'remote')) {
    if (typeof server.origin === 'string') rawList.push(server.origin);
    const candidates = server.address && Array.isArray(server.address.candidates) ? server.address.candidates : [];
    for (const item of candidates) {
      if (typeof item === 'string') rawList.push(item);
    }
  }
  const seen = new Set();
  const out = [];
  for (const raw of rawList) {
    const norm = normalizeInsecureOrigin(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * 在 app.whenReady() 之前把收集到的 http: origin 一次性写入 Chromium 命令行开关。
 * 非 macOS 一律空操作；无合法 http: 地址时不追加开关。
 */
function applySecureOrigins({
  app,
  clientHome = '',
  env = process.env,
  config = null,
  platform = process.platform,
  log = () => {},
  readFileSync = fs.readFileSync,
} = {}) {
  if (platform !== 'darwin') {
    return {
      applied: false,
      origins: [],
      needsRestartFor: () => false,
      noteOriginChanged: () => ({ needsRestart: false, origin: '' }),
    };
  }
  const origins = collectInsecureOrigins({ clientHome, env, config, readFileSync });
  const appliedSet = new Set();
  let applied = false;
  if (origins.length > 0 && app && app.commandLine && typeof app.commandLine.appendSwitch === 'function') {
    app.commandLine.appendSwitch(SWITCH_NAME, origins.join(','));
    for (const o of origins) appliedSet.add(o);
    applied = true;
    try { log('[mac-secure-origin] 已启用 HTTP 安全源：' + origins.join(',')); } catch {}
  }
  const needsRestartFor = (nextOrigin) => {
    const norm = normalizeInsecureOrigin(nextOrigin);
    return Boolean(norm && !appliedSet.has(norm));
  };
  const noteOriginChanged = (nextOrigin) => {
    const norm = normalizeInsecureOrigin(nextOrigin);
    if (norm && !appliedSet.has(norm)) {
      try {
        log('[mac-secure-origin] 服务器地址已切到 ' + norm + '（未在本次启动的安全源列表中），重启客户端后生效');
      } catch {}
      return { needsRestart: true, origin: norm };
    }
    return { needsRestart: false, origin: norm };
  };
  return { applied, origins, needsRestartFor, noteOriginChanged };
}

module.exports = {
  SWITCH_NAME,
  normalizeInsecureOrigin,
  readClientConfig,
  collectInsecureOrigins,
  applySecureOrigins,
};
