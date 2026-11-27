// 「Mac 路径配对」应用（只给服务器主机）：选一个服务端文件夹 → 查出它的网络位置 → 对着 Mac 的上报配出一行 → 两边实测通过才保存。
//
// 声明式应用（ctx.ui.app 的 view + actions）：界面由 bridge 按积木画，不写 web 页面。
// 约束：
//   · view 最多 5 秒，所以 view 只照插件内存里的缓存画，慢活（读目录、定位、等上报、实测）都放在动作里做；
//   · state 由前端保管、不可信，只放「在哪一屏、选了哪个路径」这类显示用的字段；动作里一律重新解析路径、重新查，不信 state；
//   · 每个 view / 动作开头都查一次是不是服务器主机（核心也按 who:'host' 过滤了一道）。
//
// 顶层两个标签页：「管理员工作空间」（前一轮的选文件夹 → 自动配对 → 两边实测）和「成员工作空间」（成员总规则、NAS 统一凭据、成员状态表）。
//
// 动作：home / rescan / browse{path} / up / manual{values:{path}} / pick{path} / refresh / setUnc{value} / test{deviceId} / back，
// 以及 tab{tab} / saveMemberRule{values:{mac}} / setMemberEnabled{value} / setWide{value} / setCred{values} / clearCred / refreshMembers。
// 凭据：密码只经 setCred 的表单参数进来、直接交给加密存储；不进 state、不进 toast、不进错误文字（运行时会把错误文字写进日志）。

import { parsePath, formatPath, normalizeRules } from './paths.mjs';
import { locate as realLocate, serverIdentity as realIdentity } from './locate.mjs';
import { listDirs as realListDirs, listDrives as realListDrives, candidates as realCandidates, networkLocations as realNetworkLocations, parentOf } from './browse.mjs';
import { runNetUse as realNetUse } from './win-net.mjs';
import { ownDevices as realOwnDevices, isMacDevice } from './devices.mjs';
import { pairOne, explain, AUTO_NOTE, isAutoNote } from './pairing.mjs';
import { testPairing as realTestPairing, probeMessage } from './probe.mjs';
import { parseTemplate } from './member-rule.mjs';
import { MEMBER_MESSAGES } from './member-status.mjs';

export const APP_ID = 'pair';
const SCREENS = ['home', 'browse', 'result'];
export const RISK_LINES = Object.freeze([
  '普通档成员由 bridge 沙箱隔离：他们的 Mac 不挂 NAS，也不下发凭据，状态表里显示「普通档：不需要挂载」。只有完全信任档成员的 Mac 才会自动挂载、拿到统一凭据。',
  '完全信任档成员的命令行与服务进程在同一个系统账户下运行，本来就能读到服务端上的一切；在 NAS 上给统一账号限权对他们没有隔离意义，所以不需要为此限权（可选：仍可在 NAS 上对它拒绝 _system 与 .bridge，多一层保险）。',
  '建议为统一账号在 NAS 上单独建一个普通账号（只开 SMB 服务），不要用 NAS 管理员账号。服务端自己访问 NAS 请用另一个账号（服务端进程登录 NAS 用的那个），不要共用这个统一账号。',
  '凭据经局域网 HTTP 下发给成员的 Mac：已做一次性密钥加密，防得住旁路抓包，防不住能篡改流量的中间人。录入密码时最好在服务端本机上操作。',
  '要撤销某人的访问：先在 NAS 上改密码，再回到这里更新。',
]);
const WIDE_CONFIRM = '成员的 Mac 会挂上整个共享（范围比他自己的目录大，可能包含 _system 和别人的目录）。继续吗？';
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
  return {
    screen: SCREENS.includes(s.screen) ? s.screen : 'home', browse: clip(s.browse, 400), path: clip(s.path, 400), unc: s.unc !== false,
    ...(s.tab === 'members' ? { tab: 'members' } : {}),   // 缺省是管理员页，不写进 state
  };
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
export function createPairApp({ ctx, channel, getMappings, isHost, members = null, health = null, deps = {} }) {
  const D = {
    locate: realLocate, candidates: realCandidates, listDirs: realListDirs, listDrives: realListDrives,
    networkLocations: realNetworkLocations, netUse: realNetUse,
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

  // 服务端连不上 NAS：两个页面顶上都标红。不会自动改对照表或换路径，只提示管理员处理
  function nasBanner() {
    let down = [];
    try { down = health?.snapshot?.().down || []; } catch { down = []; }
    if (!down.length) return [];
    const shares = down.map((g) => clip(String(g.share), 120)).join('、');
    return [{ type: 'text', tone: 'error', text: `NAS 连不上：${shares}。服务端访问不了它，依赖它的会话发消息会被拦下。请检查 NAS 或网络；不会自动改对照表或换路径，恢复后自动放行。` }];
  }

  // ── view ──────────────────────────────────────────────────
  async function view(who, { state } = {}) {
    if (!(await isHost(who))) return [];
    lastWho = who;
    const st = cleanState(state);
    if (st.tab === 'members') return membersView(who, st);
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
      tabsBlock(st),
      ...nasBanner(),
      { type: 'text', text: '选一个服务端文件夹，自动查出它在 Mac 上的路径，两边实测读写通过后再存进路径对照表。', tone: 'muted' },
      {
        type: 'section', title: '已保存的对照', desc: rows.length ? `共 ${rows.length} 条；自动配对的行在设置页里也能手改。` : '',
        children: [{
          type: 'list', empty: '还没有对照行',
          items: rows.slice(0, 50).map((r, i) => {
            const n = i + 1;
            const authTargets = authTargetsFor(n);
            const bucketWait = bucketWaitOf(authTargets, now);
            const waitNote = bucketWait ? ` · 为避免 NAS 封锁，${fmtTimeLabel(bucketWait, now)} 后才能再试` : '';
            const ids = authTargets.map((t) => t.deviceId).filter(Boolean);
            const memberWarn = hasMemberCredMounted(n);
            return {
              id: 'row' + i, title: `${clip(String(r.server || ''), 80)} ↔ ${clip(String(r.mac || ''), 80)}`,
              desc: `${r.device ? '设备 ' + clip(String(r.device), 40) : '所有 Mac'}${r.note ? ' · ' + clip(String(r.note), 60) : ''}${mountTags(n, now)}${waitNote}`,
              ...(isAutoNote(r.note) ? { badge: '自动配对' } : {}),
              ...(memberWarn ? { tone: 'warn' } : {}),
              ...(authTargets.length ? {
                trailing: {
                  type: 'button', label: '重试挂载', style: 'secondary',
                  action: { name: 'retryMount', args: { row: n, ...(ids.length === 1 ? { deviceId: ids[0] } : {}) } },
                },
              } : {}),
            };
          }),
        }],
      },
      {
        type: 'section', title: '选服务端文件夹', desc: '候选是已经通到网络位置的文件夹（项目、盘根下的链接、映射盘、本机共享）。',
        children: [
          cand.pending && !cand.list.length
            ? { type: 'text', text: '正在扫描候选……', tone: 'muted' }
            : {
              type: 'list', empty: '没有找到候选，可以用下面的浏览或直接输入路径',
              items: cand.list.map((c) => {
                const suffix = c.missing ? ' · 目标文件夹不存在' : c.denied ? ' · 服务端没有权限读取' : c.unknown ? ' · 暂时没查到' : '';
                return {
                  id: c.path, title: c.path,
                  desc: `${c.label}${c.uncText ? ' → ' + c.uncText : ''}${suffix}`,
                  icon: 'folder',
                  ...(c.missing ? { tone: 'warn', badge: '不存在' } : c.denied ? { tone: 'warn', badge: '无权限' } : {}),
                  action: { name: 'pick', args: { path: c.path } },
                };
              }),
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

  // ── 标签页与挂载状态小标签 ────────────────────────────────
  const tabsBlock = (st) => ({
    type: 'tabs', value: st.tab === 'members' ? 'members' : 'admin', action: 'tab',
    items: [{ id: 'admin', label: '管理员工作空间' }, { id: 'members', label: '成员工作空间' }],
  });

  function fmtTimeLabel(ms, nowMs = D.now()) {
    const d = new Date(ms);
    const n = new Date(nowMs);
    const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const dayD = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dayN = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
    const diff = Math.round((dayD - dayN) / 86_400_000);
    if (diff === 0) return hhmm;
    if (diff === 1) return `明天 ${hhmm}`;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
  }

  function authTargetsFor(n) {
    try {
      if (typeof members?.planner?.adminAuthTargets === 'function') return members.planner.adminAuthTargets(n) || [];
      const tags = members?.planner?.adminTags?.(n) || [];
      return tags.filter((t) => t.state === 'auth-needed' || t.state === 'auth-failed');
    } catch { return []; }
  }

  function bucketWaitOf(targets, nowMs) {
    let latest = 0;
    for (const t of targets || []) {
      const ra = t.retryAfter ? Date.parse(t.retryAfter) : NaN;
      if (!Number.isNaN(ra) && ra > nowMs) { latest = Math.max(latest, ra); continue; }
      const bu = t.blockedUntil ? Date.parse(t.blockedUntil) : NaN;
      if (!Number.isNaN(bu) && bu > nowMs && bu - nowMs <= 6 * 60_000) latest = Math.max(latest, bu);
    }
    return latest;
  }

  function hasMemberCredMounted(n) {
    try {
      const tags = members?.planner?.adminTags?.(n) || [];
      return tags.some((t) => t.state === 'ok' && t.account === 'member-credential');
    } catch { return false; }
  }

  // 已保存的行在每台管理员 Mac 上的自动挂载情况：「 · 自动挂载：MacBook 已挂上」
  function mountTags(n, nowMs = D.now()) {
    let tags = [];
    try { tags = members?.planner?.adminTags?.(n) || []; } catch { tags = []; }
    if (!tags.length) return '';
    const fmtPause = (iso) => {
      const ms = Date.parse(iso);
      if (Number.isNaN(ms)) return '';
      return `（暂停到 ${fmtTimeLabel(ms, nowMs)}）`;
    };
    const text = (t) => {
      const base = t.state === 'ok'
        ? (t.account === 'member-credential' ? '已挂上（当前用的是成员统一账号）' : '已挂上')
        : t.state === 'own-share'
          ? '不用挂（Mac 自己的共享）'
          : t.state === 'nas-down'
            ? 'NAS 连不上'
            : (t.state === 'auth-needed' && t.account === 'member-credential')
              ? '当前用的是成员统一账号'
              : (MEMBER_MESSAGES[t.state]?.({}).message || t.state).split('（')[0];
      return base + (t.blockedUntil && (t.state === 'auth-needed' || t.state === 'auth-failed') ? fmtPause(t.blockedUntil) : '');
    };
    return ' · 自动挂载：' + tags.slice(0, 4).map((t) => `${clip(String(t.device), 20)} ${clip(text(t), 40)}`).join('；');
  }

  // ── 成员工作空间 ──────────────────────────────────────────
  function membersView(who, st) {
    const out = [tabsBlock(st), ...nasBanner()];
    if (!members) return [...out, { type: 'empty', title: '成员工作空间在这台 bridge 上不可用', desc: '插件没有拿到成员工作空间的后端', icon: 'folder' }];
    const snap = members.planner.snapshot();
    const rule = members.getRule();
    const cred = members.creds.info();
    out.push({ type: 'section', title: '启用前请先读', children: [{ type: 'text', tone: 'warn', text: RISK_LINES.map((x) => '· ' + x).join('\n') }] });
    const netText = snap.usersRootNetwork ? snap.usersRootNetwork : snap.networkProblem ? explain(snap.networkProblem, {}).message : '正在查询';
    out.push({
      type: 'section', title: '总规则', desc: '服务端一侧固定是成员目录（usersRoot\\<账号 id>），不用填；这里只写 Mac 上的路径模板，必须含 {账号}。',
      children: [
        { type: 'list', items: [
          { id: 'enabled', title: '启用成员工作空间', desc: '启用后成员的 Mac 开机自动挂上他自己的文件夹，成员会话里的路径换算也只认他自己的目录', trailing: { type: 'switch', value: rule.enabled === true, action: 'setMemberEnabled' } },
          {
            id: 'wide', title: '允许成员的 Mac 挂上整个共享', desc: '模板不是以 {账号} 结尾（或一人一个共享以外的写法）时才需要；打开后成员的 Mac 挂的范围会比他自己的目录大',
            trailing: { type: 'switch', value: rule.wide === true, action: rule.wide === true ? 'setWide' : { name: 'setWide', confirm: WIDE_CONFIRM } },
          },
        ] },
        {
          type: 'form', id: 'memberRule', value: { mac: clip(String(rule.mac || ''), 400) },
          fields: { mac: { type: 'string', label: 'Mac 上的路径模板', placeholder: '/Volumes/{账号}', desc: '如 /Volumes/{账号} 或 /Volumes/<共享名>/bridge-users/{账号}', required: true } },
          submit: { label: '保存模板', action: 'saveMemberRule' },
        },
        { type: 'text', tone: 'muted', text: `服务端一侧：${snap.usersRoot || '（读不到）'}（自动读取，不能改）；网络位置：${netText}` },
        ...(snap.templateProblem && rule.mac ? [{ type: 'text', tone: 'warn', text: '模板不合法：' + snap.templateProblem }] : []),
        ...(rule.wide === true ? [{ type: 'text', tone: 'error', text: '「允许挂上整个共享」开着：成员的 Mac 会挂到比他自己的目录更大的范围，可能包含 _system 和别人的目录。' }] : []),
        ...(!snap.coreOk ? [{ type: 'text', tone: 'error', text: MEMBER_MESSAGES['users-root-unknown']({}).message + '：' + MEMBER_MESSAGES['users-root-unknown']({}).hint }] : []),
      ],
    });
    const credLine = !cred.available ? '这台 bridge 不支持加密保存凭据，没法设置（不会明文保存）'
      : cred.set ? `已设置：用户名 ${clip(String(cred.user), 64)}${cred.domain ? '，域 ' + clip(String(cred.domain), 64) : ''}，更新于 ${ago(D.now() - cred.updatedAt)}，已下发到 ${members.deliveredDevices()} 台 Mac`
        : '还没有设置';
    out.push({
      type: 'section', title: 'NAS 统一凭据', desc: '成员登录 NAS 用的统一账号。服务端加密保存，不回显；下发给已登记、属于本人账号的在线 Mac，由客户端存入登录钥匙串。',
      children: [
        { type: 'text', text: credLine, tone: cred.set ? 'ok' : 'muted' },
        {
          type: 'form', id: 'cred',
          fields: {
            user: { type: 'string', label: '用户名', required: true },
            password: { type: 'string', label: '密码', widget: 'password', required: true },
            domain: { type: 'string', label: '域（可选）', placeholder: 'WORKGROUP' },
          },
          submit: { label: cred.set ? '更新凭据' : '保存凭据', action: 'setCred' },
        },
        ...(cred.set ? [{ type: 'button', label: '清除凭据', style: 'danger', action: { name: 'clearCred', confirm: '清除后成员的 Mac 不能再取凭据，已挂着的卷不受影响。继续吗？' } }] : []),
        { type: 'text', tone: 'muted', text: '凭据经局域网 HTTP 下发（已加密，防不住能改流量的中间人）；成员下发过一次就当他已经知道，真正撤销只能在 NAS 上改密码。' },
      ],
    });
    out.push({
      type: 'section', title: '成员状态', desc: snap.rows.length ? `共 ${snap.counts.total} 位：${snap.counts.ok} 位已挂上，${snap.counts.bad} 位没挂上` : '',
      children: [
        { type: 'buttons', items: [{ label: '刷新', action: 'refreshMembers', style: 'secondary' }] },
        {
          type: 'table', empty: '还没有成员，或读不到账号列表',
          columns: [
            { key: 'member', label: '成员' }, { key: 'tier', label: '档位' }, { key: 'mac', label: 'Mac' }, { key: 'online', label: '在线' },
            { key: 'path', label: 'Mac 上的路径' }, { key: 'status', label: '状态' }, { key: 'reason', label: '原因与处理' }, { key: 'cred', label: '凭据' },
          ],
          rows: snap.rows.slice(0, 200).map((r) => ({
            id: r.id, member: `${r.name}（${r.id}）`, tier: r.tierText, mac: r.device, online: r.device ? (r.online ? '在线' : '离线') : '',
            path: r.macPath, status: r.status, reason: r.message + (r.hint ? '。' + r.hint : ''), cred: r.credText,
          })),
        },
      ],
    });
    out.push({
      type: 'section', title: '迁移成员目录',
      children: [{ type: 'list', items: [{ id: 'migrate', title: '迁移成员目录到…', desc: '把 usersRoot 搬到 NAS 上（后续提供）', badge: '以后', tone: 'muted' }] }],
    });
    return out;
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
      { type: 'text', text: `当前位置：${st.browse || '（盘符与网络位置）'}`, tone: 'muted' },
    ];
    if (!listing) return [...top, { type: 'empty', title: '没有读到这个位置', desc: '页面状态过期了，点「返回」重新开始', icon: 'folder' }];
    if (listing.ok === false) return [...top, { type: 'empty', title: '读不了这个位置', desc: listing.message, icon: 'folder' }];
    if (!st.browse) {
      const driveItems = listing.dirs.map((d) => ({
        id: d.path, title: d.name || d.path, desc: '', icon: 'folder',
        action: { name: 'browse', args: { path: d.path } },
      }));
      const netItems = (listing.network || []).map((n) => ({
        id: n.path, title: n.name || n.path, desc: n.desc || '', icon: 'folder',
        action: { name: 'browse', args: { path: n.path } },
        trailing: { type: 'button', label: '选这个', action: { name: 'pick', args: { path: n.path } } },
      }));
      return [
        ...top,
        { type: 'section', title: '本机盘符', children: [{ type: 'list', items: driveItems, empty: '没有可用的盘符' }] },
        {
          type: 'section', title: '网络位置', desc: '来自映射盘、已保存对照、Mac 上报和候选；连不上的点进去再提示。',
          children: [{ type: 'list', items: netItems, empty: '还没有发现网络位置，可返回直接输入 \\\\主机\\共享 路径' }],
        },
      ];
    }
    const items = listing.dirs.map((d) => ({
      id: d.path, title: d.name || d.path, desc: d.link ? '符号链接' : '', icon: 'folder',
      action: { name: 'browse', args: { path: d.path } },
      trailing: { type: 'button', label: '选这个', action: { name: 'pick', args: { path: d.path } } },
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
    const problemText = located.reachable === false
      ? (located.code === 'target-missing'
        ? '，NAS 能连上，但没有这个文件夹（可能被改名或删了）'
        : located.code === 'target-denied'
          ? '，NAS 能连上，但服务端没有权限读这个文件夹'
          : '，服务端现在连不上')
      : '';
    const lines = [`网络位置：${located.uncText}（${VIA_TEXT[located.via] || ''}${problemText}）`];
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

  // 保存成员总规则的某几个字段：先过模板检查，再写配置（热更新，不重启）
  async function saveRule(st, patch, okToast) {
    const cur = members.getRule();
    const next = { enabled: cur.enabled === true, mac: String(cur.mac || ''), wide: cur.wide === true, ...patch };
    if (patch.mac !== undefined || patch.enabled === true) {
      const t = parseTemplate(next.mac);
      if (!t.ok) return { state: st, toast: patch.enabled === true && patch.mac === undefined ? '先填好路径模板再启用：' + t.problem : '模板不合法，没有保存：' + t.problem };
    }
    try { await ctx.setConfig({ memberRule: next }); }
    catch (e) { return { state: st, toast: '保存失败：' + clip(String(e?.message || e), 120) }; }
    return { state: st, toast: okToast };
  }

  const scrub = (text, secret) => (secret ? String(text).split(secret).join('…') : String(text));

  const actions = {
    async tab(who, { args, state }) {
      await needHost(who);
      const to = (args?.tab ?? args?.id ?? args?.value) === 'members' ? 'members' : 'admin';
      const base = cleanState(state);
      delete base.tab;
      return { state: to === 'members' ? { ...base, screen: 'home', tab: 'members' } : { ...base, screen: 'home' } };
    },

    async saveMemberRule(who, { args, state }) {
      await needHost(who);
      if (!members) return { state: cleanState(state), toast: '这台 bridge 上成员工作空间不可用' };
      return saveRule(cleanState(state), { mac: clip(String(args?.values?.mac ?? args?.mac ?? '').trim(), 400) }, '模板已保存');
    },

    async setMemberEnabled(who, { args, state }) {
      await needHost(who);
      if (!members) return { state: cleanState(state), toast: '这台 bridge 上成员工作空间不可用' };
      const on = args?.value === true;
      return saveRule(cleanState(state), { enabled: on }, on ? '已启用成员工作空间' : '已停用成员工作空间');
    },

    async setWide(who, { args, state }) {
      await needHost(who);
      if (!members) return { state: cleanState(state), toast: '这台 bridge 上成员工作空间不可用' };
      const on = args?.value === true;
      return saveRule(cleanState(state), { wide: on }, on ? '已允许挂上整个共享（请确认 NAS 上的权限）' : '已关闭「允许挂上整个共享」');
    },

    async setCred(who, { args, state }) {
      await needHost(who);
      const st = cleanState(state);
      if (!members) return { state: st, toast: '这台 bridge 上成员工作空间不可用' };
      const v = args?.values && typeof args.values === 'object' ? args.values : {};
      const secret = typeof v.password === 'string' ? v.password : '';
      try { members.creds.set({ user: v.user, password: secret, domain: v.domain }); }
      catch (e) { return { state: st, toast: '没有保存：' + clip(scrub(e?.message || e, secret), 120) }; }
      try { members.onCredChanged(); } catch {}
      return { state: st, toast: '凭据已保存' };
    },

    async clearCred(who, { state }) {
      await needHost(who);
      const st = cleanState(state);
      if (!members) return { state: st, toast: '这台 bridge 上成员工作空间不可用' };
      try { members.creds.clear(); } catch (e) { return { state: st, toast: '没有清除：' + clip(String(e?.message || e), 120) }; }
      try { members.onCredChanged(); } catch {}
      return { state: st, toast: '凭据已清除' };
    },

    async refreshMembers(who, { state }) {
      await needHost(who);
      const st = cleanState(state);
      if (!members) return { state: st, toast: '这台 bridge 上成员工作空间不可用' };
      const r = await members.planner.refreshMembers({ waitMs: REFRESH_WAIT_MS });
      return { state: st, toast: r.asked ? `已让 ${r.asked} 台在线的成员 Mac 重新检查，${r.answered} 台已回报` : '没有在线的成员 Mac；已重新查询服务端那一侧' };
    },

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
        const [drives, network] = await Promise.all([
          D.listDrives({}),
          D.networkLocations({ netUse: D.netUse, mappings: getMappings() || [], reports: channel.listReports(), candidates: cand.list }),
        ]);
        s.listing = {
          ok: true, path: '', parent: '',
          dirs: drives.map((d) => ({ name: d.name, path: d.path })),
          network: Array.isArray(network) ? network : [],
          truncated: false,
        };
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

    // 管理员对照行「重试挂载」：只对主机可见可用，经 planner/channel 推 mounts 任务（retryAuth:true，仍受客户端 5 分钟令牌桶约束）
    async retryMount(who, { args, state }) {
      await needHost(who);
      const st = cleanState(state);
      const row = Number.isInteger(Number(args?.row)) ? Number(args.row) : 0;
      const reqDev = clip(typeof args?.deviceId === 'string' ? args.deviceId : '', 80);
      const ownMacs = await macs(who);
      const ownById = new Map(ownMacs.map((d) => [d.id, d]));
      const authTargets = row > 0 ? authTargetsFor(row) : [];
      let chosen = [];
      if (reqDev) {
        const dev = ownById.get(reqDev);
        if (!dev) return { state: st, toast: explain('not-host-device').message + '，或者它已经不在你的设备里' };
        chosen = [dev];
      } else {
        const ids = [...new Set(authTargets.map((t) => t.deviceId).filter((id) => ownById.has(id)))];
        chosen = ids.map((id) => ownById.get(id));
      }
      if (!chosen.length) return { state: st, toast: '找不到需要重试挂载的管理员 Mac 设备' };
      const online = chosen.filter((d) => d.online);
      if (!online.length) return { state: st, toast: '这台 Mac 现在不在线，上线后会自动检查' };
      const onlineIds = online.map((d) => d.id);
      if (typeof members?.planner?.retryMount === 'function') members.planner.retryMount(onlineIds);
      else channel.pushMounts?.(onlineIds, 'admin', { retryAuth: true });
      const now = D.now();
      const matchedTargets = authTargets.filter((t) => !t.deviceId || onlineIds.includes(t.deviceId));
      const waitMs = bucketWaitOf(matchedTargets, now);
      if (waitMs > now) return { state: st, toast: `已安排重试（为避免 NAS 封锁，${fmtTimeLabel(waitMs, now)} 后才能再试）` };
      return { state: st, toast: `已通知 ${online.length} 台 Mac 重试挂载` };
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
  const push = () => { try { ctx.ui.refresh(APP_ID, app.lastWho() ? { who: app.lastWho() } : {}); } catch {} };
  opts.channel.onReport(push);
  opts.channel.onAutomount?.(push);
  return app;
}
