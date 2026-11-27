'use strict';

// macOS：对服务端「Mac 路径配对」的客户端一侧（设计稿 §4、§8）。
// 主动连服务端的设备通道，做三件事：
//   POST <能力基址>/client/mac/report   上报本机挂了哪些 SMB 盘、共享了哪些文件夹、本机名字和地址
//   GET  <能力基址>/client/mac/tasks    长轮询：管理员点「刷新」或要求实测时，服务端把任务交下来
//   POST <能力基址>/client/mac/probe    回传实测结果
// 什么时候报：启动后 20 秒一次；之后每隔 nextReportSec（300–7200 秒，默认 30 分钟）；/Volumes 有变化防抖 3 秒；收到 report 任务马上报。
// 设备档位为「关闭」不发任何请求（每 60 秒看一次档位）；没配对（基址为空）同理。
// 状态码的处理按设计稿 §8.1 的表：401 停到基址变了为止；403 / 404 / 410 / 501 睡一阵；429 按 retryAfterSec；503 与网络错误指数退避。
// 日志一律先抹掉能力基址里的设备令牌。非 darwin 上整个模块是空操作。
// 自动挂载（platform/mac-automount.cjs）也接在这条通道上：
//   GET  <能力基址>/client/mac/mounts       取挂载清单（按 rev）
//   POST <能力基址>/client/mac/credential   成员 Mac 取统一 NAS 凭据（X25519 + AES-GCM，见 mac-cred-exchange.cjs）
// 这两个接口的失败不做全局退避 / 暂停（老服务端没有它们，不能连累上报和长轮询），只有 401 照常停下；
// 成员 Mac 只发最小上报（不采集本机的挂载与共享）；睡眠唤醒、解锁屏幕、网络指纹变化会通知自动挂载重新检查。
// 对外的 revoke()：入口在换服务器 / 换账号时调它，清掉本客户端自己挂的卷与钥匙串条目；账号停用 / 设备吊销（401）这里自己就会清。

const nodeFs = require('node:fs');
const nodeOs = require('node:os');
const nodePath = require('node:path');
const { redact } = require('./mac-update.cjs');
const macMounts = require('./mac-mounts.cjs');
const macProbe = require('./mac-probe.cjs');
const { makeRequest } = require('./mac-cred-exchange.cjs');

const REPORT_PATH = '/client/mac/report';
const TASKS_PATH = '/client/mac/tasks';
const PROBE_PATH = '/client/mac/probe';
const MOUNTS_PATH = '/client/mac/mounts';
const CREDENTIAL_PATH = '/client/mac/credential';
const AUTOMOUNT_STATE_FILE = 'mac-automount.json';
const NETWORK_POLL_MS = 20_000;

const TASK_WAIT_SEC = 25;
const TASKS_TIMEOUT_MS = (TASK_WAIT_SEC + 10) * 1000;
const POST_TIMEOUT_MS = 15_000;
const MAX_TASKS = 8;

const FIRST_REPORT_MS = 20_000;
const DEFAULT_REPORT_SEC = 1800;
const MIN_REPORT_SEC = 300;
const MAX_REPORT_SEC = 7200;
const VOLUMES_DEBOUNCE_MS = 3000;
const GATE_CHECK_MS = 60_000;          // 档位关闭 / 没配对 / 已停下时，多久回头看一次
const RETRY_MIN_MS = 5000;             // 收到不认识的失败时，至少隔多久再试
const BACKOFF_START_SEC = 5;
const BACKOFF_MAX_SEC = 300;
const SLEEP_NOT_HOST_MS = 24 * 3600_000;
const SLEEP_ABSENT_MS = 30 * 60_000;
const FAST_EMPTY_LIMIT = 5;            // 连续这么多次「秒回空列表」以后开始放慢，防止对端异常时空转

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

const noopAgent = () => ({ start() {}, stop() {}, reportNow: async () => ({ ok: false, skipped: true }), revoke: async () => ({}) });

function defaultWatch(dir, listener) {
  const watcher = nodeFs.watch(dir, { persistent: false }, listener);
  watcher.on('error', () => {});
  return watcher;
}

const defaultCreateAutomount = (deps) => require('./mac-automount.cjs').createAutomount(deps);

/**
 * base()  能力基址（<服务端>/d/<令牌>，空 = 还没配对）；mode()  设备档位（'off' | 'observe' | 'control'）；version()  本机版本。
 * collect() 采一份上报体；probe(task) 执行一次实测，回 §8.5 的请求体；watch(dir, listener) 监视目录，回 { close() }。
 * timers 可换成假的：{ setTimeout, clearTimeout, now }。
 * 自动挂载：automount 直接给一个现成的对象，或者给 stateDir（本地缓存目录，一般是 userData）由 createAutomount 现建；
 * 两样都没有就不挂载（原有行为不变）。powerMonitor 是 electron 的同名对象（订阅 resume / unlock-screen），os 只用来读网络接口。
 * notify({ title, body })：应挂的盘一直挂不上时弹系统通知（入口那一层提供，没给就不弹）。
 */
function createAgent({
  base, mode = () => 'observe', version = () => '', fetchImpl = globalThis.fetch,
  collect = null, probe = null, watch = defaultWatch, log = () => {}, platform = process.platform, timers = null,
  automount: injectedAutomount = null, createAutomount = defaultCreateAutomount, powerMonitor = null, stateDir = '', os = nodeOs, notify = null,
} = {}) {
  if (platform !== 'darwin') return noopAgent();

  const clock = {
    setTimeout: timers?.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: timers?.clearTimeout || ((h) => clearTimeout(h)),
    now: timers?.now || (() => Date.now()),
  };
  const collectBody = collect || (() => macMounts.collectReport({ version: version() }));
  const runProbe = probe || ((task) => macProbe.runProbe(task, { collect: () => macMounts.collectReport({ version: version() }) }));

  let active = false;
  let gen = 0;                 // stop / 重新 start 都会 +1，旧的循环与请求见到不一致就悄悄退出
  let curBase = '';
  let halted = false;          // 401：停到基址变了为止
  let blockedUntil = 0;
  let rateLimitedUntil = 0;    // 服务端 429 带来的限频截止时间：同服务器 revoke() 不得清除它
  const backoffs = {};         // 各接口各自的退避秒数（报告成功不该冲掉长轮询的退避）
  let fastEmpty = 0;
  let reportIntervalMs = DEFAULT_REPORT_SEC * 1000;
  let reportTimer = null;
  let debounceTimer = null;
  let reportInFlight = null;
  let watcher = null;
  const pending = new Set();   // 还没到点的定时器 / 睡眠，stop 时统一收掉
  const inflight = new Set();  // 还在飞的请求
  const revokedAcs = new WeakSet();   // revoke() 主动中止的在途请求：不算网络失败、不累计退避
  let automount = null;        // 先留空，等下面的函数都声明完再建（建它要用到 call / fireReport）
  let amWasEnabled = false;
  let revokingCount = 0;       // revoke 清理进行中：拦住新基址的 syncBase / 轮询 / /Volumes 触发，等清理完再切过去
  let netFingerprint = '';
  const powerHandlers = [];

  const baseNow = () => { try { return String(base() || ''); } catch { return ''; } };
  const modeNow = () => { try { return mode(); } catch { return 'observe'; } };
  const say = (message) => {
    try { log(redact(redact('[mac-mapping] ' + message, curBase), baseNow())); } catch { /* 日志出错不影响主流程 */ }
  };
  const errText = (error) => String(error?.message || error || '').slice(0, 200);
  const safely = (fn) => { try { return fn(); } catch { return null; } };

  function after(ms, fn, wake = null) {
    const entry = { handle: null, wake };
    entry.handle = clock.setTimeout(() => { pending.delete(entry); fn(); }, ms);
    entry.handle?.unref?.();
    pending.add(entry);
    return entry;
  }
  function cancel(entry) {
    if (!entry) return;
    clock.clearTimeout(entry.handle);
    pending.delete(entry);
  }
  // stop 时睡着的循环要被叫醒（醒来看到 gen 变了就退出），所以睡眠带 wake
  const sleep = (ms) => new Promise((resolve) => { after(ms, resolve, resolve); });

  function syncBase() {
    if (revokingCount > 0) return;
    const b = baseNow();
    if (b === curBase) return;
    curBase = b;
    halted = false;
    blockedUntil = 0;
    rateLimitedUntil = 0;
    for (const k of Object.keys(backoffs)) delete backoffs[k];
    fastEmpty = 0;
    if (b) {
      scheduleReport(FIRST_REPORT_MS);   // 新配对 / 换了服务器：马上报一次
      if (automount) Promise.resolve(automount.sync('start')).catch(() => {});
    }
  }

  /** 自动挂载现在能不能跑：已配对、档位不是关闭、没被 401 停掉、没在清理旧账号。挂载本身不需要服务端在线，所以不看退避。 */
  function automountEnabled() {
    if (revokingCount > 0) return false;
    syncBase();
    return !!curBase && modeNow() !== 'off' && !halted;
  }

  /** 现在能不能发请求；不能就回要等多少毫秒（0 = 可以）。 */
  function gate() {
    if (revokingCount > 0) return RETRY_MIN_MS;
    syncBase();
    if (!curBase || modeNow() === 'off' || halted) return GATE_CHECK_MS;
    return Math.max(0, blockedUntil - clock.now());
  }

  function blockFor(ms) { blockedUntil = clock.now() + ms; }
  function backoff(label) {
    const sec = backoffs[label] ? Math.min(backoffs[label] * 2, BACKOFF_MAX_SEC) : BACKOFF_START_SEC;
    backoffs[label] = sec;
    blockFor(sec * 1000);
    return sec;
  }

  function onFailure(label, status, body) {
    switch (status) {
      case 401:
        halted = true;
        say(`${label}：服务端不认这个设备令牌（401），等重新配对`);
        // 账号被停用 / 删除、设备被吊销：把本客户端挂的卷和钥匙串条目清掉；退出登录（signed-out）什么都不删
        if (automount && (body?.reason === 'revoked' || body?.reason === 'account')) Promise.resolve(automount.revoke()).catch(() => {});
        break;
      case 403:
        if (body?.code === 'not-host-device') { blockFor(SLEEP_NOT_HOST_MS); say(`${label}：这台设备不属于主机本人，暂停 24 小时`); }
        else { blockFor(SLEEP_ABSENT_MS); say(`${label}：服务端拒绝（403），暂停 30 分钟`); }
        break;
      case 404:
        // 回传实测结果时的「这个实测不存在 / 已过期」是正常回复，不是服务端没有这个接口
        if (label === 'probe' && body?.code === 'unknown-probe') { say('probe：服务端说这个实测已过期或不是本机的'); break; }
        blockFor(SLEEP_ABSENT_MS); say(`${label}：服务端没有这个接口（404），暂停 30 分钟`); break;
      case 410: case 501:
        blockFor(SLEEP_ABSENT_MS); say(`${label}：服务端没有开启这个功能（${status}），暂停 30 分钟`); break;
      case 413: say(`${label}：请求体太大（413）`); break;
      case 400: say(`${label}：服务端认为请求不合法（${body?.code || 400}）`); break;
      case 429: {
        const sec = clamp(Number(body?.retryAfterSec) || 30, 5, 600);
        const until = clock.now() + sec * 1000;
        rateLimitedUntil = Math.max(rateLimitedUntil, until);
        blockFor(sec * 1000); say(`${label}：被限频，${sec} 秒后再试`); break;
      }
      default: {
        const sec = backoff(label);
        say(`${label}：服务端暂时不可用（${status}），${sec} 秒后重试`);
      }
    }
  }

  /**
   * 发一个请求。回 { ok:true, body } | { ok:false, stopped:true } | { ok:false }（失败的善后已经做了）。
   * soft：挂载清单 / 凭据这两个接口用——失败不做全局退避和暂停（老服务端没有它们，不能连累上报和长轮询），
   * 只有 401 照常处理；失败时回 { ok:false, status, body }，由调用方（自动挂载）自己决定怎么等。
   */
  async function call(label, method, pathAndQuery, body, timeoutMs, myGen, soft = false) {
    const ac = new AbortController();
    inflight.add(ac);
    const timeout = after(timeoutMs, () => ac.abort());
    let res;
    let json = null;
    try {
      res = await fetchImpl(curBase + pathAndQuery, {
        method,
        cache: 'no-store',
        signal: ac.signal,
        headers: body ? { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' } : { accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      try { json = await res.json(); } catch { json = null; }
    } catch (error) {
      if (myGen !== gen || revokingCount > 0 || revokedAcs.has(ac)) return { ok: false, stopped: true };
      if (soft) { say(`${label}：连不上服务端（${errText(error)}）`); return { ok: false, network: true }; }
      const sec = backoff(label);
      say(`${label}：连不上服务端（${errText(error)}），${sec} 秒后重试`);
      return { ok: false };
    } finally {
      cancel(timeout);
      inflight.delete(ac);
    }
    if (myGen !== gen) return { ok: false, stopped: true };
    if (res.status >= 200 && res.status < 300) { if (!soft) delete backoffs[label]; return { ok: true, body: json }; }
    if (!soft || res.status === 401) onFailure(label, res.status, json);
    return soft ? { ok: false, status: res.status, body: json } : { ok: false, status: res.status };
  }

  // ---- 上报 ----

  function scheduleReport(ms) {
    cancel(reportTimer);
    if (!active) return;
    reportTimer = after(ms, () => { reportTimer = null; fireReport('timer'); });
  }

  /** 定时器 / 目录监视走这里：先过闸，过不了就改到闸开的时候再来。 */
  function fireReport(reason) {
    if (!active) return;
    const wait = gate();
    if (wait) { scheduleReport(wait); return; }
    doReport(reason).catch((error) => say('上报出错：' + errText(error)));
  }

  function doReport(reason) {
    if (reportInFlight) return reportInFlight;
    const myGen = gen;
    reportInFlight = (async () => {
      let body;
      const amStatus = automount ? safely(() => automount.status()) : null;
      const amRole = automount && amStatus ? safely(() => automount.role()) : '';
      if (amRole === 'member') {
        // 成员的 Mac 只报挂载状态：不采集本机的挂载与共享，也不报主机名和地址
        body = { v: 1, role: 'member', client: { version: String(safely(version) || '').slice(0, 40) }, automount: amStatus, errors: [] };
      } else {
        try { body = await collectBody(); } catch (error) {
          say('采集挂载与共享失败：' + errText(error));
          if (myGen === gen) scheduleReport(reportIntervalMs);
          return { ok: false };
        }
        if (body && amRole === 'admin') body = { ...body, role: 'admin', automount: amStatus };
      }
      if (!body || myGen !== gen) return { ok: false };
      const r = await call('report', 'POST', REPORT_PATH, body, POST_TIMEOUT_MS, myGen);
      if (r.stopped) return { ok: false };
      if (r.ok) {
        const sec = Number(r.body?.nextReportSec);
        reportIntervalMs = clamp(Number.isFinite(sec) && sec > 0 ? sec : DEFAULT_REPORT_SEC, MIN_REPORT_SEC, MAX_REPORT_SEC) * 1000;
        scheduleReport(reportIntervalMs);
        return { ok: true, reason };
      }
      scheduleReport(gate() || reportIntervalMs);
      return { ok: false };
    })().finally(() => { reportInFlight = null; });
    return reportInFlight;
  }

  // ---- 任务 ----

  async function doProbe(task, myGen) {
    let result;
    try { result = await runProbe(task); } catch (error) { say('实测出错：' + errText(error)); return; }
    if (myGen !== gen) return;
    // id 不合法的任务服务端不可能发过，回传了也只会 400：只记一行
    if (!result || typeof result.id !== 'string' || !macProbe.ID_RE.test(result.id)) { say('实测任务不合法，没有回传'); return; }
    await call('probe', 'POST', PROBE_PATH, result, POST_TIMEOUT_MS, myGen);
  }

  async function runTask(task, myGen) {
    if (task?.type === 'report') await doReport('admin').catch((error) => say('上报出错：' + errText(error)));
    else if (task?.type === 'probe') await doProbe(task, myGen);
    // 挂载可能要几十秒（NAS 慢、要等密码弹窗）：不等它做完，长轮询接着走
    else if (task?.type === 'mounts' && automount) Promise.resolve(automount.sync('task', task.retryAuth === true ? { retryAuth: true } : undefined)).catch((error) => say('挂载出错：' + errText(error)));
  }

  // ---- 自动挂载 ----

  /** 取最新挂载清单。回 { ok:true, body } | { ok:false, status?, retryAfterSec? }。 */
  async function fetchPlan(have) {
    const myGen = gen;
    const r = await call('mounts', 'GET', `${MOUNTS_PATH}?v=1&have=${encodeURIComponent(have || '')}`, null, POST_TIMEOUT_MS, myGen, true);
    if (r.ok) return { ok: true, body: r.body };
    const out = { ok: false };
    if (r.status) out.status = r.status;
    if (r.status === 429 && Number(r.body?.retryAfterSec) > 0) out.retryAfterSec = Number(r.body.retryAfterSec);
    return out;
  }

  /**
   * 向服务端要统一 NAS 凭据：现生成一对 X25519 密钥，服务端用共享秘密加密下发，这里解开。
   * 回 { ok:true, cred:{ user, password, domain } } | { ok:false, status?, code?, retryAfterSec? }；响应体和凭据都不写日志。
   */
  async function fetchCred(rev) {
    const myGen = gen;
    let req;
    try { req = makeRequest({ rev }); } catch { return { ok: false, code: 'bad-request' }; }
    const r = await call('credential', 'POST', CREDENTIAL_PATH, req.body, POST_TIMEOUT_MS, myGen, true);
    if (!r.ok) {
      req.discard();
      const out = { ok: false };
      if (r.status) out.status = r.status;
      if (typeof r.body?.code === 'string') out.code = r.body.code.slice(0, 40);
      if (r.status === 429 && Number(r.body?.retryAfterSec) > 0) out.retryAfterSec = Number(r.body.retryAfterSec);
      return out;
    }
    try { return { ok: true, cred: req.open(r.body) }; } catch { return { ok: false, code: 'bad-response' }; }
  }

  /** 有线 / 无线网卡的 IPv4 地址指纹（只读内存里的数据，不跑命令）；Electron 主进程没有「网络变化」事件。 */
  function networkFingerprint() {
    try {
      const parts = [];
      for (const [name, list] of Object.entries(os.networkInterfaces() || {})) {
        for (const it of list || []) {
          if (!it || it.internal || !it.address || it.address.startsWith('169.254.')) continue;
          if (it.family === 'IPv4' || it.family === 4) parts.push(`${name}|${it.address}`);
        }
      }
      return parts.sort().join(',');
    } catch { return ''; }
  }

  function scheduleNetworkPoll(myGen) {
    after(NETWORK_POLL_MS, () => {
      if (!active || myGen !== gen) return;
      const now = networkFingerprint();
      if (now !== netFingerprint) {
        netFingerprint = now;
        if (revokingCount === 0) Promise.resolve(automount?.onNetwork()).catch(() => {});
      }
      scheduleNetworkPoll(myGen);
    });
  }

  /** 档位从「关闭」变回来、或刚配对上：叫自动挂载重新开始（它自己的 start 在第一次就调过了）。 */
  function tickAutomount() {
    if (!automount) return;
    const on = automountEnabled();
    if (on && !amWasEnabled) Promise.resolve(automount.sync('start')).catch(() => {});
    amWasEnabled = on;
  }

  function buildAutomount() {
    if (injectedAutomount) return injectedAutomount;
    if (!stateDir) return null;
    const { createKeychain } = require('./mac-keychain.cjs');
    return createAutomount({
      fetchPlan, fetchCred, keychain: createKeychain(), netfs: require('./mac-netfs.cjs'),
      stateFile: nodePath.join(stateDir, AUTOMOUNT_STATE_FILE), timers, platform,
      log: (message) => { try { log(redact(redact(String(message), curBase), baseNow())); } catch { /* 日志出错不影响主流程 */ } },
      enabled: automountEnabled,
      onChange: () => fireReport('automount'),
      notify,
    });
  }

  async function pollLoop(myGen) {
    while (active && myGen === gen) {
      tickAutomount();
      const wait = gate();
      if (wait) { await sleep(Math.min(wait, GATE_CHECK_MS)); continue; }
      const started = clock.now();
      const r = await call('tasks', 'GET', `${TASKS_PATH}?wait=${TASK_WAIT_SEC}&v=1`, null, TASKS_TIMEOUT_MS, myGen);
      if (myGen !== gen) return;
      if (!r.ok) {
        // revoke 主动中止的在途请求不额外睡 5 秒：直接回到循环顶（清理完就立刻重连）
        if (r.stopped) continue;
        // 没有被要求等的失败（400 / 413 之类）也别立刻重来
        if (gate() === 0) await sleep(RETRY_MIN_MS);
        continue;
      }
      const tasks = Array.isArray(r.body?.tasks) ? r.body.tasks.slice(0, MAX_TASKS) : [];
      if (!tasks.length) {
        // 空列表马上重连；对端一直秒回空列表（异常）时放慢
        if (clock.now() - started < 1000) { if (++fastEmpty > FAST_EMPTY_LIMIT) await sleep(RETRY_MIN_MS); } else fastEmpty = 0;
        continue;
      }
      fastEmpty = 0;
      for (const task of tasks) {
        if (myGen !== gen) return;
        await runTask(task, myGen);
      }
    }
  }

  // ---- 对外 ----

  function start() {
    if (active) return;
    active = true;
    const myGen = ++gen;
    curBase = '';
    halted = false;
    blockedUntil = 0;
    for (const k of Object.keys(backoffs)) delete backoffs[k];
    fastEmpty = 0;
    syncBase();
    try {
      watcher = watch('/Volumes', () => {
        if (!active) return;
        cancel(debounceTimer);
        debounceTimer = after(VOLUMES_DEBOUNCE_MS, () => {
          debounceTimer = null;
          if (revokingCount > 0) return;
          fireReport('volumes');
          if (automount) Promise.resolve(automount.onVolumes()).catch(() => {});
        });
      });
    } catch (error) { say('监视 /Volumes 失败：' + errText(error)); }
    if (!automount) automount = buildAutomount();
    if (automount) {
      amWasEnabled = false;
      automount.start();
      amWasEnabled = automountEnabled();
      netFingerprint = networkFingerprint();
      scheduleNetworkPoll(myGen);
      for (const ev of ['resume', 'unlock-screen']) {
        const handler = () => { if (active && revokingCount === 0) Promise.resolve(automount.onWake()).catch(() => {}); };
        try { powerMonitor?.on?.(ev, handler); powerHandlers.push([ev, handler]); } catch { /* 订阅失败就只剩网络指纹那条路 */ }
      }
    }
    pollLoop(myGen).catch((error) => say('长轮询循环退出：' + errText(error)));
  }

  function stop() {
    if (!active) return;
    active = false;
    gen++;
    for (const ac of inflight) { try { ac.abort(); } catch { /* 忽略 */ } }
    inflight.clear();
    // 睡着的循环醒过来看到 gen 变了就退出
    for (const entry of [...pending]) { cancel(entry); entry.wake?.(); }
    reportTimer = null;
    debounceTimer = null;
    try { watcher?.close?.(); } catch { /* 忽略 */ }
    watcher = null;
    for (const [ev, handler] of powerHandlers.splice(0)) { try { powerMonitor?.removeListener?.(ev, handler); } catch { /* 忽略 */ } }
    try { automount?.stop(); } catch { /* 忽略 */ }
  }

  async function reportNow() {
    if (!active) return { ok: false, skipped: true };
    if (gate()) return { ok: false, skipped: true };
    return doReport('manual');
  }

  /**
   * 设备被解绑 / 换了服务器 / 换了账号时由入口调用：推出本客户端自己挂的卷、删钥匙串条目和本地缓存（自动挂载的 revoke）。
   * 基址已经换了的话，清理完马上去新服务器取清单，不等长轮询那一轮结束。没有自动挂载（没给 stateDir）时什么都不做。
   */
  async function revoke() {
    if (!automount) automount = buildAutomount();
    if (!automount) return {};
    // 清理完成前拦住一切基于新 / 旧基址的 sync、上报、轮询和事件触发，并中止还在飞的旧请求，避免与换服 / 换账号竞态
    revokingCount++;
    for (const ac of inflight) { revokedAcs.add(ac); try { ac.abort(); } catch { /* 忽略 */ } }
    inflight.clear();
    let r;
    try {
      r = await Promise.resolve(automount.revoke());
    } finally {
      revokingCount--;
    }
    if (active && revokingCount === 0) {
      // 重置旧账号的退避阶梯与空轮询计数；但保留服务端 429 限频带来的 blockedUntil（若基址已换，syncBase 会整体清零）
      for (const k of Object.keys(backoffs)) delete backoffs[k];
      fastEmpty = 0;
      if (blockedUntil > rateLimitedUntil) blockedUntil = rateLimitedUntil;
      syncBase();
      if (gate() === 0) {
        for (const entry of [...pending]) {
          if (entry.wake) { cancel(entry); entry.wake(); }
        }
      }
    }
    return r || {};
  }

  return { start, stop, reportNow, revoke };
}

module.exports = { createAgent, REPORT_PATH, TASKS_PATH, PROBE_PATH };
