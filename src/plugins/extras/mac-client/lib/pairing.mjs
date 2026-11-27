// 配对：服务端文件夹的网络位置（locate 的结果）+ 一台 Mac 的上报 → 这台 Mac 上对应的路径，或配不上的具体原因。
// 纯函数，不碰文件系统和网络。最后以 probe.mjs 的两边实测为准：这里主机名对上了、实测却读不到，一样不会保存。
//
// 三种情况（H = UNC 的主机，S = 共享名）：
//   B：H 就是这台 Mac。在 Mac 自己共享出去的文件夹里找叫 S 的，Mac 路径 = 共享的本地路径 + 余下各段（Mac 不会挂载自己的共享）。
//   A：H 是第三方（NAS 等）。在 Mac 的 SMB 挂载里找主机对得上、共享名等于 S 的，Mac 路径 = 挂载点 + 余下各段。
//   C：服务端本机共享（kind=server-share）。同 A，只是挂载的主机要对上服务端自己。

import net from 'node:net';
import { formatPath } from './paths.mjs';

const nfc = (s) => String(s ?? '').normalize('NFC');
const fold = (s) => nfc(s).toLowerCase();

// 去掉 Bonjour 服务名后缀（nas._smb._tcp.local → nas.local）
const BONJOUR = /\._[a-z0-9-]+\._(?:tcp|udp)(?=\.|$)/;

/** 地址文本规整：去 %zone、::ffff:a.b.c.d 还原成 IPv4、小写。不是 IP 回 ''。 */
export function normAddr(a) {
  let s = String(a ?? '').trim().replace(/%.*$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) s = m[1];
  return net.isIP(s) ? s : '';
}

/**
 * 一台主机的「别名集合」：{ names, addrs, nb }。
 *   names：小写原名（去结尾的点、去 Bonjour 后缀）+ 第一个 DNS 标签（去掉 .local 和域名）；写成 IP 的名字归到 addrs；
 *   addrs：各个地址；nb：NetBIOS 名（≤15 字符，只在比较时按前 15 个字符对长名字）。
 * name 可以是一个字符串或一组。
 */
export function aliases(name, addrs = [], netbios = '') {
  const out = { names: new Set(), addrs: new Set(), nb: new Set() };
  for (const n of Array.isArray(name) ? name : [name]) {
    let s = fold(n).trim().replace(/\.$/, '').replace(BONJOUR, '');
    if (!s) continue;
    const ip = normAddr(s);
    if (ip) { out.addrs.add(ip); continue; }
    out.names.add(s);
    out.names.add(s.split('.')[0]);
  }
  for (const a of addrs || []) { const ip = normAddr(a); if (ip) out.addrs.add(ip); }
  const nb = fold(netbios).trim();
  if (nb) out.nb.add(nb);
  return out;
}

// NetBIOS 名最长 15 个字符：一边正好是 15 个字符、另一边更长且以它开头，也算同一个
const nameEq = (x, y) => x === y || (x.length === 15 && y.length > 15 && y.startsWith(x)) || (y.length === 15 && x.length > 15 && x.startsWith(y));

/** 两份别名有交集就算同一台（名字、地址、NetBIOS 名任一对得上）。 */
export function hostsMatch(a, b) {
  for (const x of [...a.names, ...a.nb]) for (const y of [...b.names, ...b.nb]) if (nameEq(x, y)) return true;
  for (const x of a.addrs) if (b.addrs.has(x)) return true;
  return false;
}

/**
 * 挂载点是不是 /Volumes/<共享>-<数字> 这种「重名后缀」写法：basename 去掉 -数字 后等于共享名（不分大小写、NFC）。
 * → { suffixed, base?, n? }
 */
export function suffixInfo(mountPoint, share) {
  const m = /^\/Volumes\/([^/]+)$/.exec(nfc(mountPoint));
  const s = m && /^(.*)-(\d+)$/.exec(m[1]);
  if (s && fold(s[1]) === fold(share)) return { suffixed: true, base: s[1], n: Number(s[2]) };
  return { suffixed: false };
}

const segsOf = (p) => String(p || '').split('/').filter(Boolean);
const joinMac = (base, segs) => (String(base).replace(/\/+$/, '') || '') + (segs.length ? '/' + segs.join('/') : '') || '/';
const sameShare = (a, b) => fold(a) === fold(b);
const startsWithCi = (full, prefix) => prefix.length <= full.length && prefix.every((x, i) => fold(x) === fold(full[i]));

const bs = (u) => '\\\\' + u.host + '\\' + u.share;

/**
 * 各原因码的人话：message（现象）+ hint（怎么办）。p 是上下文：{ unc, macHost, mounts, shares, device… }。
 * 界面显示这里的中文；码本身稳定，别改名。
 */
export const MESSAGES = {
  invalid: () => ({ message: '这不是一个绝对路径', hint: '请换一个路径（形如 D:\\work、\\\\主机\\共享\\目录）' }),
  'not-found': () => ({ message: '服务端上没有这个文件夹', hint: '请检查路径写得对不对，或者它指向的位置是不是还在' }),
  'open-failed': () => ({ message: '服务端打不开这个文件夹', hint: '可能没有权限，或者链接指向的位置有问题' }),
  'not-network': () => ({
    message: '这是服务端本机的文件夹，没有共享出去，Mac 看不到它',
    hint: '请先在 Windows 上把它共享出去，或者改用 NAS / Mac 上共享的文件夹',
  }),
  'mapped-other-session': () => ({
    message: '服务端进程看不到这个盘符（映射盘只在建立它的登录会话里有效）',
    hint: '请改用目录符号链接（mklink /D）或直接写 UNC 路径；以服务账号运行时看不到交互用户映射的盘',
  }),
  'server-unreachable': (p) => ({
    message: `服务端连不上 ${p.unc ? bs(p.unc) : '这个共享'}`,
    hint: '可能是对方没开共享、已睡眠或掉线，或者凭据不对。请在服务端的资源管理器里手动打开一次试试',
  }),
  'target-missing': (p) => ({
    message: 'NAS 能连上，但没有这个文件夹（可能被改名或删了）',
    hint: `服务端能访问 ${p.unc ? bs(p.unc) : '这个共享'}，但里面没有这个目录。请重新选择文件夹，或修正对应的项目路径 / 目录符号链接`,
  }),
  'target-denied': (p) => ({
    message: 'NAS 能连上，但服务端没有权限读这个文件夹',
    hint: `服务端能连上 ${p.unc ? bs(p.unc) : '这个共享'}，但读取这个目录被拒绝了。请检查 NAS 上的权限设置，或服务端访问 NAS 使用的账号`,
  }),
  'device-offline': () => ({ message: '这台 Mac 现在不在线', hint: '请打开那台 Mac 上的 Bridge 客户端' }),
  'no-report': () => ({
    message: '还没有收到这台 Mac 的上报',
    hint: 'Mac 上的 Bridge 客户端可能太旧，或者它的权限档是「关闭」；升级客户端、把权限档调到观察或控制后再点刷新',
  }),
  'report-stale': () => ({ message: '点了刷新，但这台 Mac 没有新的上报', hint: '请看看 Mac 上的 Bridge 有没有在运行，睡眠中的 Mac 也不会回应' }),
  'not-mounted': (p) => ({
    message: `Mac 没有挂载 ${p.unc ? bs(p.unc) : '这个共享'}`,
    hint: `请在 Mac 的访达里「前往 > 连接服务器」输入 smb://${p.unc ? p.unc.host + '/' + p.unc.share : ''}，连接后再点刷新`,
  }),
  'host-ambiguous': (p) => ({
    message: `Mac 挂的是 //${(p.otherHosts || []).join('、') || '别的主机'}/${p.unc?.share || ''}，服务端看到的是 ${p.unc ? bs(p.unc) : ''}，对不上是同一台`,
    hint: '请让两边用同一个主机名或 IP 连接（比如都用 IP），再点刷新',
  }),
  'mount-suffixed': (p) => ({
    message: `Mac 把 ${p.unc?.share || '这个共享'} 挂成了 ${(p.suffixedPoints || [])[0] || '/Volumes/…-1'} 这样带编号的名字，说明 Mac 上已经有一个叫「${p.unc?.share || ''}」的卷（多半是重复挂载或同名卷）`,
    hint: '请在访达里推出多余的那个，重新连接后点「刷新 Mac 上报」。编号重启后可能会变，所以不自动保存',
  }),
  'mount-duplicate': (p) => ({
    message: `Mac 把同一个共享挂了多处：${(p.mountPoints || []).join('、')}`,
    hint: '请在访达里推出多余的，只留一个，再点刷新',
  }),
  'sub-outside': (p) => ({
    message: `Mac 挂载的是共享里的子目录（${(p.subs || []).join('、')}），而这个文件夹不在它下面`,
    hint: '请在 Mac 上连接整个共享（smb://主机/共享），或选一个在该子目录里面的文件夹',
  }),
  'mac-sharing-off': () => ({
    message: 'Mac 没有打开文件共享',
    hint: 'Mac 上：系统设置 > 通用 > 共享 > 文件共享，打开后再点刷新',
  }),
  'mac-share-missing': (p) => ({
    message: `Mac 上没有叫「${p.unc?.share || ''}」的共享${p.shareNames?.length ? `（现有：${p.shareNames.join('、')}）` : ''}`,
    hint: '请在 Mac 的共享设置里把对应文件夹共享出去，共享名要和服务端那边写的一样',
  }),
  'not-host-device': () => ({ message: '这台 Mac 不是服务器主机本人的设备', hint: '成员的 Mac 暂不支持自动配对，请在设置页手填设备 id 的对照行' }),
};

/** 原因码 → { code, message, hint }；不认识的码照原样给 message。 */
export function explain(code, p = {}, fallback = '') {
  const f = MESSAGES[code];
  if (f) return { code, ...f(p) };
  return { code, message: fallback || String(code), hint: '' };
}

const fail = (code, p, extra = {}) => ({ ok: false, ...explain(code, p), ...extra });

/**
 * 配一台 Mac。
 *   located：locate() 的结果；report：这台 Mac 最近一次（清洗过的）上报，没有就 null；
 *   device：{ id, name, online }；server：serverIdentity() 的结果 { names, addrs }。
 * → { ok: true, mac, via: 'mount' | 'share', mountPoint?, case: 'A' | 'B' | 'C' }
 *   | { ok: false, code, message, hint, … }
 */
export function pairOne({ located, report, device, server }) {
  const l = located || {};
  if (!l.unc || l.kind === 'invalid' || l.kind === 'local') return fail(l.code || 'invalid', {});
  const ctx = { unc: l.unc };
  if (device && device.online === false) return fail('device-offline', ctx);
  if (!report) return fail('no-report', ctx);

  const hostAl = aliases(l.unc.host, l.hostAddrs || []);
  const macAl = aliases(report.host?.names || [], report.host?.addrs || [], report.host?.netbios || '');
  const srvAl = aliases(server?.names || [], server?.addrs || []);
  const segs = l.unc.segs || [];

  const isServer = l.kind === 'server-share' || hostsMatch(srvAl, hostAl);
  const r = l.kind === 'unc' && !isServer && hostsMatch(macAl, hostAl)
    ? pairOwnShare(l, report, ctx, segs)
    : pairMount(l, report, ctx, segs, isServer ? srvAl : hostAl, isServer ? 'C' : 'A');
  if (r.ok && l.reachable === false) {
    const code = l.code === 'target-missing' || l.code === 'target-denied' ? l.code : 'server-unreachable';
    return fail(code, ctx);
  }
  return r;
}

// 情况 B
function pairOwnShare(l, report, ctx, segs) {
  const shares = report.shares || [];
  const names = shares.map((s) => s.name);
  if (report.fileSharing?.on === false) return fail('mac-sharing-off', ctx);
  const hit = shares.find((s) => sameShare(s.name, l.unc.share));
  if (!hit) return fail('mac-share-missing', { ...ctx, shareNames: names });
  return { ok: true, case: 'B', via: 'share', mac: joinMac(hit.path, segs) };
}

// 情况 A / C
function pairMount(l, report, ctx, segs, targetAl, kase) {
  const mounts = report.mounts || [];
  const sameShareMounts = mounts.filter((m) => sameShare(m.share, l.unc.share));
  const hostMounts = sameShareMounts.filter((m) => hostsMatch(aliases(m.host, m.addrs || []), targetAl));
  if (!hostMounts.length) {
    if (sameShareMounts.length) return fail('host-ambiguous', { ...ctx, otherHosts: [...new Set(sameShareMounts.map((m) => m.host))] });
    return fail('not-mounted', ctx);
  }
  const usable = hostMounts.filter((m) => startsWithCi(segs, segsOf(m.sub)));
  if (!usable.length) return fail('sub-outside', { ...ctx, subs: hostMounts.map((m) => m.sub).filter(Boolean) });
  const points = usable.map((m) => m.mountPoint);
  const suffixed = usable.filter((m) => suffixInfo(m.mountPoint, l.unc.share).suffixed);
  if (suffixed.length) {
    return fail('mount-suffixed', { ...ctx, suffixedPoints: suffixed.map((m) => m.mountPoint), mountPoints: points },
      { also: usable.length > 1 ? ['mount-duplicate'] : [], mountPoints: points });
  }
  if (usable.length > 1) return fail('mount-duplicate', { ...ctx, mountPoints: points }, { mountPoints: points });
  const m = usable[0];
  return { ok: true, case: kase, via: 'mount', mountPoint: m.mountPoint, mac: joinMac(m.mountPoint, segs.slice(segsOf(m.sub).length)) };
}

export const AUTO_NOTE = '自动配对';
export const isAutoNote = (note) => String(note || '').startsWith(AUTO_NOTE);

/**
 * 已保存的自动配对行和这台设备最新上报对不对得上：每行的 Mac 路径必须落在某个挂载点或共享路径里面。
 * rules：normalizeRules 的规则；→ 问题的人话列表（空 = 都对得上）。
 */
export function macSideIssues(rules, deviceId, report) {
  if (!report) return [];
  const roots = [...(report.mounts || []).map((m) => m.mountPoint), ...(report.shares || []).map((s) => s.path)].map(segsOf);
  const out = [];
  for (const r of rules || []) {
    if (!isAutoNote(r.note) || r.device !== deviceId) continue;
    const mac = r.mac?.segs || [];
    if (!roots.some((root) => root.length && startsWithCi(mac, root))) {
      out.push(`${formatPath(r.server)} 对应的 ${formatPath(r.mac)} 已不在这台 Mac 上报的挂载或共享里`);
    }
  }
  return out;
}
