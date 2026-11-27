'use strict';

// macOS：按服务端下发的挂载清单自动挂 SMB 共享（设计稿 §4）。
// 清单里每一项是「主机 + 共享 + 子路径 → 固定挂载点」，客户端随登录启动后：
//   · 管理员的 Mac 先按本地缓存的清单挂一轮（缓存里没有密码），服务端没起来也能挂；同时去服务端取最新清单；
//     成员的 Mac 先联网确认清单（3–5 秒超时）再挂：离线期间可能已被降档，拿不到确认就不挂成员项（管理员项仍是先挂后刷新）；
//   · 已经挂着的（不管当初是谁挂的）直接复用；同一个源挂成 X-1 之类的重复挂载只识别并报告，不推出用户自己挂的卷；
//   · 网络不通 / NAS 没起来按项退避重试；睡眠唤醒、网络切换后清零退避重新检查；
//   · 统一账号（auth:'bridge'）的凭据由服务端经加密通道下发，存进登录钥匙串后用它挂载；auth-failed 不按退避重试，
//     免得多台 Mac 一起输错把 NAS 上这个账号锁掉。
//   · 成员降档 / 账号停用：服务端对他的 Mac 回空清单并带 drain: true。收到它才推出由本客户端自己挂上的卷、删掉本客户端写进钥匙串的那一条，
//     用户自己挂的卷和钥匙串里别的条目一概不碰；推不出（卷在用）或钥匙串被锁就留着，隔几分钟再试。
//     空清单但没有 drain（老服务端、关了自动挂载总开关、成员规则临时关闭、服务端定位暂时失败、完全信任待管理员确认）只是不再挂新盘：
//     已挂着的卷不动、凭据不删；管理员的空清单同样是「不再管」。
//   · 服务端限频（429）或网络错时清单没拉成：记下重试时间，到点自己补拉，不等下一次唤醒。
//   · 应挂的盘一直挂不上（连着退避失败几次，或者认证被拒这类不会自动重试的）时弹一条系统通知，同一原因只弹一次，恢复后不再弹。
//   · 绝不在 /Volumes 下建目录或写文件：挂载点目录由系统挂载时自己建；要读挂载点下面的东西（.bridge 检查）之前，
//     先确认挂载表里确实有这个 smbfs 卷，没有就当「没挂载」，不去碰。
// 凭据（密码）只在内存里停到挂载调用结束：不进日志、不进上报、不进本地缓存、不进进程参数（挂载走 osascript 的 stdin，钥匙串走 security -i 的 stdin）。
// 所有外部依赖都是注入的；非 darwin 上整个模块是空操作。

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const nodeOs = require('node:os');
const nodeNet = require('node:net');
const nodeCrypto = require('node:crypto');
const nodeDns = require('node:dns').promises;
const macMounts = require('./mac-mounts.cjs');

const STATE_VERSION = 1;
const MAX_ITEMS = 16;
const ID_RE = /^m-[0-9a-f]{8}$/;
const REV_RE = /^[A-Za-z0-9_-]{8,64}$/;
const HOST_RE = /^[A-Za-z0-9._-]{1,255}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const WAKE_DELAY_MS = 8000;
const NETWORK_DELAY_MS = 5000;
const DNS_TIMEOUT_MS = 2000;
const PLAN_MIN_INTERVAL_MS = 5000;
const PLAN_RETRY_MS = 60_000;
const PLAN_ABSENT_MS = 30 * 60_000;
const AUTH_COOLDOWN_MS = 6 * 3600_000;
const AUTH_WINDOW_MS = 5 * 60_000;    // 同一 NAS 任意连续 5 分钟内认证失败窗口（硬上限防群晖自动封 IP）
const DEFER_DELAY_MS = 5000;          // 本轮预算耗尽被推迟的项：短间隔后再跑一轮且排在队首
const KEYCHAIN_WATCH_MS = 60_000;     // 认证封锁 / 仅成员条目时定期只读钥匙串属性，检测密码更新后自动解封
const LADDER_SEC = [15, 30, 60, 120, 300, 600];
const MAX_REPORT_POINTS = 4;
const DRAIN_RETRY_MS = 5 * 60_000;
const NOTIFY_AFTER_FAILURES = 3;
const MEMBER_CONFIRM_MS = 4000;       // 启动时成员的缓存清单要先联网确认，最多等这么久
const PLAN_SHORT_RETRY_MS = 15_000;   // 凭据被拒后核对清单没核成（限频 / 网络错）：隔这么久补拉
const PROBE_TIMEOUT_MS = 2000;        // 探挂载点（lstat / 读目录 / 看 .bridge）的上限：挂死的 SMB 卷会让它一直不返回
const KEYCHAIN_TRY_BUDGET_MS = 30_000; // 每轮所有挂载项共享的总时限，防止一轮同步拖太久
const KEYCHAIN_LOOKUP_MS = 2000;      // 单次查询钥匙串是否存在该主机写法的上限
const MAX_KEYCHAIN_HOSTS = 12;        // 展开后的 keychain 候选主机上限
const MAX_NAS_AUTH_FAILS = 2;         // 同一 NAS 每轮允许的认证失败上限（防止触发群晖自动封 IP）
const BONJOUR_RE = /\._smb\._tcp\.local$/i;
const SHORT_SECRET = 4;               // 短于这个长度的密码不做逐字替换

// 值得弹通知的状态与原因（文字里不放主机、地址、用户名、挂载点，只说共享名）
const MEMBER_CRED_AUTH_REASON = '这台 Mac 的钥匙串里，这台 NAS 只存了成员统一账号，请在访达里用管理员账号连一次并存入钥匙串';
const NOTIFY_REASONS = {
  'host-unreachable': '连不上 NAS（可能没开机，或网络不通）',
  'path-missing': 'NAS 上找不到这个共享或文件夹',
  'auth-failed': 'NAS 拒绝了登录（账号或密码不对）',
  'auth-needed': 'NAS 需要密码，但这台 Mac 的钥匙串里没有可用的',
  'mount-failed': '挂载没有成功',
  'mountpoint-taken': '挂载位置被别的卷或文件夹占着',
  'no-credential': '没有拿到 NAS 的登录凭据',
  'keychain-error': '钥匙串读写失败',
};

const REPORT_STATES = new Set([
  'ok', 'pending', 'auth-failed', 'auth-needed', 'host-unreachable', 'path-missing', 'suffixed', 'duplicate', 'elsewhere',
  'mountpoint-taken', 'mountpoint-not-allowed', 'keychain-locked', 'keychain-error', 'no-credential', 'unsupported', 'ejected', 'mount-failed',
]);

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const nfc = (s) => String(s ?? '').normalize('NFC');
const lcNfc = (s) => nfc(s).toLowerCase();
const isoSec = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const fmtUntil = (ms, nowMs = Date.now()) => {
  const d = new Date(ms);
  const n = new Date(nowMs);
  const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const dayD = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayN = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const diff = Math.round((dayD - dayN) / 86_400_000);
  if (diff === 0) return hhmm;
  if (diff === 1) return `明天 ${hhmm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
};
const hostStaticKeys = (host) => {
  const out = new Set();
  const raw = String(host || '').trim().replace(/\.$/, '').toLowerCase();
  if (raw) out.add(raw);
  for (const a of macMounts.hostAliases(host, [])) if (a) out.add(String(a).toLowerCase());
  return out;
};

/** 清洗管理员计划里的 avoidAccounts（只含成员统一凭据用户名及域写法，大小写不敏感去重，绝不含密码）。 */
function normalizeAvoidAccounts(raw) {
  const out = [];
  const seen = new Set();
  for (const x of Array.isArray(raw) ? raw : []) {
    if (typeof x !== 'string') continue;
    const s = nfc(x).trim();
    if (!s || [...s].length > 128 || CONTROL_RE.test(s)) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= 16) break;
  }
  return out;
}

/** 展开一个账号串的等价写法（纯名、DOMAIN\user、DOMAIN;user、user@DOMAIN），全小写，用于大小写不敏感匹配。 */
function accountForms(raw) {
  const s = nfc(String(raw || '')).trim().toLowerCase();
  const out = new Set();
  if (!s) return out;
  out.add(s);
  const sep = s.indexOf('\\') >= 0 ? '\\' : s.indexOf(';') >= 0 ? ';' : '';
  if (sep) {
    const idx = s.indexOf(sep);
    const dom = s.slice(0, idx).trim();
    const user = s.slice(idx + 1).trim();
    if (user) {
      out.add(user);
      if (dom) { out.add(`${dom}\\${user}`); out.add(`${dom};${user}`); out.add(`${user}@${dom}`); }
    }
  } else if (s.includes('@')) {
    const idx = s.lastIndexOf('@');
    const user = s.slice(0, idx).trim();
    const dom = s.slice(idx + 1).trim();
    if (user) {
      out.add(user);
      if (dom) { out.add(`${dom}\\${user}`); out.add(`${dom};${user}`); out.add(`${user}@${dom}`); }
    }
  }
  return out;
}

/** 账号是否命中管理员需要避开的成员统一账号（来自服务端 avoidAccounts 或本机钥匙串成员条目）。 */
function isAvoidedAccount(rawAcct, avoidList = [], memberAccts = null) {
  const candidate = accountForms(rawAcct);
  if (!candidate.size) return false;
  const targets = new Set();
  for (const a of Array.isArray(avoidList) ? avoidList : []) {
    for (const f of accountForms(a)) targets.add(f);
  }
  if (memberAccts) {
    for (const a of memberAccts) {
      for (const f of accountForms(a)) targets.add(f);
    }
  }
  if (!targets.size) return false;
  for (const c of candidate) if (targets.has(c)) return true;
  return false;
}
const itemSig = (item) => (item ? JSON.stringify([item.id, item.hosts, item.share, item.path, item.auth]) : '');
const keychainFingerprint = (entries) => {
  // 哈希化保存（不含明文账号名），涵盖命中主机、账号、成员标记与修改时间 mdat
  const norm = (entries || [])
    .map((e) => `${e.host}\0${e.account || ''}\0${e.isMember ? 1 : 0}\0${e.mdat || ''}`)
    .sort()
    .join('\n');
  return nodeCrypto.createHash('sha256').update(norm).digest('hex').slice(0, 24);
};

const noop = () => ({
  start() {}, stop() {}, sync: async () => {}, onWake() {}, onNetwork() {}, onVolumes() {}, revoke: async () => ({}), status: () => null, role: () => '',
});

// ---- 清单的清洗（服务端不可信到「别让它挂到奇怪的地方」的程度） ----

function segmentsOk(p) {
  return !CONTROL_RE.test(p) && p.split('/').every((s) => s !== '..' && s !== '.');
}

/** 挂载点是否允许：volumes 方式必须是 /Volumes/<一段>；dir 方式必须在用户主目录下面。 */
function mountPointOk(item, home) {
  const mp = item.mountPoint;
  if (typeof mp !== 'string' || mp.length > 1024 || !segmentsOk(mp)) return false;
  if (item.method === 'volumes') return /^\/Volumes\/[^/]+$/.test(mp);
  if (item.method === 'dir') {
    const h = String(home || '').replace(/\/+$/, '');
    // /Volumes 下的目录只能由系统挂载时自己建，这里不收，免得走到 mkdir
    return !!h && h !== '' && mp.startsWith(h + '/') && mp.length > h.length + 1 && !/^\/Volumes(\/|$)/.test(mp);
  }
  return false;
}

function normalizeItem(raw, home) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  if (raw.auth !== 'bridge' && raw.auth !== 'keychain') return null;
  if (raw.method !== 'volumes' && raw.method !== 'dir') return null;
  const hosts = Array.isArray(raw.hosts) ? raw.hosts.filter((h) => typeof h === 'string' && HOST_RE.test(h)).slice(0, 6) : [];
  const share = typeof raw.share === 'string' ? raw.share : '';
  const path = typeof raw.path === 'string' ? raw.path.replace(/^\/+/, '') : '';
  if (!hosts.length || !share || share.length > 255 || /[/\\]/.test(share) || CONTROL_RE.test(share)) return null;
  if (path.length > 1024 || !segmentsOk(path === '' ? 'x' : path)) return null;
  const item = {
    id: raw.id, kind: raw.kind === 'member' ? 'member' : 'admin', hosts, share: nfc(share), path: nfc(path),
    mountPoint: typeof raw.mountPoint === 'string' ? nfc(raw.mountPoint) : '', method: raw.method, auth: raw.auth, checkBridgeDir: raw.checkBridgeDir === true,
  };
  if (!mountPointOk(item, home)) item.invalid = 'mountpoint-not-allowed';
  return item;
}

/** 服务端回包 → 规整的清单；形状不对回 null。 */
function normalizePlan(body, home) {
  if (!body || typeof body !== 'object' || typeof body.rev !== 'string' || !/^[0-9a-f]{16}$/.test(body.rev)) return null;
  if (!Array.isArray(body.items)) return null;
  const items = [];
  const seen = new Set();
  for (const raw of body.items.slice(0, MAX_ITEMS)) {
    const item = normalizeItem(raw, home);
    if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
  }
  let credential = null;
  const c = body.credential;
  if (c && typeof c === 'object' && typeof c.rev === 'string' && REV_RE.test(c.rev) && typeof c.host === 'string' && HOST_RE.test(c.host)) credential = { rev: c.rev, host: c.host };
  const minSec = clamp(Number(body.retry?.minSec) || LADDER_SEC[0], 5, 60);
  const maxSec = clamp(Number(body.retry?.maxSec) || LADDER_SEC[LADDER_SEC.length - 1], 60, 3600);
  // drain 只认布尔 true：服务端明确说「档位被降为普通档 / 账号被停用或删除」才清盘；老服务端没有这个字段，一律不清
  // clearCredential 只认布尔 true：管理员清除了统一凭据，只删钥匙串条目，不推卷
  const reason = typeof body.reason === 'string' && /^[a-z][a-z-]{0,39}$/.test(body.reason) ? body.reason : '';
  const role = body.role === 'member' ? 'member' : 'admin';
  const drain = body.drain === true;
  const clearCredential = role === 'member' && !credential && !drain && body.clearCredential === true;
  const avoidAccounts = role === 'admin' ? normalizeAvoidAccounts(body.avoidAccounts) : [];
  return { rev: body.rev, role, items, credential, retry: { minSec, maxSec }, drain, clearCredential, reason, ...(role === 'admin' ? { avoidAccounts } : {}) };
}

/**
 * 成员收到 drain: true = 这个成员现在不该有任何自动挂载（降为普通档 / 账号停用）：推出自己挂的卷、删钥匙串条目。
 * 光是清单为空不算：关了自动挂载总开关、成员规则临时关闭、服务端定位暂时失败，服务端也回空清单，那些情形已挂着的卷和凭据都不动。
 */
const isDrainPlan = (p) => !!p && p.role === 'member' && p.drain === true && p.items.length === 0;
const isClearCredPlan = (p) => !!p && p.role === 'member' && !isDrainPlan(p) && p.clearCredential === true;

/**
 * 展开 keychain 方式的主机候选：在原 hosts 基础上补齐小写、去掉/加上 .local、挂载里见过的 Bonjour 服务名（<NAME>._smb._tcp.local），
 * IP 放最后；按大小写敏感去重（macOS 钥匙串里的 srvr 区分大小写）。
 */
function expandKeychainHosts(hosts, observedBonjour = []) {
  const bonjour = (Array.isArray(observedBonjour) ? observedBonjour : [])
    .map((s) => String(s ?? '').trim().replace(/\.$/, ''))
    .filter((s) => BONJOUR_RE.test(s) && HOST_RE.test(s));
  const out = [];
  const seen = new Set();
  const add = (h) => {
    if (!h || !HOST_RE.test(h) || seen.has(h)) return;
    seen.add(h);
    out.push(h);
  };
  const names = [];
  const ips = [];
  for (const raw of Array.isArray(hosts) ? hosts : []) {
    const h = String(raw ?? '').trim().replace(/\.$/, '');
    if (!h || !HOST_RE.test(h)) continue;
    if (nodeNet.isIP(h)) ips.push(h);
    else names.push(h);
  }
  for (const h of names) {
    add(h);
    add(h.toLowerCase());
    let bare = h;
    if (BONJOUR_RE.test(h)) {
      bare = h.replace(BONJOUR_RE, '');
      if (bare) {
        add(bare); add(bare.toLowerCase());
        add(bare + '.local'); add(bare.toLowerCase() + '.local');
      }
    } else if (/\.local$/i.test(h)) {
      bare = h.slice(0, -6);
      if (bare) { add(bare); add(bare.toLowerCase()); }
    } else if (!h.includes('.')) {
      add(h + '.local'); add(h.toLowerCase() + '.local');
    }
    if (bare) {
      const want = (bare + '._smb._tcp.local').toLowerCase();
      for (const b of bonjour) {
        if (b.toLowerCase() === want) { add(b); add(b.toLowerCase()); }
      }
    }
  }
  for (const ip of ips) add(ip);
  return out.slice(0, MAX_KEYCHAIN_HOSTS);
}

// ---- 主体 ----

/**
 * fetchPlan(have) → { ok:true, body } | { ok:false, status?, retryAfterSec? }：GET mounts；
 * fetchCred(rev) → { ok:true, cred:{ user, password, domain } } | { ok:false, status?, code?, retryAfterSec? }：POST credential（含解密）；
 * keychain：mac-keychain 的 createKeychain 结果；netfs：mac-netfs 模块；mounts：{ list() → [{ host, share, sub, mountPoint, byMe }] }；
 * enabled()：现在允不允许跑（档位不是关闭、已配对、没被 401 停掉）；onChange()：状态有变化时调（agent 借它触发上报）；
 * notify({ title, body })：应挂的盘一直挂不上时调（入口提供的系统通知；没给就不弹，抛错只记一行日志）。
 */
function createAutomount({
  fetchPlan = async () => ({ ok: false }), fetchCred = async () => ({ ok: false }), keychain = null, netfs = null, mounts = null,
  fs = nodeFs.promises, dns = nodeDns, os = nodeOs, stateFile = '', timers = null, log = () => {}, platform = process.platform,
  enabled = () => true, onChange = () => {}, net = nodeNet, reach: reachImpl = null, notify = null,
  keychainTryBudgetMs = KEYCHAIN_TRY_BUDGET_MS,
} = {}) {
  if (platform !== 'darwin') return noop();

  const clock = {
    setTimeout: timers?.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: timers?.clearTimeout || ((h) => clearTimeout(h)),
    now: timers?.now || (() => Date.now()),
  };
  const home = (() => { try { return os.homedir(); } catch { return ''; } })();
  const me = (() => { try { return os.userInfo().username; } catch { return ''; } })();
  const listMounts = mounts?.list || (async () => {
    const text = await macMounts.defaultRun('/sbin/mount', []);
    return macMounts.parseMount(text, { me, includeUser: true });
  });

  let active = false;
  let gen = 0;
  let plan = null;
  let loaded = false;
  let loading = null;
  let running = null;
  let revoking = null;        // 正在执行 revoke 清理：期间的新 sync 顺延到清理完成之后，绝不竞态
  let afterRevoke = null;     // revoke 期间到来的 sync 原因
  let again = null;           // 本轮进行中又来了新的触发：做完补一轮
  let lastStatusJson = '';
  let planFetchedAt = 0;
  let planBlockedUntil = 0;
  let planFailures = 0;
  let planRetryAt = 0;        // 清单没拉成（限频 / 凭据被拒后核对不上）：到这个时间自己补拉
  let planConfirmed = false;  // 本次启动已经联网拿到过服务端对清单的确认（成员的缓存清单没确认前不挂）
  let lastPlanFail = null;    // 最近一次拉清单失败且可以稍后再试：{ retryMs }；成功 / 服务端明说没有这个接口时为 null
  let wakeTimer = null;
  let netTimer = null;
  let nextTimer = null;
  const rt = new Map();       // 挂载项 id → 运行时状态
  const own = new Set();      // 本客户端自己挂上的挂载点（落盘，revoke 时只推这些）
  const notified = new Map(); // 挂载项 id → 恢复前已经弹过通知的状态（落盘，重启不重弹；变成 ok 清掉）
  const seenBonjour = new Set(); // 从挂载表见过的 Bonjour SMB 服务名（<NAME>._smb._tcp.local）
  const authBuckets = [];     // 落盘的按 NAS 簇 5 分钟认证失败时间戳桶：[{ keys: Set<string>, entries: [{ at, pending? }] }]
  let globalAuthLockUntil = 0; // 状态文件损坏 / 版本不符 / 单桶坏时的 5 分钟全局保守封锁截止时间
  let persistFailed = false;  // 最近一次落盘失败：本进程内暂停发起新认证，直到一次写盘成功
  let pendingSeq = 0;         // 挂载前预留令牌的唯一编号
  let diskQueue = Promise.resolve(); // 串行化对 stateFile 的写入 / 删除，避免 .tmp 竞态
  const deferred = new Set(); // 因轮次预算耗尽被推迟的挂载项 id：不累加 failures，下轮优先
  const unblockedItems = new Set(); // 因项定义变化 / 指纹变化 / retryAuth 刚解封的项：撞上 5 分钟桶时只暂停到桶空
  let retryAuthPending = false; // 服务端 mounts 任务带 retryAuth:true：下一轮解除 auth 封锁（仍受 5 分钟桶约束）
  let drainPending = false;   // 成员收到空清单：还没把自己挂的盘推干净、钥匙串条目还没删掉（落盘）
  let credClearPending = false; // 管理员清除了统一凭据：只删钥匙串条目、不推卷（落盘）
  const secrets = new Set();  // 见过的密码：日志里出现就抹掉（兜底，正常路径本来就不会写进去）

  // 够长的密码出现在文字里就抹成 ***；太短的（1–3 个字符）逐字替换会把日志抹成一片，改为含它的整行不写
  const scrub = (text) => {
    let s = String(text ?? '');
    for (const secret of secrets) if (secret.length >= SHORT_SECRET && s.includes(secret)) s = s.split(secret).join('***');
    return s;
  };
  const leaksShort = (text) => { for (const secret of secrets) if (secret && secret.length < SHORT_SECRET && text.includes(secret)) return true; return false; };
  const say = (message) => {
    try {
      const text = scrub(message);
      log('[automount] ' + (leaksShort(text) ? '（这一行含凭据，已略去）' : text));
    } catch { /* 日志出错不影响主流程 */ }
  };

  const state = (id) => {
    let s = rt.get(id);
    if (!s) { s = { failures: 0, block: null, wasOk: false, cur: { state: 'pending' }, at: clock.now(), lastNasKeys: null }; rt.set(id, s); }
    return s;
  };

  function canRun() { try { return active && !!enabled(); } catch { return false; } }

  function enqueueDisk(fn) {
    const next = diskQueue.then(fn, fn);
    diskQueue = next.then(() => {}, () => {});
    return next;
  }

  // ---- 按 NAS 簇的 5 分钟认证失败令牌桶（fail-closed；跨轮、跨重启、跨计划刷新、跨 revoke 硬约束） ----

  function pruneAuthBuckets(now = clock.now()) {
    if (globalAuthLockUntil > 0) {
      if (globalAuthLockUntil > now + AUTH_WINDOW_MS + 60_000) globalAuthLockUntil = now + AUTH_WINDOW_MS;
      else if (now > globalAuthLockUntil) globalAuthLockUntil = 0;
    }
    for (let i = authBuckets.length - 1; i >= 0; i--) {
      const c = authBuckets[i];
      const kept = [];
      for (const e of c.entries) {
        if (!e || !Number.isFinite(e.at)) continue;
        // 时钟回拨导致记录晚于 now 超 60s 时钳到 now，绝不丢弃
        const at = e.at > now + 60_000 ? now : e.at;
        // 闭区间 [t, t + 5min]：只有严格超过 AUTH_WINDOW_MS 才滑出窗口
        if (now - at <= AUTH_WINDOW_MS) kept.push(e.pending ? { at, pending: e.pending } : { at });
      }
      kept.sort((a, b) => a.at - b.at);
      c.entries = kept.slice(-16);
      if (!c.entries.length || !c.keys.size) authBuckets.splice(i, 1);
    }
    while (authBuckets.length > 32) authBuckets.shift();
  }

  function mergeBucketCluster(keys, create = false) {
    const cleanKeys = [...new Set([...keys].map((k) => String(k || '').toLowerCase()).filter(Boolean))].slice(0, 32);
    if (!cleanKeys.length) return { cluster: null, changed: false };
    const hits = authBuckets.filter((c) => cleanKeys.some((k) => c.keys.has(k)));
    if (!hits.length) {
      if (!create) return { cluster: null, changed: false };
      const c = { keys: new Set(cleanKeys), entries: [] };
      authBuckets.push(c);
      return { cluster: c, changed: true };
    }
    const primary = hits[0];
    let changed = hits.length > 1;
    for (const k of cleanKeys) {
      if (!primary.keys.has(k) && primary.keys.size < 32) { primary.keys.add(k); changed = true; }
    }
    for (let i = 1; i < hits.length; i++) {
      for (const k of hits[i].keys) if (primary.keys.size < 32) primary.keys.add(k);
      primary.entries.push(...hits[i].entries);
      authBuckets.splice(authBuckets.indexOf(hits[i]), 1);
    }
    primary.entries.sort((a, b) => a.at - b.at);
    if (primary.entries.length > 16) primary.entries = primary.entries.slice(-16);
    return { cluster: primary, changed };
  }

  function bucketStatus(keys, now = clock.now()) {
    pruneAuthBuckets(now);
    const { cluster, changed } = mergeBucketCluster(keys, false);
    if (persistFailed) {
      return { full: true, count: MAX_NAS_AUTH_FAILS, unlockAt: now + DEFER_DELAY_MS, reason: 'persist-failed', merged: changed };
    }
    if (globalAuthLockUntil > 0 && now <= globalAuthLockUntil) {
      return { full: true, count: MAX_NAS_AUTH_FAILS, unlockAt: globalAuthLockUntil + 1, reason: 'state-corrupt', merged: changed };
    }
    if (!cluster || cluster.entries.length < MAX_NAS_AUTH_FAILS) {
      return { full: false, count: cluster ? cluster.entries.length : 0, unlockAt: 0, reason: '', merged: changed };
    }
    const oldest = cluster.entries[cluster.entries.length - MAX_NAS_AUTH_FAILS].at;
    return { full: true, count: cluster.entries.length, unlockAt: oldest + AUTH_WINDOW_MS + 1, reason: 'bucket-full', merged: changed };
  }

  function removePendingEntry(tokenId) {
    let removed = false;
    for (let i = authBuckets.length - 1; i >= 0; i--) {
      const c = authBuckets[i];
      const idx = c.entries.findIndex((e) => e.pending === tokenId);
      if (idx >= 0) {
        c.entries.splice(idx, 1);
        removed = true;
        if (!c.entries.length) authBuckets.splice(i, 1);
      }
    }
    return removed;
  }

  function confirmPendingEntry(token, now) {
    let found = false;
    for (const c of authBuckets) {
      for (const e of c.entries) {
        if (e.pending === token.tokenId) {
          delete e.pending;
          e.at = Math.max(e.at, now);
          found = true;
        }
      }
      c.entries.sort((a, b) => a.at - b.at);
    }
    if (!found) {
      const { cluster } = mergeBucketCluster(token.keys, true);
      if (cluster) {
        cluster.entries.push({ at: Math.max(token.at, now) });
        cluster.entries.sort((a, b) => a.at - b.at);
        if (cluster.entries.length > 16) cluster.entries = cluster.entries.slice(-16);
      }
    }
  }

  /** 发起可能认证的挂载前先预留一个 pending 令牌并立即落盘；桶满或落盘失败绝不发起认证。 */
  async function reserveAuthToken(keys, myGen) {
    const now = clock.now();
    const st = bucketStatus(keys, now);
    if (st.full) {
      if (st.merged && !persistFailed) await persist(myGen);
      return { ok: false, status: st, persistFailed: st.reason === 'persist-failed' };
    }
    const tokenId = `p${++pendingSeq}`;
    const { cluster } = mergeBucketCluster(keys, true);
    if (cluster) {
      cluster.entries.push({ at: now, pending: tokenId });
      cluster.entries.sort((a, b) => a.at - b.at);
      if (cluster.entries.length > 16) cluster.entries = cluster.entries.slice(-16);
    }
    const saved = await persist(myGen);
    if (!saved) {
      removePendingEntry(tokenId);
      if (myGen !== gen || revoking) return { ok: false, aborted: true, status: bucketStatus(keys, clock.now()) };
      return { ok: false, persistFailed: true, status: bucketStatus(keys, clock.now()) };
    }
    if (myGen !== gen || revoking) {
      // 落盘期间被 stop / revoke，尚未发起挂载：释放这条未发出的预留并同步落盘
      removePendingEntry(tokenId);
      await persistBucketOnly({ replaceAll: false });
      return { ok: false, aborted: true, status: bucketStatus(keys, clock.now()) };
    }
    return { ok: true, tokenId, at: now, keys: new Set(keys) };
  }

  /** 挂载返回后先结算令牌桶（转正失败或释放预留）并落盘，再由调用方检查 myGen !== gen。 */
  async function finalizeAuthToken(token, outcome, myGen) {
    if (!token?.tokenId) return;
    const now = clock.now();
    pruneAuthBuckets(now);
    if (outcome === 'fail') confirmPendingEntry(token, now);
    else removePendingEntry(token.tokenId);
    if (myGen === gen && !revoking) await persist(myGen);
    else await persistBucketOnly({ replaceAll: false });
  }

  function serializeBuckets(now = clock.now()) {
    pruneAuthBuckets(now);
    return authBuckets.map((c) => ({ keys: [...c.keys], times: c.entries.map((e) => e.at) }));
  }

  // ---- 本地缓存（里面没有密码） ----

  function load() {
    if (loaded) return Promise.resolve();
    if (loading) return loading;
    loading = (async () => {
      if (stateFile) {
        const now = clock.now();
        let rawText = null;
        let corrupt = false;
        try {
          rawText = await fs.readFile(stateFile, 'utf8');
        } catch (err) {
          if (err?.code !== 'ENOENT') corrupt = true;
        }
        if (rawText !== null) {
          let data = null;
          try { data = JSON.parse(rawText); } catch { corrupt = true; }
          if (!data || typeof data !== 'object' || Array.isArray(data) || data.v !== STATE_VERSION) {
            corrupt = true;
          } else {
            if (data.authLockUntil !== undefined) {
              if (typeof data.authLockUntil !== 'number' || !Number.isFinite(data.authLockUntil)) {
                corrupt = true;
              } else {
                const lockUntil = data.authLockUntil > now + AUTH_WINDOW_MS + 60_000 ? now + AUTH_WINDOW_MS : data.authLockUntil;
                if (lockUntil > now) globalAuthLockUntil = Math.max(globalAuthLockUntil, lockUntil);
              }
            }
            // 令牌桶不依赖缓存计划是否存在：单桶结构坏视为状态损坏（fail-closed）；未来时间超 60s 钳到 now 不丢弃
            if (data.authBuckets !== undefined) {
              if (!Array.isArray(data.authBuckets)) {
                corrupt = true;
              } else {
                for (const raw of data.authBuckets.slice(0, 32)) {
                  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.keys) || !Array.isArray(raw.times)) {
                    corrupt = true;
                    continue;
                  }
                  const validKeys = raw.keys.every((k) => typeof k === 'string' && k.length > 0 && k.length <= 255);
                  const validTimes = raw.times.every((t) => typeof t === 'number' && Number.isFinite(t));
                  if (!raw.keys.length || !validKeys || !validTimes) {
                    corrupt = true;
                    continue;
                  }
                  const keys = new Set(raw.keys.map((k) => k.toLowerCase()).slice(0, 32));
                  const entries = raw.times
                    .map((t) => (t > now + 60_000 ? now : t))
                    .filter((t) => now - t <= AUTH_WINDOW_MS)
                    .sort((a, b) => a - b)
                    .slice(-16)
                    .map((at) => ({ at }));
                  if (keys.size && entries.length) {
                    const { cluster } = mergeBucketCluster(keys, true);
                    if (cluster) {
                      cluster.entries.push(...entries);
                      cluster.entries.sort((a, b) => a.at - b.at);
                      if (cluster.entries.length > 16) cluster.entries = cluster.entries.slice(-16);
                    }
                  }
                }
                pruneAuthBuckets(now);
              }
            }
            if (!corrupt) {
              const cached = normalizePlan(data.plan, home);
              if (cached) plan = cached;
              for (const p of Array.isArray(data.own) ? data.own.slice(0, 32) : []) if (typeof p === 'string' && p.startsWith('/')) own.add(p);
              drainPending = data.drain === true && isDrainPlan(plan);
              credClearPending = data.clearCred === true && isClearCredPlan(plan);
              if (cached && data.notified && typeof data.notified === 'object') {
                const knownIds = new Set(cached.items.map((i) => i.id));
                for (const [id, list] of Object.entries(data.notified)) {
                  if (!knownIds.has(id) || !Array.isArray(list)) continue;
                  const set = new Set(list.filter((x) => typeof x === 'string' && x && x.length <= 64).slice(0, 8));
                  if (set.size) notified.set(id, set);
                }
              }
              // 恢复落盘的认证失败封锁与仅成员条目等待：客户端重启后仍生效
              if (cached && data.blocks && typeof data.blocks === 'object') {
                const byId = new Map(cached.items.map((i) => [i.id, i]));
                for (const [id, b] of Object.entries(data.blocks)) {
                  const item = byId.get(id);
                  if (!item || !b || typeof b !== 'object' || (b.kind !== 'auth' && b.kind !== 'member-only')) continue;
                  const sig = itemSig(item);
                  const sigMatch = typeof b.itemSig === 'string' && b.itemSig ? b.itemSig === sig : (typeof b.planRev === 'string' && b.planRev === (cached.rev || ''));
                  if (!sigMatch) continue;
                  const credRev = typeof b.credRev === 'string' ? b.credRev : '';
                  if (item.auth === 'bridge' && credRev !== (cached.credential?.rev || '')) continue;
                  const kcFp = typeof b.kcFp === 'string' && /^[0-9a-f]{16,64}$/.test(b.kcFp) ? b.kcFp : '';
                  const s = state(id);
                  if (b.kind === 'member-only') {
                    s.block = { kind: 'member-only', until: Infinity, planRev: cached.rev || '', credRev, itemSig: sig, ...(kcFp ? { kcFp } : {}) };
                    s.cur = { state: 'auth-needed', mountPoint: item.mountPoint, account: 'member-credential' };
                    continue;
                  }
                  const until = Number(b.until);
                  if (!Number.isFinite(until) || until <= now) continue;
                  const st = b.state === 'auth-failed' ? 'auth-failed' : 'auth-needed';
                  s.block = { kind: 'auth', until, planRev: cached.rev || '', credRev, itemSig: sig, ...(kcFp ? { kcFp } : {}) };
                  s.cur = {
                    state: st, mountPoint: item.mountPoint, blockedUntil: until,
                    ...(b.account === 'member-credential' ? { account: 'member-credential' } : {}),
                  };
                }
              }
            }
          }
        }
        if (corrupt) {
          // 状态文件损坏 / 版本不符 / 单桶坏：视为桶已满 5 分钟内不发起认证，并重写一个干净的保守状态
          globalAuthLockUntil = Math.max(globalAuthLockUntil, now + AUTH_WINDOW_MS);
          await persistBucketOnly({ replaceAll: true });
          say('本地状态文件损坏或版本不符，保守暂停 5 分钟认证并已重写干净状态');
        }
      }
      loaded = true;
    })().finally(() => { loading = null; });
    return loading;
  }

  let lastPersisted = '';
  async function writeStateAtomically(json, checkCancel) {
    const tmp = stateFile + '.tmp';
    await fs.writeFile(tmp, json, { mode: 0o600 });
    if (checkCancel && checkCancel()) {
      try { await fs.unlink(tmp); } catch {}
      return { ok: false, cancelled: true };
    }
    await fs.rename(tmp, stateFile);
    lastPersisted = json;
    persistFailed = false;
    return { ok: true };
  }

  function persist(expectedGen = gen) {
    if (!stateFile) return Promise.resolve(true);
    if (revoking || expectedGen !== gen) return Promise.resolve(false);
    return enqueueDisk(async () => {
      if (revoking || expectedGen !== gen) return false;
      try {
        const now = clock.now();
        const savedBuckets = serializeBuckets(now);
        const blocks = {};
        for (const item of plan?.items || []) {
          const s = rt.get(item.id);
          const b = s?.block;
          if (!b) continue;
          if (b.kind === 'auth') {
            if (!Number.isFinite(b.until) || b.until <= now) continue;
            blocks[item.id] = {
              kind: 'auth', until: b.until, planRev: b.planRev || '', credRev: b.credRev || '',
              itemSig: b.itemSig || itemSig(item),
              state: s.cur?.state === 'auth-failed' ? 'auth-failed' : 'auth-needed',
              ...(b.kcFp ? { kcFp: b.kcFp } : {}),
              ...(s.cur?.account === 'member-credential' ? { account: 'member-credential' } : {}),
            };
          } else if (b.kind === 'member-only') {
            blocks[item.id] = {
              kind: 'member-only', planRev: b.planRev || '', credRev: b.credRev || '',
              itemSig: b.itemSig || itemSig(item),
              state: 'auth-needed', account: 'member-credential',
              ...(b.kcFp ? { kcFp: b.kcFp } : {}),
            };
          }
        }
        const savedNotified = {};
        for (const [id, set] of notified) if (set.size) savedNotified[id] = [...set].slice(0, 8);
        const data = {
          v: STATE_VERSION,
          plan: plan ? {
            rev: plan.rev, role: plan.role, items: plan.items,
            credential: plan.credential ? { rev: plan.credential.rev, host: plan.credential.host } : null,
            retry: plan.retry, drain: plan.drain, clearCredential: plan.clearCredential, reason: plan.reason,
            ...(plan.role === 'admin' && Array.isArray(plan.avoidAccounts) ? { avoidAccounts: plan.avoidAccounts } : {}),
          } : null,
          own: [...own], drain: drainPending, clearCred: credClearPending,
          ...(Object.keys(blocks).length ? { blocks } : {}),
          ...(savedBuckets.length ? { authBuckets: savedBuckets } : {}),
          ...(globalAuthLockUntil > now ? { authLockUntil: globalAuthLockUntil } : {}),
          ...(Object.keys(savedNotified).length ? { notified: savedNotified } : {}),
        };
        const json = JSON.stringify(data);
        if (!persistFailed && json === lastPersisted) return true;
        const r = await writeStateAtomically(json, () => revoking || expectedGen !== gen);
        return r.ok;
      } catch (error) {
        persistFailed = true;
        say('写本地缓存失败：' + String(error?.code || 'error'));
        return false;
      }
    });
  }

  /** 只安全更新/保留令牌桶与保守锁到磁盘（用于损坏重建、revoke 保桶、或挂载返回时已切代）。 */
  function persistBucketOnly({ replaceAll = false, unlinkIfEmpty = false } = {}) {
    if (!stateFile) return Promise.resolve(true);
    return enqueueDisk(async () => {
      try {
        const now = clock.now();
        const savedBuckets = serializeBuckets(now);
        const hasLock = globalAuthLockUntil > now;
        if (unlinkIfEmpty && !savedBuckets.length && !hasLock) {
          try { await fs.unlink(stateFile); } catch { /* 本来就没有 */ }
          lastPersisted = '';
          persistFailed = false;
          return true;
        }
        let base = { v: STATE_VERSION, plan: null, own: [] };
        if (!replaceAll) {
          try {
            const cur = JSON.parse(await fs.readFile(stateFile, 'utf8'));
            if (cur && typeof cur === 'object' && !Array.isArray(cur) && cur.v === STATE_VERSION) {
              base = { ...cur };
              delete base.authBuckets;
              delete base.authLockUntil;
            }
          } catch (err) {
            if (err?.code === 'ENOENT' && !savedBuckets.length && !hasLock) return true;
          }
        }
        const data = {
          ...base,
          v: STATE_VERSION,
          ...(savedBuckets.length ? { authBuckets: savedBuckets } : {}),
          ...(hasLock ? { authLockUntil: globalAuthLockUntil } : {}),
        };
        const json = JSON.stringify(data);
        if (!persistFailed && json === lastPersisted) return true;
        const r = await writeStateAtomically(json, null);
        return r.ok;
      } catch (error) {
        persistFailed = true;
        say('写本地缓存失败：' + String(error?.code || 'error'));
        return false;
      }
    });
  }

  // ---- 状态 ----

  function setCur(item, patch) {
    const s = state(item.id);
    const next = { state: 'pending', mountPoint: item.mountPoint, ...patch };
    if (!REPORT_STATES.has(next.state)) next.state = 'mount-failed';
    const key = (c) => JSON.stringify([c.state, c.mountPoint, c.how, c.host, c.account, c.mountPoints, c.rc, c.bridgeDirVisible, c.nextRetryAt, c.blockedUntil]);
    if (key(next) !== key(s.cur) || !s.at) s.at = clock.now();
    s.cur = next;
    return next;
  }

  function status() {
    if (!plan) return null;
    const items = [];
    for (const item of plan.items.slice(0, MAX_ITEMS)) {
      const s = state(item.id);
      const c = s.cur;
      const out = { id: item.id, state: c.state, mountPoint: String(c.mountPoint || item.mountPoint).slice(0, 1024), at: isoSec(s.at || clock.now()) };
      if (c.how) out.how = c.how;
      if (typeof c.host === 'string' && c.host && HOST_RE.test(c.host)) out.host = c.host;
      if (c.account === 'member-credential') out.account = 'member-credential';
      if (c.mountPoints?.length) out.mountPoints = c.mountPoints.slice(0, MAX_REPORT_POINTS).map((p) => String(p).slice(0, 1024));
      if (c.nextRetryAt) out.nextRetryAt = isoSec(c.nextRetryAt);
      if ((c.state === 'auth-needed' || c.state === 'auth-failed') && Number.isFinite(c.blockedUntil) && c.blockedUntil > 0) out.blockedUntil = isoSec(c.blockedUntil);
      if ((c.state === 'auth-needed' || c.state === 'auth-failed') && c.account !== 'member-credential') {
        const keys = s.lastNasKeys || itemStaticKeys(item);
        const bk = bucketStatus(keys);
        if (bk.full && (bk.reason === 'bucket-full' || bk.reason === 'state-corrupt') && bk.unlockAt > clock.now()) {
          out.retryAfter = isoSec(bk.unlockAt);
        }
      }
      if (Number.isInteger(c.rc) && c.state === 'mount-failed') out.rc = c.rc;
      if (item.checkBridgeDir && typeof c.bridgeDirVisible === 'boolean') out.bridgeDirVisible = c.bridgeDirVisible;
      items.push(out);
    }
    const out = { planRev: plan.rev, items };
    if (plan.credential) out.credRev = plan.credential.rev;
    return out;
  }

  function emitIfChanged() {
    const json = JSON.stringify(status());
    if (json === lastStatusJson) return;
    lastStatusJson = json;
    try { onChange(); } catch { /* 回调出错不影响主流程 */ }
  }

  // ---- 退避与封锁 ----

  function ladder() {
    const { minSec, maxSec } = plan?.retry || { minSec: 15, maxSec: 600 };
    return LADDER_SEC.map((sec) => clamp(sec, minSec, maxSec));
  }

  /** 暂时性失败：按梯子退避。 */
  function backoff(item, patch) {
    const s = state(item.id);
    deferred.delete(item.id);
    s.failures += 1;
    const steps = ladder();
    const sec = steps[Math.min(s.failures - 1, steps.length - 1)];
    const until = clock.now() + sec * 1000;
    s.block = { kind: 'backoff', until };
    return setCur(item, { ...patch, nextRetryAt: until });
  }

  /** 轮次预算耗尽被推迟：不算失败、不累加 failures、不弹通知，下轮排在队首优先执行。 */
  function deferItem(item) {
    const s = state(item.id);
    deferred.add(item.id);
    const until = clock.now() + DEFER_DELAY_MS;
    s.block = { kind: 'deferred', until };
    return setCur(item, { state: 'pending', nextRetryAt: until });
  }

  /** 不按退避重试的封锁：kind 为 auth / member-only / cred / ejected / plan。 */
  function block(item, kind, ms, patch, extra = {}) {
    const s = state(item.id);
    deferred.delete(item.id);
    const until = ms === Infinity ? Infinity : clock.now() + ms;
    s.block = {
      kind, until, credRev: plan?.credential?.rev || '', planRev: plan?.rev || '', itemSig: itemSig(item),
      ...(extra.kcFp ? { kcFp: extra.kcFp } : {}),
    };
    const nextPatch = kind === 'auth' && Number.isFinite(until) ? { ...patch, blockedUntil: until } : patch;
    return setCur(item, nextPatch);
  }

  function resetBackoffs() {
    for (const s of rt.values()) {
      s.failures = 0;
      if (s.block && (s.block.kind === 'backoff' || s.block.kind === 'ejected' || s.block.kind === 'deferred')) s.block = null;
      s.wasOk = false;
    }
  }

  /** 计划刷新时：auth / member-only 只解封「该项自身定义变了（或 bridge 凭据 rev 变了）」的项，避免 rev 变化顺手把整台 NAS 全解封。 */
  function clearPlanBlocks(prev, next) {
    const prevById = new Map((prev?.items || []).map((i) => [i.id, i]));
    const nextById = new Map((next?.items || []).map((i) => [i.id, i]));
    const credChanged = (prev?.credential?.rev || '') !== (next?.credential?.rev || '');
    for (const [id, s] of rt) {
      if (!s.block || s.block.kind === 'backoff' || s.block.kind === 'deferred') continue;
      if (s.block.kind === 'auth' || s.block.kind === 'member-only') {
        const pItem = prevById.get(id);
        const nItem = nextById.get(id);
        const sameItem = !!pItem && !!nItem && itemSig(pItem) === itemSig(nItem);
        const bridgeCredChanged = nItem?.auth === 'bridge' && credChanged;
        if (sameItem && !bridgeCredChanged) {
          s.block.planRev = next?.rev || '';
          continue;
        }
        s.block = null;
        if (nItem) unblockedItems.add(id);
        continue;
      }
      s.block = null;
    }
  }

  /** 这一项现在被封着吗（回封锁记录）；到点的、因本项定义 / 凭据变化而作废的顺手解开。 */
  function activeBlock(item) {
    const s = state(item.id);
    const b = s.block;
    if (!b) return null;
    if (clock.now() >= b.until) { s.block = null; return null; }
    if (b.kind === 'auth' || b.kind === 'member-only') {
      if (b.itemSig && b.itemSig !== itemSig(item)) { s.block = null; unblockedItems.add(item.id); return null; }
      if (item.auth === 'bridge' && (plan?.credential?.rev || '') !== b.credRev) { s.block = null; unblockedItems.add(item.id); return null; }
      return b;
    }
    if (b.kind === 'cred' && ((plan?.credential?.rev || '') !== b.credRev || (plan?.rev || '') !== b.planRev)) { s.block = null; return null; }
    return b;
  }

  // ---- DNS ----

  function withTimer(promise, ms) {
    let handle;
    const timeout = new Promise((resolve) => { handle = clock.setTimeout(() => resolve(null), ms); handle?.unref?.(); });
    return Promise.race([promise, timeout]).finally(() => clock.clearTimeout(handle));
  }

  async function lookupAddrs(host) {
    if (nodeNet.isIP(host)) return [host];
    try {
      const list = await withTimer(Promise.resolve().then(() => dns.lookup(host, { all: true })), DNS_TIMEOUT_MS);
      return Array.isArray(list) ? list.map((x) => x?.address).filter(Boolean) : null;
    } catch { return null; }
  }

  /** 主机现在连得上吗（SMB 的 445 端口）：判断「卷没了是用户推出的，还是 NAS 掉线了」用。 */
  const reachHost = reachImpl || ((host) => new Promise((resolve) => {
    let socket = null;
    let handle = null;
    let done = false;
    const finish = (v) => { if (done) return; done = true; clock.clearTimeout(handle); try { socket?.destroy(); } catch { /* 已经关了 */ } resolve(v); };
    handle = clock.setTimeout(() => finish(false), DNS_TIMEOUT_MS);
    handle?.unref?.();
    try {
      socket = net.createConnection({ host, port: 445 });
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    } catch { finish(false); }
  }));

  // 一轮里同一个主机只解析一次
  function makeCtx() {
    const cache = new Map();
    const addrsOf = (host) => {
      const k = String(host).toLowerCase();
      if (!cache.has(k)) cache.set(k, lookupAddrs(host));
      return cache.get(k);
    };
    const resolved = new Map();
    return {
      addrsOf,
      async prime(hosts) {
        await Promise.all([...new Set(hosts)].map(async (h) => { resolved.set(String(h).toLowerCase(), (await addrsOf(h)) || []); }));
      },
      aliasesOf(host) { return macMounts.hostAliases(host, resolved.get(String(host).toLowerCase()) || []); },
      async resolves(host) { const a = await addrsOf(host); return !!(a && a.length); },
    };
  }

  // ---- 单项 ----

  const mountPointRe = (mp) => new RegExp('^' + mp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-\\d+$');

  /** 现有挂载 → 判定：{ kind:'present'|'suffixed'|'duplicate'|'elsewhere'|'taken'|'none', found, points }。 */
  function classify(item, found) {
    const mp = lcNfc(item.mountPoint);
    const points = found.map((r) => r.mountPoint);
    if (found.length >= 2) return { kind: 'duplicate', found, points };
    if (!found.length) return { kind: 'none', found, points };
    const row = found[0];
    const rmp = lcNfc(row.mountPoint);
    if (rmp === mp) return row.byMe === false ? { kind: 'taken', found, points } : { kind: 'present', found, points };
    if (mountPointRe(mp).test(rmp)) return { kind: 'suffixed', found, points };
    return { kind: 'elsewhere', found, points };
  }

  /** 读挂载表失败就抛出去（由调用方退避重试）：不能当成空表，否则会误判没挂载、去探挂载点甚至重复挂载。 */
  async function snapshot(item, ctx) {
    const rows = (await listMounts()) || [];
    for (const r of rows) {
      if (typeof r?.host === 'string' && BONJOUR_RE.test(r.host) && HOST_RE.test(r.host) && seenBonjour.size < 64) seenBonjour.add(r.host);
    }
    await ctx.prime([...item.hosts, ...rows.map((r) => r.host)]);
    return { rows, found: macMounts.findMounts(rows, item, (h) => ctx.aliasesOf(h)) };
  }

  /** 只有挂载表里确实有这个 smbfs 卷才去看里面；表里没有就当没挂载，一个字节都不碰。rows 是刚列出的 smbfs 挂载。 */
  async function bridgeVisible(item, mountPoint, rows) {
    if (!item.checkBridgeDir) return undefined;
    if (!(rows || []).some((r) => lcNfc(r.mountPoint) === lcNfc(mountPoint))) return undefined;
    const seen = await withTimer(Promise.resolve().then(() => fs.access(nodePath.posix.join(mountPoint, '.bridge'))).then(() => true, () => false), PROBE_TIMEOUT_MS);
    return seen === null ? undefined : seen;   // 超时 = 不知道
  }

  /** 挂载点上有东西吗（含悬空符号链接）。用 lstat、带超时：挂死的 SMB 卷上 stat 会一直不返回，把整个挂载队列堵住；超时按「被占着」处理。 */
  async function exists(path) {
    const found = await withTimer(Promise.resolve().then(() => fs.lstat(path)).then(() => true, (error) => !(error?.code === 'ENOENT' || error?.code === 'ENOTDIR')), PROBE_TIMEOUT_MS);
    return found === null ? true : found;
  }

  async function dirBusy(path) {
    const busy = await withTimer(Promise.resolve().then(() => fs.readdir(path)).then((list) => list.length > 0, () => false), PROBE_TIMEOUT_MS);
    return busy === null ? true : busy;
  }

  /** 取这一项要用的凭据：钥匙串里有当前 rev 就读，没有就向服务端要、写进钥匙串。回 { cred } 或 { fail:{ state, ... } }。 */
  async function obtainCredential(item, myGen) {
    const info = plan?.credential;
    if (!info) return { fail: { state: 'no-credential', hold: 'plan' } };
    let has;
    try { has = await keychain.hasItem({ host: info.host }); } catch (error) { return { fail: { state: error?.code === 'keychain-locked' ? 'keychain-locked' : 'keychain-error' } }; }
    if (has && has.rev === info.rev) {
      let password = null;
      try { password = await keychain.read({ host: info.host, user: has.account }); } catch (error) { return { fail: { state: error?.code === 'keychain-locked' ? 'keychain-locked' : 'keychain-error' } }; }
      if (password !== null) { secrets.add(password); return { cred: { user: has.account, password, domain: '' } }; }
    }
    if (has) { try { await keychain.removeAll(); } catch { /* 删不掉就让下面的 -U 去覆盖 */ } }
    const r = await fetchCred(info.rev);
    if (myGen !== gen) return { fail: { state: 'pending', abort: true } };
    if (!r?.ok) {
      const status = r?.status;
      if (status === 409) return { fail: { state: 'pending', refreshPlan: true } };
      // 403：这台设备现在不该拿凭据（比如成员降成了普通档）。先去核对清单是不是已经变了，没变才按 6 小时封住
      if (status === 403) return { fail: { state: 'no-credential', hold: 'cred', refreshPlan: true, onlyIfChanged: true } };
      if (status === 404) return { fail: { state: 'no-credential', hold: 'plan' } };
      if (status === 429) return { fail: { state: 'pending', waitSec: clamp(Number(r.retryAfterSec) || 60, 5, 3600) } };
      if (status === 400) return { fail: { state: 'no-credential' } };
      return { fail: { state: 'pending' } };
    }
    const cred = r.cred;
    secrets.add(cred.password);
    if (myGen !== gen || revoking) return { fail: { state: 'pending', abort: true } };
    try { await keychain.write({ host: info.host, user: cred.user, domain: cred.domain || '', password: cred.password, rev: info.rev }); } catch (error) {
      return { fail: { state: error?.code === 'keychain-locked' ? 'keychain-locked' : 'keychain-error' } };
    }
    return { cred };
  }

  /** 挂后复查：落在 -1 上的（并发造成的）把刚由我们挂上的那个推出；管理员卷若核验到实际用了成员统一账号，立刻卸载刚挂上的卷。 */
  async function finishMount(item, ctx, before, host, result, extraCur, myGen, verifyOpts = {}) {
    const s = state(item.id);
    let after;
    try { after = await snapshot(item, ctx); } catch {
      if (myGen !== gen) return;
      // 挂上了但读不到挂载表：记下 NetFS 报的这个挂载点（以后才推得出），稍后重查
      if (result.points?.some((p) => lcNfc(p) === lcNfc(item.mountPoint))) own.add(item.mountPoint);
      backoff(item, { state: 'pending' });
      return;
    }
    if (myGen !== gen) return;
    const post = classify(item, after.found);
    const fresh = after.found.filter((r) => !before.has(lcNfc(r.mountPoint)));
    const mountedRow = fresh.find((r) => lcNfc(r.mountPoint) === lcNfc(item.mountPoint));
    const mountedHere = !!mountedRow;
    if (post.kind === 'present' || (post.kind === 'duplicate' && mountedHere)) {
      // 挂后核验：仅管理员项且是本轮刚挂上的卷，若 mount 显示实际账号命中成员统一账号，立即卸载刚挂上的卷（绝不碰用户原有挂载）
      if (item.kind === 'admin' && mountedRow && mountedRow.user && isAvoidedAccount(mountedRow.user, plan?.avoidAccounts, verifyOpts.memberAccts)) {
        await netfs.unmount(mountedRow.mountPoint, {});
        if (myGen !== gen) return;
        let kcFp = verifyOpts.kcFp || '';
        if (!kcFp && item.auth === 'keychain' && typeof keychain?.findSmbHost === 'function') {
          const probed = await probeKeychainForItem(item, verifyOpts.round || makeRound(), myGen, false);
          if (myGen !== gen) return;
          if (!probed.incomplete) kcFp = probed.fingerprint;
        }
        block(item, 'member-only', Infinity, { state: 'auth-needed', account: 'member-credential' }, { kcFp });
        considerNotify(item);
        await persist(myGen);
        say(`${item.id} 挂上后核验到实际使用的是成员统一账号，已立即卸载刚挂上的卷`);
        return;
      }
      s.failures = 0; s.block = null; s.wasOk = true;
      own.add(item.mountPoint);
      if (post.kind === 'duplicate') {
        // 我们挂上的这个在，但同一个源已经有别的挂载（比如并发时用户在访达里也挂了一个）：如实报 duplicate，不冒充 ok
        setCur(item, { state: 'duplicate', mountPoints: after.found.map((r) => r.mountPoint).slice(0, MAX_REPORT_POINTS) });
        say(`${item.id} 已挂上，但同一个共享还有别的挂载`);
        return;
      }
      setCur(item, {
        state: 'ok', how: 'mounted', mountPoint: item.mountPoint, host, ...extraCur,
        bridgeDirVisible: await bridgeVisible(item, item.mountPoint, after.rows),
      });
      say(`${item.id} 已挂上`);
      return;
    }
    const ours = fresh.filter((r) => mountPointRe(lcNfc(item.mountPoint)).test(lcNfc(r.mountPoint)));
    if (ours.length) {
      for (const r of ours) await netfs.unmount(r.mountPoint, {});
      setCur(item, { state: 'suffixed', mountPoints: after.found.map((r) => r.mountPoint).slice(0, MAX_REPORT_POINTS) });
      say(`${item.id} 落到了带数字后缀的挂载点，已推出刚挂上的那个`);
      return;
    }
    backoff(item, { state: 'mount-failed', rc: result.rc });
  }

  /** 这一轮所有挂载项共享的状态：总预算与跨项 host-down 记忆（认证失败计数已升格为持久化的 5 分钟令牌桶）。 */
  function makeRound() {
    const deadline = clock.now() + keychainTryBudgetMs;
    const downKeys = new Set();
    return {
      attempted: 0,
      remain: () => deadline - clock.now(),
      isHostDown: (keys) => [...keys].some((k) => downKeys.has(k)),
      markHostDown: (keys) => { for (const k of keys) downKeys.add(k); },
    };
  }

  function itemStaticKeys(item, extraHosts = []) {
    const keys = new Set();
    const list = [...(item?.hosts || []), ...expandKeychainHosts(item?.hosts || [], [...seenBonjour]), ...(extraHosts || [])];
    for (const h of list) {
      for (const k of hostStaticKeys(h)) keys.add(k);
    }
    return keys;
  }

  /**
   * 同一计划项内的全部 hosts（含主机名、.local、钥匙串命中的 Bonjour 名、IP）始终同簇，不依赖 DNS；
   * 若 DNS 解析出 IP 一并合入，并对当前计划内其它项做传递闭包（同一 NAS 写在不同规则里也不分裂）。
   */
  function nasKeysOf(item, ctx, extraHosts = []) {
    const keys = itemStaticKeys(item, extraHosts);
    for (const h of [...(item?.hosts || []), ...(extraHosts || [])]) {
      for (const a of ctx.aliasesOf(h)) if (a) keys.add(String(a).toLowerCase());
    }
    const items = plan?.items || [];
    if (items.length > 1) {
      const otherSets = items.map((other) => {
        const os = itemStaticKeys(other);
        for (const h of other.hosts || []) for (const a of ctx.aliasesOf(h)) if (a) os.add(String(a).toLowerCase());
        return os;
      });
      let grew = true;
      while (grew) {
        grew = false;
        for (const os of otherSets) {
          let hit = false;
          for (const k of os) if (keys.has(k)) { hit = true; break; }
          if (!hit) continue;
          for (const k of os) if (!keys.has(k)) { keys.add(k); grew = true; }
        }
      }
    }
    return keys;
  }

  /** 只读查询钥匙串里与本项匹配的 SMB 条目属性（不读密码），生成指纹并分离管理员/成员条目；途中预算耗尽或查询超时/失败回 { incomplete: true }。 */
  async function probeKeychainForItem(item, round, myGen, checkBudget = true) {
    const TIMEOUT = Symbol('kc-timeout');
    const raceTimeout = (promise, ms) => {
      let handle;
      const timer = new Promise((resolve) => { handle = clock.setTimeout(() => resolve(TIMEOUT), ms); handle?.unref?.(); });
      return Promise.race([promise, timer]).finally(() => clock.clearTimeout(handle));
    };
    const expanded = expandKeychainHosts(item.hosts, [...seenBonjour]);
    const memberAccts = new Set();
    if (item.kind === 'admin' && typeof keychain?.findMemberItem === 'function') {
      if (checkBudget && round.attempted > 0 && round.remain() <= 0) return { incomplete: true };
      try {
        const m = await raceTimeout(Promise.resolve().then(() => keychain.findMemberItem(KEYCHAIN_LOOKUP_MS)), KEYCHAIN_LOOKUP_MS);
        if (m === TIMEOUT) return { incomplete: true };
        if (m?.account) memberAccts.add(String(m.account).toLowerCase());
      } catch { return { incomplete: true }; }
      if (myGen !== gen) return { incomplete: true, aborted: true };
    }
    const entries = [];
    const preferredRaw = [];
    let sawMemberCred = false;
    for (let i = 0; i < expanded.length; i++) {
      const h = expanded[i];
      if (checkBudget && (i > 0 || round.attempted > 0) && round.remain() <= 0) return { incomplete: true };
      let entry = null;
      try {
        entry = await raceTimeout(Promise.resolve().then(() => keychain.findSmbHost(h, KEYCHAIN_LOOKUP_MS)), KEYCHAIN_LOOKUP_MS);
      } catch { return { incomplete: true }; }
      if (myGen !== gen) return { incomplete: true, aborted: true };
      if (entry === TIMEOUT) return { incomplete: true };
      if (!entry) continue;
      const isMemberCred = item.kind === 'admin' && (entry.isMember || isAvoidedAccount(entry.account, plan?.avoidAccounts, memberAccts));
      entries.push({ host: h, account: entry.account || '', isMember: isMemberCred, mdat: entry.mdat || '' });
      if (isMemberCred) { sawMemberCred = true; continue; }
      preferredRaw.push(h);
    }
    return { incomplete: false, preferredRaw, sawMemberCred, entries, memberAccts, fingerprint: keychainFingerprint(entries) };
  }

  /** 把一项做到底；返回后 state(item).cur 就是结果。 */
  async function doItem(item, ctx, myGen, depth = 0, round = makeRound()) {
    const s = state(item.id);
    if (item.invalid) { setCur(item, { state: item.invalid }); return; }

    let snap;
    try { snap = await snapshot(item, ctx); } catch { if (myGen === gen) { backoff(item, { state: 'pending' }); say(`${item.id} 读不到挂载表，稍后重试`); } return; }
    if (myGen !== gen) return;
    const verdict = classify(item, snap.found);
    const report = { mountPoints: verdict.points.slice(0, MAX_REPORT_POINTS) };

    if (verdict.kind === 'present') {
      s.block = null; s.failures = 0; s.wasOk = true;
      deferred.delete(item.id); unblockedItems.delete(item.id);
      const presentRow = verdict.found[0];
      const presentHost = typeof presentRow?.host === 'string' && HOST_RE.test(presentRow.host) ? presentRow.host : '';
      // 用户自己已挂着、但实际账号是成员统一账号的管理员卷：绝不卸载，上报 account:'member-credential' 告警
      const presentMemberCred = item.kind === 'admin' && presentRow?.user && isAvoidedAccount(presentRow.user, plan?.avoidAccounts);
      setCur(item, {
        state: 'ok', how: 'present', mountPoint: item.mountPoint,
        ...(presentHost ? { host: presentHost } : {}),
        ...(presentMemberCred ? { account: 'member-credential' } : {}),
        bridgeDirVisible: await bridgeVisible(item, item.mountPoint, snap.rows),
      });
      return;
    }
    if (verdict.kind === 'duplicate') { setCur(item, { state: 'duplicate', ...report }); return; }
    if (verdict.kind === 'suffixed') { setCur(item, { state: 'suffixed', ...report }); return; }
    if (verdict.kind === 'elsewhere') { setCur(item, { state: 'elsewhere', ...report }); return; }
    if (verdict.kind === 'taken') { setCur(item, { state: 'mountpoint-taken', ...report }); return; }

    // 没挂着。挂载点被别的东西占着（别的卷、本地目录）就别挂了：再挂只会得到 -1
    if (item.method === 'volumes' ? await exists(item.mountPoint) : await dirBusy(item.mountPoint)) {
      setCur(item, { state: 'mountpoint-taken' });
      return;
    }

    // 挂过又没了：用户自己推出的就别重挂；网络掉线 / NAS 关机造成的才按退避重挂
    if (s.wasOk && !activeBlock(item)) {
      let reachable = false;
      for (const h of item.hosts) { if (await ctx.resolves(h) && await reachHost(h)) { reachable = true; break; } }
      if (myGen !== gen) return;
      if (reachable) { block(item, 'ejected', Infinity, { state: 'ejected' }); say(`${item.id} 被推出，到下一次唤醒 / 网络变化 / 计划变化之前不再自动重挂`); return; }
    }

    let kcProbe = null;
    const b = activeBlock(item);
    if (b) {
      // 认证封锁 / 仅成员条目等待期间：每轮只读钥匙串属性，若指纹变了（用户在钥匙串更新了密码或新增了管理员条目）就自动解封；
      // 以前没采到指纹（kcFp 为空）的项下轮补采并落盘，不盲目解封。
      if ((b.kind === 'auth' || b.kind === 'member-only') && item.auth === 'keychain' && typeof keychain?.findSmbHost === 'function') {
        kcProbe = await probeKeychainForItem(item, round, myGen, false);
        if (myGen !== gen) return;
        if (!kcProbe.incomplete) {
          if (!b.kcFp) {
            b.kcFp = kcProbe.fingerprint;
            await persist(myGen);
            return;
          }
          if (kcProbe.fingerprint !== b.kcFp) {
            s.block = null;
            unblockedItems.add(item.id);
            say(`${item.id} 检测到钥匙串条目变化，解除封锁准备重试`);
          } else {
            return;
          }
        } else {
          return;
        }
      } else {
        return;   // 状态保持上一次的结果
      }
    }

    // 预算已用完时直接推迟到下轮优先执行，并保留显式解封标记（不提前 delete unblockedItems）
    if (round.attempted > 0 && round.remain() <= 0) {
      deferItem(item);
      say(`${item.id} 本轮挂载总时限已用完，推迟到下轮优先执行`);
      return;
    }

    const wasExplicitUnblock = unblockedItems.has(item.id);
    let nasKeys = nasKeysOf(item, ctx, kcProbe?.entries ? kcProbe.entries.map((e) => e.host) : []);
    s.lastNasKeys = new Set(nasKeys);

    async function handleBucketFull(bk) {
      if (bk.merged && !persistFailed) await persist(myGen);
      if (bk.reason === 'persist-failed') {
        // 落盘失败：暂停发起新认证并保留显式解封标记，等待一次写盘成功后自动恢复
        deferItem(item);
        say(`${item.id} 状态落盘失败，暂不发起新认证，等待落盘恢复`);
        return;
      }
      if (!kcProbe && item.auth === 'keychain' && typeof keychain?.findSmbHost === 'function') {
        // 同 NAS 连带封锁的项也只读记下当前钥匙串指纹，避免改完密码后只解封首项、其余项傻等 6 小时
        kcProbe = await probeKeychainForItem(item, round, myGen, false);
        if (myGen !== gen) return;
      }
      const authState = item.auth === 'keychain' ? 'auth-needed' : 'auth-failed';
      const kcFp = kcProbe && !kcProbe.incomplete ? kcProbe.fingerprint : '';
      if (bk.reason === 'state-corrupt') {
        const waitMs = Math.max(1000, bk.unlockAt - clock.now());
        block(item, 'auth', waitMs, { state: authState }, { kcFp });
        await persist(myGen);
        say(`${item.id} 状态文件保守锁生效中，暂停自动重试到 ${isoSec(clock.now() + waitMs)}`);
        return;
      }
      unblockedItems.delete(item.id);
      const waitMs = wasExplicitUnblock ? Math.max(1000, bk.unlockAt - clock.now()) : AUTH_COOLDOWN_MS;
      block(item, 'auth', waitMs, { state: authState }, { kcFp });
      considerNotify(item);
      await persist(myGen);
      say(`${item.id} 同一 NAS 5 分钟内认证失败已达上限，暂停自动重试到 ${isoSec(clock.now() + waitMs)}`);
    }

    // 跨轮 / 跨重启 / 跨计划刷新 / 跨 revoke 的 5 分钟按 NAS 认证失败令牌桶：满了绝不发挂载
    const bk = bucketStatus(nasKeys);
    if (bk.merged && !persistFailed) await persist(myGen);
    if (bk.full) return handleBucketFull(bk);
    if (round.isHostDown(nasKeys)) {
      unblockedItems.delete(item.id);
      backoff(item, { state: 'host-unreachable' });
      say(`${item.id} 同一 NAS 本轮已不可达，跳过并稍后重试`);
      return;
    }
    deferred.delete(item.id);

    const before = new Set(snap.rows.map((r) => lcNfc(r.mountPoint)));

    if (item.auth === 'keychain') {
      let tryList = [];

      if (typeof keychain?.findSmbHost === 'function') {
        if (!kcProbe) {
          kcProbe = await probeKeychainForItem(item, round, myGen, true);
          if (myGen !== gen) return;
        }
        // 查钥匙串途中预算耗尽：直接推迟到下轮优先执行（保留显式解封标记），不退化为「没命中→试第一个 host」
        if (kcProbe.incomplete) {
          deferItem(item);
          say(`${item.id} 查询钥匙串时达到本轮时限，推迟到下轮优先执行`);
          return;
        }
        // 把钥匙串命中的写法（含 Bonjour 名、IP）合进同一簇；若触发了簇合并立即落盘并复查令牌桶
        if (kcProbe.entries.length) {
          nasKeys = nasKeysOf(item, ctx, kcProbe.entries.map((e) => e.host));
          s.lastNasKeys = new Set(nasKeys);
          const bkAfterKc = bucketStatus(nasKeys);
          if (bkAfterKc.merged && !persistFailed) await persist(myGen);
          if (bkAfterKc.full) return handleBucketFull(bkAfterKc);
        }
        if (kcProbe.preferredRaw.length) {
          // 钥匙串有命中：只试命中的非成员写法；已命中的写法（如短名 nas1 或 Bonjour 服务名）
          // 在 Mac 上可能只能靠 NetBIOS / Bonjour 解析，不再因 getaddrinfo 失败而丢弃，直接交给 NetFS
          tryList = [...kcProbe.preferredRaw];
        } else if (kcProbe.sawMemberCred) {
          // 仅剩成员条目拒挂：未发起认证，不封 6 小时，等钥匙串指纹变化后自动重试
          unblockedItems.delete(item.id);
          block(item, 'member-only', Infinity, { state: 'auth-needed', account: 'member-credential' }, { kcFp: kcProbe.fingerprint });
          considerNotify(item);
          await persist(myGen);
          say(`${item.id} 钥匙串里只有成员统一账号，不用来挂管理员共享（等待钥匙串更新）`);
          return;
        } else {
          // 钥匙串里全无命中：只试原 hosts 的第一个可解析项（等同旧行为，避免批量撞认证触发 NAS 封 IP）
          let firstHost = '';
          for (const h of item.hosts) {
            if (BONJOUR_RE.test(h)) continue;
            if (await ctx.resolves(h)) { firstHost = h; break; }
            if (myGen !== gen) return;
          }
          if (!firstHost) {
            unblockedItems.delete(item.id);
            round.markHostDown(nasKeys);
            backoff(item, { state: 'host-unreachable' });
            say(`${item.id} 主机都解析不了，稍后重试`);
            return;
          }
          tryList = [firstHost];
        }
      } else {
        // 未注入 findSmbHost 的场景：不含 Bonjour（Bonjour 只在钥匙串有条目时才用），且受 5 分钟令牌桶硬上限约束
        const expanded = expandKeychainHosts(item.hosts, [...seenBonjour]);
        for (const h of expanded) {
          if (BONJOUR_RE.test(h)) continue;
          if (await ctx.resolves(h)) tryList.push(h);
          if (myGen !== gen) return;
        }
        if (!tryList.length) {
          unblockedItems.delete(item.id);
          round.markHostDown(nasKeys);
          backoff(item, { state: 'host-unreachable' });
          say(`${item.id} 主机都解析不了，稍后重试`);
          return;
        }
      }

      if (item.method === 'dir') {
        try { await fs.mkdir(item.mountPoint, { recursive: true }); } catch { unblockedItems.delete(item.id); backoff(item, { state: 'mount-failed' }); return; }
      }

      let authFails = 0;
      let lastOther = null;
      let budgetHit = false;
      let persistBlocked = false;
      for (let i = 0; i < tryList.length; i++) {
        if ((i > 0 || round.attempted > 0) && round.remain() <= 0) { budgetHit = true; break; }
        const host = tryList[i];
        const hostKeys = new Set([...nasKeys, ...hostStaticKeys(host), ...ctx.aliasesOf(host)]);
        s.lastNasKeys = new Set(hostKeys);
        // 发起挂载前先预留一个 pending 令牌并立即落盘；落盘失败或桶满绝不发起认证
        const tok = await reserveAuthToken(hostKeys, myGen);
        if (!tok.ok) {
          if (tok.aborted) return;
          if (tok.persistFailed) { persistBlocked = true; break; }
          break;
        }
        unblockedItems.delete(item.id);
        round.attempted += 1;
        // 单次挂载给足 mac-netfs 默认 45s，不按轮次预算截短，避免唤醒慢的 NAS 被误判不可达
        let result = null;
        let mountErr = null;
        try { result = await netfs.mount({ ...item, host }, null, {}); } catch (err) { mountErr = err || new Error('mount'); }
        let st = mountErr || !result ? 'auth-failed' : netfs.rcToState(result.rc, result.err);

        if (!mountErr && st === 'unsupported' && item.method === 'dir' && !item.path && myGen === gen) {
          let fb = null;
          try { fb = await netfs.mountSmbfsFallback({ ...item, host }, {}); } catch (err) { mountErr = err || new Error('mount-fallback'); }
          if (mountErr) st = 'auth-failed';
          else if (fb && fb.rc === 0) st = 'ok';
          else if (fb && Number.isInteger(fb.rc)) {
            const fbSt = (fb.rc === 77 || fb.rc === 1) ? 'auth-failed' : netfs.rcToState(fb.rc, fb.err);
            if (fbSt === 'auth-failed') st = 'auth-failed';
          }
        }

        // 先按结果记桶 / 释放预留并落盘，再判 myGen !== gen；抛错时保守按失败记桶后再上抛走脱敏日志
        await finalizeAuthToken(tok, st === 'auth-failed' ? 'fail' : 'release', myGen);
        if (mountErr) throw mountErr;
        if (myGen !== gen) return;

        if (st === 'ok') {
          return finishMount(item, ctx, before, host, result, {}, myGen, {
            memberAccts: kcProbe?.memberAccts,
            kcFp: kcProbe && !kcProbe.incomplete ? kcProbe.fingerprint : '',
            round,
          });
        }
        if (st === 'exists') {
          if (depth === 0) return doItem(item, ctx, myGen, depth + 1, round);
          lastOther = { st: 'mount-failed', rc: result?.rc };
          break;
        }
        if (st === 'unsupported') { block(item, 'plan', AUTH_COOLDOWN_MS, { state: 'unsupported' }); say(`${item.id} 本机不支持这种挂载方式`); return; }
        if (st === 'path-missing') {
          // 若本项本轮已出现过认证失败，不再落到 backoff 梯子反复重撞认证，直接转 auth 封锁
          if (authFails > 0) { lastOther = { st, rc: result?.rc }; break; }
          backoff(item, { state: 'path-missing', rc: result?.rc });
          say(`${item.id} 挂载失败：path-missing${Number.isInteger(result?.rc) ? ' rc=' + result.rc : ''}`);
          return;
        }
        if (st === 'auth-failed') {
          authFails++;
          if (bucketStatus(hostKeys).full) break;
          continue;
        }
        if (st === 'host-unreachable') {
          round.markHostDown(hostKeys);
          lastOther = { st, rc: result?.rc };
          break;
        }
        // 非认证类失败：若本项尚未遇到认证失败，立即按项退避，不在同一轮里重复撞其余主机
        if (authFails === 0) {
          backoff(item, { state: st, rc: result?.rc });
          say(`${item.id} 挂载失败：${st}${Number.isInteger(result?.rc) ? ' rc=' + result.rc : ''}`);
          return;
        }
        lastOther = { st, rc: result?.rc };
      }

      if (persistBlocked && authFails === 0) {
        deferItem(item);
        say(`${item.id} 状态落盘失败，暂不发起新认证，等待落盘恢复`);
        return;
      }
      // 只要本项已出现认证失败（或同 NAS 令牌桶已满），一律封 auth 6 小时并立即落盘，绝不落到 backoff 按梯子反复撞认证
      const bkEnd = bucketStatus(nasKeys);
      if (authFails > 0 || bkEnd.full) {
        if (authFails === 0 && bkEnd.full) return handleBucketFull(bkEnd);
        unblockedItems.delete(item.id);
        block(item, 'auth', AUTH_COOLDOWN_MS, { state: 'auth-needed' }, { kcFp: kcProbe && !kcProbe.incomplete ? kcProbe.fingerprint : '' });
        considerNotify(item);
        await persist(myGen);
        say(`${item.id} 认证失败，6 小时内或钥匙串 / 规则变化之前不再重试`);
        return;
      }
      if (budgetHit) {
        deferItem(item);
        say(`${item.id} 多主机尝试达到本轮时限，推迟到下轮优先执行`);
        return;
      }
      if (lastOther) {
        unblockedItems.delete(item.id);
        backoff(item, { state: lastOther.st, rc: lastOther.rc });
        say(`${item.id} 挂载失败：${lastOther.st}${Number.isInteger(lastOther.rc) ? ' rc=' + lastOther.rc : ''}`);
        return;
      }
      unblockedItems.delete(item.id);
      block(item, 'auth', AUTH_COOLDOWN_MS, { state: 'auth-needed' }, { kcFp: kcProbe && !kcProbe.incomplete ? kcProbe.fingerprint : '' });
      considerNotify(item);
      await persist(myGen);
      say(`${item.id} 全部主机候选均认证失败，6 小时内或钥匙串 / 规则变化之前不再重试`);
      return;
    }

    // bridge 方式（成员统一账号）：按顺序挑第一个能解析的主机
    let host = '';
    for (const h of item.hosts) { if (await ctx.resolves(h)) { host = h; break; } }
    if (myGen !== gen) return;
    if (!host) { unblockedItems.delete(item.id); round.markHostDown(nasKeys); backoff(item, { state: 'host-unreachable' }); say(`${item.id} 主机都解析不了，稍后重试`); return; }

    let cred = null;
    if (item.auth === 'bridge') {
      const got = await obtainCredential(item, myGen);
      if (myGen !== gen) return;
      if (got.fail) {
        const f = got.fail;
        if (f.abort) return;
        if (f.refreshPlan && depth === 0) {
          const changed = await refreshPlan({ force: true });
          if (myGen !== gen) return;
          if (!changed && f.onlyIfChanged && lastPlanFail) {
            // 没核对成（撞上服务端限频 / 网络错），不能当作「清单没变」去封 6 小时：短退避后补拉，补拉到降档清单就清理
            const until = clock.now() + lastPlanFail.retryMs;
            planRetryAt = until;
            s.block = { kind: 'backoff', until };
            setCur(item, { state: 'pending', nextRetryAt: until });
            say(`${item.id} 凭据被拒，但还没核对上清单（限频或网络），稍后补拉`);
            return;
          }
          if (changed || !f.onlyIfChanged) {
            const fresh = plan?.items.find((i) => i.id === item.id);
            if (fresh) return doItem(fresh, ctx, myGen, depth + 1, round);   // 清单里已经没有这一项了就收手，后面按新清单处理
            return;
          }
        }
        unblockedItems.delete(item.id);
        if (f.hold === 'plan') block(item, 'plan', Infinity, { state: f.state });
        else if (f.hold === 'cred') block(item, 'cred', AUTH_COOLDOWN_MS, { state: f.state });
        else if (f.waitSec) { s.block = { kind: 'backoff', until: clock.now() + f.waitSec * 1000 }; setCur(item, { state: 'pending', nextRetryAt: s.block.until }); }
        else backoff(item, { state: f.state });
        say(`${item.id} 拿不到凭据：${f.state}`);
        return;
      }
      cred = got.cred;
    }

    if (item.method === 'dir') {
      try { await fs.mkdir(item.mountPoint, { recursive: true }); } catch { unblockedItems.delete(item.id); backoff(item, { state: 'mount-failed' }); return; }
    }

    const bridgeHostKeys = new Set([...nasKeys, ...hostStaticKeys(host), ...ctx.aliasesOf(host)]);
    s.lastNasKeys = new Set(bridgeHostKeys);
    const bridgeTok = await reserveAuthToken(bridgeHostKeys, myGen);
    if (!bridgeTok.ok) {
      cred = null;
      if (bridgeTok.aborted) return;
      return handleBucketFull(bridgeTok.status);
    }
    unblockedItems.delete(item.id);
    round.attempted += 1;
    let result = null;
    let mountErr = null;
    try { result = await netfs.mount({ ...item, host }, cred, {}); } catch (err) { mountErr = err || new Error('mount'); }
    cred = null;
    let st = mountErr || !result ? 'auth-failed' : netfs.rcToState(result.rc, result.err);

    // 先按结果记桶 / 释放预留并落盘，再判 myGen !== gen；抛错时保守按失败记桶后再上抛走脱敏日志
    await finalizeAuthToken(bridgeTok, st === 'auth-failed' ? 'fail' : 'release', myGen);
    if (mountErr) throw mountErr;
    if (myGen !== gen) return;

    if (st === 'exists') {
      if (depth === 0) return doItem(item, ctx, myGen, depth + 1, round);
      st = 'mount-failed';
    }
    if (st === 'auth-failed') {
      block(item, 'auth', AUTH_COOLDOWN_MS, { state: 'auth-failed' });
      considerNotify(item);
      await persist(myGen);
      say(`${item.id} 认证失败，6 小时内或凭据 / 计划变化之前不再重试`);
      return;
    }
    if (st === 'unsupported') { block(item, 'plan', AUTH_COOLDOWN_MS, { state: 'unsupported' }); say(`${item.id} 本机不支持这种挂载方式`); return; }
    if (st !== 'ok') {
      if (st === 'host-unreachable') round.markHostDown(bridgeHostKeys);
      backoff(item, { state: st, rc: result?.rc });
      say(`${item.id} 挂载失败：${st}${Number.isInteger(result?.rc) ? ' rc=' + result.rc : ''}`);
      return;
    }
    return finishMount(item, ctx, before, host, result, {}, myGen);
  }

  // ---- 清单 ----

  /** 取最新清单；回是否换了清单。timeoutMs：最多等这么久（超时按失败算）。 */
  async function refreshPlan({ force = false, timeoutMs = 0 } = {}) {
    const now = clock.now();
    if (!force && plan && now - planFetchedAt < PLAN_MIN_INTERVAL_MS) return false;
    if (!force && now < planBlockedUntil) return false;
    planFetchedAt = now;
    planRetryAt = 0;
    lastPlanFail = null;
    const myGen = gen;
    let r;
    try {
      const pending = Promise.resolve().then(() => fetchPlan(plan?.rev || ''));
      pending.catch(() => {});   // 超时以后它才失败也别变成未处理的拒绝
      r = timeoutMs ? await withTimer(pending, timeoutMs) : await pending;
    } catch { r = null; }
    if (myGen !== gen) return false;
    if (!r?.ok) {
      if ([403, 404, 410, 501].includes(r?.status)) planBlockedUntil = now + PLAN_ABSENT_MS;
      else if (r?.status === 429) {
        // 服务端限频（连它自己主动推的 mounts 任务也会撞上）：到点自己补拉，不然所有项都 ok 时没有任何定时器会再来问
        const waitMs = clamp(Number(r.retryAfterSec) || 30, 5, 600) * 1000;
        planBlockedUntil = now + waitMs;
        planRetryAt = now + waitMs;
        lastPlanFail = { retryMs: waitMs };
      } else { planFailures += 1; planBlockedUntil = 0; lastPlanFail = { retryMs: PLAN_SHORT_RETRY_MS }; }
      return false;
    }
    planFailures = 0;
    if (r.body?.changed === false) { planConfirmed = true; return false; }
    const next = normalizePlan(r.body, home);
    if (!next) { say('服务端给的挂载清单形状不对，忽略'); return false; }
    planConfirmed = true;
    if (plan && plan.rev === next.rev && plan.drain === next.drain && plan.clearCredential === next.clearCredential) return false;
    const prev = plan;
    plan = next;
    clearPlanBlocks(prev, next);
    const known = new Set(next.items.map((i) => i.id));
    for (const id of [...rt.keys()]) if (!known.has(id)) rt.delete(id);
    for (const id of [...notified.keys()]) if (!known.has(id)) notified.delete(id);
    for (const id of [...deferred]) if (!known.has(id)) deferred.delete(id);
    for (const id of [...unblockedItems]) if (!known.has(id)) unblockedItems.delete(id);
    // 成员的 drain 清单（降成普通档 / 账号停用）走整体清理；clearCredential: true 只删钥匙串不推卷；
    // 成员别的空清单（关了自动挂载等）不动凭据；管理员清单里凭据没了，只删钥匙串条目
    if (isDrainPlan(next)) {
      if (!isDrainPlan(prev)) drainPending = true;
      credClearPending = false;
    } else {
      drainPending = false;
      if (next.role === 'member') {
        if (next.clearCredential && !prev?.clearCredential) credClearPending = true;
        else if (prev?.credential && !next.credential && next.items.length > 0) credClearPending = true;
        else if (next.credential) credClearPending = false;
      } else {
        credClearPending = false;
        if (prev?.credential && !next.credential && keychain) { try { await keychain.removeAll(); } catch { /* 钥匙串锁着：下次再删 */ } }
      }
    }
    if (myGen !== gen || revoking) return false;
    await persist(myGen);
    say(`挂载清单更新：${next.items.length} 项`);
    return true;
  }

  // ---- 轮次 ----

  /** 一项失败到值得告诉用户的程度就弹一条系统通知：同一原因只弹一次，变成 ok 才清掉（恢复时不弹）；notified 会落盘，重启不重弹。 */
  function considerNotify(item) {
    if (!notify || !plan?.items.some((i) => i.id === item.id)) return;
    const s = state(item.id);
    const c = s.cur;
    if (c.state === 'ok') { notified.delete(item.id); return; }
    let reason = (c.state === 'auth-needed' && c.account === 'member-credential') ? MEMBER_CRED_AUTH_REASON : NOTIFY_REASONS[c.state];
    if (!reason) return;
    if ((c.state === 'auth-needed' || c.state === 'auth-failed') && c.account !== 'member-credential' && Number.isFinite(c.blockedUntil) && c.blockedUntil > 0) {
      const untilText = fmtUntil(c.blockedUntil, clock.now());
      const hint = c.state === 'auth-needed' ? '在「钥匙串访问」里更新密码后会自动重试' : '管理员更新凭据后会自动重试';
      reason = `${reason}。为避免 NAS 封锁这台 Mac，暂停自动重试到 ${untilText}；${hint}`;
    }
    // 会按退避自动重试的，连着失败几次才算；认证被拒 / 仅成员条目这类不会按梯子重试的，等不起，马上说
    const final = s.block && ['auth', 'cred', 'plan', 'member-only'].includes(s.block.kind);
    if (!final && s.failures < NOTIFY_AFTER_FAILURES) return;
    const seen = notified.get(item.id) || new Set();
    const notifyKey = c.account ? `${c.state}:${c.account}` : c.state;
    if (seen.has(notifyKey)) return;
    seen.add(notifyKey);
    notified.set(item.id, seen);
    try {
      notify({
        title: 'NAS 共享没有挂上',
        body: `「${String(item.share).slice(0, 80)}」没有挂上：${reason}。请检查 NAS，或联系管理员。`,
      });
    } catch (error) { say('弹通知失败：' + String(error?.code || error?.name || 'error')); }
  }

  /**
   * 成员降档（空清单）：推出本客户端自己挂上的卷、删钥匙串里本客户端写的条目。
   * 只推「我们记着挂过、而且挂载表里现在还是本人的 smbfs 卷」；不加 -f，在用就推不出，留着隔几分钟再试。
   */
  async function drain(myGen) {
    let rows = null;
    try { rows = (await listMounts()) || []; } catch { rows = null; }
    if (rows) {
      for (const mp of [...own]) {
        const row = rows.find((r) => lcNfc(r.mountPoint) === lcNfc(mp));
        if (!row || row.byMe === false) { own.delete(mp); continue; }   // 已经不在了，或者现在不是本人的卷：不碰
        if (await netfs.unmount(mp, {})) own.delete(mp);
        if (myGen !== gen) return;
      }
    }
    let keyDone = true;
    try { await keychain?.removeAll(); } catch { keyDone = false; }
    if (myGen !== gen) return;
    drainPending = !rows || own.size > 0 || !keyDone;
    say(drainPending ? '降档清理没做完（卷在用或钥匙串被锁），稍后再试' : '已按空清单清理：自己挂的卷已推出，钥匙串里的条目已删');
  }

  async function runRound() {
    if (!canRun()) return;
    if (!plan) { schedule(); return; }
    const myGen = gen;
    const roundPlan = plan;
    // 若先前写盘失败，本轮开头先试写一次：写通了立即清 persistFailed 恢复发起认证，写不通继续保守暂停
    if (persistFailed) {
      await persist(myGen);
      if (!canRun() || myGen !== gen || plan !== roundPlan) return;
    }
    const ctx = makeCtx();
    const round = makeRound();
    // 成员的缓存清单没联网确认过就不挂：离线期间可能已被降档，挂了再推出有一段暴露窗口
    const unconfirmed = roundPlan.role === 'member' && !planConfirmed;
    if (unconfirmed && roundPlan.items.length) say('成员的挂载清单还没联网确认，先不挂');
    // 上轮因预算耗尽被推迟的项排到队首优先执行，避免永远被排在后面的项饿死
    const ordered = unconfirmed ? [] : [
      ...roundPlan.items.filter((i) => deferred.has(i.id)),
      ...roundPlan.items.filter((i) => !deferred.has(i.id)),
    ];
    for (const item of ordered) {
      if (!canRun() || myGen !== gen || plan !== roundPlan) break;
      try { await doItem(item, ctx, myGen, 0, round); } catch (error) {
        setCur(item, { state: 'mount-failed' });
        say(`${item.id} 出错：${String(error?.code || error?.name || 'error')}`);
      }
      considerNotify(item);
    }
    secrets.clear();   // 密码只在这一轮里停留（日志兜底用），不跨轮保留
    if (myGen !== gen) return;
    if (plan !== roundPlan && !again) again = 'plan';   // 清单在这一轮里换了：按新清单再做一轮
    if (isDrainPlan(plan) && (drainPending || own.size > 0)) { drainPending = true; await drain(myGen); }
    else if (plan.role === 'member' && !isDrainPlan(plan) && credClearPending) {
      let keyDone = true;
      try { await keychain?.removeAll(); } catch { keyDone = false; }
      if (myGen !== gen) return;
      credClearPending = !keyDone;
      say(credClearPending ? '钥匙串被锁，统一凭据条目还没删掉，稍后再试' : '已按服务端要求删掉钥匙串里的统一凭据条目（已挂的卷不动）');
    }
    if (myGen !== gen) return;
    await persist(myGen);
    emitIfChanged();
    schedule();
  }

  function schedule() {
    if (nextTimer) { clock.clearTimeout(nextTimer); nextTimer = null; }
    if (!canRun()) return;
    const now = clock.now();
    let at = Infinity;
    for (const item of plan?.items || []) {
      const b = state(item.id).block;
      if (b && b.until !== Infinity) at = Math.min(at, b.until);
      // 认证封锁 / 仅成员条目等待期间定期只读钥匙串属性，以便更新密码后自动解封重试，或为 kcFp 为空的项补采指纹
      if (b && (b.kind === 'auth' || b.kind === 'member-only') && item.auth === 'keychain' && typeof keychain?.findSmbHost === 'function') {
        at = Math.min(at, now + KEYCHAIN_WATCH_MS);
      }
    }
    if (persistFailed) at = Math.min(at, now + DEFER_DELAY_MS);
    if (globalAuthLockUntil > now) at = Math.min(at, globalAuthLockUntil + 1);
    if (planFailures > 0) at = Math.min(at, now + PLAN_RETRY_MS);
    if (planRetryAt > 0) at = Math.min(at, planRetryAt);
    if (plan?.role === 'member' && !planConfirmed) at = Math.min(at, Math.max(planBlockedUntil, now + PLAN_RETRY_MS));
    if (drainPending && isDrainPlan(plan)) at = Math.min(at, now + DRAIN_RETRY_MS);
    if (credClearPending && plan?.role === 'member' && !isDrainPlan(plan)) at = Math.min(at, now + DRAIN_RETRY_MS);
    if (at === Infinity) return;
    const myGen = gen;
    nextTimer = clock.setTimeout(() => { nextTimer = null; if (myGen === gen) sync('timer').catch(() => {}); }, Math.max(1000, at - clock.now()));
    nextTimer?.unref?.();
  }

  async function cycle(reason) {
    if (!canRun() || revoking) return;
    const myGen = gen;
    await load();
    if (myGen !== gen || revoking || !canRun()) return;
    if (retryAuthPending) {
      retryAuthPending = false;
      for (const [id, s] of rt) {
        if (s.block && (s.block.kind === 'auth' || s.block.kind === 'member-only')) {
          s.block = null;
          unblockedItems.add(id);
        }
      }
    }
    if (reason === 'start' && plan) {
      if (plan.role === 'member') {
        // 成员：先联网确认缓存的清单还有效（拿不到就不挂成员项，runRound 里把关；确认前若已被降档会直接拿到 drain 清单）
        planConfirmed = false;
        await refreshPlan({ force: true, timeoutMs: MEMBER_CONFIRM_MS });
        if (myGen !== gen || revoking) return;
        await runRound();
        return;
      }
      await runRound();
      if (myGen !== gen || revoking) return;
      if (await refreshPlan()) { if (myGen === gen && !revoking) await runRound(); }
      return;
    }
    const due = planRetryAt > 0 && clock.now() >= planRetryAt;
    const wantFresh = reason === 'start' || reason === 'task' || reason === 'wake' || reason === 'network' || !plan
      || planFailures > 0 || due || (plan.role === 'member' && !planConfirmed);
    if (wantFresh) await refreshPlan({ force: reason === 'task' || due });
    if (myGen !== gen || revoking) return;
    await runRound();
  }

  const HIGH_REASONS = ['start', 'task', 'wake', 'network'];
  const pickReason = (cur, next) => (HIGH_REASONS.includes(cur) ? cur : next);

  function sync(reason = 'manual', opts = null) {
    if (!active) return Promise.resolve();
    if (opts?.retryAuth === true) retryAuthPending = true;
    // 清理进行中时把新的同步排到清理完成之后，避免换服 / 换账号时旧清理删掉新账号刚写入的钥匙串与缓存
    if (revoking) {
      afterRevoke = pickReason(afterRevoke, reason);
      return revoking.then(() => (active && running ? running : undefined));
    }
    // 本轮进行中又来了触发：做完补一轮；已经记着要刷新清单的触发（start / task / wake / network）不被后来的 volumes / timer 盖掉
    if (running) { again = pickReason(again, reason); return running; }
    running = (async () => {
      let r = reason;
      do {
        again = null;
        try { await cycle(r); } catch (error) { say('这一轮出错：' + String(error?.code || error?.name || 'error')); }
        r = again;
      } while (r && active && !revoking);
    })().finally(() => { running = null; });
    return running;
  }

  // ---- 对外 ----

  function start() {
    if (active) return;
    active = true;
    gen++;
    planConfirmed = false;
    sync('start').catch(() => {});
  }

  function stop() {
    if (!active) return;
    active = false;
    gen++;
    for (const t of [wakeTimer, netTimer, nextTimer]) if (t) clock.clearTimeout(t);
    wakeTimer = netTimer = nextTimer = null;
  }

  function delayedReset(kind, ms) {
    const myGen = gen;
    const fire = () => { if (myGen !== gen || !active) return; resetBackoffs(); sync(kind).catch(() => {}); };
    if (kind === 'wake') { if (wakeTimer) clock.clearTimeout(wakeTimer); wakeTimer = clock.setTimeout(() => { wakeTimer = null; fire(); }, ms); wakeTimer?.unref?.(); }
    else { if (netTimer) clock.clearTimeout(netTimer); netTimer = clock.setTimeout(() => { netTimer = null; fire(); }, ms); netTimer?.unref?.(); }
  }

  const onWake = () => { if (active) delayedReset('wake', WAKE_DELAY_MS); };
  const onNetwork = () => { if (active) delayedReset('network', NETWORK_DELAY_MS); };
  const onVolumes = () => { if (active) sync('volumes').catch(() => {}); };

  /**
   * 账号被停用 / 删除、设备被吊销、或换服务器 / 换账号：先读本地缓存确保拿到上次落盘的 own 卷，
   * 再推出本客户端自己挂上的卷（不加 -f，失败就算了）、删钥匙串条目、删本地缓存；期间到来的新 sync 顺延到清理完成之后。
   * 别的卷（用户自己挂的）一概不碰。
   */
  function revoke() {
    const prev = revoking;
    const myGen = ++gen;
    for (const t of [wakeTimer, netTimer, nextTimer]) if (t) clock.clearTimeout(t);
    wakeTimer = netTimer = nextTimer = null;
    again = null;
    const p = (async () => {
      if (prev) { try { await prev; } catch {} }
      // 尚未 load() 时先读缓存，免得在首次 start / load 前调用 revoke 漏掉上次落盘的 own 卷
      if (!loaded) await load();
      const mine = new Set([...own].map(lcNfc));
      plan = null; loaded = true; own.clear(); rt.clear(); secrets.clear(); notified.clear(); seenBonjour.clear();
      // 令牌桶与保守锁只含主机别名与时间戳：换账号 / 换服务器 / revoke 也保留，不因重新登记而突破 5 分钟上限
      deferred.clear(); unblockedItems.clear(); retryAuthPending = false;
      drainPending = false; credClearPending = false; lastStatusJson = '';
      planFetchedAt = 0; planBlockedUntil = 0; planFailures = 0; planRetryAt = 0; planConfirmed = false; lastPlanFail = null;
      let unmounted = 0;
      try {
        const rows = (await listMounts()) || [];
        for (const r of rows) {
          if (r.byMe === false || !mine.has(lcNfc(r.mountPoint))) continue;
          if (await netfs.unmount(r.mountPoint, {})) unmounted++;
        }
      } catch { /* 取不到挂载列表：不推 */ }
      try { await keychain?.removeAll(); } catch { /* 钥匙串锁着也只能算了 */ }
      if (stateFile) await persistBucketOnly({ replaceAll: true, unlinkIfEmpty: true });
      say('账号已停用或设备被吊销，已清理本机的挂载与凭据');
      return { unmounted, gen: myGen };
    })();
    revoking = p;
    p.finally(() => {
      if (revoking !== p) return;
      revoking = null;
      const next = afterRevoke;
      afterRevoke = null;
      if (next && active) sync(next).catch(() => {});
    }).catch(() => {});
    return p;
  }

  return { start, stop, sync, onWake, onNetwork, onVolumes, revoke, status, role: () => plan?.role || '' };
}

module.exports = { createAutomount, normalizePlan, normalizeItem, mountPointOk, expandKeychainHosts, LADDER_SEC, AUTH_COOLDOWN_MS };
