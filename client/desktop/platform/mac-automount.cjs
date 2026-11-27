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
const MEMBER_CRED_AUTH_REASON = '钥匙串里只有成员统一账号，不能用来挂管理员共享；请先在访达用管理员账号连一次并记住密码';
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
const fmtHHMM = (ms) => {
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};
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
  return { rev: body.rev, role, items, credential, retry: { minSec, maxSec }, drain, clearCredential, reason };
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
    return macMounts.parseMount(text, { me });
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
  const authBuckets = [];     // 落盘的按 NAS 簇 5 分钟认证失败时间戳桶：[{ keys: Set<string>, times: number[] }]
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
    if (!s) { s = { failures: 0, block: null, wasOk: false, cur: { state: 'pending' }, at: clock.now() }; rt.set(id, s); }
    return s;
  };

  function canRun() { try { return active && !!enabled(); } catch { return false; } }

  // ---- 按 NAS 簇的 5 分钟认证失败令牌桶（跨轮、跨重启、跨计划刷新硬约束） ----

  function pruneAuthBuckets(now = clock.now()) {
    for (let i = authBuckets.length - 1; i >= 0; i--) {
      const c = authBuckets[i];
      c.times = c.times.filter((t) => Number.isFinite(t) && now - t < AUTH_WINDOW_MS && t <= now + 60_000).sort((a, b) => a - b);
      if (!c.times.length || !c.keys.size) authBuckets.splice(i, 1);
    }
    while (authBuckets.length > 32) authBuckets.shift();
  }

  function mergeBucketCluster(keys, create = false) {
    const cleanKeys = [...keys].map((k) => String(k || '').toLowerCase()).filter(Boolean).slice(0, 16);
    if (!cleanKeys.length) return null;
    const hits = authBuckets.filter((c) => cleanKeys.some((k) => c.keys.has(k)));
    if (!hits.length) {
      if (!create) return null;
      const c = { keys: new Set(cleanKeys), times: [] };
      authBuckets.push(c);
      return c;
    }
    const primary = hits[0];
    for (const k of cleanKeys) if (primary.keys.size < 16) primary.keys.add(k);
    for (let i = 1; i < hits.length; i++) {
      for (const k of hits[i].keys) if (primary.keys.size < 16) primary.keys.add(k);
      primary.times.push(...hits[i].times);
      authBuckets.splice(authBuckets.indexOf(hits[i]), 1);
    }
    primary.times.sort((a, b) => a - b);
    return primary;
  }

  function bucketStatus(keys, now = clock.now()) {
    pruneAuthBuckets(now);
    const c = mergeBucketCluster(keys, false);
    if (!c || c.times.length < MAX_NAS_AUTH_FAILS) return { full: false, count: c ? c.times.length : 0, unlockAt: 0 };
    const oldest = c.times[c.times.length - MAX_NAS_AUTH_FAILS];
    return { full: true, count: c.times.length, unlockAt: oldest + AUTH_WINDOW_MS };
  }

  async function recordAuthFailure(keys, myGen) {
    const now = clock.now();
    pruneAuthBuckets(now);
    const c = mergeBucketCluster(keys, true);
    if (c) {
      c.times.push(now);
      c.times.sort((a, b) => a - b);
      if (c.times.length > 16) c.times = c.times.slice(-16);
    }
    // 认证失败立即落盘，不等轮末（进程被杀重启后封锁与 5 分钟令牌桶仍在）
    await persist(myGen);
    return bucketStatus(keys, now);
  }

  // ---- 本地缓存（里面没有密码） ----

  function load() {
    if (loaded) return Promise.resolve();
    if (loading) return loading;
    loading = (async () => {
      if (stateFile) {
        try {
          const data = JSON.parse(await fs.readFile(stateFile, 'utf8'));
          if (data?.v === STATE_VERSION) {
            const now = clock.now();
            // 令牌桶不依赖缓存计划是否存在：只要未过 5 分钟窗口就恢复
            if (Array.isArray(data.authBuckets)) {
              for (const raw of data.authBuckets.slice(0, 32)) {
                if (!raw || !Array.isArray(raw.keys) || !Array.isArray(raw.times)) continue;
                const keys = new Set(raw.keys.filter((k) => typeof k === 'string' && k && k.length <= 255).map((k) => k.toLowerCase()).slice(0, 16));
                const times = raw.times.map(Number).filter((t) => Number.isFinite(t) && now - t < AUTH_WINDOW_MS && t <= now + 60_000).sort((a, b) => a - b).slice(-16);
                if (keys.size && times.length) {
                  const c = mergeBucketCluster(keys, true);
                  if (c) { c.times.push(...times); c.times.sort((a, b) => a - b); if (c.times.length > 16) c.times = c.times.slice(-16); }
                }
              }
              pruneAuthBuckets(now);
            }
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
        } catch { /* 没有缓存或坏了：当作第一次 */ }
      }
      loaded = true;
    })().finally(() => { loading = null; });
    return loading;
  }

  let lastPersisted = '';
  async function persist(expectedGen = gen) {
    if (!stateFile || revoking || expectedGen !== gen) return;
    try {
      const tmp = stateFile + '.tmp';
      const now = clock.now();
      pruneAuthBuckets(now);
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
      const savedBuckets = authBuckets.map((c) => ({ keys: [...c.keys], times: [...c.times] }));
      const savedNotified = {};
      for (const [id, set] of notified) if (set.size) savedNotified[id] = [...set].slice(0, 8);
      const data = {
        v: STATE_VERSION,
        plan: plan ? {
          rev: plan.rev, role: plan.role, items: plan.items,
          credential: plan.credential ? { rev: plan.credential.rev, host: plan.credential.host } : null,
          retry: plan.retry, drain: plan.drain, clearCredential: plan.clearCredential, reason: plan.reason,
        } : null,
        own: [...own], drain: drainPending, clearCred: credClearPending,
        ...(Object.keys(blocks).length ? { blocks } : {}),
        ...(savedBuckets.length ? { authBuckets: savedBuckets } : {}),
        ...(Object.keys(savedNotified).length ? { notified: savedNotified } : {}),
      };
      const json = JSON.stringify(data);
      if (json === lastPersisted) return;
      await fs.writeFile(tmp, json, { mode: 0o600 });
      if (revoking || expectedGen !== gen) { try { await fs.unlink(tmp); } catch {} return; }
      await fs.rename(tmp, stateFile);
      lastPersisted = json;
    } catch (error) { say('写本地缓存失败：' + String(error?.code || 'error')); }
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

  /** 挂后复查：落在 -1 上的（并发造成的）把刚由我们挂上的那个推出。 */
  async function finishMount(item, ctx, before, host, result, extraCur, myGen) {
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
    const mountedHere = fresh.some((r) => lcNfc(r.mountPoint) === lcNfc(item.mountPoint));
    if (post.kind === 'present' || (post.kind === 'duplicate' && mountedHere)) {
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

  function nasKeysOf(hosts, ctx) {
    const keys = new Set();
    for (const h of hosts || []) {
      for (const a of ctx.aliasesOf(h)) if (a) keys.add(a);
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
      const isMemberCred = item.kind === 'admin' && (entry.isMember || (entry.account && memberAccts.has(String(entry.account).toLowerCase())));
      entries.push({ host: h, account: entry.account || '', isMember: isMemberCred, mdat: entry.mdat || '' });
      if (isMemberCred) { sawMemberCred = true; continue; }
      preferredRaw.push(h);
    }
    return { incomplete: false, preferredRaw, sawMemberCred, entries, fingerprint: keychainFingerprint(entries) };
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
      const presentHost = typeof verdict.found[0]?.host === 'string' && HOST_RE.test(verdict.found[0].host) ? verdict.found[0].host : '';
      setCur(item, {
        state: 'ok', how: 'present', mountPoint: item.mountPoint,
        ...(presentHost ? { host: presentHost } : {}),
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
      // 认证封锁 / 仅成员条目等待期间：每轮只读钥匙串属性，若指纹变了（用户在钥匙串更新了密码或新增了管理员条目）就自动解封
      if ((b.kind === 'auth' || b.kind === 'member-only') && item.auth === 'keychain' && typeof keychain?.findSmbHost === 'function' && b.kcFp) {
        kcProbe = await probeKeychainForItem(item, round, myGen, false);
        if (myGen !== gen) return;
        if (!kcProbe.incomplete && kcProbe.fingerprint !== b.kcFp) {
          s.block = null;
          unblockedItems.add(item.id);
          say(`${item.id} 检测到钥匙串条目变化，解除封锁准备重试`);
        } else {
          return;
        }
      } else {
        return;   // 状态保持上一次的结果
      }
    }

    const wasExplicitUnblock = unblockedItems.delete(item.id);
    const nasKeys = nasKeysOf(item.hosts, ctx);
    // 跨轮 / 跨重启 / 跨计划刷新的 5 分钟按 NAS 认证失败令牌桶：满了绝不发挂载
    const bk = bucketStatus(nasKeys);
    if (bk.full) {
      if (!kcProbe && item.auth === 'keychain' && typeof keychain?.findSmbHost === 'function') {
        // 同 NAS 连带封锁的项也只读记下当前钥匙串指纹，避免改完密码后只解封首项、其余项傻等 6 小时
        kcProbe = await probeKeychainForItem(item, round, myGen, false);
        if (myGen !== gen) return;
      }
      const authState = item.auth === 'keychain' ? 'auth-needed' : 'auth-failed';
      const waitMs = wasExplicitUnblock ? Math.max(1000, bk.unlockAt - clock.now()) : AUTH_COOLDOWN_MS;
      block(item, 'auth', waitMs, { state: authState }, { kcFp: kcProbe && !kcProbe.incomplete ? kcProbe.fingerprint : '' });
      considerNotify(item);
      await persist(myGen);
      say(`${item.id} 同一 NAS 5 分钟内认证失败已达上限，暂停自动重试到 ${isoSec(clock.now() + waitMs)}`);
      return;
    }
    if (round.isHostDown(nasKeys)) {
      backoff(item, { state: 'host-unreachable' });
      say(`${item.id} 同一 NAS 本轮已不可达，跳过并稍后重试`);
      return;
    }
    if (round.attempted > 0 && round.remain() <= 0) {
      deferItem(item);
      say(`${item.id} 本轮挂载总时限已用完，推迟到下轮优先执行`);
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
        // 查钥匙串途中预算耗尽：直接推迟到下轮优先执行，不退化为「没命中→试第一个 host」
        if (kcProbe.incomplete) {
          deferItem(item);
          say(`${item.id} 查询钥匙串时达到本轮时限，推迟到下轮优先执行`);
          return;
        }
        if (kcProbe.preferredRaw.length) {
          // 钥匙串有命中：只试命中的非成员写法，不再试没有条目的主机名；Bonjour 无 A 记录，直接交给 NetFS
          for (const h of kcProbe.preferredRaw) {
            if (BONJOUR_RE.test(h)) { tryList.push(h); continue; }
            if (await ctx.resolves(h)) tryList.push(h);
            if (myGen !== gen) return;
          }
          if (!tryList.length) {
            round.markHostDown(nasKeys);
            backoff(item, { state: 'host-unreachable' });
            say(`${item.id} 主机都解析不了，稍后重试`);
            return;
          }
        } else if (kcProbe.sawMemberCred) {
          // 仅剩成员条目拒挂：未发起认证，不封 6 小时，等钥匙串指纹变化后自动重试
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
          round.markHostDown(nasKeys);
          backoff(item, { state: 'host-unreachable' });
          say(`${item.id} 主机都解析不了，稍后重试`);
          return;
        }
      }

      if (item.method === 'dir') {
        try { await fs.mkdir(item.mountPoint, { recursive: true }); } catch { backoff(item, { state: 'mount-failed' }); return; }
      }

      let authFails = 0;
      let lastOther = null;
      let budgetHit = false;
      for (let i = 0; i < tryList.length; i++) {
        if ((i > 0 || round.attempted > 0) && round.remain() <= 0) { budgetHit = true; break; }
        const host = tryList[i];
        const hostKeys = new Set([...nasKeys, ...ctx.aliasesOf(host)]);
        if (bucketStatus(hostKeys).full) break;
        round.attempted += 1;
        // 单次挂载给足 mac-netfs 默认 45s，不按轮次预算截短，避免唤醒慢的 NAS 被误判不可达
        const result = await netfs.mount({ ...item, host }, null, {});
        if (myGen !== gen) return;
        let st = netfs.rcToState(result.rc, result.err);

        if (st === 'unsupported' && item.method === 'dir' && !item.path) {
          const fb = await netfs.mountSmbfsFallback({ ...item, host }, {});
          if (myGen !== gen) return;
          if (fb && fb.rc === 0) st = 'ok';
          else if (fb && Number.isInteger(fb.rc)) {
            const fbSt = (fb.rc === 77 || fb.rc === 1) ? 'auth-failed' : netfs.rcToState(fb.rc, fb.err);
            if (fbSt === 'auth-failed') st = 'auth-failed';
          }
        }

        if (st === 'ok') {
          return finishMount(item, ctx, before, host, result, {}, myGen);
        }
        if (st === 'exists') {
          if (depth === 0) return doItem(item, ctx, myGen, depth + 1, round);
          lastOther = { st: 'mount-failed', rc: result.rc };
          break;
        }
        if (st === 'unsupported') { block(item, 'plan', AUTH_COOLDOWN_MS, { state: 'unsupported' }); say(`${item.id} 本机不支持这种挂载方式`); return; }
        if (st === 'path-missing') {
          // 若本项本轮已出现过认证失败，不再落到 backoff 梯子反复重撞认证，直接转 auth 封锁
          if (authFails > 0) { lastOther = { st, rc: result.rc }; break; }
          backoff(item, { state: 'path-missing', rc: result.rc });
          say(`${item.id} 挂载失败：path-missing${Number.isInteger(result.rc) ? ' rc=' + result.rc : ''}`);
          return;
        }
        if (st === 'auth-failed') {
          authFails++;
          const stBk = await recordAuthFailure(hostKeys, myGen);
          if (myGen !== gen) return;
          if (stBk.full) break;
          continue;
        }
        if (st === 'host-unreachable') {
          round.markHostDown(hostKeys);
          lastOther = { st, rc: result.rc };
          break;
        }
        // 非认证类失败：若本项尚未遇到认证失败，立即按项退避，不在同一轮里重复撞其余主机
        if (authFails === 0) {
          backoff(item, { state: st, rc: result.rc });
          say(`${item.id} 挂载失败：${st}${Number.isInteger(result.rc) ? ' rc=' + result.rc : ''}`);
          return;
        }
        lastOther = { st, rc: result.rc };
      }

      // 只要本项已出现认证失败（或同 NAS 令牌桶已满），一律封 auth 6 小时并立即落盘，绝不落到 backoff 按梯子反复撞认证
      if (authFails > 0 || bucketStatus(nasKeys).full) {
        block(item, 'auth', AUTH_COOLDOWN_MS, { state: 'auth-needed' }, { kcFp: kcProbe?.fingerprint || '' });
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
        backoff(item, { state: lastOther.st, rc: lastOther.rc });
        say(`${item.id} 挂载失败：${lastOther.st}${Number.isInteger(lastOther.rc) ? ' rc=' + lastOther.rc : ''}`);
        return;
      }
      block(item, 'auth', AUTH_COOLDOWN_MS, { state: 'auth-needed' }, { kcFp: kcProbe?.fingerprint || '' });
      considerNotify(item);
      await persist(myGen);
      say(`${item.id} 全部主机候选均认证失败，6 小时内或钥匙串 / 规则变化之前不再重试`);
      return;
    }

    // bridge 方式（成员统一账号）：按顺序挑第一个能解析的主机
    let host = '';
    for (const h of item.hosts) { if (await ctx.resolves(h)) { host = h; break; } }
    if (myGen !== gen) return;
    if (!host) { round.markHostDown(nasKeys); backoff(item, { state: 'host-unreachable' }); say(`${item.id} 主机都解析不了，稍后重试`); return; }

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
      try { await fs.mkdir(item.mountPoint, { recursive: true }); } catch { backoff(item, { state: 'mount-failed' }); return; }
    }

    const bridgeHostKeys = new Set([...nasKeys, ...ctx.aliasesOf(host)]);
    if (bucketStatus(bridgeHostKeys).full) {
      block(item, 'auth', AUTH_COOLDOWN_MS, { state: 'auth-failed' });
      considerNotify(item);
      await persist(myGen);
      say(`${item.id} 同一 NAS 5 分钟内认证失败已达上限，暂停重试`);
      return;
    }
    round.attempted += 1;
    const result = await netfs.mount({ ...item, host }, cred, {});
    cred = null;
    if (myGen !== gen) return;
    let st = netfs.rcToState(result.rc, result.err);

    if (st === 'exists') {
      if (depth === 0) return doItem(item, ctx, myGen, depth + 1, round);
      st = 'mount-failed';
    }
    if (st === 'auth-failed') {
      await recordAuthFailure(bridgeHostKeys, myGen);
      if (myGen !== gen) return;
      block(item, 'auth', AUTH_COOLDOWN_MS, { state: 'auth-failed' });
      considerNotify(item);
      await persist(myGen);
      say(`${item.id} 认证失败，6 小时内或凭据 / 计划变化之前不再重试`);
      return;
    }
    if (st === 'unsupported') { block(item, 'plan', AUTH_COOLDOWN_MS, { state: 'unsupported' }); say(`${item.id} 本机不支持这种挂载方式`); return; }
    if (st !== 'ok') {
      if (st === 'host-unreachable') round.markHostDown(bridgeHostKeys);
      backoff(item, { state: st, rc: result.rc });
      say(`${item.id} 挂载失败：${st}${Number.isInteger(result.rc) ? ' rc=' + result.rc : ''}`);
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
      const hhmm = fmtHHMM(c.blockedUntil);
      const hint = c.state === 'auth-needed' ? '在「钥匙串访问」里更新密码后会自动重试' : '管理员更新凭据后会自动重试';
      reason = `${reason}。为避免 NAS 封锁这台 Mac，暂停自动重试到 ${hhmm}；${hint}`;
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
      // 认证封锁 / 仅成员条目等待期间定期只读钥匙串属性，以便更新密码后自动解封重试
      if (b && (b.kind === 'auth' || b.kind === 'member-only') && b.kcFp && item.auth === 'keychain' && typeof keychain?.findSmbHost === 'function') {
        at = Math.min(at, now + KEYCHAIN_WATCH_MS);
      }
    }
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
      authBuckets.length = 0; deferred.clear(); unblockedItems.clear(); retryAuthPending = false;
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
      if (stateFile) { try { await fs.unlink(stateFile); } catch { /* 本来就没有 */ } }
      lastPersisted = '';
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
