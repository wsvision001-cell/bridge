// 挂载计划器：把「配置 + 账号列表 + 服务端定位结果 + Mac 上报」合成每台设备的挂载清单、成员围栏和成员状态表。
//
// view、中间件、每轮参数回调都不能慢，所以慢活（定位 usersRoot 和各成员目录、查成员的设备）都在 refresh() 里后台做，
// 结果缓存 10 分钟；同步读取接口（fenceFor、memberRulesFor、snapshot）只看缓存。
// 读不到 usersRoot 时一切成员相关的东西都关：围栏全拒绝，成员规则不给，宁可少给，不放过 _system。

import { parsePath, formatPath } from './paths.mjs';
import { parseTemplate, instantiate, memberRules, buildUserAreas, fenceFor, ACCOUNT_ID_RE } from './member-rule.mjs';
import { adminPlan, memberPlan, buildPlan, locKey } from './mount-plan.mjs';
import { buildMemberRows } from './member-status.mjs';
import { isMacDevice } from './devices.mjs';

const TTL_MS = 10 * 60_000;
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
  let timer = null;
  let disposed = false;

  // ── 定位（带缓存和去重）──────────────────────────────────────
  function locateCached(p, force = false) {
    const key = locKey(p);
    const hit = locs.get(key);
    if (hit && !force && now() - hit.at < TTL_MS) return Promise.resolve(hit.res);
    if (inflight.has(key)) return inflight.get(key);
    const pr = Promise.resolve().then(() => deps.locate(p)).catch(() => ({ kind: 'invalid', code: 'open-failed' }))
      .then((res) => { locs.set(key, { at: now(), res }); while (locs.size > 600) locs.delete(locs.keys().next().value); return res; })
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
    if (list) accounts = list;
    return info;
  }

  async function doRefresh({ force = false, devices = true } = {}) {
    await loadCore();
    const c = cfg();
    if (info && (c.enabled || c.members)) {
      rootLoc = await locateCached(info.root, force);
      systemLoc = await locateCached(info.system, force);
      const memberUnc = {};
      const ids = accountList().filter((a) => ACCOUNT_ID_RE.test(a.id));
      for (const a of ids) {
        const l = await locateCached(pathOf(info.root, a.id), force);
        if (l?.unc?.host) memberUnc[a.id] = uncText(l);
      }
      areas = buildUserAreas({ root: info.root, system: info.system, rootUnc: uncText(rootLoc), systemUnc: uncText(systemLoc), memberUnc });
    } else if (info) {
      areas = buildUserAreas({ root: info.root, system: info.system });
    }
    recomputeMembers();
    if (devices && memberOn()) await refreshDevices();
    if (c.automount) {
      const seen = new Set();
      for (const r of deps.getRules() || []) {
        if (r.mount === false || r.member || seen.has(locKey(r.server))) continue;
        seen.add(locKey(r.server));
        await locateCached(formatPath(r.server), force);
      }
    }
    await pushChanged();
  }

  function recomputeMembers() {
    memberPlans.clear();
    const c = cfg();
    const tpl = template();
    if (!info || !c.enabled || !tpl.ok) return;
    const areaUnc = { root: rootLoc?.unc || null, system: systemLoc?.unc || null };
    for (const a of accountList()) {
      if (!ACCOUNT_ID_RE.test(a.id)) continue;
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

  // ── 计划 ──────────────────────────────────────────────────
  function locMap() {
    const m = new Map();
    for (const r of deps.getRules() || []) {
      const l = locSync(formatPath(r.server));
      if (l) m.set(locKey(r.server), l);
    }
    return m;
  }

  async function computePlan(device) {
    const c = cfg();
    if (device.owner === 'admin') {
      if (!c.automount) { adminState.set(device.id, { name: device.name, byRule: {}, skipped: [] }); return buildPlan({ role: 'admin', items: [] }); }
      const report = deps.channel.getReport(device.id)?.report || null;
      const r = adminPlan({ rules: deps.getRules() || [], device: { id: device.id, name: device.name }, report, located: locMap(), server: deps.serverIdentity() });
      adminState.set(device.id, { name: device.name, byRule: r.byRule, skipped: r.skipped });
      if (r.skipped.some((s) => s.code === 'not-located')) schedule();
      return buildPlan({ role: 'admin', items: r.items });
    }
    const id = String(device.owner || '').slice(2);
    const credRev = deps.creds.info().rev || '';
    if (!c.automount || !memberOn() || !ACCOUNT_ID_RE.test(id)) return buildPlan({ role: 'member', items: [], credRev });
    let r = memberPlans.get(id);
    if (!r) {
      // 刚建的账号：缓存里还没有，现算一次
      const tpl = template();
      const l = await locateCached(pathOf(info.root, id));
      r = memberPlan({ id, tpl, wide: c.wide, located: l, areas: { root: rootLoc?.unc || null, system: systemLoc?.unc || null } });
      memberPlans.set(id, r);
    }
    return buildPlan({ role: 'member', items: r.ok ? [r.item] : [], credRev });
  }

  /** 设备取清单时调：算出计划并记下这台设备拿到的修订号（之后变了才知道要推）。 */
  async function planOf(device) {
    await ready;
    const plan = await computePlan(device);
    served.set(device.id, { owner: device.owner, name: device.name, rev: plan.rev, credRev: plan.credential?.rev || '', items: JSON.stringify(plan.items) });
    while (served.size > 1000) served.delete(served.keys().next().value);
    return plan;
  }

  async function pushChanged() {
    const toPush = { 'plan-changed': [], 'credential-changed': [] };
    for (const [deviceId, s] of [...served]) {
      const plan = await computePlan({ id: deviceId, owner: s.owner, name: s.name });
      if (plan.rev === s.rev) continue;
      const itemsKey = JSON.stringify(plan.items);
      const credOnly = (plan.credential?.rev || '') !== s.credRev && itemsKey === s.items;
      served.set(deviceId, { ...s, rev: plan.rev, credRev: plan.credential?.rev || '', items: itemsKey });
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
    if (!memberOn()) return [];
    return memberRules({ tpl: template(), id, spellings: spellingsOf(id) });
  }

  /** 成员提示用的一行：{ server, mac }；成员规则没生效回 null。 */
  function memberLine(id) {
    if (!memberOn()) return null;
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
      if (p?.ok) planRevs.set(a.id, buildPlan({ role: 'member', items: [p.item], credRev }).rev);
      const m = tpl.ok ? instantiate(tpl, a.id) : null;
      if (m) macPaths.set(a.id, formatPath(m));
    }
    return buildMemberRows({
      accounts: accountList(), devices, reports, lastSeen, plans: memberPlans, planRevs, macPaths,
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

  /** 管理员页面「已保存的对照」里每台 Mac 的挂载状态：[{ device, state }]。 */
  function adminTags(n) {
    const out = [];
    for (const [deviceId, st] of adminState) {
      const id = st.byRule?.[n];
      const skipped = st.skipped?.find((s) => s.n === n);
      if (!id && !skipped) continue;
      if (skipped) { out.push({ device: st.name || deviceId, state: skipped.code }); continue; }
      const it = deps.channel.getReport(deviceId)?.report?.automount?.items?.find((x) => x.id === id);
      out.push({ device: st.name || deviceId, state: it ? it.state : 'pending' });
    }
    return out;
  }

  // ── 凭据下发的前置检查（mac-channel 的 credentials.check）──────
  async function credentialCheck(device) {
    const id = String(device.owner || '').slice(2);
    await ready;
    if (!accounts) await loadCore();
    const a = accountList().find((x) => x.id === id);
    if (!a || a.disabled || a.service) return { ok: false, status: 403, code: 'not-member-device', error: '账号不可用' };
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

  const interval = deps.intervalMs === 0 ? null : setInterval(() => { refresh(); }, deps.intervalMs || 5 * 60_000);
  interval?.unref?.();

  return {
    ready, refresh, schedule, planOf, computePlan, credentialCheck, refreshMembers,
    fenceOf, memberRulesOf, memberLine, spellingsOf, macMountedOf, memberOn, snapshot, adminTags,
    usersRoot: () => info, accounts: () => accountList(),
    invalidate: () => { locs.clear(); },
    dispose: () => { disposed = true; clearTimeout(timer); if (interval) clearInterval(interval); },
  };
}
