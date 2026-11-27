// 挂载计划器：把「配置 + 账号列表 + 服务端定位结果 + Mac 上报」合成每台设备的挂载清单、成员围栏和成员状态表。
//
// view、中间件、每轮参数回调都不能慢，所以慢活（定位 usersRoot 和各成员目录、查成员的设备）都在 refresh() 里后台做，
// 结果缓存 10 分钟；同步读取接口（fenceFor、memberRulesFor、snapshot）只看缓存。
// 读不到 usersRoot 时一切成员相关的东西都关：围栏全拒绝，成员规则不给，宁可少给，不放过 _system。

import { parsePath, formatPath, isWithinParsed, ruleFitsDevice } from './paths.mjs';
import { parseTemplate, instantiate, memberRules, buildUserAreas, fenceFor, ACCOUNT_ID_RE } from './member-rule.mjs';
import { adminPlan, memberPlan, buildPlan, locKey, avoidAccountsFromCred } from './mount-plan.mjs';
import { buildMemberRows } from './member-status.mjs';
import { isMacDevice } from './devices.mjs';

const TTL_MS = 10 * 60_000;
const SHORT_TTL_MS = 30_000;
const READY_BUDGET_MS = 8000;
const child = (p, name) => ({ ...p, segs: [...p.segs, name] });
const pathOf = (rootText, name) => { const p = parsePath(rootText); return p ? formatPath(child(p, name)) : ''; };
const uncText = (l) => (l?.unc && l.unc.host ? formatPath({ kind: 'unc', ...l.unc }) : '');

/**
 * deps：
 *   getRules()              → normalizeRules 的规则（管理员的对照表）
 *   getConfig()             → { memberRule: { enabled, mac, wide }, automount, members }
 *   core                    → { usersRootInfo(), listAccounts() }（core-info.mjs）
 *   locate(path)            → locate.mjs 的结果；serverIdentity() → { names, addrs }
 *   ownDevices(who)         → 这个身份自己的设备列表（devices.list）
 *   channel                 → mac-channel（getReport / getMemberReport / listReports / lastSeen / pushMounts）
 *   creds                   → nas-cred 的 store（info()）；deliveries → 下发记录（lastFor）
 * 成员的档位不注入：每次现读 core.listAccounts()（见 standingOf）。只有完全信任档且已确认（非 trustPending）成员的 Mac 才有挂载清单和凭据；
 * 空清单什么时候要求清盘（drain）见 mount-plan.mjs 的 PLAN_REASONS。
 */
export function createPlanner(deps) {
  const now = deps.now || Date.now;
  const warn = deps.warn || (() => {});
  const cfg = () => {
    const c = deps.getConfig() || {};
    const m = c.memberRule && typeof c.memberRule === 'object' ? c.memberRule : {};
    return { enabled: m.enabled === true, mac: String(m.mac || ''), wide: m.wide === true, automount: c.automount !== false, members: c.members === true };
  };
  let info;                       // undefined 还没读；null 读不到；{ root, system }
  let accounts = null;
  const locs = new Map();         // 路径 → { at, res }
  const inflight = new Map();     // 路径 → Promise（同一个路径不并发定位两次）
  const devs = new Map();         // 账号 id → { at, list }
  let areas = null;               // buildUserAreas 的结果
  let rootLoc = null;
  let systemLoc = null;
  const memberPlans = new Map();  // 账号 id → memberPlan 的结果
  const served = new Map();       // 设备 id → { owner, name, rev, credRev }
  const adminState = new Map();   // 设备 id → { byRule, skipped, name }
  let refreshing = null;
  let health = null;              // nas-health（setup 接线后挂上）：只读它的 stateOf
  let tierSig = '';               // 账号档位 / 停用情况的签名，变了就重算
  let timer = null;
  let tierTimer = null;
  let disposed = false;

  // ── 定位（带缓存和去重）──────────────────────────────────────
  function locateCached(p, force = false) {
    const key = locKey(p);
    const hit = locs.get(key);
    const hitFresh = !!hit && now() - hit.at < (hit.ttl || TTL_MS);
    if (hitFresh && !force) return Promise.resolve(hit.res);
    if (inflight.has(key)) return inflight.get(key);
    const pr = Promise.resolve().then(() => deps.locate(p))
      .catch((e) => ({
        kind: 'invalid', code: 'open-failed',
        ...(e?.code === 'EBUSY' ? { busy: true } : {}),
        ...(e?.code === 'ETIMEOUT' ? { timedOut: true } : {}),
      }))
      .then((res) => {
        // 限流器队列满（EBUSY）是一时繁忙：不进缓存；过期旧缓存顺手清掉，force 或 TTL 已过期时不返回旧 hit
        if (res?.busy === true) {
          if (hit && !hitFresh) locs.delete(key);
          return (!force && hitFresh) ? hit.res : res;
        }
        // 限流器超时（ETIMEOUT）用短 TTL，不缓存 10 分钟
        const ttl = res?.timedOut ? SHORT_TTL_MS : TTL_MS;
        locs.set(key, { at: now(), ttl, res });
        while (locs.size > 600) locs.delete(locs.keys().next().value);
        return res;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, pr);
    return pr;
  }
  const locSync = (p) => locs.get(locKey(p))?.res;

  const template = () => parseTemplate(cfg().mac);
  const memberOn = () => !!info && cfg().enabled && template().ok;
  const accountList = () => accounts || [];

  // ── 刷新 ──────────────────────────────────────────────────
  async function loadCore() {
    if (info === undefined || info === null) info = await deps.core.usersRootInfo();
    const list = await deps.core.listAccounts();
    // 临时读成空表时不覆盖已有账号缓存，与 standingOf 同口径
    if (Array.isArray(list) && list.length) accounts = list;
    return info;
  }

  async function doRefresh({ force = false, devices = true } = {}) {
    await loadCore();
    const c = cfg();
    const busyMembers = new Set();
    let anyBusy = false;
    if (info && (c.enabled || c.members)) {
      const rl = await locateCached(info.root, force);
      if (rl?.busy) anyBusy = true;
      if (!rl?.busy || !rootLoc) rootLoc = rl;
      const sl = await locateCached(info.system, force);
      if (sl?.busy) anyBusy = true;
      if (!sl?.busy || !systemLoc) systemLoc = sl;
      const memberUnc = {};
      const ids = accountList().filter((a) => ACCOUNT_ID_RE.test(a.id));
      for (const a of ids) {
        const l = await locateCached(pathOf(info.root, a.id), force);
        if (l?.busy) {
          anyBusy = true;
          busyMembers.add(a.id);
          if (areas?.memberUnc?.[a.id]) memberUnc[a.id] = formatPath(areas.memberUnc[a.id]);
        } else if (l?.unc?.host) {
          memberUnc[a.id] = uncText(l);
        }
      }
      areas = buildUserAreas({ root: info.root, system: info.system, rootUnc: uncText(rootLoc), systemUnc: uncText(systemLoc), memberUnc });
    } else if (info) {
      areas = buildUserAreas({ root: info.root, system: info.system });
      const rl = await locateCached(info.root, force);   // 只为 NAS 连通性：成员目录在不在网络上
      if (rl?.busy) anyBusy = true;
      if (!rl?.busy || !rootLoc) rootLoc = rl;
    }
    recomputeMembers(busyMembers);
    if (devices && memberOn()) await refreshDevices();
    // 规则的网络位置：自动挂载要用，NAS 连通性检查（哪些规则前缀在网络上）也要用
    const seen = new Set();
    for (const r of deps.getRules() || []) {
      if (r.member || seen.has(locKey(r.server))) continue;
      seen.add(locKey(r.server));
      const l = await locateCached(formatPath(r.server), force);
      if (l?.busy) anyBusy = true;
    }
    if (anyBusy) schedule();
    await pushChanged();
  }

  function recomputeMembers(busyMembers = null) {
    const prev = new Map(memberPlans);
    memberPlans.clear();
    const c = cfg();
    const tpl = template();
    if (!info || !c.enabled || !tpl.ok) return;
    const areaUnc = { root: rootLoc?.unc || null, system: systemLoc?.unc || null };
    for (const a of accountList()) {
      if (!ACCOUNT_ID_RE.test(a.id)) continue;
      if (busyMembers?.has(a.id)) {
        // 限流器忙时不让成员计划抖成 not-located：有上一次结果就保持，否则标 pending 等下轮补定位
        memberPlans.set(a.id, prev.get(a.id) || { ok: false, code: 'pending' });
        continue;
      }
      memberPlans.set(a.id, memberPlan({ id: a.id, tpl, wide: c.wide, located: locSync(pathOf(info.root, a.id)), areas: areaUnc }));
    }
  }

  async function refreshDevices() {
    const list = accountList().filter((a) => !a.disabled && !a.service && ACCOUNT_ID_RE.test(a.id));
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const a = list[i++];
        try { devs.set(a.id, { at: now(), list: (await deps.ownDevices({ kind: 'user', user: a.id })).filter(isMacDevice) }); }
        catch { devs.set(a.id, { at: now(), list: [] }); }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  /** 后台刷新；同时只跑一个，跑的时候又来了就记一笔、跑完再来一次。force = 忽略缓存重新定位。 */
  function refresh(opts = {}) {
    if (disposed) return Promise.resolve();
    if (refreshing) { refreshing.again = { ...(refreshing.again || {}), ...opts }; return refreshing.p; }
    const state = { again: null };
    state.p = doRefresh(opts).catch((e) => warn('挂载计划刷新出错：' + String(e?.message || e).slice(0, 120))).finally(() => {
      refreshing = null;
      if (state.again && !disposed) refresh(state.again);
    });
    refreshing = state;
    return state.p;
  }

  /** 防抖：规则、账号、上报一变就调，半秒后合并成一次刷新。 */
  function schedule(opts = {}) {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => { refresh(opts); }, 500);
    timer.unref?.();
  }

  /** 第一次刷新做完（或等到预算用完）才算就绪：围栏要等 usersRoot 和各成员目录的位置。 */
  const firstRefresh = refresh();
  const ready = Promise.race([firstRefresh, new Promise((r) => { const t = setTimeout(r, READY_BUDGET_MS); t.unref?.(); })]);

  // ── 档位 ──────────────────────────────────────────────────
  /**
   * 成员现在的状况，每次现读账号库（core.listAccounts，核心 users.mjs 的热读；不经 ctx.ops.call，见 README）：
   *   'pro' 完全信任（有命令行）、可挂；'user' 普通档；'pending' 完全信任但管理员还没确认（trustPending）；
   *   'disabled' 账号停用；'gone' 账号库里没有这个账号（已删除）；'service' 服务账号；
   *   'unknown' 账号库读不了、读成空表或 id 不合法——不知道就当不确定：不给挂载和凭据，也不叫 Mac 清盘。
   * 空表按读不到算：账号库被临时读成空时，不能让所有成员的 Mac 一起被判「账号已删除」而清盘。
   */
  async function standingOf(id) {
    if (!ACCOUNT_ID_RE.test(id)) return 'unknown';
    let list = null;
    try { list = await deps.core.listAccounts(); } catch {}
    if (!Array.isArray(list) || !list.length) return 'unknown';
    accounts = list;
    const a = list.find((x) => x.id === id);
    if (!a) return 'gone';
    if (a.disabled) return 'disabled';
    if (a.service) return 'service';
    if (a.tier === 'user') return 'user';
    return a.trustPending ? 'pending' : 'pro';
  }

  /** 按缓存的账号表看：这个成员的 Mac 现在会不会挂 NAS（同步读取接口用；账号表没载入 / 账号不在表里一律算不会）。 */
  const mountsFor = (id) => {
    const a = accountList().find((x) => x.id === id);
    return !!a && !a.disabled && !a.service && a.tier !== 'user' && !a.trustPending;
  };

  /** 账号档位 / 停用情况变了吗：变了就重算并把新清单推给已取过清单的设备。→ 变了 true。 */
  async function syncAccounts() {
    let list = null;
    try { list = await deps.core.listAccounts(); } catch {}
    // 账号库临时读成空表按读不到算：既不覆盖已有缓存，也不推空清单
    if (!Array.isArray(list) || !list.length) return false;
    const sig = list.map((a) => `${a.id}:${a.tier}:${a.disabled ? 1 : 0}:${a.service ? 1 : 0}:${a.trustPending ? 1 : 0}`).sort().join(',');
    const first = tierSig === '';
    accounts = list;
    const changed = !first && sig !== tierSig;
    tierSig = sig;
    if (changed) await refresh();
    return changed;
  }

  // ── 计划 ──────────────────────────────────────────────────
  function locMap() {
    const m = new Map();
    for (const r of deps.getRules() || []) {
      const l = locSync(formatPath(r.server));
      if (l) m.set(locKey(r.server), l);
    }
    return m;
  }

  /** 成员的挂载项（memberPlan 的结果）：缓存里有就用；刚建的账号缓存里还没有，现算一次并记下。调用前要 memberOn()。 */
  async function memberPlanFor(id) {
    let r = memberPlans.get(id);
    if (!r || r.code === 'pending') {
      const l = await locateCached(pathOf(info.root, id));
      if (l?.busy) {
        schedule();
        const pending = { ok: false, code: 'pending' };
        if (!r) memberPlans.set(id, pending);
        return r || pending;
      }
      r = memberPlan({ id, tpl: template(), wide: cfg().wide, located: l, areas: { root: rootLoc?.unc || null, system: systemLoc?.unc || null } });
      memberPlans.set(id, r);
    }
    return r;
  }

  async function computePlan(device) {
    const c = cfg();
    if (device.owner === 'admin') {
      const avoidAccounts = avoidAccountsFromCred(deps.creds?.info?.());
      if (!c.automount) { adminState.set(device.id, { name: device.name, byRule: {}, skipped: [] }); return buildPlan({ role: 'admin', items: [], reason: 'disabled', avoidAccounts }); }
      const report = deps.channel.getReport(device.id)?.report || null;
      const r = adminPlan({ rules: deps.getRules() || [], device: { id: device.id, name: device.name }, report, located: locMap(), server: deps.serverIdentity() });
      adminState.set(device.id, { name: device.name, byRule: r.byRule, skipped: r.skipped, items: Object.fromEntries(r.items.map((x) => [x.id, { share: x.share, mountPoint: x.mountPoint }])) });
      if (r.skipped.some((s) => s.code === 'not-located')) schedule();
      return buildPlan({ role: 'admin', items: r.items, avoidAccounts });
    }
    const id = String(device.owner || '').slice(2);
    const credRev = deps.creds.info().rev || '';
    const empty = (extra) => buildPlan({ role: 'member', items: [], credRev, ...extra });
    // 只有完全信任档（且管理员已确认）成员的 Mac 才挂 NAS：每次现查，降档后下一次请求就是空清单。
    // 清盘（drain）只有两种：确认降为普通档、账号停用 / 删除——先看这个，所以自动挂载关着时降档照样清。
    // 别的空清单（开关关、规则关、模板无效、定位失败、账号库读不了、待确认）只是不再挂新盘，已挂着的 Mac 不动。
    const st = await standingOf(id);
    if (st === 'user') return empty({ drain: true, reason: 'tier-not-allowed' });
    if (st === 'disabled' || st === 'gone') return empty({ drain: true, reason: 'account-disabled' });
    if (st === 'pending') return empty({ reason: 'trust-pending' });
    if (st !== 'pro') return empty({ reason: 'unavailable' });
    // 管理员清除统一凭据时用显式字段通知成员 Mac 删钥匙串条目（不推卷），即使自动挂载关着也与「仅关开关」区分开
    const clearCredential = !credRev;
    if (!c.automount || !c.enabled) return empty({ reason: 'disabled', clearCredential });
    if (!memberOn()) return empty({ reason: 'unavailable', clearCredential });
    const r = await memberPlanFor(id);
    return r.ok ? buildPlan({ role: 'member', items: [r.item], credRev, clearCredential }) : empty({ reason: 'unavailable', clearCredential });
  }

  /** 设备取清单时调：算出计划并记下这台设备拿到的修订号（之后变了才知道要推）。 */
  async function planOf(device) {
    await ready;
    const plan = await computePlan(device);
    served.set(device.id, { owner: device.owner, name: device.name, rev: plan.rev, credRev: plan.credential?.rev || '', clearCredential: !!plan.clearCredential, items: JSON.stringify(plan.items) });
    while (served.size > 1000) served.delete(served.keys().next().value);
    return plan;
  }

  async function pushChanged() {
    const toPush = { 'plan-changed': [], 'credential-changed': [] };
    for (const [deviceId, s] of [...served]) {
      const plan = await computePlan({ id: deviceId, owner: s.owner, name: s.name });
      if (plan.rev === s.rev) continue;
      const itemsKey = JSON.stringify(plan.items);
      const credOnly = ((plan.credential?.rev || '') !== s.credRev || !!plan.clearCredential !== !!s.clearCredential) && itemsKey === s.items;
      served.set(deviceId, { ...s, rev: plan.rev, credRev: plan.credential?.rev || '', clearCredential: !!plan.clearCredential, items: itemsKey });
      toPush[credOnly ? 'credential-changed' : 'plan-changed'].push(deviceId);
    }
    for (const [reason, ids] of Object.entries(toPush)) if (ids.length) deps.channel.pushMounts(ids, reason);
  }

  // ── 同步读取（围栏、成员规则）────────────────────────────────
  function fenceOf(id) {
    if (!info || !areas) return fenceFor({ areas: '*', id });
    return fenceFor({ areas, id });
  }

  /** 这个成员自己目录在服务端的各种写法（原写法排第一）。 */
  function spellingsOf(id) {
    if (!info || !ACCOUNT_ID_RE.test(id)) return [];
    const out = [pathOf(info.root, id)];
    const ru = uncText(rootLoc);
    if (ru) out.push(pathOf(ru, id));
    const mu = areas?.memberUnc?.[id];
    if (mu) out.push(formatPath(mu));
    return out.filter(Boolean);
  }

  function memberRulesOf(id) {
    if (!memberOn() || !mountsFor(id)) return [];   // 普通档、待确认、账号表里查不到的：Mac 不挂 NAS，没有 Mac 路径可给
    return memberRules({ tpl: template(), id, spellings: spellingsOf(id) });
  }

  /** 成员提示用的一行：{ server, mac }；成员规则没生效回 null。 */
  function memberLine(id) {
    if (!memberOn() || !mountsFor(id)) return null;
    const mac = instantiate(template(), id);
    const server = spellingsOf(id)[0];
    return mac && server ? { server, mac: formatPath(mac) } : null;
  }

  /** 从他最近一次上报看：true 已挂上 / false 没挂上 / null 没有上报。 */
  function macMountedOf(id) {
    const list = devs.get(id)?.list || [];
    const plan = memberPlans.get(id);
    if (!plan?.ok) return null;
    let any = false;
    for (const d of list) {
      const am = deps.channel.getMemberReport(d.id)?.report?.automount;
      if (!am) continue;
      any = true;
      if (am.items?.some((x) => x.id === plan.item.id && x.state === 'ok')) return true;
    }
    return any ? false : null;
  }

  // ── 状态表 ────────────────────────────────────────────────
  function globalProblem() {
    const c = cfg();
    if (!c.enabled) return { code: 'rule-off' };
    if (!info) return { code: 'users-root-unknown' };
    const t = template();
    if (!t.ok) return { code: 'template-invalid', problem: t.problem };
    return null;
  }

  function rows() {
    const reports = new Map();
    const lastSeen = new Map();
    const devices = new Map();
    const planRevs = new Map();
    const macPaths = new Map();
    const credRev = deps.creds.info().rev || '';
    const tpl = template();
    for (const a of accountList()) {
      const list = devs.get(a.id)?.list || [];
      devices.set(a.id, list);
      for (const d of list) {
        const rep = deps.channel.getMemberReport(d.id);
        if (rep) reports.set(d.id, rep);
        const ls = deps.channel.lastSeen(d.id);
        if (ls) lastSeen.set(d.id, ls);
      }
      const p = memberPlans.get(a.id);
      if (p?.ok) planRevs.set(a.id, buildPlan({ role: 'member', items: [p.item], credRev, clearCredential: !credRev }).rev);
      const m = tpl.ok ? instantiate(tpl, a.id) : null;
      if (m) macPaths.set(a.id, formatPath(m));
    }
    return buildMemberRows({
      accounts: accountList(), devices, reports, lastSeen, plans: memberPlans, planRevs, macPaths, nasDown: memberNasDown,
      global: globalProblem(), credSet: !!deps.creds.info().set, deliveries: deps.deliveries, now: now(),
    });
  }

  /** 给页面和状态块的整份数据。 */
  function snapshot() {
    const c = cfg();
    const t = template();
    const list = rows();
    return {
      enabled: c.enabled, template: c.mac, templateProblem: t.ok ? '' : t.problem, wide: c.wide,
      coreOk: !!info, usersRoot: info?.root || '', usersRootNetwork: rootLoc ? (rootLoc.unc ? uncText(rootLoc) : '') : '',
      networkProblem: rootLoc && !rootLoc.unc ? rootLoc.code || 'not-network' : '',
      rows: list,
      counts: { ok: list.filter((r) => r.level === 'ok' || r.level === 'warn').length, bad: list.filter((r) => r.level === 'bad').length, total: list.length },
      exposed: list.filter((r) => r.bridgeDirVisible && r.tier === 'user').length,
    };
  }

  /** 管理员页面「已保存的对照」里每台 Mac 的挂载状态：[{ device, state, blockedUntil?, retryAfter? }]。 */
  function adminTags(n) {
    const out = [];
    const rule = (deps.getRules() || []).find((x) => x.n === n);
    if (rule && health?.stateOf(ruleScopeId(rule))?.state === 'down') out.push({ device: '服务端', state: 'nas-down' });
    for (const [deviceId, st] of adminState) {
      const id = st.byRule?.[n];
      const skipped = st.skipped?.find((s) => s.n === n);
      if (!id && !skipped) continue;
      if (skipped) { out.push({ device: st.name || deviceId, state: skipped.code }); continue; }
      const it = deps.channel.getReport(deviceId)?.report?.automount?.items?.find((x) => x.id === id);
      out.push({
        device: st.name || deviceId,
        state: it ? it.state : 'pending',
        ...(it?.blockedUntil ? { blockedUntil: it.blockedUntil } : {}),
        ...(it?.retryAfter ? { retryAfter: it.retryAfter } : {}),
        ...(it?.account === 'member-credential' ? { account: 'member-credential' } : {}),
      });
    }
    return out;
  }

  /** 第 n 条管理员对照行中当前处于 auth 封锁的管理员 Mac 列表，供配对页渲染「重试挂载」按钮与桶满提示。 */
  function adminAuthTargets(n) {
    const out = [];
    for (const [deviceId, st] of adminState) {
      const id = st.byRule?.[n];
      if (!id) continue;
      const it = deps.channel.getReport(deviceId)?.report?.automount?.items?.find((x) => x.id === id);
      if (!it || (it.state !== 'auth-needed' && it.state !== 'auth-failed')) continue;
      out.push({
        deviceId,
        device: st.name || deviceId,
        state: it.state,
        ...(it.blockedUntil ? { blockedUntil: it.blockedUntil } : {}),
        ...(it.retryAfter ? { retryAfter: it.retryAfter } : {}),
        ...(it.account === 'member-credential' ? { account: 'member-credential' } : {}),
      });
    }
    return out;
  }

  /** 管理员手动点「重试挂载」：向指定 Mac 推送 mounts 任务（带 retryAuth:true，客户端仍受 5 分钟令牌桶约束）。 */
  function retryMount(deviceIds) {
    const ids = [...new Set((Array.isArray(deviceIds) ? deviceIds : [deviceIds]).filter((x) => typeof x === 'string' && x))];
    if (!ids.length) return 0;
    return deps.channel.pushMounts(ids, 'admin', { retryAuth: true });
  }

  // ── NAS 连通性：哪些位置要看 ───────────────────────────────
  const ruleScopeId = (r) => 'rule:' + locKey(r.server);
  const asNet = (l) => (l && l.kind === 'unc' && l.unc && l.unc.host ? l : null);   // 服务端自己的共享、本机盘都不算「NAS」

  /**
   * 要看连通性的范围（nas-health 的 scopes）：成员目录所在的网络位置（usersRoot 在网络上就是一个 'members'；
   * 否则只有各自链到网络上的成员目录，一人一个 'member:<id>'），以及有网络位置的规则前缀 'rule:<键>'。
   * 只看缓存的定位结果，不做任何网络访问。
   */
  function healthScopes() {
    const out = [];
    const ids = new Set();
    const add = (id, kind, path, l, extra = {}) => {
      if (ids.has(id)) return;
      ids.add(id);
      const own = parsePath(path);
      const alt = uncText(l);
      const altP = alt ? parsePath(alt) : null;
      const alts = altP && own && formatPath(altP).toLowerCase() !== formatPath(own).toLowerCase() ? [alt] : [];
      out.push({ id, kind, path, alts, share: formatPath({ kind: 'unc', host: l.unc.host, share: l.unc.share, segs: [] }), host: l.unc.host, addrs: l.hostAddrs || [], ...extra });
    };
    if (info) {
      const rl = asNet(rootLoc);
      if (rl) add('members', 'members', info.root, rl);
      else {
        for (const a of accountList()) {
          if (a.disabled || a.service || !ACCOUNT_ID_RE.test(a.id)) continue;
          const p = pathOf(info.root, a.id);
          const l = asNet(locSync(p));
          if (l) add('member:' + a.id, 'members', p, l);
        }
      }
    }
    for (const r of deps.getRules() || []) {
      if (r.member) continue;
      const p = formatPath(r.server);
      const l = asNet(locSync(p));
      if (l) add(ruleScopeId(r), 'rule', p, l, { n: r.n });
    }
    return out;
  }

  const memberNasDown = (id) => !!health && (health.stateOf('members')?.state === 'down' || health.stateOf('member:' + id)?.state === 'down');

  // ── Mac 上该挂的盘有没有挂上（只看 Mac 自己的上报；没证据一律回 null）────────
  const reportItem = (deviceId, role, itemId) => {
    const e = role === 'admin' ? deps.channel.getReport(deviceId) : deps.channel.getMemberReport(deviceId);
    return e?.report?.automount?.items?.find((x) => x.id === itemId) || null;
  };
  const itemVerdict = (it, meta) => (!it ? null : it.state === 'ok' ? { missing: false } : { missing: true, state: it.state, share: meta?.share || '', mountPoint: meta?.mountPoint || '' });

  async function adminItemFor(device, rule) {
    if (!adminState.has(device.id)) await computePlan({ id: device.id, owner: 'admin', name: device.name });
    const st = adminState.get(device.id);
    const id = st?.byRule?.[rule.n];
    return id ? { id, ...(st.items?.[id] || {}) } : null;
  }

  /**
   * 这个服务端工作目录（cwd，parsePath 的结果）在这台 Mac（device：{ id, name }）上该挂的盘有没有挂上。
   * accountId 给了就是成员的 Mac（他自己的目录那一项；普通档、读不到档位的不算），不给就是管理员的 Mac（按对照表里包含 cwd 的最长那一条规则）。
   * → { missing: true, state, share, mountPoint } | { missing: false } | null（该设备没有要挂的盘，或还没有上报 / 上报里没有这一项：没证据，不下结论）
   */
  async function mountIssue({ device, accountId = null, cwd }) {
    if (!cfg().automount || !device || !cwd) return null;
    if (!accountId) {
      let best = null;
      for (const r of deps.getRules() || []) {
        if (r.member || r.mount === false || !ruleFitsDevice(r, device, { byName: true }) || !isWithinParsed(r.server, cwd)) continue;
        if (!best || r.server.segs.length > best.server.segs.length) best = r;
      }
      if (!best) return null;
      const it = await adminItemFor(device, best);
      return it ? itemVerdict(reportItem(device.id, 'admin', it.id), it) : null;
    }
    if (!memberOn() || (await standingOf(accountId)) !== 'pro') return null;
    // 不在他自己的目录里的路径不用算（也就不为它现查网络位置）；缓存里没有他的计划（刚建的账号）就现算，不漏过检查
    if (!spellingsOf(accountId).some((sp) => isWithinParsed(parsePath(sp), cwd))) return null;
    const plan = await memberPlanFor(accountId);
    if (!plan?.ok) return null;
    return itemVerdict(reportItem(device.id, 'member', plan.item.id), plan.item);
  }

  /**
   * 换算工具：这条规则要的盘在这些 Mac 上挂着没有。有一台挂着就是 { mounted: true }；有证据、而且全都没挂上才是 { mounted: false, share, … }；
   * 都没证据 { mounted: null }。规则是成员总规则里的（rule.member）时 accountId 是他的账号 id。
   */
  async function mountGate({ rule, devices, accountId = null }) {
    const evidence = [];
    for (const d of devices || []) {
      let v = null;
      try {
        if (rule.member) {
          const plan = memberPlans.get(accountId);
          v = plan?.ok ? itemVerdict(reportItem(d.id, 'member', plan.item.id), plan.item) : null;
        } else {
          const it = await adminItemFor(d, rule);
          v = it ? itemVerdict(reportItem(d.id, 'admin', it.id), it) : null;
        }
      } catch { v = null; }
      if (v) evidence.push(v);
    }
    if (!evidence.length) return { mounted: null };
    if (evidence.some((e) => !e.missing)) return { mounted: true };
    return { mounted: false, share: evidence[0].share, mountPoint: evidence[0].mountPoint, state: evidence[0].state };
  }

  // ── 凭据下发的前置检查（mac-channel 的 credentials.check）──────
  async function credentialCheck(device) {
    const id = String(device.owner || '').slice(2);
    await ready;
    const st = await standingOf(id);
    if (st === 'user') return { ok: false, status: 403, code: 'tier-not-allowed', error: '普通档成员由 bridge 沙箱隔离，Mac 不挂 NAS，也不下发凭据' };
    // 待确认的遗留完全信任账号按普通档处理：管理员确认保留之前不下发凭据
    if (st === 'pending') return { ok: false, status: 403, code: 'tier-not-allowed', error: '完全信任待管理员确认，确认之前 Mac 不挂 NAS，也不下发凭据' };
    if (st !== 'pro') return { ok: false, status: 403, code: 'not-member-device', error: '账号不可用' };
    let mine = [];
    try { mine = await deps.ownDevices({ kind: 'user', user: id }); } catch { mine = []; }
    const d = mine.find((x) => x.id === device.id);
    if (!d || !d.online || !isMacDevice(d)) return { ok: false, status: 403, code: 'not-mac-device', error: '设备不在线或不是 Mac' };
    const plan = await computePlan(device);
    if (!plan.items.some((x) => x.auth === 'bridge')) return { ok: false, status: 409, code: 'not-needed', error: '这台设备现在用不上凭据' };
    const ci = deps.creds.info();
    if (!ci.set) return { ok: false, status: 404, code: 'no-credential', error: '管理员还没有设置凭据' };
    return { ok: true, accountId: id, rev: ci.rev };
  }

  /** 管理员点「刷新」：让成员在线的 Mac 马上做一轮并上报，最多等 waitMs，然后重新定位、重算。 */
  async function refreshMembers({ waitMs = 8000 } = {}) {
    await refresh({ force: true });
    const online = [];
    for (const [id, e] of devs) for (const d of e.list) if (d.online && d.tier !== 'off') online.push({ id: d.id, acc: id });
    const t0 = now();
    deps.channel.pushMounts(online.map((x) => x.id), 'admin');
    const got = await Promise.all(online.map((x) => deps.channel.waitReport(x.id, t0, waitMs)));
    return { asked: online.length, answered: got.filter(Boolean).length };
  }

  tierTimer = deps.intervalMs === 0 ? null : setInterval(() => { syncAccounts().catch(() => {}); }, deps.tierIntervalMs || 60_000);
  tierTimer?.unref?.();
  const interval = deps.intervalMs === 0 ? null : setInterval(() => { refresh(); }, deps.intervalMs || 5 * 60_000);
  interval?.unref?.();

  return {
    ready, refresh, schedule, planOf, computePlan, credentialCheck, refreshMembers,
    fenceOf, memberRulesOf, memberLine, spellingsOf, macMountedOf, memberOn, snapshot, adminTags, adminAuthTargets, retryMount,
    syncAccounts, healthScopes, mountIssue, mountGate, attachHealth: (h) => { health = h; },
    usersRoot: () => info, accounts: () => accountList(),
    invalidate: () => { locs.clear(); },
    dispose: () => { disposed = true; clearTimeout(timer); if (interval) clearInterval(interval); if (tierTimer) clearInterval(tierTimer); },
  };
}
