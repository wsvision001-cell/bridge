'use strict';

// macOS：本机挂了哪些 SMB 盘、自己共享了哪些文件夹、本机叫什么名字、有哪些地址——给「路径对照表自动配对」上报用。
// 解析函数是纯函数（输入命令输出的文字，单测在 Windows 上就能跑）；采集 collectReport 的外部依赖（命令、os、dns、net）全部由调用方注入。
// 不上报 SMB 登录用户名与域（mount 输出里 user@ 那段在解析时就丢掉），不上报文件列表和卷大小。
// 所有命令都免 sudo、不经 shell：execFile + 绝对路径 + 5 秒时限 + LANG=C。
// 非 darwin 上 collectReport 回 null，而且一条命令都不跑。

const { execFile } = require('node:child_process');
const nodeNet = require('node:net');
const nodeOs = require('node:os');
const nodeDns = require('node:dns').promises;

const MOUNT = '/sbin/mount';
const SHARING = '/usr/sbin/sharing';
const DSCL = '/usr/bin/dscl';
const SCUTIL = '/usr/sbin/scutil';
const DEFAULTS = '/usr/bin/defaults';
const SMB_PREF = '/Library/Preferences/SystemConfiguration/com.apple.smb.server';

const RUN_TIMEOUT_MS = 5000;
const DNS_TIMEOUT_MS = 2000;
const PORT_TIMEOUT_MS = 300;
const MAX_REPORT_BYTES = 32 * 1024 - 512;   // 契约上限 32 KB，留一点余量给请求外壳

const LIMITS = {
  names: 8, nameLen: 255,
  netbiosLen: 15,
  hostAddrs: 16, mountAddrs: 8, addrLen: 64,
  shares: 64, mounts: 64,
  shareNameLen: 255, pathLen: 1024, subLen: 1024,
  errors: 8, errorLen: 200,
};

const nfc = (s) => String(s ?? '').normalize('NFC');

/** 默认执行器：只收绝对路径，回 stdout 文字；失败抛错（带 code / killed / stderr）。 */
function defaultRun(file, args = []) {
  if (typeof file !== 'string' || !file.startsWith('/')) return Promise.reject(new Error('只允许绝对路径的命令'));
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      timeout: RUN_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, LANG: 'C', LC_ALL: 'C' },
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr || '').slice(0, 2000);
        reject(error);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

const decodePart = (s) => {
  try { return decodeURIComponent(s); } catch { return s; }
};

/** Bonjour 服务名 nas._smb._tcp.local → nas.local；别的原样返回。 */
function bonjourHost(host) {
  return String(host ?? '').replace(/\._smb\._tcp(?=\.|$)/i, '');
}

// //[域;][用户@]主机[:端口]/共享[/子路径] on /挂载点 (smbfs, …)：来源段里没有空格（共享名里的空格是 %20）
const MOUNT_LINE = /^\/\/(\S+) on (\/.*) \(smbfs[,)]/;
const MOUNTED_BY = /mounted by (\S+?)[,)]/;

/**
 * mount 的输出 → [{ host, share, sub, mountPoint }]，只收 smbfs；默认用户名与域丢掉；共享名 / 子路径已解码。
 * 传了 me（当前登录用户名）时每行多一个 byMe：这个卷是不是本人挂的。
 * 传了 includeUser: true 时另保留 user（SMB 来源 //user@host/share 的 user 段，含域写法）：
 * byMe 与 user 只在客户端本机内存核验用，绝不进上报。
 */
function parseMount(text, { me = '', includeUser = false } = {}) {
  if (typeof text !== 'string') return [];
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const m = MOUNT_LINE.exec(line);
    if (!m) continue;
    const source = m[1];
    const slash = source.indexOf('/');
    if (slash < 0) continue;
    let authority = source.slice(0, slash);
    let user = '';
    const at = authority.lastIndexOf('@');
    if (at >= 0) {
      if (includeUser) user = nfc(decodePart(authority.slice(0, at)));
      authority = authority.slice(at + 1);
    }
    let host;
    if (authority.startsWith('[')) {
      const end = authority.indexOf(']');
      host = end > 0 ? authority.slice(1, end) : authority;
    } else {
      host = authority.replace(/:\d+$/, '');
    }
    const segs = source.slice(slash + 1).split('/').filter(Boolean).map(decodePart);
    host = nfc(decodePart(host));
    if (!host || !segs.length) continue;
    const row = { host, share: nfc(segs[0]), sub: nfc(segs.slice(1).join('/')), mountPoint: nfc(m[2]) };
    if (me) row.byMe = (MOUNTED_BY.exec(line) || [])[1] === me;
    if (includeUser && user) row.user = user;
    rows.push(row);
  }
  return rows;
}

// ---- 全部挂载点的表（确认「这个路径真的落在一个已挂载的卷上」用，不限文件系统） ----

const ANY_MOUNT_LINE = /^.+? on (\/.*) \(([A-Za-z0-9_]+)[,)]/;

/** mount 的输出 → [{ mountPoint, fstype }]（所有文件系统）。 */
function parseMountTable(text) {
  if (typeof text !== 'string') return [];
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const m = ANY_MOUNT_LINE.exec(line);
    if (m) rows.push({ mountPoint: nfc(m[1]), fstype: m[2].toLowerCase() });
  }
  return rows;
}

/** 路径落在哪个挂载点上：取最长的挂载点前缀（按整段比较，不分大小写）；表里一条都不沾就回 null。 */
function mountOwning(path, table) {
  const p = lc(path);
  let best = null;
  for (const row of table || []) {
    const mp = lc(row.mountPoint).replace(/\/+$/, '');
    const hit = mp === '' || p === mp || p.startsWith(mp + '/');
    if (hit && (!best || mp.length > lc(best.mountPoint).replace(/\/+$/, '').length)) best = row;
  }
  return best;
}

/** 现在所有挂载点的表；跑不出来就抛错（调用方一律当「没挂载」处理，不能当成通过）。 */
async function mountTable({ run = defaultRun } = {}) {
  return parseMountTable(await run(MOUNT, []));
}

// ---- 已有挂载的匹配（自动挂载用） ----

/** 一个主机的各种叫法：原名、去掉 Bonjour 后缀的名字、第一个标签、解析出的地址；小写去重。 */
function hostAliases(host, addrs = []) {
  const out = new Set();
  const h = bonjourHost(String(host ?? '')).trim().toLowerCase();
  if (h) {
    out.add(h);
    if (!nodeNet.isIP(h)) out.add(h.split('.')[0]);
  }
  for (const a of addrs || []) {
    const n = normalizeAddr(a);
    if (n) out.add(n);
  }
  return [...out];
}

const lc = (s) => nfc(s).toLowerCase();
const trimSlash = (s) => lc(s).replace(/^\/+|\/+$/g, '');

/**
 * 在 mount 解析结果里找出和挂载项（{ hosts, share, path }）是同一个源的行：主机的叫法有交集，共享名和子路径相等（不分大小写，NFC）。
 * aliasesOf(host) → 这个主机的各种叫法（调用方负责解析 DNS）。
 */
function findMounts(rows, item, aliasesOf = (h) => hostAliases(h)) {
  const wanted = new Set();
  for (const h of item?.hosts || []) for (const a of aliasesOf(h) || []) wanted.add(String(a).toLowerCase());
  const share = lc(item?.share || '');
  const sub = trimSlash(item?.path || '');
  return (rows || []).filter((r) => {
    if (lc(r.share) !== share || trimSlash(r.sub) !== sub) return false;
    return (aliasesOf(r.host) || []).some((a) => wanted.has(String(a).toLowerCase()));
  });
}

/**
 * sharing -l 的输出 → [{ name, path }]，只收开了 SMB 共享的（AFP 单开、shared 为 0 的不收）；name 取 smb 段里的名字。
 * 顶格的 name: 开一条记录；afp: / smb: / ftp: 开一个小节（真机上这几行缩进一个 tab，小节里的键缩进「4 个空格加 2 个 tab」，
 * 所以不能按缩进是否为 0 来认）：值以 { 开头，或者顶格，就是小节开始；只有 } 的行结束小节。
 */
function parseSharingList(text) {
  if (typeof text !== 'string') return [];
  const records = [];
  let cur = null;
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\}\s*$/.test(line)) { section = ''; continue; }
    const m = /^(\s*)([^:]+?):\s*(.*)$/.exec(line);
    if (!m) continue;
    const indent = m[1].length;
    const key = m[2].trim().toLowerCase();
    const value = m[3].trim();
    if (/^(afp|smb|ftp)$/.test(key) && cur && (value.startsWith('{') || indent === 0)) { section = key; continue; }
    if (indent === 0) {
      if (key === 'name') { cur = { name: value, path: '', smbName: '', smbShared: false }; records.push(cur); section = ''; }
      else if (key === 'path' && cur) cur.path = value;
    } else if (section === 'smb' && cur) {
      if (key === 'name') cur.smbName = value;
      else if (key === 'shared') cur.smbShared = /^(1|yes|true)$/i.test(value);
    }
  }
  return records
    .filter((r) => r.smbShared && r.path.startsWith('/'))
    .map((r) => ({ name: nfc(r.smbName || r.name), path: nfc(r.path) }));
}

const unescapeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** dscl -plist . -read /SharePoints/<名> 的 plist 文字 → { name, path } 或 null（没开 SMB / 缺路径）。 */
function parseDsclSharePoint(plistText) {
  if (typeof plistText !== 'string') return null;
  const attrs = {};
  const re = /<key>([^<]+)<\/key>\s*(?:<array>\s*<string>([^<]*)<\/string>[\s\S]*?<\/array>|<string>([^<]*)<\/string>)/g;
  let m;
  while ((m = re.exec(plistText))) {
    attrs[m[1].replace(/^dsAttrTypeNative:/, '')] = unescapeXml((m[2] ?? m[3] ?? '').trim());
  }
  const dir = attrs.directory_path;
  const name = attrs.smb_name;
  if (!dir || !dir.startsWith('/') || !name) return null;
  // 没有 smb_shared 这个键时，有 smb_name 就当作开着
  if ('smb_shared' in attrs && !/^(1|yes|true)$/i.test(attrs.smb_shared)) return null;
  return { name: nfc(name), path: nfc(dir) };
}

/** defaults read 的输出 → 字符串 / 字符串数组 / null。 */
function parseDefaultsValue(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  const unquote = (v) => v.trim().replace(/,$/, '').replace(/^"(.*)"$/, '$1');
  if (s.startsWith('(')) {
    return s.split(/\r?\n/).slice(1).map((l) => l.trim()).filter((l) => l && l !== ')').map(unquote).filter(Boolean);
  }
  return unquote(s);
}

// ---- 地址 ----

function normalizeAddr(raw) {
  let a = String(raw ?? '').trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  return mapped ? mapped[1] : a;
}

/** 值得上报的地址：不要回环、link-local、未指定地址。 */
function usableAddr(raw) {
  const a = normalizeAddr(raw);
  if (!a || a.length > LIMITS.addrLen) return false;
  if (nodeNet.isIPv4(a)) return !(a.startsWith('127.') || a.startsWith('169.254.') || a === '0.0.0.0');
  if (nodeNet.isIPv6(a)) return !(a === '::1' || a === '::' || /^fe[89ab]/.test(a));
  return false;
}

const uniq = (list) => [...new Set(list)];

function ownAddrs(os) {
  const out = [];
  let ifaces = {};
  try { ifaces = os.networkInterfaces() || {}; } catch { /* 取不到就空 */ }
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      if (item && !item.internal && usableAddr(item.address)) out.push(normalizeAddr(item.address));
    }
  }
  return uniq(out).slice(0, LIMITS.hostAddrs);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('超时'), { killed: true })), ms); timer.unref?.(); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 连一下本机的 SMB 端口：连上 true，连不上 false；没给 net 就是 null（没探）。 */
function probePort(net, port) {
  if (!net || typeof net.createConnection !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    let socket = null;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch { /* 已经关了 */ }
      resolve(value);
    };
    timer = setTimeout(() => finish(false), PORT_TIMEOUT_MS);
    timer.unref?.();
    try {
      socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    } catch { finish(false); }
  });
}

// ---- 采集 ----

/** 命令失败的原因（不带命令输出，免得把别的东西带进上报）。 */
function reasonOf(error) {
  if (error?.killed || error?.code === 'ETIMEDOUT' || error?.signal) return '超时';
  if (Number.isInteger(error?.code)) return `退出码 ${error.code}`;
  return '失败';
}

function fitSize(report, max = MAX_REPORT_BYTES) {
  const size = () => Buffer.byteLength(JSON.stringify(report));
  while (size() > max && (report.mounts.length || report.shares.length)) {
    // 哪边占得多就从哪边丢最后一条
    const m = Buffer.byteLength(JSON.stringify(report.mounts));
    const s = Buffer.byteLength(JSON.stringify(report.shares));
    if (m >= s && report.mounts.length) report.mounts.pop();
    else report.shares.pop();
  }
  return report;
}

/**
 * 采集一份上报（设计稿 §8.3）：{ v:1, client:{version}, host:{names,netbios?,addrs}, fileSharing:{on}, shares, mounts, errors }。
 * run(file, args) → Promise<stdout>；os / dns / net 默认用 node 自带的。任何一项失败只在 errors 里记一条，其余照常。
 */
async function collectReport({
  run = defaultRun, os = nodeOs, dns = nodeDns, net = nodeNet, version = '', platform = process.platform,
} = {}) {
  if (platform !== 'darwin') return null;
  const errors = [];
  const note = (source, label, error) => {
    const message = `${label} ${reasonOf(error)}`.slice(0, LIMITS.errorLen);
    if (!errors.some((e) => e.source === source && e.message === message)) errors.push({ source, message });
  };
  const exec = (file, args) => withTimeout(Promise.resolve().then(() => run(file, args)), RUN_TIMEOUT_MS + 1000);

  const mountsTask = exec(MOUNT, []).then(parseMount, (error) => { note('mount', 'mount', error); return []; });

  const sharesTask = (async () => {
    try { return parseSharingList(await exec(SHARING, ['-l'])); } catch (error) { note('sharing', 'sharing -l', error); }
    // sharing 不能用时退到目录服务里的共享点记录
    try {
      const names = (await exec(DSCL, ['.', '-list', '/SharePoints'])).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, LIMITS.shares);
      const found = await Promise.all(names.map((n) => exec(DSCL, ['-plist', '.', '-read', '/SharePoints/' + n]).then(parseDsclSharePoint, () => undefined)));
      if (found.includes(undefined)) note('dscl', 'dscl', {});
      return found.filter(Boolean);
    } catch (error) { note('dscl', 'dscl', error); return []; }
  })();

  const namesTask = (async () => {
    const names = [];
    try { names.push(os.hostname()); } catch (error) { note('hostname', 'hostname', error); }
    try {
      const local = (await exec(SCUTIL, ['--get', 'LocalHostName'])).trim();
      if (local) names.push(local, local + '.local');
    } catch (error) { note('hostname', 'scutil', error); }
    try {
      const computer = (await exec(SCUTIL, ['--get', 'ComputerName'])).trim();
      // 带空格的电脑名没人会写进 UNC，不当主机名报
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(computer)) names.push(computer);
    } catch (error) { note('hostname', 'scutil', error); }
    const seen = new Set();
    return names.map((n) => nfc(n).trim()).filter((n) => {
      const k = n.toLowerCase();
      if (!n || n.length > LIMITS.nameLen || seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, LIMITS.names);
  })();

  const netbiosTask = exec(DEFAULTS, ['read', SMB_PREF, 'NetBIOSName']).then((out) => {
    const v = parseDefaultsValue(out);
    return typeof v === 'string' && v.length > 0 && v.length <= LIMITS.netbiosLen ? nfc(v) : '';
  }, (error) => {
    // 没设过自定义 NetBIOS 名时键不存在：不是故障
    if (!/does not exist/i.test(String(error?.stderr || error?.message || ''))) note('netbios', 'defaults', error);
    return '';
  });

  const portTask = probePort(net, 445);

  const [mountRows, shareRows, names, netbios, smbOn] = await Promise.all([mountsTask, sharesTask, namesTask, netbiosTask, portTask]);

  const shares = shareRows
    .filter((s) => s.name && s.name.length <= LIMITS.shareNameLen && s.path.length <= LIMITS.pathLen)
    .slice(0, LIMITS.shares);

  const mounts = mountRows
    .map(({ byMe, user, ...m }) => ({ ...m, host: bonjourHost(m.host) }))
    .filter((m) => m.host.length <= LIMITS.nameLen && m.share.length <= LIMITS.shareNameLen && m.sub.length <= LIMITS.subLen && m.mountPoint.length <= LIMITS.pathLen)
    .slice(0, LIMITS.mounts);

  // 挂载主机解析成地址：服务端那边名字写法和 IP 写法才对得上。每个主机只解析一次，最多 16 个
  const lookups = new Map();
  let dnsFailed = 0;
  for (const m of mounts) {
    if (lookups.has(m.host) || lookups.size >= 16) continue;
    if (nodeNet.isIP(m.host)) { lookups.set(m.host, Promise.resolve(usableAddr(m.host) ? [normalizeAddr(m.host)] : [])); continue; }
    lookups.set(m.host, withTimeout(Promise.resolve().then(() => dns.lookup(m.host, { all: true })), DNS_TIMEOUT_MS)
      .then((list) => uniq((list || []).map((x) => x?.address).filter(usableAddr).map(normalizeAddr)), () => { dnsFailed++; return []; }));
  }
  const resolved = new Map(await Promise.all([...lookups].map(async ([h, p]) => [h, await p])));
  if (dnsFailed) errors.push({ source: 'dns', message: `dns 解析挂载主机失败 ${dnsFailed} 个` });
  for (const m of mounts) m.addrs = (resolved.get(m.host) || []).slice(0, LIMITS.mountAddrs);

  const host = { names, addrs: ownAddrs(os) };
  if (netbios) host.netbios = netbios;

  return fitSize({
    v: 1,
    client: { version: String(version || '').slice(0, 40) },
    host,
    fileSharing: { on: smbOn },
    shares,
    mounts,
    errors: errors.slice(0, LIMITS.errors),
  });
}

module.exports = {
  defaultRun, parseMount, parseSharingList, parseDsclSharePoint, parseDefaultsValue, bonjourHost, collectReport, hostAliases, findMounts,
  parseMountTable, mountOwning, mountTable, usableAddr, normalizeAddr, LIMITS,
};
