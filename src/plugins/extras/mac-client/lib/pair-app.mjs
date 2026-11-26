// 「Mac 路径配对」应用（只给服务器主机）：选一个服务端文件夹 → 查出它的网络位置 → 对着 Mac 的上报配出一行 → 两边实测通过才保存。
//
// 声明式应用（ctx.ui.app 的 view + actions）：界面由 bridge 按积木画，不写 web 页面。
// 约束：
//   · view 最多 5 秒，所以 view 只照插件内存里的缓存画，慢活（读目录、定位、等上报、实测）都放在动作里做；
//   · state 由前端保管、不可信，只放「在哪一屏、选了哪个路径」这类显示用的字段；动作里一律重新解析路径、重新查，不信 state；
//   · 每个 view / 动作开头都查一次是不是服务器主机（核心也按 who:'host' 过滤了一道）。
//
// 动作：home / rescan / browse{path} / up / manual{values:{path}} / pick{path} / refresh / setUnc{value} / test{deviceId} / back。

import { parsePath, formatPath, normalizeRules } from './paths.mjs';
import { locate as realLocate, serverIdentity as realIdentity } from './locate.mjs';
import { listDirs as realListDirs, listDrives as realListDrives, candidates as realCandidates, parentOf } from './browse.mjs';
import { ownDevices as realOwnDevices, isMacDevice } from './devices.mjs';
import { pairOne, explain, AUTO_NOTE, isAutoNote } from './pairing.mjs';
import { testPairing as realTestPairing, probeMessage } from './probe.mjs';

export const APP_ID = 'pair';
const SCREENS = ['home', 'browse', 'result'];
const REFRESH_WAIT_MS = 8000;
const CAND_TTL_MS = 120_000;
const VIA_TEXT = { unc: '直接是网络路径', symlink: '经目录符号链接', mapped: '经映射盘符', 'server-share': '服务端本机共享' };

const clip = (v, n) => (typeof v === 'string' ? [...v].slice(0, n).join('') : '');
const keyOf = (p) => { const x = parsePath(p); return x ? formatPath(x).toLowerCase() : String(p || '').toLowerCase(); };

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.round(s / 60) + ' 分钟前';
  if (s < 86400) return Math.round(s / 3600) + ' 小时前';
  return Math.round(s / 86400) + ' 天前';
}

/** state 来自前端，不可信：只收白名单字段、截断长度。 */
export function cleanState(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return { screen: SCREENS.includes(s.screen) ? s.screen : 'home', browse: clip(s.browse, 400), path: clip(s.path, 400), unc: s.unc !== false };
}

/**
 * 把一次配对结果并进对照表：同一服务端路径、同一设备的旧行先去掉（替换），再追加新行；
 * alsoUnc 时 UNC 写法那一行紧跟在原写法后面（Mac→服务端换算时同样长的前缀按表里先后，先选原写法）。
 */
export function mergeRows(existing, { server, mac, device, uncText = '', alsoUnc = false }) {
  const drop = new Set([keyOf(server)]);
  if (alsoUnc && uncText) drop.add(keyOf(uncText));
  const kept = (Array.isArray(existing) ? existing : []).filter((r) => !(String(r?.device || '').trim() === device && drop.has(keyOf(r?.server))));
  const rows = [{ server, mac, device, note: AUTO_NOTE }];
  if (alsoUnc && uncText && keyOf(uncText) !== keyOf(server)) rows.push({ server: uncText, mac, device, note: AUTO_NOTE + '（UNC 写法）' });
  return { rows: [...kept, ...rows], replaced: (Array.isArray(existing) ? existing.length : 0) - kept.length };
}

const forbidden = () => Object.assign(new Error('只有服务器主机能用路径配对'), { status: 403 });

/**
 * deps（单测注入，缺省用真的）：locate、candidates、listDirs、listDrives、ownDevices、testPairing、serverIdentity、now、refresh(who)。
 * 其它：ctx（ui / ops / setConfig / warn）、channel（mac-channel）、getMappings()（当前配置里的 mappings）、isHost(who)。
 */
export function createPairApp({ ctx, channel, getMappings, isHost, deps = {} }) {
  const D = {
    locate: realLocate, candidates: realCandidates, listDirs: realListDirs, listDrives: realListDrives,
    ownDevices: (who) => realOwnDevices(ctx.ops, who), testPairing: realTestPairing, serverIdentity: realIdentity, now: Date.now,
    refresh: (who) => { try { ctx.ui?.refresh?.(APP_ID, who ? { who } : {}); } catch {} },
    ...deps,
  };
  const sessions = new Map();   // who.key → { located, path, listing, stale, refreshedAt }
  let lastWho = null;
  let cand = { at: 0, list: [], pending: false };

  const sessionOf = (who) => {
    const k = String(who?.key || 'host');
    if (!sessions.has(k)) {
      sessions.set(k, { located: null, path: '', listing: null, stale: new Set(), refreshedAt: 0 });
      while (sessions.size > 20) sessions.delete(sessions.keys().next().value);
    }
    return sessions.get(k);
  };

  const needHost = async (who) => { if (!(await isHost(who))) throw forbidden(); lastWho = who; };

  // 候选在后台算，算完让开着的页面重拉；view 只读缓存
  function ensureCandidates(who) {
    if (cand.pending || D.now() - cand.at < CAND_TTL_MS) return;
    cand.pending = true;
    Promise.resolve().then(() => D.candidates({ ops: ctx.ops, who }))
      .then((list) => { cand.list = Array.isArray(list) ? list : []; }, () => {})
      .finally(() => { cand.at = D.now(); cand.pending = false; D.refresh(who); });
  }

  const macs = async (who) => (await D.ownDevices(who)).filter(isMacDevice);

  // 一台 Mac 的配对结论（view 和 test 共用）
  function pairFor(located, device) {
    const entry = channel.getReport(device.id);
    return { entry, result: pairOne({ located, report: entry?.report || null, device, server: D.serverIdentity() }) };
  }

  // 已有的同路径同设备的行（保存会替换，提醒一下）
  function hasConflict(path, deviceId) {
    return (getMappings() || []).some((r) => String(r?.device || '').trim() === deviceId && keyOf(r?.server) === keyOf(path));
  }

  // ── view ──────────────────────────────────────────────────
  async function view(who, { state } = {}) {
    if (!(await isHost(who))) return [];
    lastWho = who;
    const st = cleanState(state);
    if (st.screen === 'browse') return browseView(who, st);
    if (st.screen === 'result') return resultView(who, st);
    return homeView(who, st);
  }

  async function homeView(who, st) {
    ensureCandidates(who);
    const rows = (getMappings() || []).filter((r) => r && typeof r === 'object');
    const reports = channel.listReports();
    const now = D.now();
    return [
      { type: 'text', text: '选一个服务端文件夹，自动查出它在 Mac 上的路径，两边实测读写通过后再存进路径对照表。', tone: 'muted' },
      {
        type: 'section', title: '已保存的对照', desc: rows.length ? `共 ${rows.length} 条；自动配对的行在设置页里也能手改。` : '',
        children: [{
          type: 'list', empty: '还没有对照行',
          items: rows.slice(0, 50).map((r, i) => ({
            id: 'row' + i, title: `${clip(String(r.server || ''), 80)} ↔ ${clip(String(r.mac || ''), 80)}`,
            desc: `${r.device ? '设备 ' + clip(String(r.device), 40) : '所有 Mac'}${r.note ? ' · ' + clip(String(r.note), 60) : ''}`,
            ...(isAutoNote(r.note) ? { badge: '自动配对' } : {}),
          })),
        }],
      },
      {
        type: 'section', title: '选服务端文件夹', desc: '候选是已经通到网络位置的文件夹（项目、盘根下的链接、映射盘、本机共享）。',
        children: [
          cand.pending && !cand.list.length
            ? { type: 'text', text: '正在扫描候选……', tone: 'muted' }
            : {
              type: 'list', empty: '没有找到候选，可以用下面的浏览或直接输入路径',
              items: cand.list.map((c) => ({
                id: c.path, title: c.path, desc: `${c.label}${c.uncText ? ' → ' + c.uncText : ''}`, icon: 'folder',
                action: { name: 'pick', args: { path: c.path } },
              })),
            },
          { type: 'buttons', items: [{ label: '浏览服务端文件夹', action: { name: 'browse', args: { path: '' } }, style: 'secondary' }, { label: '重新扫描', action: 'rescan', style: 'secondary' }] },
          {
            type: 'form', id: 'manual',
            fields: { path: { type: 'string', label: '或者直接输入路径', placeholder: '如 E:\\mac-projects 或 \\\\nas\\share\\proj', required: true } },
            submit: { label: '用这个路径', action: 'manual' },
          },
        ],
      },
      {
        type: 'section', title: 'Mac 上报', desc: '每台 Mac 会定时报告自己挂了哪些共享盘、共享了哪些文件夹。',
        children: [{
          type: 'list', empty: '还没有收到任何 Mac 的上报（Mac 客户端要升级到带路径配对的版本）',
          items: reports.map((e) => ({
            id: e.deviceId, title: e.deviceName || e.deviceId,
            desc: `${ago(now - e.receivedAt)}上报：挂载 ${e.report.mounts.length} 个，共享 ${e.report.shares.length} 个`,
          })),
        }],
      },
    ];
  }

  function browseView(who, st) {
    const s = sessionOf(who);
    const listing = s.listing && keyOf(s.listing.path || '') === keyOf(st.browse) ? s.listing : null;
    const top = [
      { type: 'buttons', items: [
        ...(st.browse ? [{ label: '上一级', action: 'up', style: 'secondary' }] : []),
        ...(st.browse && listing?.ok !== false ? [{ label: '选这个文件夹', action: { name: 'pick', args: { path: st.browse } }, style: 'primary' }] : []),
        { label: '返回', action: 'back', style: 'secondary' },
      ] },
      { type: 'text', text: `当前位置：${st.browse || '（盘符）'}`, tone: 'muted' },
    ];
    if (!listing) return [...top, { type: 'empty', title: '没有读到这个位置', desc: '页面状态过期了，点「返回」重新开始', icon: 'folder' }];
    if (listing.ok === false) return [...top, { type: 'empty', title: '读不了这个位置', desc: listing.message, icon: 'folder' }];
    const items = listing.dirs.map((d) => ({
      id: d.path, title: d.name || d.path, desc: d.link ? '符号链接' : '', icon: 'folder',
      action: { name: 'browse', args: { path: d.path } },
      ...(st.browse ? { trailing: { type: 'button', label: '选这个', action: { name: 'pick', args: { path: d.path } } } } : {}),
    }));
    return [...top, { type: 'list', items, empty: '这里没有子文件夹' }, ...(listing.truncated ? [{ type: 'text', text: '只显示前 300 个，请进到更深一层或直接输入路径。', tone: 'muted' }] : [])];
  }

  async function resultView(who, st) {
    const s = sessionOf(who);
    const located = s.located && keyOf(s.path) === keyOf(st.path) ? s.located : null;
    const head = [{ type: 'buttons', items: [{ label: '刷新 Mac 上报', action: 'refresh', style: 'secondary' }, { label: '返回', action: 'back', style: 'secondary' }] }];
    if (!located) return [...head, { type: 'empty', title: '没有这个路径的查询结果', desc: '页面状态过期了，点「返回」重新选', icon: 'folder' }];
    const out = [...head, { type: 'text', text: `选中：${formatPath(parsePath(st.path) || {}) || st.path}`, size: 'lg' }];
    if (!located.unc) {
      const m = explain(located.code || 'invalid', {});
      return [...out, { type: 'empty', title: m.message, desc: m.hint, icon: 'folder' }];
    }
    const lines = [`网络位置：${located.uncText}（${VIA_TEXT[located.via] || ''}${located.reachable === false ? '，服务端现在连不上' : ''}）`];
    if (located.chain?.length > 2) lines.push('经过：' + located.chain.join(' → '));
    out.push({ type: 'text', text: lines.join('\n'), tone: located.reachable === false ? 'warn' : undefined });
    const throughLink = located.kind === 'unc' && located.via !== 'unc';
    if (throughLink) {
      out.push({ type: 'list', items: [{ id: 'unc', title: '同时保存 UNC 写法', desc: '多存一行：Mac 路径对着网络路径写法；换算时先选你选的这个写法', trailing: { type: 'switch', value: st.unc, action: 'setUnc' } }] });
    }
    const list = await macs(who);
    const now = D.now();
    const items = list.map((d) => {
      const { entry, result } = pairFor(located, d);
      const stale = s.stale.has(d.id);
      const tail = stale && entry ? `（刚点了刷新但没有回应，以上是 ${ago(now - entry.receivedAt)}的上报）` : '';
      const base = { id: d.id, title: d.name || d.id, icon: 'folder' };
      if (!result.ok) return { ...base, desc: `${result.message}。${result.hint}${tail}`, tone: 'warn', badge: '配不上' };
      return {
        ...base, desc: `Mac 上：${result.mac}${tail}`, tone: 'ok', badge: '可配对',
        trailing: {
          type: 'button', label: '实测并保存', style: 'primary',
          action: { name: 'test', args: { deviceId: d.id }, ...(hasConflict(st.path, d.id) ? { confirm: '对照表里已有同一服务端路径、同一设备的行，保存会替换它。继续吗？' } : {}) },
        },
      };
    });
    out.push({ type: 'section', title: 'Mac 设备', children: [{ type: 'list', items, empty: '没有登记过 Mac 设备' }] });
    return out;
  }

  // ── actions ───────────────────────────────────────────────
  const next = (st, over = {}) => ({ ...cleanState(st), ...over });

  async function doPick(who, st, rawPath) {
    const p = parsePath(String(rawPath || ''));
    if (!p || p.kind === 'posix') return { state: next(st), toast: '这不是一个绝对路径（形如 E:\\work 或 \\\\主机\\共享\\目录）' };
    const path = formatPath(p);
    const s = sessionOf(who);
    s.path = path;
    s.located = await D.locate(path);
    s.stale = new Set();
    return { state: next(st, { screen: 'result', path, unc: true }) };
  }

  const actions = {
    async home(who, { state }) { await needHost(who); return { state: next(state, { screen: 'home' }) }; },
    async back(who, { state }) { await needHost(who); return { state: next(state, { screen: 'home' }) }; },

    async rescan(who, { state }) {
      await needHost(who);
      cand = { ...cand, at: 0 };
      ensureCandidates(who);
      return { state: next(state, { screen: 'home' }), toast: '正在重新扫描' };
    },

    async browse(who, { args, state }) {
      await needHost(who);
      const path = clip(typeof args?.path === 'string' ? args.path : '', 400);
      const s = sessionOf(who);
      if (!path) {
        const drives = await D.listDrives({});
        s.listing = { ok: true, path: '', parent: '', dirs: drives.map((d) => ({ name: d.name, path: d.path })), truncated: false };
      } else {
        s.listing = await D.listDirs(path, {});
        if (s.listing.ok === false) s.listing = { ...s.listing, path: formatPath(parsePath(path) || {}) || path };
      }
      return { state: next(state, { screen: 'browse', browse: s.listing.path }) };
    },

    async up(who, { state }) {
      await needHost(who);
      return actions.browse(who, { args: { path: parentOf(cleanState(state).browse) }, state });
    },

    async manual(who, { args, state }) {
      await needHost(who);
      return doPick(who, state, args?.values?.path ?? args?.path);
    },

    async pick(who, { args, state }) {
      await needHost(who);
      return doPick(who, state, args?.path ?? args?.id);
    },

    async setUnc(who, { args, state }) {
      await needHost(who);
      return { state: next(state, { unc: args?.value === true }) };
    },

    // 让在线的 Mac 马上报一次，最多等 8 秒；没回的记下来，界面上提醒
    async refresh(who, { state }) {
      await needHost(who);
      const st = cleanState(state);
      const s = sessionOf(who);
      const list = (await macs(who)).filter((d) => d.online);
      const t0 = D.now();
      channel.requestReport(list.map((d) => d.id));
      const got = await Promise.all(list.map((d) => channel.waitReport(d.id, t0, REFRESH_WAIT_MS)));
      s.refreshedAt = t0;
      s.stale = new Set(list.filter((d, i) => !got[i]).map((d) => d.id));
      const bad = list.filter((d, i) => !got[i]);
      return { state: st, toast: !list.length ? '没有在线的 Mac' : bad.length ? `${bad.length} 台 Mac 没有新的上报：${explain('report-stale').hint}` : `已收到 ${list.length} 台 Mac 的最新上报` };
    },

    // 实测并保存
    async test(who, { args, state }) {
      await needHost(who);
      const st = cleanState(state);
      const p = parsePath(st.path);
      if (!p || p.kind === 'posix') return { state: st, toast: '页面状态过期了，请返回重新选路径' };
      const path = formatPath(p);
      const deviceId = clip(typeof args?.deviceId === 'string' ? args.deviceId : '', 80);
      const device = (await macs(who)).find((d) => d.id === deviceId);
      if (!device) return { state: st, toast: explain('not-host-device').message + '，或者它已经不在你的设备里' };
      const located = await D.locate(path);   // state 不可信，重新查
      const sess = sessionOf(who);
      sess.path = path; sess.located = located;
      const { result } = pairFor(located, device);
      if (!result.ok) return { state: st, toast: `配不上：${result.message}。${result.hint}` };
      const tested = await D.testPairing({ serverDir: path, macDir: result.mac, deviceId: device.id, channel });
      if (!tested.ok) {
        const left = tested.leftovers?.length ? `（共享里留下了 ${tested.leftovers.length} 个 .bridge-probe-* 文件，请手动删掉）` : '';
        return { state: st, toast: `实测没通过：${tested.message || probeMessage(tested.code)}${left}` };
      }
      const throughLink = located.kind === 'unc' && located.via !== 'unc';
      const { rows, replaced } = mergeRows(getMappings(), {
        server: path, mac: result.mac, device: device.id, uncText: located.uncText || '', alsoUnc: throughLink && st.unc,
      });
      const before = normalizeRules(getMappings()).problems.length;
      const after = normalizeRules(rows).problems.length;
      if (after > before) return { state: st, toast: '新的对照行没有通过检查，没有保存' };
      try { await ctx.setConfig({ mappings: rows }); }
      catch (e) { return { state: st, toast: '保存失败：' + clip(String(e?.message || e), 120) }; }
      const left = tested.leftovers?.length ? `；共享里留下了 ${tested.leftovers.length} 个 .bridge-probe-* 文件，请手动删掉` : '';
      return { state: next(st, { screen: 'home' }), toast: `实测通过，已保存：${path} ↔ ${result.mac}${replaced ? '（替换了旧行）' : ''}${left}` };
    },
  };

  return { view, actions, state: { screen: 'home', browse: '', path: '', unc: true }, lastWho: () => lastWho };
}

/** 登记应用。没有声明式应用能力就不登记，插件其余功能照常。→ createPairApp 的结果，或 null。 */
export function registerPairApp(ctx, opts) {
  if (!ctx.has?.('ui.app.view') || typeof ctx.ui?.app !== 'function') return null;
  const app = createPairApp({ ctx, ...opts });
  ctx.ui.app({ id: APP_ID, title: 'Mac 路径配对', titleEn: 'Mac path pairing', icon: 'folder', who: 'host', view: app.view, actions: app.actions, state: app.state });
  opts.channel.onReport(() => { try { ctx.ui.refresh(APP_ID, app.lastWho() ? { who: app.lastWho() } : {}); } catch {} });
  return app;
}
