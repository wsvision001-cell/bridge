// Mac 客户端上报的清洗。上报是设备发来的、不可信：逐字段按长度、数量、类型收口，坏的条目丢掉，其余保留。
// 字段规则见 README「设备通道」一节（挂载、共享、本机名字和地址）。

import net from 'node:net';

export const REPORT_LIMITS = Object.freeze({
  names: 8, nameLen: 255, netbiosLen: 15, hostAddrs: 16, mountAddrs: 8, addrLen: 64,
  shares: 64, mounts: 64, errors: 8, pathLen: 1024, textLen: 255, errorLen: 200,
});
const ERROR_SOURCES = ['mount', 'sharing', 'dscl', 'netbios', 'hostname', 'dns', 'smbport', 'unknown'];

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
// 字符串：NFC、去控制字符、按字符数截断
const clean = (v, n) => (typeof v === 'string' ? [...v.normalize('NFC').replace(/[\0-\x1f\x7f]/g, '').trim()].slice(0, n).join('') : '');

/** IP 文本：去 %zone，::ffff:a.b.c.d 还原成 a.b.c.d，小写；不是 IP、回环、link-local 都丢（回 ''）。 */
export function cleanAddr(v) {
  let s = clean(v, REPORT_LIMITS.addrLen).replace(/%.*$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) s = mapped[1];
  const kind = net.isIP(s);
  if (!kind) return '';
  if (kind === 4 && (/^127\./.test(s) || /^169\.254\./.test(s) || s === '0.0.0.0')) return '';
  if (kind === 6 && (s === '::1' || s === '::' || /^fe[89ab]/.test(s))) return '';
  return s;
}

function addrs(list, max) {
  const out = [];
  for (const a of Array.isArray(list) ? list : []) {
    const c = cleanAddr(a);
    if (c && !out.includes(c)) out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

// 主机：丢掉残留的 user@（登录名不收），不带端口
function cleanHost(v) {
  let s = clean(v, REPORT_LIMITS.nameLen + 64);
  const at = s.lastIndexOf('@');
  if (at >= 0) s = s.slice(at + 1);
  s = s.replace(/^[^/]*;/, '');   // 残留的「域;」
  if (!s || /[/\\]/.test(s)) return '';
  return [...s].slice(0, REPORT_LIMITS.nameLen).join('');
}

const absPath = (v) => { const s = clean(v, REPORT_LIMITS.pathLen); return s.startsWith('/') ? s : ''; };

/**
 * 清洗一份上报。→ { report } | { error, code: 'bad-report' | 'bad-version' }。
 * report = { client: { version }, host: { names, netbios?, addrs }, fileSharing: { on: true|false|null }, shares, mounts, errors }。
 */
export function sanitizeReport(raw) {
  if (!isObj(raw)) return { error: '上报不是 JSON 对象', code: 'bad-report' };
  if (raw.v !== 1) return { error: '不认识的上报版本', code: 'bad-version' };
  const L = REPORT_LIMITS;
  const host = isObj(raw.host) ? raw.host : {};
  const names = [];
  for (const n of Array.isArray(host.names) ? host.names : []) {
    const c = clean(n, L.nameLen);
    if (c && !names.includes(c)) names.push(c);
    if (names.length >= L.names) break;
  }
  const netbios = clean(host.netbios, L.netbiosLen);

  const shares = [];
  for (const s of Array.isArray(raw.shares) ? raw.shares : []) {
    if (shares.length >= L.shares) break;
    if (!isObj(s)) continue;
    const name = clean(s.name, L.nameLen);
    const p = absPath(s.path);
    if (name && p) shares.push({ name, path: p });
  }

  const mounts = [];
  for (const m of Array.isArray(raw.mounts) ? raw.mounts : []) {
    if (mounts.length >= L.mounts) break;
    if (!isObj(m)) continue;
    const h = cleanHost(m.host);
    const share = clean(m.share, L.nameLen);
    const mountPoint = absPath(m.mountPoint);
    if (!h || !share || !mountPoint) continue;
    mounts.push({ host: h, share, sub: clean(m.sub, L.pathLen).replace(/^\/+/, ''), mountPoint, addrs: addrs(m.addrs, L.mountAddrs) });
  }

  const errors = [];
  for (const e of Array.isArray(raw.errors) ? raw.errors : []) {
    if (errors.length >= L.errors) break;
    if (!isObj(e)) continue;
    const message = clean(e.message, L.errorLen);
    if (!message) continue;
    errors.push({ source: ERROR_SOURCES.includes(e.source) ? e.source : 'unknown', message });
  }

  const on = isObj(raw.fileSharing) && typeof raw.fileSharing.on === 'boolean' ? raw.fileSharing.on : null;
  return {
    report: {
      client: { version: clean(isObj(raw.client) ? raw.client.version : '', 40) },
      host: { names, ...(netbios ? { netbios } : {}), addrs: addrs(host.addrs, L.hostAddrs) },
      fileSharing: { on },
      shares, mounts, errors,
    },
  };
}
