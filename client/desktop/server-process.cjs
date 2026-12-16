// 服务进程控制的纯逻辑：动作名映射、admin.ps1 status 规范化、状态合并与文案。
//
// 为什么要有这一层：bridge 服务停掉时，网页版的服务端控制台（/api/admin/*）连
// 入口探针都过不去——"从控制台停了服务就再也起不回来"。桌面壳因此自带一份
// **零 HTTP 依赖**的服务控制台，能拉起/停掉/重启进程。spawn、HTTP 探活、窗口都在
// main.cjs，这里只放能单测的部分。
'use strict';

const { t } = require('./i18n.cjs');

// admin.ps1 的动作名（attachRoot\admin.ps1，与手工维护、与 bridge 的 /api/admin/action 同一只手）。
const ADMIN_ACTIONS = {
  server: { start: 'start-server', stop: 'stop-server', restart: 'restart-server' },
  tunnel: { start: 'start-tunnel', stop: 'stop-tunnel', restart: 'restart-tunnel' },
  watchdog: { start: 'start-watchdog', stop: 'stop-watchdog', restart: 'restart-watchdog' },
  both: { restart: 'restart-both' },
  autostart: { install: 'install', remove: 'remove' },
};

/** ('server','restart') → 'restart-server'；非法组合回空串（调用方据此拒绝）。 */
function adminAction(target, op) {
  const group = ADMIN_ACTIONS[String(target || '')];
  if (!group) return '';
  return group[String(op || '')] || '';
}

function normalizeProc(raw) {
  if (!raw || typeof raw !== 'object') return { running: false };
  const out = {
    running: Boolean(raw.running),
    pid: Number(raw.pid) > 0 ? Number(raw.pid) : 0,
    uptimeSec: Number(raw.uptimeSec) > 0 ? Math.round(Number(raw.uptimeSec)) : 0,
  };
  // 端口被别的程序占着：admin.ps1 拒绝 kill 它，UI 必须原样转述而不是显示「已停止」。
  if (raw.occupied) {
    out.occupied = true;
    out.processName = String(raw.processName || '');
  }
  return out;
}

/**
 * admin.ps1 -Action status 的 stdout → 规范结构。
 * PowerShell 可能吐 BOM/空串/异常 JSON（`{ok:false,error}`），三种都当失败但保留原因。
 */
function parseAdminStatus(raw) {
  const text = String(raw == null ? '' : raw).replace(/^\uFEFF/, '').trim();
  // malformed=true：输出本身不成形（空 / 非 JSON）。调用方据此改报退出码 / stderr，
  // 而不是去匹配这两句文案（文案随界面语言变）。
  if (!text) return { ok: false, malformed: true, error: t('admin.ps1 未返回输出') };
  let json;
  try { json = JSON.parse(text); } catch { return { ok: false, malformed: true, error: t('admin.ps1 输出不是 JSON'), raw: text.slice(0, 200) }; }
  if (!json || typeof json !== 'object') return { ok: false, error: t('admin.ps1 输出不是对象') };
  if (json.ok === false) return { ok: false, error: String(json.error || t('admin.ps1 执行失败')) };
  const autostart = json.autostart && typeof json.autostart === 'object' ? json.autostart : {};
  return {
    ok: true,
    server: normalizeProc(json.server),
    tunnel: normalizeProc(json.tunnel),
    watchdog: normalizeProc(json.watchdog),
    autostart: {
      server: Boolean(autostart.server),
      tunnel: Boolean(autostart.tunnel),
      watchdog: Boolean(autostart.watchdog),
    },
    phonePort: Number(json.phonePort) > 0 ? Number(json.phonePort) : 0,
  };
}

/**
 * 缓存里的 status 是查询那一刻的快照（uptimeSec 不会自己走）。过了 elapsedSec 秒再拿出来用时，
 * 在跑的进程把运行时长补上；不在跑的、失败的、没过多久的原样回。不改入参。
 */
function ageAdminStatus(status, elapsedSec) {
  const sec = Math.max(0, Math.round(Number(elapsedSec) || 0));
  if (!status || !status.ok || !sec) return status;
  const age = (proc) => (proc && proc.running && proc.uptimeSec > 0 ? { ...proc, uptimeSec: proc.uptimeSec + sec } : proc);
  return { ...status, server: age(status.server), tunnel: age(status.tunnel), watchdog: age(status.watchdog) };
}

// 谁能被谁控制：脚本在位＝进程/隧道/自启全功能；壳自带运行时只有主服务；
// 附着但脚本缺失（别人的 bridge 工程）只剩「拉起」这一手（task-server.vbs）。
function capabilitiesFor(mode, scriptAvailable) {
  if (scriptAvailable) {
    return {
      server: ['start', 'stop', 'restart'],
      tunnel: ['start', 'stop', 'restart'],
      watchdog: ['start', 'stop', 'restart'],
      both: ['restart'],
      autostart: ['install', 'remove'],
    };
  }
  if (mode === 'own') return { server: ['start', 'stop', 'restart'], tunnel: [], watchdog: [], both: [], autostart: [] };
  return { server: ['start'], tunnel: [], watchdog: [], both: [], autostart: [] };
}

/**
 * 合并三路事实成一份 UI 结构：
 *   admin      = admin.ps1 status（可为 null：脚本不在位或执行失败）
 *   reachable  = 壳对 127.0.0.1:<port> 的 HTTP 探活（唯一「服务真能用」的判据）
 *   mode       = 'attach'（附着生产工程）| 'own'（壳自带运行时）
 */
function mergeStatus({
  mode = 'own', scriptAvailable = false, reachable = false,
  url = '', port = 0, admin = null, runtime = null, paths = {}, adminError = '',
} = {}) {
  const ok = admin && admin.ok;
  const server = ok ? admin.server : { running: reachable };
  // admin 说在跑但 HTTP 不通＝进程在、服务不应答（启动中或卡死）——这个区别必须显式，
  // 否则用户看着「运行中」却打不开页面，只会以为按钮没生效。
  const health = server.running
    ? (reachable ? 'up' : 'unresponsive')
    : (reachable ? 'up' : 'down');
  return {
    mode,
    scriptAvailable: Boolean(scriptAvailable),
    reachable: Boolean(reachable),
    health,
    url: String(url || ''),
    port: Number(port) || (ok ? admin.phonePort : 0),
    server,
    tunnel: ok ? admin.tunnel : null,
    watchdog: ok ? admin.watchdog : null,
    autostart: ok ? admin.autostart : null,
    capabilities: capabilitiesFor(mode, scriptAvailable),
    runtime: runtime ? { state: String(runtime.state || ''), message: String(runtime.message || '') } : null,
    paths: { ...paths },
    adminError: String(adminError || (admin && !admin.ok ? admin.error : '') || ''),
  };
}

/** 秒 → 「3 天 4 小时」这种人话；0/负数回空串（调用方不显示）。 */
function formatUptime(sec) {
  const s = Math.floor(Number(sec) || 0);
  if (s <= 0) return '';
  if (s < 60) return t('{n} 秒', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('{n} 分钟', { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? t('{h} 小时 {m} 分钟', { h, m: m % 60 }) : t('{n} 小时', { n: h });
  const d = Math.floor(h / 24);
  return h % 24 ? t('{n} 天 {h} 小时', { n: d, h: h % 24 }) : t('{n} 天', { n: d });
}

// 停服务/停隧道/撤自启是有后果的动作，与网页控制台（SaControl.svelte）同一套问法。
// 文案是中文字典键；对外一律经 dangerPrompt() / dangerPrompts() 按当前语言翻好再给。
const DANGER = {
  'server:stop': { title: '停止 Bridge 服务？', detail: '手机、网页及此电脑上的应用将立即断开连接。本窗口不受影响，可随时点击「启动」恢复服务。' },
  'tunnel:stop': { title: '停止 Cloudflare 隧道？', detail: '将无法从外网访问，同一局域网内的设备仍可连接。可在本窗口重新启动。' },
  'watchdog:stop': { title: '停止看门狗？', detail: '服务或隧道异常退出后将不再自动重启。' },
  'autostart:remove': { title: '移除开机自启？', detail: '移除后，电脑重启时将不再自动启动 Bridge 与隧道。' },
};
const localizePrompt = (p) => (p ? { title: t(p.title), detail: t(p.detail) } : null);
function dangerPrompt(target, op) {
  return localizePrompt(DANGER[`${target}:${op}`]);
}
/** 整张问法表（'target:op' → { title, detail }），按当前语言。控制台页面一次性拿走。 */
function dangerPrompts() {
  return Object.fromEntries(Object.entries(DANGER).map(([key, p]) => [key, localizePrompt(p)]));
}

// ── 退出 App 时本机服务端怎么办（S1-3）──
// 本包自带的服务端（managed）由壳托管：退出 App = 服务端一起停 = 手机和别的设备都连不上了。所以本壳托管着在跑的
// 本机服务端时，托盘「退出」先问一句，默认按钮是「隐藏到托盘」（服务端照常在线），停服务端要明着点「退出并停止服务端」；
// 还有人在用就把在用的写进说明。按钮下标固定（QUIT_CHOICE），main.cjs 按它分支。
const QUIT_CHOICE = Object.freeze({ HIDE: 0, QUIT: 1, CANCEL: 2 });

/**
 * 退出确认框的参数（dialog.showMessageBox 原样吃，已按当前语言翻好）。
 * usage = { runs, asks, devices }：正在跑的任务、等回答的提问、别的在线设备；读不到传 null，只说后果。
 * temporary：公网用的是临时地址（快速隧道）——退出后再起来会换地址，补一句在外面的手机怎么跟上。
 */
function quitPrompt({ name = '', usage = null, temporary = false } = {}) {
  const parts = [];
  if (usage && usage.runs > 0) parts.push(t('{n} 个任务正在运行', { n: usage.runs }));
  if (usage && usage.asks > 0) parts.push(t('{n} 个问题待回复', { n: usage.asks }));
  if (usage && usage.devices > 0) parts.push(t('{n} 台其他设备已连接', { n: usage.devices }));
  let consequence = t('「隐藏到托盘」：服务端继续运行，手机和其他设备可随时连接。「退出并停止服务端」：服务端一并停止，下次打开应用时重新启动。');
  if (temporary) consequence += '\n\n' + t('此服务端使用临时地址，退出后再次启动时将更换地址；位于其他网络的手机需连接到此电脑所在的 Wi-Fi 后才能自动更新地址。');
  return {
    type: parts.length ? 'warning' : 'question',
    title: t('退出 {name}？', { name }),
    message: t('此电脑正在作为 Bridge 服务器运行'),
    detail: parts.length ? t('服务端仍在使用中：{usage}。', { usage: parts.join(t('、')) }) + '\n\n' + consequence : consequence,
    buttons: [t('隐藏到托盘'), t('退出并停止服务端'), t('取消')],
    defaultId: QUIT_CHOICE.HIDE,
    cancelId: QUIT_CHOICE.CANCEL,
    noLink: true,
    // 只对「退出并停止服务端」生效（选了隐藏到托盘就不记）：以后点「退出」直接退出、停服务端
    checkboxLabel: t('此后直接退出，不再询问'),
  };
}

/** 动作 → 进行中的一句话（按钮禁用期间显示，省得每处各写一遍）。 */
function actionLabel(target, op) {
  // 名词以拉丁字母开头时与「正在＋动词」之间空一格（「正在启动 Bridge 服务…」）
  const noun = { server: ' Bridge 服务', tunnel: ' Cloudflare 隧道', watchdog: '看门狗', both: '服务与隧道', autostart: '开机自启' }[target] || target;
  const verb = { start: '启动', stop: '停止', restart: '重启', install: '安装', remove: '移除' }[op] || op;
  // 合法组合是有限的几种，整句各自进字典（i18n-en.cjs「正在…」一组）；非法组合原样回中文拼句。
  return t(`正在${verb}${noun}…`);
}

module.exports = {
  ADMIN_ACTIONS,
  DANGER_PROMPTS: DANGER,
  adminAction,
  parseAdminStatus,
  ageAdminStatus,
  capabilitiesFor,
  mergeStatus,
  formatUptime,
  dangerPrompt,
  dangerPrompts,
  actionLabel,
  QUIT_CHOICE,
  quitPrompt,
};
