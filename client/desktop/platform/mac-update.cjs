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

// 能力基址形如 <服务器>/d/<令牌>：令牌就是访问凭据，凡是写日志、给用户看的错误文字都要先抹掉
const TOKEN_SEGMENT = /\/d\/[^/?#\s"'<>)]+/g;

/** 抹掉文字里的 /d/<令牌> 段；baseUrl 给了的话，它里面的令牌在别处单独出现（被转义、截断成别的形状）也抹掉。 */
function redact(text, baseUrl = '') {
  let s = String(text ?? '');
  const token = (/\/d\/([^/?#\s]+)/.exec(String(baseUrl || '')) || [])[1] || '';
  // 太短的令牌按字面替换会误伤正常文字；正常配对出来的令牌都很长
  if (token.length >= 8) s = s.split(token).join('…');
  return s.replace(TOKEN_SEGMENT, '/d/…');
}

/** 服务端回包 → 规整的发布信息；形状不对（没版本号等）回 null。下载地址只收 https 直链或站内相对路径，别的一律丢掉。 */
function parseRelease(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!/^[\w.+-]{1,40}$/.test(version)) return null;
  const out = { version };
  if (typeof raw.downloadUrl === 'string' && raw.downloadUrl.length <= 2048) {
    try {
      // 直链要交给浏览器：带账号密码的不收（会进浏览器历史，也可能是伪装成别的站点）
      const u = new URL(raw.downloadUrl);
      if (u.protocol === 'https:' && !u.username && !u.password) out.downloadUrl = raw.downloadUrl;
    } catch { /* 不是网址 */ }
  }
  // 站内路径只收 /client/mac/ 下面的：基址带着令牌，不能让回包把这次请求引到能力基址下的别的接口；
  // 不收 %（编码过的 ../ 、/ 能绕过下面的检查）
  if (typeof raw.downloadPath === 'string' && /^\/client\/mac\/[\w\-./]{1,200}$/.test(raw.downloadPath) && !raw.downloadPath.includes('..') && !raw.downloadPath.includes('//')) {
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

const NAME_LIMIT = 1000;

/**
 * 下载目录里挑一个没被占的名字：Bridge.zip → Bridge (2).zip ……
 * 同名的 .partial 也算占用（可能是另一次正在进行的下载）。候选用完回 null，绝不回一个已经存在的名字。
 */
function freeName(dir, name, { limit = NAME_LIMIT } = {}) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const taken = (c) => fs.existsSync(path.join(dir, c)) || fs.existsSync(path.join(dir, c + '.partial'));
  if (!taken(name)) return name;
  for (let n = 2; n < limit; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken(candidate)) return candidate;
  }
  return null;
}

const tooMany = () => new Error(mt('下载文件夹里同名的文件太多，请清理后再试'));

/**
 * 把校验过的 .partial 落成正式文件，不覆盖任何已有文件：
 * 硬链接遇到同名会失败（EEXIST）而不是覆盖，挑完名字到落盘之间被人占了就换个名字再来；
 * 不支持硬链接的卷（exFAT 等）退回「先看一眼没有再改名」。
 */
function settle(partial, dir, name, first) {
  let target = first;
  for (let i = 0; i < 5 && target; i++) {
    try {
      fs.linkSync(partial, target);
      fs.rmSync(partial, { force: true });
      return target;
    } catch (error) {
      if (error?.code !== 'EEXIST' && !fs.existsSync(target)) {
        fs.renameSync(partial, target);
        return target;
      }
      const next = freeName(dir, name);
      target = next && path.join(dir, next);
    }
  }
  throw tooMany();
}

/**
 * 把 url 下到 dir（先写 .partial，校验通过再落成正式文件）。回 { file, verified }：
 * verified = 按服务端给的 sha256 校验过；没给 sha256 时为 false（调用方要如实告诉用户）。失败不留半截文件。
 */
async function downloadFile({ fetchImpl = globalThis.fetch, url, dir, name, sha256 = '', timeoutMs = DOWNLOAD_TIMEOUT_MS }) {
  fs.mkdirSync(dir, { recursive: true });
  const picked = freeName(dir, name);
  if (!picked) throw tooMany();
  const final = path.join(dir, picked);
  const partial = final + '.partial';
  const res = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok || !res.body) throw new Error(mt('服务器返回 {status}', { status: res.status }));
  // wx：.partial 若在等响应期间被别人建了，宁可失败也不写进别人的文件；失败时也就不去删它
  const fd = fs.openSync(partial, 'wx');
  const hash = crypto.createHash('sha256');
  const tap = new Transform({ transform(chunk, _enc, done) { hash.update(chunk); done(null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(res.body), tap, fs.createWriteStream(null, { fd }));
    if (sha256 && hash.digest('hex') !== sha256) throw new Error(mt('下载的文件校验没有通过'));
    return { file: settle(partial, dir, name, final), verified: Boolean(sha256) };
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
}

const noopFlow = () => ({
  poll: async () => null,
  trayItem: () => null,
  open: async () => ({ ok: false }),
  checkNow: async () => ({ ok: false }),
  registerIpc: () => false,
});

/**
 * 把上面这些接成一条流程。
 *   state()    当前的更新状态（main 的 updateState）；record(check, { quiet }) = macApp.manualUpdate 套上 set / notify 的那一份
 *   version()  本机版本；base() 能力基址（空 = 还没配对）
 *   dialog / shell / app：Electron 的；onQuit 点「退出 Bridge」；onChange 状态有变（刷新菜单栏面板）
 * 回 { poll(), trayItem(), open(), checkNow(), registerIpc(ipcMain) }：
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

  // 后台定时检查（watchManualUpdate）和网页的更新入口都只拿 error.message 写日志 / 回给调用方，
  // 不知道里面带着能力基址：在这里就把令牌抹掉再往外抛，调用方怎么用都不会漏
  async function poll() {
    try {
      return await record(async () => toCheck(await look()), { quiet: false });
    } catch (error) {
      throw new Error(errText(error));
    }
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

  // 错误文字里可能带着完整的下载 / 查询地址（fetch 的报错会原样带上 URL），令牌段一律抹掉
  const errText = (error) => redact(error?.message || error, base());

  async function failBox(message, detail) {
    await box({ type: 'error', message, detail, buttons: [mt('好')] });
  }

  async function fetchToDownloads(release, origin) {
    // 真正开始下载的地方再判一次：两条入口（通知、面板）各自走到这里时只放行一个
    if (downloading) return { ok: true, busy: true };
    downloading = true;
    onChange();
    try {
      const { file, verified } = await downloadFile({
        fetchImpl,
        url: origin + release.downloadPath,
        dir: app.getPath('downloads'),
        name: release.fileName || `Bridge-${release.version}.zip`,
        sha256: release.sha256 || '',
      });
      if (!verified) log('[update] 服务端没有提供 sha256，未校验：' + path.basename(file));
      electronShell.showItemInFolder(file);
      const buttons = onQuit ? [mt('退出 {name}', { name }), mt('好')] : [mt('好')];
      const steps = mt('新版已在访达中显示。请先退出 {name}，再把新的 Bridge.app 拖进“应用程序”文件夹，选择“替换”覆盖旧版。', { name });
      const r = await box({
        message: mt('{name} {version} 已下载', { name, version: release.version }),
        detail: verified ? steps : steps + '\n\n' + mt('服务器没有提供校验码，这个文件没有经过完整性校验。'),
        buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1,
      });
      if (onQuit && r.response === 0) onQuit();
      return { ok: true, file, verified };
    } catch (error) {
      const text = errText(error);
      log('[update] 下载新版失败：' + text);
      await failBox(mt('下载没有成功'), text);
      return { ok: false, error: text };
    } finally {
      downloading = false;
      onChange();
    }
  }

  let prompting = false;   // 「现已推出」弹窗开着：通知、面板、菜单再点都不再叠一个

  async function open() {
    if (downloading || prompting) return { ok: true, busy: true };
    const release = pending();
    // 状态过期了（已经换上新版，或还没查过）：重新查一遍再说
    if (!release) return checkNow();
    // 弹窗之前记下当时连的服务器：用户在弹窗开着时换了服务器 / 断开，不能拿旧服务器的发布信息去新基址下载
    const origin = base();
    const downloadable = Boolean(release.downloadUrl || (release.downloadPath && origin));
    const buttons = downloadable ? [mt('下载新版'), mt('稍后')] : [mt('好')];
    let r;
    prompting = true;
    try {
      r = await box({
        message: mt('{name} {version} 现已推出', { name, version: release.version }),
        detail: (downloadable ? '' : mt('服务器还没有提供这一版的下载。') + '\n\n') + replaceSteps(),
        buttons, defaultId: 0, cancelId: buttons.length - 1,
      });
    } finally { prompting = false; }
    if (!downloadable || r.response !== 0) return { ok: true, started: false };
    if (release.downloadUrl) {
      try { await electronShell.openExternal(release.downloadUrl); } catch (error) { log('[update] 打开下载地址失败：' + errText(error)); return { ok: false }; }
      return { ok: true, started: true };
    }
    const now = base();
    if (!now) {
      await failBox(mt('下载没有成功'), mt('现在没有连接服务器。连上以后再从菜单栏点这条更新提示。'));
      return { ok: false, error: 'not-connected' };
    }
    if (now !== origin) {
      await failBox(mt('下载没有成功'), mt('连接的服务器已经换了。请在应用菜单里重新“检查更新…”，再下载新服务器提供的版本。'));
      return { ok: false, error: 'server-changed' };
    }
    return fetchToDownloads(release, now);
  }

  async function checkNow() {
    let result;
    try { result = await look(); } catch (error) {
      const text = errText(error);
      log('[update] 检查更新失败：' + text);
      await failBox(mt('检查更新失败'), text);
      return { ok: false, error: text };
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

  /** 网页里的「检查更新」走这条（只有 macOS 的 preload 暴露它）：要如实说查到了什么，而不是「已是最新」。 */
  function registerIpc(ipcMain) {
    ipcMain.handle('mac-update:check', () => checkNow());
    return true;
  }

  return { poll, trayItem, open, checkNow, registerIpc };
}

module.exports = {
  MAC_VERSION_PATH, ITEM_ID, MENU_CONTEXT: MENU,
  compareVersions, parseRelease, redact, lookup, toCheck, httpJson, freeName, downloadFile, createFlow,
};
