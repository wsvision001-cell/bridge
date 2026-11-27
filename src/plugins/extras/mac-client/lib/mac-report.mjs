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

export const AUTOMOUNT_STATES = Object.freeze([
  'ok', 'pending', 'auth-failed', 'auth-needed', 'host-unreachable', 'path-missing', 'suffixed', 'duplicate', 'elsewhere',
  'mountpoint-taken', 'mountpoint-not-allowed', 'keychain-locked', 'keychain-error', 'no-credential', 'unsupported', 'ejected', 'mount-failed',
]);
// 客户端按退避梯子重试的状态：这些状态会带下一次重试的时间（别的状态是封锁或终态，不重试）
const RETRY_STATES = ['pending', 'host-unreachable', 'mount-failed', 'keychain-locked', 'keychain-error'];
const AUTH_STATES = ['auth-failed', 'auth-needed'];
const ITEM_ID_RE =/^m-[0-9a-f]{8}$/;
const PLAN_REV_RE = /^[0-9a-f]{16}$/;
const CRED_REV_RE = /^[A-Za-z0-9_-]{1,40}$/;
const isoOk = (v) => (typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : '');

/**
 * 挂载状态：最多 16 项；id 要合格、而且（给了 planIds 时）是这台设备当前计划里的；状态要认识。
 * 会按退避重试的状态才有 nextRetryAt，mount-failed 才有整数 rc；用户名、密码、钥匙串里别的条目、别的挂载一概不收（字段白名单）。
 */
export function sanitizeAutomount(raw, { planIds = null } = {}) {
  if (!isObj(raw)) return undefined;
  const items = [];
  for (const it of Array.isArray(raw.items) ? raw.items : []) {
    if (items.length >= 16) break;
    if (!isObj(it) || typeof it.id !== 'string' || !ITEM_ID_RE.test(it.id)) continue;
    if (planIds && !planIds.has(it.id)) continue;
    if (!AUTOMOUNT_STATES.includes(it.state)) continue;
    const out = { id: it.id, state: it.state };
    // 客户端：mountPoint 是计划里的预期挂载点，mountPoints 才是实际检测到的（suffixed / duplicate / elsewhere 时两者不同），
    // 所以实际的优先；老写法（只有 mountPoint，标量或数组）照旧当作实际路径
    const toPts = (v) => (Array.isArray(v) ? v : [v]).map(absPath).filter(Boolean);
    const actual = toPts(it.mountPoints).slice(0, 4);
    const pts = actual.length ? actual : toPts(it.mountPoint).slice(0, 4);
    if (pts.length) {
      out.mountPoints = pts;
      out.mountPoint = actual.length && typeof it.mountPoint === 'string' && absPath(it.mountPoint) ? absPath(it.mountPoint) : pts[0];
    }
    if (it.how === 'mounted' || it.how === 'present') out.how = it.how;
    const h = cleanHost(it.host);
    if (h) out.host = h;
    if (it.account === 'member-credential') out.account = 'member-credential';
    if (typeof it.bridgeDirVisible === 'boolean') out.bridgeDirVisible = it.bridgeDirVisible;
    if (RETRY_STATES.includes(it.state) && isoOk(it.nextRetryAt)) out.nextRetryAt = it.nextRetryAt;
    if (AUTH_STATES.includes(it.state) && isoOk(it.blockedUntil)) out.blockedUntil = it.blockedUntil;
    if (AUTH_STATES.includes(it.state) && isoOk(it.retryAfter)) out.retryAfter = it.retryAfter;
    if (it.state === 'mount-failed' && Number.isInteger(it.rc) && Math.abs(it.rc) < 2 ** 31) out.rc = it.rc;
    if (isoOk(it.at)) out.at = it.at;
    items.push(out);
  }
  return {
    planRev: typeof raw.planRev === 'string' && PLAN_REV_RE.test(raw.planRev) ? raw.planRev : '',
    credRev: typeof raw.credRev === 'string' && CRED_REV_RE.test(raw.credRev) ? raw.credRev : '',
    items,
  };
}

function cleanErrors(list) {
  const L = REPORT_LIMITS;
  const errors = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (errors.length >= L.errors) break;
    if (!isObj(e)) continue;
    const message = clean(e.message, L.errorLen);
    if (!message) continue;
    errors.push({ source: ERROR_SOURCES.includes(e.source) ? e.source : 'unknown', message });
  }
  return errors;
}

/**
 * 清洗一份上报。→ { report } | { error, code: 'bad-report' | 'bad-version' }。
 * 主机的设备（默认）：report = { client: { version }, host: { names, netbios?, addrs }, fileSharing: { on: true|false|null }, shares, mounts, errors, automount? }。
 * 成员的设备（opts.role === 'member'）：只留 { client, role:'member', automount?, errors }，主机名、共享、挂载一概不存。
 * opts.planIds：这台设备当前计划里的项 id（Set），automount 里不在其中的项丢掉。
 */
export function sanitizeReport(raw, opts = {}) {
  if (!isObj(raw)) return { error: '上报不是 JSON 对象', code: 'bad-report' };
  if (raw.v !== 1) return { error: '不认识的上报版本', code: 'bad-version' };
  const L = REPORT_LIMITS;
  const automount = sanitizeAutomount(raw.automount, { planIds: opts.planIds || null });
  if (opts.role === 'member') {
    return {
      report: {
        client: { version: clean(isObj(raw.client) ? raw.client.version : '', 40) }, role: 'member',
        ...(automount ? { automount } : {}), errors: cleanErrors(raw.errors),
      },
    };
  }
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

  const errors = cleanErrors(raw.errors);

  const on = isObj(raw.fileSharing) && typeof raw.fileSharing.on === 'boolean' ? raw.fileSharing.on : null;
  return {
    report: {
      client: { version: clean(isObj(raw.client) ? raw.client.version : '', 40) },
      host: { names, ...(netbios ? { netbios } : {}), addrs: addrs(host.addrs, L.hostAddrs) },
      fileSharing: { on },
      shares, mounts, errors,
      ...(automount ? { automount } : {}),
    },
  };
}
