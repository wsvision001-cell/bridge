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

const nodeFs = require('node:fs');
const { redact } = require('./mac-update.cjs');
const macMounts = require('./mac-mounts.cjs');
const macProbe = require('./mac-probe.cjs');

const REPORT_PATH = '/client/mac/report';
const TASKS_PATH = '/client/mac/tasks';
const PROBE_PATH = '/client/mac/probe';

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

const noopAgent = () => ({ start() {}, stop() {}, reportNow: async () => ({ ok: false, skipped: true }) });

function defaultWatch(dir, listener) {
  const watcher = nodeFs.watch(dir, { persistent: false }, listener);
  watcher.on('error', () => {});
  return watcher;
}

/**
 * base()  能力基址（<服务端>/d/<令牌>，空 = 还没配对）；mode()  设备档位（'off' | 'observe' | 'control'）；version()  本机版本。
 * collect() 采一份上报体；probe(task) 执行一次实测，回 §8.5 的请求体；watch(dir, listener) 监视目录，回 { close() }。
 * timers 可换成假的：{ setTimeout, clearTimeout, now }。
 */
function createAgent({
  base, mode = () => 'observe', version = () => '', fetchImpl = globalThis.fetch,
  collect = null, probe = null, watch = defaultWatch, log = () => {}, platform = process.platform, timers = null,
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
  const backoffs = {};         // 各接口各自的退避秒数（报告成功不该冲掉长轮询的退避）
  let fastEmpty = 0;
  let reportIntervalMs = DEFAULT_REPORT_SEC * 1000;
  let reportTimer = null;
  let debounceTimer = null;
  let reportInFlight = null;
  let watcher = null;
  const pending = new Set();   // 还没到点的定时器 / 睡眠，stop 时统一收掉
  const inflight = new Set();  // 还在飞的请求

  const baseNow = () => { try { return String(base() || ''); } catch { return ''; } };
  const modeNow = () => { try { return mode(); } catch { return 'observe'; } };
  const say = (message) => {
    try { log(redact(redact('[mac-mapping] ' + message, curBase), baseNow())); } catch { /* 日志出错不影响主流程 */ }
  };
  const errText = (error) => String(error?.message || error || '').slice(0, 200);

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
    const b = baseNow();
    if (b === curBase) return;
    curBase = b;
    halted = false;
    blockedUntil = 0;
    for (const k of Object.keys(backoffs)) delete backoffs[k];
    fastEmpty = 0;
    if (b) scheduleReport(FIRST_REPORT_MS);   // 新配对 / 换了服务器：马上报一次
  }

  /** 现在能不能发请求；不能就回要等多少毫秒（0 = 可以）。 */
  function gate() {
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
      case 401: halted = true; say(`${label}：服务端不认这个设备令牌（401），等重新配对`); break;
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
        blockFor(sec * 1000); say(`${label}：被限频，${sec} 秒后再试`); break;
      }
      default: {
        const sec = backoff(label);
        say(`${label}：服务端暂时不可用（${status}），${sec} 秒后重试`);
      }
    }
  }

  /** 发一个请求。回 { ok:true, body } | { ok:false, stopped:true } | { ok:false }（失败的善后已经做了）。 */
  async function call(label, method, pathAndQuery, body, timeoutMs, myGen) {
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
      if (myGen !== gen) return { ok: false, stopped: true };
      const sec = backoff(label);
      say(`${label}：连不上服务端（${errText(error)}），${sec} 秒后重试`);
      return { ok: false };
    } finally {
      cancel(timeout);
      inflight.delete(ac);
    }
    if (myGen !== gen) return { ok: false, stopped: true };
    if (res.status >= 200 && res.status < 300) { delete backoffs[label]; return { ok: true, body: json }; }
    onFailure(label, res.status, json);
    return { ok: false, status: res.status };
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
      try { body = await collectBody(); } catch (error) {
        say('采集挂载与共享失败：' + errText(error));
        if (myGen === gen) scheduleReport(reportIntervalMs);
        return { ok: false };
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
  }

  async function pollLoop(myGen) {
    while (active && myGen === gen) {
      const wait = gate();
      if (wait) { await sleep(Math.min(wait, GATE_CHECK_MS)); continue; }
      const started = clock.now();
      const r = await call('tasks', 'GET', `${TASKS_PATH}?wait=${TASK_WAIT_SEC}&v=1`, null, TASKS_TIMEOUT_MS, myGen);
      if (myGen !== gen) return;
      if (!r.ok) {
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
        debounceTimer = after(VOLUMES_DEBOUNCE_MS, () => { debounceTimer = null; fireReport('volumes'); });
      });
    } catch (error) { say('监视 /Volumes 失败：' + errText(error)); }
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
  }

  async function reportNow() {
    if (!active) return { ok: false, skipped: true };
    if (gate()) return { ok: false, skipped: true };
    return doReport('manual');
  }

  return { start, stop, reportNow };
}

module.exports = { createAgent, REPORT_PATH, TASKS_PATH, PROBE_PATH };
