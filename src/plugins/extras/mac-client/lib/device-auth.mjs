// 认设备令牌：Mac 客户端查新版走它的「能力基址」/d/<设备令牌>/…（同 Windows 客户端的 /client/version），带的是设备令牌而不是登录态。
//
// 插件公共接口里没有「验设备令牌」这一项。不去 import 核心的设备登记表（内部接口，升级可能改），而是拿同一张令牌
// 回头问本机 bridge 的 GET /api/device/whoami——那是客户端自己也在用的线上接口，核验口径与 /d/<令牌>/… 完全一样
// （吊销、登记它的那次登录已退出、账号停用都会被拒），回的 401 原样转给客户端。
// 本机地址取 whoami 操作里的 server.local（服务端只听某块网卡时也对），拿不到再退回 127.0.0.1:<端口>。

export const DEVICE_TOKEN_RE = /^[A-Za-z0-9_-]{20,}$/;

/**
 * → async (token) => { ok: true, device } | { ok: false, status, body }
 * localOrigin：async () => 'http://127.0.0.1:8787' 这样的本机地址。
 */
export function makeDeviceAuth({ localOrigin, fetchImpl = fetch, timeoutMs = 5000 }) {
  return async function deviceAuth(token) {
    if (!DEVICE_TOKEN_RE.test(String(token || ''))) return { ok: false, status: 401, body: { error: '设备未登记或令牌已失效', reason: 'unknown' } };
    let origin = '';
    try { origin = await localOrigin(); } catch {}
    if (!origin) return { ok: false, status: 503, body: { error: '暂时核验不了设备，请稍后再试' } };
    let r;
    try {
      r = await fetchImpl(origin + '/api/device/whoami', {
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, status: 503, body: { error: '暂时核验不了设备，请稍后再试' } };
    }
    let j = null;
    try { j = await r.json(); } catch {}
    if (r.status === 200 && j && j.device && typeof j.device.id === 'string') return { ok: true, device: j.device };
    if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, body: j || { error: '设备未登记或令牌已失效' } };
    // 设备功能关着时这条接口不在（404）：照实说没有设备通道
    if (r.status === 404) return { ok: false, status: 404, body: { error: '这台 bridge 没开设备通道' } };
    return { ok: false, status: 503, body: { error: '暂时核验不了设备，请稍后再试' } };
  };
}
