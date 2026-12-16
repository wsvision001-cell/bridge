// 这台电脑当服务器时保持在线（开源路线 S1-3 / 审查 D11）。
//
// 本包自带的服务端（managed）由桌面壳托管：壳在，服务端就在。可电脑一闲置睡眠，手机和别的设备就全连不上了——
// 以前只有「有 Claude 轮在跑」时才拦睡眠（服务端 runtime/keep-awake.mjs 与壳的长任务保活），闲置 15–30 分钟照样睡。
// 这里补第三条：本壳托管着在跑的本机服务端、开关开着（默认开）、插着电时，一直拦系统【空闲】睡眠。
//   · 屏幕照常关（prevent-app-suspension 只挡系统挂起）；合盖、手动睡眠、关机不拦；
//   · 用电池时不拦：拔电就放手，插回去再抓，笔记本带出门不会被它耗光电；
//   · 附着形态（这台电脑上自己托管的 bridge 工程）与连远端服务器都不归它管。
// 这里只放纯逻辑与文案（可单测）；真正向系统要唤醒的是注入的 start / stop（main.cjs 里包 Electron 的 powerSaveBlocker）。
'use strict';

const { t } = require('./i18n.cjs');

// powercfg 的「睡眠」子组与「在此时间后睡眠」设置（GUID 不随系统语言变；别名 SUB_SLEEP / STANDBYIDLE 等价）
const SUB_SLEEP = '238c9fa8-0aad-41ed-83f4-97be242c8f20';
const STANDBY_IDLE = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da';

/**
 * 该不该拦系统空闲睡眠。
 *   enabled   开关（client.json 的 localServer.keepOnline，默认开）
 *   managed   这台电脑的服务端是本壳托管的本机服务端
 *   serverUp  它在跑（含守护重启的间隙、沿用来的实例）
 *   onBattery 在用电池；读不出（null）按插着电算——台式机没有电池
 */
function keepOnlineWanted({ enabled = true, managed = false, serverUp = false, onBattery = null } = {}) {
  return Boolean(enabled && managed && serverUp && onBattery !== true);
}

/**
 * `powercfg /q SCHEME_CURRENT <SUB_SLEEP> <STANDBY_IDLE>` 的输出 → { ac, dc }（秒；0 = 从不睡眠；读不出为 null）。
 * 标签随系统语言变（「当前交流电源设置索引」/ "Current AC Power Setting Index"），只认结构：设置块里先是最小值、最大值、
 * 增量三行十六进制，接着一行单位（文字），最后是交流、直流两行十六进制。所以取「最后一行非十六进制的键值行」之后的那组。
 */
function parseStandbyIdle(text) {
  let tail = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const hex = /:\s*0x([0-9a-f]{1,8})\s*$/i.exec(line);
    if (hex) tail.push(parseInt(hex[1], 16));
    else if (line.includes(':')) tail = [];
  }
  const ok = (v) => (Number.isInteger(v) && v >= 0 && v < 0x7fffffff ? v : null);
  return { ac: tail.length ? ok(tail[0]) : null, dc: tail.length > 1 ? ok(tail[1]) : null };
}

/** 秒 → 分钟（四舍五入，至少 1）；0 → 0（从不睡眠）；读不出 → null。 */
function toMinutes(sec) {
  if (sec == null || !Number.isFinite(Number(sec)) || Number(sec) < 0) return null;
  const s = Number(sec);
  return s === 0 ? 0 : Math.max(1, Math.round(s / 60));
}

/** 托盘里「插电时保持在线」下面那行小字（设置页的同一句在网页那边按同样的分支写）。acSleepMin 读不出时为 null。 */
function keepOnlineLine({ enabled = true, onBattery = false, acSleepMin = null } = {}) {
  if (enabled) return onBattery ? t('使用电池时照常睡眠，接通电源后恢复保持在线') : t('接通电源时不会因闲置而睡眠，屏幕照常关闭');
  if (acSleepMin > 0) return t('关闭时，电脑将在插电闲置 {n} 分钟后进入睡眠', { n: acSleepMin });
  if (acSleepMin === 0) return t('关闭时，电源计划已设为不自动睡眠');
  return t('关闭时，电脑按电源计划进入睡眠');
}

/**
 * 电源计划里「闲置多久睡眠」的读取器（powercfg 只读查询，不改任何系统设置）：ttl 内复用，同时到的合并成一次。
 *   run()      → Promise<string>：powercfg 的输出（默认 runPowercfg；单测注入假的）
 *   onChange   读到的值和上一次不一样时回调（托盘据此重画那行小字）
 * load() 回 { ac, dc }（秒，见 parseStandbyIdle）；cachedAcMinutes() 同步拿缓存（托盘同步构建用），过期就顺手在后台刷新。
 */
function createSleepPlanReader({ run = runPowercfg, ttlMs = 60_000, now = Date.now, onChange = () => {} } = {}) {
  let memo = null;
  let loading = null;
  function load() {
    if (memo && now() - memo.at < ttlMs) return Promise.resolve(memo.value);
    if (loading) return loading;
    loading = Promise.resolve()
      .then(() => run())
      .then((text) => parseStandbyIdle(text), () => ({ ac: null, dc: null }))
      .then((value) => {
        const prev = memo && memo.value;
        memo = { at: now(), value };
        loading = null;
        if (prev && (prev.ac !== value.ac || prev.dc !== value.dc)) { try { onChange(value); } catch {} }
        return value;
      });
    return loading;
  }
  function cachedAcMinutes() {
    if (!memo || now() - memo.at >= ttlMs) load().catch(() => {});
    return memo ? toMinutes(memo.value.ac) : null;
  }
  return { load, cachedAcMinutes };
}

/** 跑一次 `powercfg /q SCHEME_CURRENT 睡眠 在此时间后睡眠`（非 Windows 回空串）。标签是本地语言（GBK 等），按 latin1 收，只认十六进制。 */
function runPowercfg() {
  if (process.platform !== 'win32') return Promise.resolve('');
  const { spawn } = require('node:child_process');
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(out); } };
    try {
      const pc = spawn('powercfg', ['/q', 'SCHEME_CURRENT', SUB_SLEEP, STANDBY_IDLE], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const timer = setTimeout(() => { try { pc.kill(); } catch {} }, 5000);
      pc.stdout.on('data', (chunk) => { out += chunk.toString('latin1'); });
      pc.once('error', () => { clearTimeout(timer); out = ''; done(); });
      pc.once('exit', () => { clearTimeout(timer); done(); });
    } catch { done(); }
  });
}

/**
 * 持有 / 放掉唤醒请求。start() 回请求 id（Electron 的第一个 id 就是 0，所以哨兵用 null），stop(id) 放掉。
 * apply(wanted, why) 只在状态真变了时动手并记一行日志；回现在是否持有。
 */
function createKeepOnline({ start, stop, log = () => {} } = {}) {
  let id = null;
  function apply(wanted, why = '') {
    const note = why ? `（${why}）` : '';
    if (wanted && id === null) {
      try {
        const got = start();
        id = got == null ? null : got;
        if (id !== null) log(`[keep-online] 保持在线：开${note}`);
      } catch (error) {
        id = null;
        log('[keep-online] 保持在线失败：' + (error?.message || error));
      }
    } else if (!wanted && id !== null) {
      const held = id;
      id = null;
      try { stop(held); } catch {}
      log(`[keep-online] 保持在线：关${note}`);
    }
    return id !== null;
  }
  return { apply, holding: () => id !== null };
}

module.exports = {
  SUB_SLEEP,
  STANDBY_IDLE,
  keepOnlineWanted,
  parseStandbyIdle,
  toMinutes,
  keepOnlineLine,
  createSleepPlanReader,
  runPowercfg,
  createKeepOnline,
};
