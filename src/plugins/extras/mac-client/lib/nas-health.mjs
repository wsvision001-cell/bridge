// NAS 连通性：服务端现在能不能访问某个范围（成员目录所在的位置、某条规则的服务端前缀）。
//
// 用途有三处：拦下受影响的会话（guard.mjs）、配对页和状态块标红、通知管理员。三处共用这里的缓存，所以一条消息不会各探一次。
// 保护服务端：
//   · 先用 TCP 445 问主机在不在——不在就直接判不通，一个文件系统调用都不发
//     （SMB 卡住时 stat 会一直占着 libuv 线程池，见 locate.mjs 的说明；NAS 关机是最常见的情形，正好绕开）；
//   · 通了再 stat，每个共享各用一个并发 1 的限流器、2.2 秒时限，一个共享卡死不拖别的共享；
//     单共享限流器会等到挂死的底层 stat 真正返回才还名额，防止同一个挂死共享在复探时抢占全局名额；
//     排在自家挂死 stat 后面超时的复探仍算不通（down），只有排在全局限流器后面被别的共享拖住才算 unknown。
// 检查自己出错（探测抛了、限流器排队满）一律是 unknown：不拦人、不算失败、不报警，且不会覆盖已经确认的 down。

import net from 'node:net';
import fsp from 'node:fs/promises';
import { parsePath, isWithinParsed } from './paths.mjs';
import { createLimiter } from './locate.mjs';

export const NAS_DOWN_TEXT = '工作空间所在的 NAS 无法访问，请管理员检查';
const DEFAULTS = { ttlOkMs: 20_000, ttlDownMs: 10_000, cachedDownTtlMs: 20_000, confirmFails: 2, intervalMs: 15_000, downBudgetMs: 5500 };
const shareKey = (s) => String(s || '').toLowerCase();

/**
 * 这些地址里有没有一个能连上 port：任何一个先连上就立刻回 true 并销毁其余的连接（缓存里的旧地址不可达时不拖到超时）；
 * 全部连不上或超时才回 false。
 */
export function tcpReach(hosts, port, ms, connect = net.createConnection) {
  const list = [...new Set((hosts || []).filter(Boolean))].slice(0, 4);
  if (!list.length) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socks = [];
    let failed = 0;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const s of socks) { try { s.destroy(); } catch {} }
      resolve(v);
    };
    const timer = setTimeout(() => finish(false), ms);
    timer.unref?.();
    for (const host of list) {
      try {
        const sock = connect({ host, port });
        socks.push(sock);
        sock.once('connect', () => finish(true));
        sock.once('error', () => { if (++failed >= list.length) finish(false); });
      } catch { if (++failed >= list.length) finish(false); }
    }
  });
}

/**
 * 真探测：→ async (scope) => 'ok' | 'down' | 'unknown'。scope = { path, share, host, addrs }。
 * deps 可注入（单测）：tcp(hosts, port, ms)、stat(path)、limiterFor(shareKey)、tcpMs、statMs。
 */
export function makeProbe(deps = {}) {
  const tcp = deps.tcp || tcpReach;
  const stat = deps.stat || ((p) => fsp.stat(p));
  const tcpMs = deps.tcpMs ?? 1200;
  const statMs = deps.statMs ?? 2200;
  const limiters = new Map();
  // 所有共享合起来的 stat 并发上限：每个共享各有一个并发 1 的限流器，好几个共享同时「445 通但 SMB 协议层挂死」时
  // 不叠加这一层，会同时挂着好几个 stat 占满 libuv 线程池（默认 4 个），连累服务端别的磁盘读写
  const global = deps.globalLimit || createLimiter(2, 64);
  const limiterFor = deps.limiterFor || ((key) => {
    if (!limiters.has(key)) {
      limiters.set(key, createLimiter(1, 4));
      while (limiters.size > 32) limiters.delete(limiters.keys().next().value);
    }
    return limiters.get(key);
  });
  return async function probe(scope) {
    const host = String(scope.host || '');
    // WebDAV 一类写法（主机名带 @）不走 445
    if (host && !host.includes('@')) {
      let reach = null;
      try { reach = await tcp([...(scope.addrs || []).slice(0, 2), host], 445, tcpMs); } catch { reach = null; }
      if (reach === false) return 'down';
    }
    let enteredShare = false;
    let started = false;
    try {
      const limit = limiterFor(shareKey(scope.share));
      await limit(() => {
        enteredShare = true;
        let inner;
        const gp = global(() => {
          started = true;
          inner = Promise.resolve().then(() => stat(scope.path));
          return inner;
        }, statMs);
        // 底层 stat 一旦发出，单共享名额要占到 stat 自己返回为止，防止同一个挂死共享在复探时抢走第二个全局名额
        return gp.catch((e) => { if (inner) return inner; throw e; });
      }, statMs);
      return 'ok';
    } catch (e) {
      if (e && e.code === 'EBUSY' && e.message === 'busy') return 'unknown';              // 限流器排队满了：是我们自己忙
      if (e && e.code === 'ETIMEOUT' && enteredShare && !started) return 'unknown';       // 全局名额被别的共享的挂死 stat 占满，没轮到它：不是它不通
      return e && typeof e.code === 'string' ? 'down' : 'unknown';
    }
  };
}

/**
 * deps：
 *   scopes()  → [{ id, kind: 'members' | 'rule', path, alts?, share, host, addrs?, n? }]（planner.healthScopes）
 *   probe(scope) → 'ok' | 'down' | 'unknown'（缺省 makeProbe()）
 *   notify({ title, body, level })、onChange()、warn(msg)、now()
 *   ttlOkMs / ttlDownMs / confirmFails / intervalMs（intervalMs: 0 = 不跑后台定时探测）
 */
export function createNasHealth(deps) {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(deps).filter(([k, v]) => k in DEFAULTS && v !== undefined)) };
  const now = deps.now || Date.now;
  const probe = deps.probe || makeProbe();
  const warn = deps.warn || (() => {});
  const recs = new Map();       // 范围 id → { state, at, fails, downSince }
  const inflight = new Map();   // 范围 id → Promise
  const groups = new Map();     // 共享 → { notified, since }
  let timer = null;
  let disposed = false;

  const scopeList = () => { try { return deps.scopes() || []; } catch { return []; } };
  const find = (id) => scopeList().find((s) => s.id === id);
  const stateOf = (id) => recs.get(id) || { state: 'unknown', at: 0, fails: 0, downSince: 0 };

  function changed() { try { deps.onChange?.(); } catch {} }
  function say(n) { try { deps.notify?.(n); } catch (e) { warn('NAS 通知没发出去：' + String(e?.message || e).slice(0, 100)); } }

  function evalGroups() {
    const list = scopeList();
    const byShare = new Map();
    for (const s of list) {
      const k = shareKey(s.share);
      if (!byShare.has(k)) byShare.set(k, { share: s.share, scopes: [] });
      byShare.get(k).scopes.push(s);
    }
    for (const k of [...groups.keys()]) if (!byShare.has(k)) groups.delete(k);
    for (const [k, { share, scopes }] of byShare) {
      const g = groups.get(k) || { notified: false, since: 0 };
      groups.set(k, g);
      const rs = scopes.map((s) => stateOf(s.id));
      if (!g.notified && rs.some((r) => r.state === 'down' && r.fails >= o.confirmFails)) {
        g.notified = true;
        g.since = now();
        say({ title: `NAS 连不上：${share}`, body: '服务端访问不了这个共享，依赖它的会话发消息会被拦下。不会自动改对照表或换路径，请检查 NAS 或网络。', level: 'error' });
        changed();
      } else if (g.notified && rs.every((r) => r.state === 'ok')) {
        g.notified = false;
        say({ title: `NAS 已恢复：${share}`, body: '服务端又能访问了，之前被拦下的会话可以继续使用。', level: 'info' });
        changed();
      }
    }
  }

  function record(id, result) {
    const prev = stateOf(id);
    // 已知不通时不让后续的 unknown（限流器排队忙 / 探测抛错）抹成不知道，保留原状态与时间戳以便到期继续探恢复
    if (result === 'unknown' && prev.state === 'down') return prev;
    const rec = { ...prev, state: result, at: now() };
    if (result === 'down') { rec.fails = prev.fails + 1; rec.downSince = prev.downSince || now(); }
    else if (result === 'ok') { rec.fails = 0; rec.downSince = 0; }
    recs.set(id, rec);
    if (prev.state !== result && (prev.state === 'down' || result === 'down')) changed();
    return rec;
  }

  /** 查一个范围（带缓存、同一范围并发只探一次）。→ { state, at, fails, downSince } */
  async function check(id, { force = false } = {}) {
    const scope = find(id);
    if (!scope) return { state: 'unknown', at: 0, fails: 0, downSince: 0 };
    const hit = recs.get(id);
    if (!force && hit && hit.state !== 'unknown' && now() - hit.at < (hit.state === 'down' ? o.ttlDownMs : o.ttlOkMs)) return hit;
    if (inflight.has(id)) return inflight.get(id);
    const pr = Promise.resolve().then(() => probe(scope)).then(
      (r) => (r === 'ok' || r === 'down' ? r : 'unknown'),
      (e) => { warn('NAS 探测出错（不拦）：' + String(e?.message || e).slice(0, 100)); return 'unknown'; },
    ).then((r) => { const rec = record(id, r); evalGroups(); return rec; }).finally(() => inflight.delete(id));
    inflight.set(id, pr);
    return pr;
  }

  /** 管着这条路径的范围（路径落在范围前缀里面或就是它）。路径解析不了（不是绝对的 Windows 路径）回空。 */
  function scopesFor(pathText) {
    const p = parsePath(String(pathText || ''));
    if (!p || p.kind === 'posix') return [];
    return scopeList().filter((s) => [s.path, ...(s.alts || [])].some((x) => isWithinParsed(parsePath(String(x || '')), p)));
  }

  /** 只看缓存里仍在兜底 TTL 内且已经确认不通的范围（不发起探测），供钩子超时兜底；TTL 至少覆盖一个探测周期加余量，避免空窗。 */
  function cachedDownFor(pathText) {
    const t = now();
    const maxAge = Math.max(o.cachedDownTtlMs, o.ttlDownMs, o.intervalMs ? o.intervalMs + 5000 : 0);
    return scopesFor(pathText).filter((s) => {
      const r = stateOf(s.id);
      return r.state === 'down' && r.fails >= o.confirmFails && t - r.at < maxAge;
    });
  }

  /**
   * 管着这条路径、而且现在不通的范围（会现查，走缓存）。
   * 只探到一次不通（fails 没到 confirmFails）时先马上复探一次再下结论：拦人和通知管理员用同一道门槛（连着两次不通），
   * 偶发的一次抖动不拦人；复探仍不通就是第二次失败，同时满足通知的条件。已经确认不通的走缓存，不再复探。
   * 整次调用有硬耗时上限（默认 downBudgetMs），超时按已有缓存兜底：缓存已确认不通就拦，没有证据则放行。
   */
  async function downFor(pathText, { timeoutMs = o.downBudgetMs } = {}) {
    const list = scopesFor(pathText);
    if (!list.length) return [];
    const live = Promise.all(list.map(async (s) => {
      let r = await check(s.id);
      if (r.state === 'down' && r.fails < o.confirmFails) r = await check(s.id, { force: true });
      return r;
    })).then((rs) => list.filter((s, i) => rs[i].state === 'down' && rs[i].fails >= o.confirmFails));
    if (!(timeoutMs > 0)) return live;
    live.catch(() => {});
    const TIMED_OUT = Symbol('timeout');
    let handle;
    const timeout = new Promise((resolve) => { handle = setTimeout(() => resolve(TIMED_OUT), timeoutMs); handle.unref?.(); });
    try {
      const res = await Promise.race([live, timeout]);
      return res === TIMED_OUT ? cachedDownFor(pathText) : res;
    } finally {
      clearTimeout(handle);
    }
  }

  /** 后台一轮：每个范围都重新探一次，清掉已经不存在的范围的记录。 */
  async function tick() {
    if (disposed) return;
    const list = scopeList();
    const ids = new Set(list.map((s) => s.id));
    for (const id of [...recs.keys()]) if (!ids.has(id)) recs.delete(id);
    await Promise.all(list.map((s) => check(s.id, { force: true })));
    evalGroups();
  }

  function snapshot() {
    const list = scopeList();
    const scopes = list.map((s) => ({ id: s.id, kind: s.kind, share: s.share, path: s.path, n: s.n, ...stateOf(s.id) }));
    const down = [];
    for (const s of scopes) {
      if (s.state !== 'down') continue;
      let g = down.find((x) => shareKey(x.share) === shareKey(s.share));
      if (!g) { g = { share: s.share, paths: [], kinds: [], since: s.downSince }; down.push(g); }
      g.paths.push(s.path);
      if (!g.kinds.includes(s.kind)) g.kinds.push(s.kind);
    }
    return { scopes, down };
  }

  function start() {
    if (!o.intervalMs || timer || disposed) return;
    timer = setInterval(() => { tick().catch(() => {}); }, o.intervalMs);
    timer.unref?.();
  }

  function dispose() { disposed = true; if (timer) clearInterval(timer); timer = null; }

  return { check, scopesFor, downFor, cachedDownFor, tick, snapshot, stateOf, start, dispose };
}
