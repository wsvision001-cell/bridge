'use strict';

// macOS 的「新版提示 + 手动替换」：取版本、判断有没有新版、点了以后怎么拿到新包、怎么告诉用户替换。
// 不自动替换、不静默安装：只在用户点了以后下载 / 打开下载地址，并说清楚「退出后把新的 Bridge.app 拖进应用程序覆盖」。
// Electron 对象与取数函数一律由调用方传入（单测用假对象）；非 macOS 上 createFlow 回一组空操作。
//
// 版本从哪来：服务端的 Mac 包信息（与 Windows 的 /client/version 分开，那份是 Windows 安装包的版本，不能拿来比 Mac）。
//   GET <能力基址>/client/mac/version?current=<本机版本>
//   200 { version, downloadUrl?, downloadPath?, fileName?, sha256?, size?, notes? }
//     downloadUrl  公开的 https 直链：交给浏览器下载（不带任何令牌）
//     downloadPath 以 / 开头、相对能力基址的路径：令牌在基址里，不交给浏览器（会进历史记录），由壳自己下到「下载」文件夹再在访达里显示
//     两个都没有 = 只知道有新版，没有可下的包
//   404 / 410 / 501 = 服务端没有 Mac 包的接口或还没有包：安静地什么都不提示
// parseRelease 只认这个形状；服务端那边的实现与它对上即可。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');

const MENU = 'mac-update';
const mt = (zh, p) => i18n.tc(MENU, zh, p);

const MAC_VERSION_PATH = '/client/mac/version';
const ITEM_ID = 'mac-update';
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

/** 版本号比较（与 main 的 compareVersions 同一口径：按 . 或 - 逐段比数字）。 */
function compareVersions(a, b) {
  const aa = String(a || '').split(/[.-]/).map((x) => Number(x) || 0);
  const bb = String(b || '').split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    if ((aa[i] || 0) !== (bb[i] || 0)) return (aa[i] || 0) - (bb[i] || 0);
  }
  return 0;
}

/** 服务端回包 → 规整的发布信息；形状不对（没版本号等）回 null。下载地址只收 https 直链或站内相对路径，别的一律丢掉。 */
function parseRelease(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!/^[\w.+-]{1,40}$/.test(version)) return null;
  const out = { version };
  if (typeof raw.downloadUrl === 'string' && raw.downloadUrl.length <= 2048) {
    try { if (new URL(raw.downloadUrl).protocol === 'https:') out.downloadUrl = raw.downloadUrl; } catch { /* 不是网址 */ }
  }
  if (typeof raw.downloadPath === 'string' && /^\/[\w\-./%]{0,200}$/.test(raw.downloadPath) && !raw.downloadPath.includes('..') && !raw.downloadPath.includes('//')) {
    out.downloadPath = raw.downloadPath;
  }
  if (typeof raw.fileName === 'string' && /^[\w][\w. +-]{0,100}$/.test(raw.fileName)) out.fileName = raw.fileName;
  if (typeof raw.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.sha256)) out.sha256 = raw.sha256.toLowerCase();
  if (Number.isFinite(raw.size) && raw.size > 0) out.size = Math.floor(raw.size);
  if (typeof raw.notes === 'string') out.notes = raw.notes.slice(0, 500);
  return out;
}

/**
 * 查一次。fetchJson(path) 由调用方给：回解析后的 JSON；服务端没有这个接口（404 / 410 / 501）回 null；别的失败（网络、5xx）抛错。
 * 回 { status: 'available' | 'latest' | 'unknown', current, latest? }：unknown = 服务端拿不出 Mac 版信息。
 */
async function lookup({ fetchJson, current, compare = compareVersions }) {
  const raw = await fetchJson(MAC_VERSION_PATH + '?current=' + encodeURIComponent(current || ''));
  const latest = parseRelease(raw);
  if (!latest) return { status: 'unknown', current };
  return { status: compare(latest.version, current) > 0 ? 'available' : 'latest', current, latest };
}

/** 给 mac-app.cjs 的 manualUpdate 用的形状；unknown 回 null（它据此什么都不改、不通知）。 */
function toCheck(result) {
  if (!result || result.status === 'unknown') return null;
  return { available: result.status === 'available', current: { version: result.current }, latest: result.latest };
}

/** 默认取数：<基址><path>，404 / 410 / 501 回 null，其余非 2xx 抛错。 */
function httpJson({ base, fetchImpl = globalThis.fetch, timeoutMs = 12_000 }) {
  return async (p) => {
    if (!base()) throw new Error(mt('还没有连接服务器'));
    const res = await fetchImpl(base() + p, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404 || res.status === 410 || res.status === 501) return null;
    if (!res.ok) throw new Error(mt('服务器返回 {status}', { status: res.status }));
    return res.json();
  };
}

/** 下载目录里挑一个没被占的名字：Bridge.zip → Bridge (2).zip …… */
function freeName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let n = 2; fs.existsSync(path.join(dir, candidate)) && n < 1000; n++) candidate = `${stem} (${n})${ext}`;
  return candidate;
}

/** 把 url 下到 dir（先写 .partial，校验通过再改名）。回最终文件路径；失败不留半截文件。 */
async function downloadFile({ fetchImpl = globalThis.fetch, url, dir, name, sha256 = '', timeoutMs = DOWNLOAD_TIMEOUT_MS }) {
  fs.mkdirSync(dir, { recursive: true });
  const final = path.join(dir, freeName(dir, name));
  const partial = final + '.partial';
  const res = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok || !res.body) throw new Error(mt('服务器返回 {status}', { status: res.status }));
  const hash = crypto.createHash('sha256');
  const tap = new Transform({ transform(chunk, _enc, done) { hash.update(chunk); done(null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(res.body), tap, fs.createWriteStream(partial));
    if (sha256 && hash.digest('hex') !== sha256) throw new Error(mt('下载的文件校验没有通过'));
    fs.renameSync(partial, final);
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
  return final;
}

const noopFlow = () => ({
  poll: async () => null,
  trayItem: () => null,
  open: async () => ({ ok: false }),
  checkNow: async () => ({ ok: false }),
});

/**
 * 把上面这些接成一条流程。
 *   state()    当前的更新状态（main 的 updateState）；record(check, { quiet }) = macApp.manualUpdate 套上 set / notify 的那一份
 *   version()  本机版本；base() 能力基址（空 = 还没配对）
 *   dialog / shell / app：Electron 的；onQuit 点「退出 Bridge」；onChange 状态有变（刷新菜单栏面板）
 * 回 { poll(), trayItem(), open(), checkNow() }：
 *   poll      后台定时查（有新版会记状态并发一次通知，没有 Mac 版信息时安静）
 *   trayItem  菜单栏面板里那一条提示，没有新版回 null
 *   open      点了通知 / 面板那条以后：讲清楚怎么替换，用户点「下载新版」才去下载
 *   checkNow  应用菜单「检查更新…」：查完如实说结果
 */
function createFlow({
  app, dialog, shell: electronShell, state, record, version, base, fetchImpl = globalThis.fetch,
  onQuit = null, onChange = () => {}, log = () => {}, platform = process.platform,
}) {
  if (!shell.isMac(platform)) return noopFlow();
  const name = shell.appName(platform);
  let downloading = false;
  const fetchJson = httpJson({ base, fetchImpl });
  const look = () => lookup({ fetchJson, current: version() });
  const box = (opts) => dialog.showMessageBox({ type: 'info', noLink: true, ...opts });
  const replaceSteps = () => mt('下载完成后，请先退出 {name}，再把新的 Bridge.app 拖进“应用程序”文件夹，选择“替换”覆盖旧版。', { name });

  const stale = (release) => !release || compareVersions(release.version, version()) <= 0;
  const pending = () => {
    const st = state() || {};
    return st.state === 'manual' && !stale(st.release) ? st.release : null;
  };

  async function poll() {
    return record(async () => toCheck(await look()), { quiet: false });
  }

  function trayItem() {
    const release = pending();
    if (!release) return null;
    return {
      id: ITEM_ID,
      icon: 'download',
      label: downloading ? mt('正在下载 {name} {version}…', { name, version: release.version }) : mt('{name} {version} 可更新', { name, version: release.version }),
      sub: mt('点击下载；退出后把新的 Bridge.app 拖进“应用程序”覆盖'),
      disabled: downloading,
    };
  }

  async function fetchToDownloads(release) {
    downloading = true;
    onChange();
    try {
      const file = await downloadFile({
        fetchImpl,
        url: base() + release.downloadPath,
        dir: app.getPath('downloads'),
        name: release.fileName || `Bridge-${release.version}.zip`,
        sha256: release.sha256 || '',
      });
      electronShell.showItemInFolder(file);
      const buttons = onQuit ? [mt('退出 {name}', { name }), mt('好')] : [mt('好')];
      const r = await box({
        message: mt('{name} {version} 已下载', { name, version: release.version }),
        detail: mt('新版已在访达中显示。请先退出 {name}，再把新的 Bridge.app 拖进“应用程序”文件夹，选择“替换”覆盖旧版。', { name }),
        buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1,
      });
      if (onQuit && r.response === 0) onQuit();
      return { ok: true, file };
    } catch (error) {
      log('[update] 下载新版失败：' + (error?.message || error));
      await box({ type: 'error', message: mt('下载没有成功'), detail: String(error?.message || error), buttons: [mt('好')] });
      return { ok: false, error: String(error?.message || error) };
    } finally {
      downloading = false;
      onChange();
    }
  }

  async function open() {
    if (downloading) return { ok: true, busy: true };
    const release = pending();
    // 状态过期了（已经换上新版，或还没查过）：重新查一遍再说
    if (!release) return checkNow();
    const downloadable = Boolean(release.downloadUrl || (release.downloadPath && base()));
    const buttons = downloadable ? [mt('下载新版'), mt('稍后')] : [mt('好')];
    const r = await box({
      message: mt('{name} {version} 现已推出', { name, version: release.version }),
      detail: (downloadable ? '' : mt('服务器还没有提供这一版的下载。') + '\n\n') + replaceSteps(),
      buttons, defaultId: 0, cancelId: buttons.length - 1,
    });
    if (!downloadable || r.response !== 0) return { ok: true, started: false };
    if (release.downloadUrl) {
      try { await electronShell.openExternal(release.downloadUrl); } catch (error) { log('[update] 打开下载地址失败：' + (error?.message || error)); return { ok: false }; }
      return { ok: true, started: true };
    }
    return fetchToDownloads(release);
  }

  async function checkNow() {
    let result;
    try { result = await look(); } catch (error) {
      await box({ type: 'error', message: mt('检查更新失败'), detail: String(error?.message || error), buttons: [mt('好')] });
      return { ok: false, error: String(error?.message || error) };
    }
    if (result.status === 'available') {
      await record(async () => toCheck(result), { quiet: true });   // 用户正看着，不再另发一条通知
      onChange();
      return open();
    }
    // 这台 Mac 没有自动更新：不能说「已是最新」——服务端没给 Mac 版信息时，其实什么都没查成
    await box(result.status === 'latest'
      ? { message: mt('当前版本 {version} 已是服务器提供的最新版', { version: result.current }), detail: mt('这台 Mac 不能自动更新；有新版时会在菜单栏通知你。'), buttons: [mt('好')] }
      : { message: mt('没能确认有没有新版'), detail: mt('这台 Mac 不能自动更新，服务器也没有提供 Mac 版的新版信息。请向提供 Bridge 的人确认是否有新版；拿到后退出 Bridge，把新的 Bridge.app 拖进“应用程序”文件夹覆盖旧版。'), buttons: [mt('好')] });
    return { ok: true, status: result.status };
  }

  return { poll, trayItem, open, checkNow };
}

module.exports = {
  MAC_VERSION_PATH, ITEM_ID, MENU_CONTEXT: MENU,
  compareVersions, parseRelease, lookup, toCheck, httpJson, freeName, downloadFile, createFlow,
};
