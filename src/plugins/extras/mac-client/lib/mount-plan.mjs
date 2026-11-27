// 挂载清单：一对「服务端 UNC ↔ Mac 路径」怎么变成 Mac 客户端要挂的一个 SMB 共享（或共享下的一个子目录）。
// 纯函数，不碰文件系统和网络；UNC 位置由调用方用 locate() 解析好了传进来。
//
// 计划（plan）是下发给 Mac 客户端的：只有主机名、共享名、子路径、挂载点、认证方式，永远没有用户名和密码。

import { createHash } from 'node:crypto';
import net from 'node:net';
import { formatPath, parsePath, ruleFitsDevice } from './paths.mjs';
import { aliases, hostsMatch } from './pairing.mjs';
import { instantiate } from './member-rule.mjs';

const nfc = (s) => String(s ?? '').normalize('NFC');
const fold = (s) => nfc(s).toLowerCase();
const eq = (a, b) => fold(a) === fold(b);
const segsEq = (a, b) => a.length === b.length && a.every((x, i) => eq(x, b[i]));
const startsWith = (full, prefix) => prefix.length <= full.length && prefix.every((x, i) => eq(x, full[i]));
const endsWith = (full, suffix) => suffix.length <= full.length && suffix.every((x, i) => eq(x, full[full.length - suffix.length + i]));

export const MAX_ITEMS = 16;
export const RETRY = Object.freeze({ minSec: 15, maxSec: 600 });
const BONJOUR = /\._[a-z0-9-]+\._(?:tcp|udp)(?=\.|$)/;

/** 计划项 id：按「源 + 挂载点」做哈希，同一项一直不变。源和挂载点不分大小写。 */
export function itemId({ kind, host, share, path: p, mountPoint }) {
  const key = [kind, fold(host), fold(share), fold(p || ''), fold(mountPoint)].join('\n');
  return 'm-' + createHash('sha256').update(key).digest('hex').slice(0, 8);
}

/** 服务端定位结果的缓存键（规则的服务端路径）。 */
export const locKey = (p) => formatPath(typeof p === 'string' ? parsePath(p) : p).toLowerCase();

// 没给 home 时认 /Users/<名字>/… 的形状（服务端不知道 Mac 上的主目录；客户端自己还会再核对一遍）
function underHome(segs, home) {
  if (home) {
    const h = String(home).split('/').filter(Boolean);
    return h.length > 0 && segs.length > h.length && startsWith(segs, h);
  }
  return segs[0] === 'Users' && segs.length >= 3;
}

/**
 * U = locate 解析出的 { host, share, segs }；M = Mac 路径（parsePath 的结果或字符串），U 在 Mac 上就是 M。
 * 要挂 //host/share/<p> 到某个挂载点，让 U 的「挂载点以下」部分和 M 的「挂载点以下」部分是同一串（tail）。
 *   /Volumes/<v>…：挂载点是 /Volumes/<v>，method 'volumes'。NetFS 自己起挂载点的名字：p 不空时是 p 的最后一段，
 *                  p 为空时是共享名，这个名字必须等于 v，否则挂出来的位置和 M 对不上。
 *   主目录下：    method 'dir'（NetFS 的 MountAtMountDir）。管理员的行取最长的相同末尾（挂得最高），
 *                  成员（opts.narrow）一律只挂他自己那一层（tail 为空），挂载范围最小。
 * → { ok:true, host, share, path, pathSegs, mountPoint, method, sub, tail } | { ok:false, code }
 */
export function mountFrom(U, M, { home = '', narrow = false } = {}) {
  const m = typeof M === 'string' ? parsePath(M, { slashes: 'posix' }) : M;
  if (!U || !m || m.kind !== 'posix' || !m.segs.length) return { ok: false, code: 'template-mismatch' };
  const rest = U.segs || [];
  let mountSegs;
  let tail;
  let method;
  if (m.segs[0] === 'Volumes') {
    if (m.segs.length < 2) return { ok: false, code: 'template-mismatch' };
    method = 'volumes';
    mountSegs = m.segs.slice(0, 2);
    tail = m.segs.slice(2);
  } else {
    method = 'dir';
    let n = 0;
    if (!narrow) {
      while (n < rest.length && n < m.segs.length && eq(rest[rest.length - 1 - n], m.segs[m.segs.length - 1 - n])) n++;
      // 挂载点必须仍在主目录下面：把尾巴缩短到满足为止
      while (n > 0 && !underHome(m.segs.slice(0, m.segs.length - n), home)) n--;
    }
    mountSegs = m.segs.slice(0, m.segs.length - n);
    tail = m.segs.slice(m.segs.length - n);
    if (!underHome(mountSegs, home)) return { ok: false, code: 'mountpoint-not-allowed' };
  }
  if (!endsWith(rest, tail)) return { ok: false, code: 'template-mismatch' };
  const pathSegs = rest.slice(0, rest.length - tail.length);
  if (method === 'volumes') {
    const name = pathSegs.length ? pathSegs[pathSegs.length - 1] : U.share;
    if (!eq(name, mountSegs[1])) return { ok: false, code: 'template-mismatch' };
  }
  return { ok: true, host: U.host, share: U.share, path: pathSegs.join('/'), pathSegs, mountPoint: '/' + mountSegs.join('/'), method, sub: pathSegs.length > 0, tail };
}

const hostName = (h) => nfc(h).trim().replace(/\.$/, '').replace(BONJOUR, '');
const uniqCi = (list) => { const seen = new Set(); return list.filter((x) => { const k = x.toLowerCase(); if (!x || seen.has(k)) return false; seen.add(k); return true; }); };

/**
 * 客户端按顺序挑第一个能解析的主机写法：
 *   1. 这台 Mac 最近一次上报里，同一个共享已有挂载时用的主机写法（只对管理员的 Mac 有用）；
 *   2. H；3. H 里没有点、又不是 IP 时加上 H.local；4. 服务端对 H 解析出的 IPv4 地址（最多 4 个）。
 * 只给主机名或 IPv4，不带 user@、端口、IPv6（URL 里写起来要加方括号，没有必要）。
 */
export function hostsFor(H, report, addrs = [], share = '') {
  const out = [];
  const target = aliases(H, addrs || []);
  for (const m of report?.mounts || []) {
    if (!eq(m.share, share)) continue;
    if (hostsMatch(aliases(m.host, m.addrs || []), target)) out.push(hostName(m.host));
  }
  const h = hostName(H);
  out.push(h);
  if (h && !h.includes('.') && !net.isIP(h)) out.push(h + '.local');
  out.push(...(addrs || []).filter((a) => net.isIPv4(a)).slice(0, 4));
  return uniqCi(out.filter((x) => x.length <= 255 && !/[@/\\:\s]/.test(x))).slice(0, 6);
}

const itemOf = (kind, mf, hosts) => {
  const base = { kind, hosts, share: mf.share, path: mf.path, mountPoint: mf.mountPoint, method: mf.method };
  return {
    id: itemId({ kind, host: mf.host, share: mf.share, path: mf.path, mountPoint: mf.mountPoint }),
    ...base, auth: kind === 'member' ? 'bridge' : 'keychain', checkBridgeDir: kind === 'member',
  };
};

const getLoc = (located, rule) => (located instanceof Map ? located.get(locKey(rule.server)) : located?.[locKey(rule.server)]);

/**
 * 管理员某台 Mac 的挂载清单。
 *   rules：normalizeRules 的规则；device：{ id, name }；report：这台 Mac 最近一次上报（可 null）；
 *   located：Map（键 locKey(规则服务端路径)）→ locate 的结果；server：serverIdentity() 的结果。
 * 跳过：写给别的设备的行、mount:false 的行、没解析出 UNC 的行、情况 B（UNC 的主机就是这台 Mac 自己，它不用挂自己的共享）。
 * → { items, skipped: [{ n, code }], byRule: { 规则序号: 计划项 id } }
 */
export function adminPlan({ rules, device, report, located, server }) {
  const items = [];
  const skipped = [];
  const byRule = {};
  const srvAl = aliases(server?.names || [], server?.addrs || []);
  const macAl = report ? aliases(report.host?.names || [], report.host?.addrs || [], report.host?.netbios || '') : null;
  for (const rule of rules || []) {
    if (rule.member || rule.mount === false) continue;
    if (!ruleFitsDevice(rule, device, { byName: true })) continue;
    const l = getLoc(located, rule);
    if (!l || !l.unc || !l.unc.host) { skipped.push({ n: rule.n, code: l?.code || 'not-located' }); continue; }
    const hostAl = aliases(l.unc.host, l.hostAddrs || []);
    const isServer = l.kind === 'server-share' || hostsMatch(srvAl, hostAl);
    if (l.kind === 'unc' && !isServer && macAl && hostsMatch(macAl, hostAl)) { skipped.push({ n: rule.n, code: 'own-share' }); continue; }
    const mf = mountFrom(l.unc, rule.mac);
    if (!mf.ok) { skipped.push({ n: rule.n, code: mf.code }); continue; }
    const it = itemOf('admin', mf, hostsFor(l.unc.host, report, l.hostAddrs, l.unc.share));
    byRule[rule.n] = it.id;
    if (!items.some((x) => x.id === it.id)) items.push(it);
  }
  return { items: items.slice(0, MAX_ITEMS), skipped, byRule };
}

// 同一台主机、同一个共享，a 的路径是 b 的路径的前缀（或相等）
const sameShare = (a, b) => eq(a.host, b.host) && eq(a.share, b.share);
const scopeContains = (scope, p) => !!p && sameShare(scope, p) && startsWith(p.segs, scope.segs);

const SERVER_CODE = { 'not-found': 'server-dir-missing', 'not-network': 'not-network', 'target-missing': 'target-missing', 'target-denied': 'target-denied' };

/**
 * 某个成员的挂载项。tpl = parseTemplate 的结果；located = locate(usersRoot\<id>) 的结果；
 * areas = { root, system }：usersRoot 与 _system 的 UNC 位置（{ host, share, segs }，没有网络位置就是 null）。
 *
 * 挂载范围 //H/S/p 必须在他自己的目录里面或者正好等于它；范围包含 usersRoot 或 _system（是它们的上级或相等）也不行。
 * 这两种情况都要 wide=true 才放行，放行时带 warn:'wide'。
 * → { ok:true, item, warn? } | { ok:false, code }
 */
export function memberPlan({ id, tpl, wide = false, located, areas = {}, home = '' }) {
  if (!tpl || tpl.ok !== true) return { ok: false, code: 'template-invalid' };
  const M = instantiate(tpl, id);
  if (!M) return { ok: false, code: 'template-invalid' };
  if (!located) return { ok: false, code: 'not-located' };
  if (!located.unc || !located.unc.host) return { ok: false, code: SERVER_CODE[located.code] || (located.kind === 'local' ? 'not-network' : 'server-unreachable') };
  const U = located.unc;
  const mf = mountFrom(U, M, { home, narrow: true });
  if (!mf.ok) return { ok: false, code: mf.code };
  const scope = { host: U.host, share: U.share, segs: mf.pathSegs };
  const withinOwn = sameShare(scope, U) && startsWith(scope.segs, U.segs);
  const coversSystem = scopeContains(scope, areas.root) || scopeContains(scope, areas.system);
  const needWide = !withinOwn || coversSystem;
  if (needWide && !wide) return { ok: false, code: 'wide-blocked' };
  const it = itemOf('member', mf, hostsFor(U.host, null, located.hostAddrs, U.share));
  const warn = needWide
    ? 'wide'
    : (located.reachable === false
      ? (located.code === 'target-missing' || located.code === 'target-denied' ? located.code : 'server-unreachable')
      : undefined);
  return { ok: true, item: it, ...(warn ? { warn } : {}) };
}

const canon = (it) => JSON.stringify(Object.fromEntries(Object.keys(it).sort().map((k) => [k, it[k]])));
const CTL_RE = /[\0-\x1f\x7f]/;

/** 清洗管理员计划里的 avoidAccounts：只收合法非空用户名，大小写不敏感去重，最多 16 条，绝不放密码。 */
export function normalizeAvoidAccounts(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const s = nfc(raw).trim();
    if (!s || [...s].length > 128 || CTL_RE.test(s)) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= 16) break;
  }
  return out;
}

/** 从成员统一凭据元信息（只取 user / domain，绝不碰密码）生成要避开的账号写法列表（含 DOMAIN\user 与 user@domain）。 */
export function avoidAccountsFromCred(credInfo) {
  if (!credInfo || credInfo.set !== true || typeof credInfo.user !== 'string') return [];
  const u = nfc(credInfo.user).trim();
  const d = typeof credInfo.domain === 'string' ? nfc(credInfo.domain).trim() : '';
  if (!u || CTL_RE.test(u)) return [];
  const raw = [u];
  if (d && !CTL_RE.test(d)) raw.push(`${d}\\${u}`, `${u}@${d}`);
  return normalizeAvoidAccounts(raw);
}

/** 计划的修订号：items、凭据 rev 与管理员的 avoidAccounts 规范化以后取 sha256 前 16 位；条目顺序无关。 */
export function planRev(items, credRev = '', drain = false, clearCredential = false, avoidAccounts = []) {
  const lines = [...(items || [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(canon);
  const avoid = normalizeAvoidAccounts(avoidAccounts).map((x) => x.toLowerCase()).sort();
  // drain / clearCredential / 非空 avoidAccounts 才进哈希：没带这些字段的计划 rev 与之前完全一样；
  // 进哈希是因为「空清单 -> 空清单 + 清盘 / 清凭据」或「成员凭据用户名变更」时客户端要靠 rev 拿到最新要求
  return createHash('sha256')
    .update(
      lines.join('\n')
      + '\n#' + String(credRev || '')
      + (drain ? '\n#drain' : '')
      + (clearCredential ? '\n#clear-cred' : '')
      + (avoid.length ? '\n#avoid:' + avoid.join('\0') : ''),
    )
    .digest('hex').slice(0, 16);
}

// 空清单的原因（只是说明，客户端只认 drain === true 才清盘）：
//   tier-not-allowed / account-disabled：真降为普通档、账号停用或删除（drain: true）；
//   trust-pending：遗留的完全信任账号管理员还没确认，按普通档处理但不清盘；
//   disabled：自动挂载总开关或成员总规则关着；unavailable：暂时算不出来（定位失败、模板无效、读不到账号库）。
export const PLAN_REASONS = Object.freeze(['tier-not-allowed', 'account-disabled', 'trust-pending', 'disabled', 'unavailable']);

/**
 * 下发给客户端的计划（不含 changed）。credRev 是当前统一凭据的 rev（没配就空）。
 * credential 只在「成员计划里有 bridge 项、而且凭据已设置」时给，永远没有密码。
 * avoidAccounts 只给管理员计划（含成员统一凭据用户名及域写法，没配为空数组），绝不含密码。
 * drain（只认 === true）：叫这台 Mac 推出自己挂的盘并删钥匙串条目；
 * clearCredential（只认 === true，且仅成员无凭据非 drain 时有效）：叫成员 Mac 只删钥匙串里的统一凭据条目，不推卷；
 * reason 见 PLAN_REASONS，不认识的丢掉。
 */
export function buildPlan({ role, items, credRev = '', drain = false, clearCredential = false, reason = '', avoidAccounts = [] }) {
  const list = (items || []).slice(0, MAX_ITEMS);
  const bridge = list.find((x) => x.auth === 'bridge');
  const credential = role === 'member' && bridge && credRev ? { rev: credRev, host: bridge.hosts[0] || '' } : null;
  const clear = drain === true;
  const clearCred = !clear && role === 'member' && clearCredential === true && !credential;
  const avoid = role === 'admin' ? normalizeAvoidAccounts(avoidAccounts) : null;
  return {
    v: 1, role, rev: planRev(list, credential ? credRev : '', clear, clearCred, avoid || []), items: list, credential, retry: { ...RETRY },
    ...(avoid !== null ? { avoidAccounts: avoid } : {}),
    ...(clear ? { drain: true } : {}), ...(clearCred ? { clearCredential: true } : {}), ...(PLAN_REASONS.includes(reason) ? { reason } : {}),
  };
}
