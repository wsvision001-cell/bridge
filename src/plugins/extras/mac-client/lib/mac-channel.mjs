// Mac 客户端的三条设备通道接口：/d/<设备令牌>/client/mac/{tasks,report,probe}（和 version / download 同一套鉴权）。
//   GET  tasks?wait=<1..25>  长轮询：管理员点「刷新」或要求实测时，插件把任务塞进来，挂着的请求马上返回
//   POST report              Mac 上报自己挂了哪些 SMB 盘、共享了哪些文件夹、本机名字和地址（≤32KB，清洗见 mac-report.mjs）
//   POST probe               Mac 回传实测结果（≤4KB），和 probe.mjs 配合
// 只认主机本人的设备（owner=admin）：成员的 Mac 回 403 not-host-device，绕开「主机操作成员设备要成员本人同意」的规矩。
//
// 限频：鉴权前按令牌的哈希计数（每分钟 30 次，表最多 200 条），防止拿它刷 whoami；鉴权后 report 按设备 5 秒一次，
// tasks 每台设备只挂一条（新来的顶掉旧的）、全局最多 50 条。探测任务只认这台设备名下未过期的 id。
// 日志不写令牌，也不写上报里的地址。

import { createHash } from 'node:crypto';
import { sanitizeReport } from './mac-report.mjs';
import { noAuthRequestOk } from './device-auth.mjs';
import { PROBE_ID_RE } from './probe.mjs';

export const CHANNEL_RE = /^\/d\/([A-Za-z0-9_-]{20,})\/client\/mac\/(tasks|report|probe)$/;

const METHOD = { tasks: 'GET', report: 'POST', probe: 'POST' };
const PROBE_CODES = ['bad-task', 'outside', 'not-dir', 'symlink', 'not-found', 'read-failed', 'write-failed', 'exists', 'busy'];
const DEFAULTS = {
  maxWaitSec: 25, tasksPerReply: 8, nextReportSec: 1800,
  preAuthPerMin: 30, preAuthTable: 200, reportMinMs: 5000, maxWaiters: 50, maxDevices: 20,
  reportBytes: 32 * 1024, probeBytes: 4 * 1024, reportTaskTtlMs: 120_000,
};

const send = (ctx, res, status, body) => ctx.http.json(res, status, { v: 1, ...body });

/**
 * ctx：插件 ctx（用 http、runtime、warn）；deviceAuth(token) → { ok, device } | { ok:false, status, body }；
 * store：键值存储（可无，无就只放内存）；opts 覆盖 DEFAULTS（单测用）、now 时钟。
 */
export function createMacChannel({ ctx, deviceAuth, store = null, now = Date.now, ...opts }) {
  const L = { ...DEFAULTS, ...opts };
  let alive = true;
  const hits = new Map();         // 令牌哈希 → { count, resetAt }
  const waiters = new Map();      // 设备 id → { res, timer }
  const queues = new Map();       // 设备 id → [task]
  const probes = new Map();       // 探测 id → { deviceId, expiresAt, resolve, timer }
  const lastReportAt = new Map(); // 设备 id → 毫秒
  const reportWaiters = new Set();// { deviceId, after, resolve, timer }
  const listeners = new Set();
  let reports = new Map();        // 设备 id → { deviceId, deviceName, receivedAt, report }

  try {
    const saved = store?.get('reports', {}) || {};
    for (const [id, e] of Object.entries(saved)) if (e && e.report) reports.set(id, e);
  } catch {}

  // ── 任务队列与长轮询 ──────────────────────────────────────────
  const gone = (res) => res.writableEnded || res.destroyed;

  function takeTasks(deviceId) {
    const t = now();
    const list = (queues.get(deviceId) || []).filter((x) => (x.type === 'probe' ? Date.parse(x.expiresAt) > t : t - x.queuedAt < L.reportTaskTtlMs));
    const out = list.splice(0, L.tasksPerReply).map(({ queuedAt, ...task }) => task);
    if (list.length) queues.set(deviceId, list); else queues.delete(deviceId);
    return out;
  }

  function release(deviceId, status, body) {
    const w = waiters.get(deviceId);
    if (!w) return false;
    waiters.delete(deviceId);
    clearTimeout(w.timer);
    if (!gone(w.res)) send(ctx, w.res, status, body);
    return true;
  }

  function enqueue(deviceId, task) {
    const q = queues.get(deviceId) || [];
    if (task.type === 'report' && q.some((x) => x.type === 'report')) return;
    q.push({ ...task, queuedAt: now() });
    queues.set(deviceId, q);
    if (waiters.has(deviceId)) {
      const tasks = takeTasks(deviceId);
      if (tasks.length) release(deviceId, 200, { tasks });
    }
  }

  function longPoll(req, res, device, url) {
    const sec = Math.min(L.maxWaitSec, Math.max(1, parseInt(url.searchParams.get('wait'), 10) || L.maxWaitSec));
    release(device.id, 200, { tasks: [] });   // 同一台设备再来一条：旧的立刻回空
    const ready = takeTasks(device.id);
    if (ready.length) { send(ctx, res, 200, { tasks: ready }); return; }
    if (waiters.size >= L.maxWaiters) { send(ctx, res, 503, { code: 'busy', error: '等待中的设备太多，请稍后再试' }); return; }
    const w = { res, timer: null };
    w.timer = setTimeout(() => { if (waiters.get(device.id) === w) release(device.id, 200, { tasks: [] }); }, sec * 1000);
    w.timer.unref?.();
    waiters.set(device.id, w);
    res.on('close', () => {
      if (waiters.get(device.id) === w) { waiters.delete(device.id); clearTimeout(w.timer); }
    });
  }

  // ── 上报 ─────────────────────────────────────────────────────
  function saveReports() {
    try {
      const obj = {};
      for (const [id, e] of reports) obj[id] = e;
      store?.set('reports', obj);
    } catch {}
  }

  function acceptReport(device, report) {
    const entry = { deviceId: device.id, deviceName: String(device.name || '').slice(0, 80), receivedAt: now(), report };
    reports.delete(device.id);
    reports.set(device.id, entry);
    while (reports.size > L.maxDevices) reports.delete(reports.keys().next().value);
    saveReports();
    for (const w of [...reportWaiters]) {
      if (w.deviceId === device.id && entry.receivedAt > w.after) { reportWaiters.delete(w); clearTimeout(w.timer); w.resolve(entry); }
    }
    for (const fn of [...listeners]) { try { fn(device.id, entry); } catch (e) { ctx.warn?.('上报回调出错：' + (e?.message || e)); } }
    return entry;
  }

  async function readBody(req, res, max, tooLarge, badCode) {
    try { return await ctx.http.body(req, max); }
    catch (e) {
      if (/too large/i.test(String(e?.message))) send(ctx, res, 413, { code: 'too-large', error: tooLarge });
      else send(ctx, res, 400, { code: badCode, error: '请求体不是合法 JSON' });
      return undefined;
    }
  }

  async function postReport(req, res, device) {
    const t = now();
    const last = lastReportAt.get(device.id) || 0;
    if (t - last < L.reportMinMs) {
      send(ctx, res, 429, { code: 'rate-limited', retryAfterSec: Math.max(1, Math.ceil((L.reportMinMs - (t - last)) / 1000)) });
      return;
    }
    const raw = await readBody(req, res, L.reportBytes, '上报超过 32 KB', 'bad-report');
    if (raw === undefined) return;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) { send(ctx, res, 400, { code: 'bad-report', error: '上报不是 JSON 对象' }); return; }
    const r = sanitizeReport(raw);
    if (!r.report) { send(ctx, res, 400, { code: r.code, error: r.error }); return; }
    lastReportAt.set(device.id, t);
    if (lastReportAt.size > 200) lastReportAt.delete(lastReportAt.keys().next().value);
    acceptReport(device, r.report);
    send(ctx, res, 200, { ok: true, nextReportSec: L.nextReportSec });
  }

  // ── 实测结果 ─────────────────────────────────────────────────
  async function postProbe(req, res, device) {
    const raw = await readBody(req, res, L.probeBytes, '回传超过 4 KB', 'bad-probe');
    if (raw === undefined) return;
    const bad = () => send(ctx, res, 400, { code: 'bad-probe', error: '实测回传格式不对' });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1 || typeof raw.id !== 'string' || !PROBE_ID_RE.test(raw.id) || typeof raw.ok !== 'boolean') { bad(); return; }
    let result;
    if (raw.ok) {
      if (typeof raw.read !== 'string' || raw.read.length > 128 || typeof raw.nonce !== 'string' || raw.nonce.length > 64) { bad(); return; }
      result = { ok: true, read: raw.read, nonce: raw.nonce };
    } else {
      if (typeof raw.code !== 'string') { bad(); return; }
      result = {
        ok: false, code: PROBE_CODES.includes(raw.code) ? raw.code : 'unknown',
        message: typeof raw.message === 'string' ? raw.message.slice(0, 200) : '',
        read: typeof raw.read === 'string' ? raw.read.slice(0, 128) : null,
      };
    }
    const p = probes.get(raw.id);
    if (!p || p.deviceId !== device.id || p.expiresAt < now()) { send(ctx, res, 404, { code: 'unknown-probe' }); return; }
    probes.delete(raw.id);
    clearTimeout(p.timer);
    p.resolve(result);
    send(ctx, res, 200, { ok: true });
  }

  // ── 入口 ─────────────────────────────────────────────────────
  function preAuthLimited(token) {
    const key = createHash('sha256').update(token).digest('hex').slice(0, 16);
    const t = now();
    let h = hits.get(key);
    if (!h || h.resetAt <= t) { h = { count: 0, resetAt: t + 60_000 }; }
    hits.delete(key);
    hits.set(key, h);
    while (hits.size > L.preAuthTable) hits.delete(hits.keys().next().value);
    h.count++;
    return h.count > L.preAuthPerMin ? Math.max(1, Math.ceil((h.resetAt - t) / 1000)) : 0;
  }

  /** 路由中间件用：match = CHANNEL_RE 的匹配结果。→ false（已处理）。 */
  async function handle(req, res, url, match) {
    const [, token, name] = match;
    if (req.method !== METHOD[name]) {
      res.setHeader?.('Allow', METHOD[name]);
      send(ctx, res, 405, { code: 'method-not-allowed', error: `这个接口只收 ${METHOD[name]}` });
      return false;
    }
    if (!alive) { send(ctx, res, 503, { code: 'restarting', error: '插件正在重启' }); return false; }
    if (ctx.runtime?.noAuth && !noAuthRequestOk(req)) { ctx.http.text(res, 403, 'forbidden'); return false; }
    const wait = preAuthLimited(token);
    if (wait) { send(ctx, res, 429, { code: 'rate-limited', retryAfterSec: wait }); return false; }
    let auth;
    try { auth = await deviceAuth(token); } catch { auth = { ok: false, status: 503, body: { v: 1, code: 'busy', error: '暂时核验不了设备，请稍后再试' } }; }
    if (!alive) { send(ctx, res, 503, { code: 'restarting', error: '插件正在重启' }); return false; }
    if (!auth.ok) { ctx.http.json(res, auth.status, auth.body); return false; }
    const device = auth.device;
    if (device.owner !== 'admin') {
      send(ctx, res, 403, { code: 'not-host-device', error: '只有服务器主机本人的设备能用路径配对' });
      return false;
    }
    try {
      if (name === 'tasks') longPoll(req, res, device, url);
      else if (name === 'report') await postReport(req, res, device);
      else await postProbe(req, res, device);
    } catch (e) {
      ctx.warn?.('设备通道出错：' + String(e?.message || e).slice(0, 120));
      if (!gone(res)) send(ctx, res, 503, { code: 'busy', error: '暂时处理不了，请稍后再试' });
    }
    return false;
  }

  // ── 给配对应用用的接口 ────────────────────────────────────────
  function requestReport(deviceIds) {
    let n = 0;
    for (const id of deviceIds || []) { enqueue(String(id), { type: 'report', reason: 'admin' }); n++; }
    return n;
  }

  /** 等这台设备在 afterMs 之后的新上报；ms 内没有回 null。 */
  function waitReport(deviceId, afterMs, ms) {
    const have = reports.get(deviceId);
    if (have && have.receivedAt > afterMs) return Promise.resolve(have);
    return new Promise((resolve) => {
      const w = { deviceId, after: afterMs, resolve, timer: null };
      w.timer = setTimeout(() => { reportWaiters.delete(w); resolve(null); }, ms);
      w.timer.unref?.();
      reportWaiters.add(w);
    });
  }

  /** 交给 Mac 一个实测任务并等结果：→ { ok, read, nonce } | { ok:false, code, message, read } | { timeout:true }。 */
  function dispatchProbe(deviceId, { id, dir, timeoutMs = 25_000 }) {
    if (!PROBE_ID_RE.test(String(id || '')) || typeof dir !== 'string' || !dir.startsWith('/') || dir.length > 1024) {
      return Promise.resolve({ ok: false, code: 'bad-task', message: '实测任务不合格' });
    }
    return new Promise((resolve) => {
      const expiresAt = now() + timeoutMs;
      const p = { deviceId, expiresAt, resolve, timer: null };
      p.timer = setTimeout(() => { if (probes.get(id) === p) { probes.delete(id); resolve({ timeout: true }); } }, timeoutMs);
      p.timer.unref?.();
      probes.set(id, p);
      enqueue(deviceId, { type: 'probe', id, dir, expiresAt: new Date(expiresAt).toISOString() });
    });
  }

  function dispose() {
    alive = false;
    for (const id of [...waiters.keys()]) release(id, 503, { code: 'restarting', error: '插件正在重启' });
    for (const [id, p] of [...probes]) { clearTimeout(p.timer); probes.delete(id); p.resolve({ timeout: true }); }
    for (const w of [...reportWaiters]) { clearTimeout(w.timer); w.resolve(null); }
    reportWaiters.clear();
    queues.clear();
    listeners.clear();
  }

  return {
    handle, requestReport, waitReport, dispatchProbe, dispose,
    getReport: (id) => reports.get(id) || null,
    listReports: () => [...reports.values()],
    onReport: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    stats: () => ({ waiters: waiters.size, probes: probes.size, reports: reports.size }),
  };
}
