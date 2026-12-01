'use strict';

// macOS 壳层的 Electron 粘合：应用菜单、菜单栏图标与面板、程序坞（角标 / 弹跳）、关窗、新版提示。
// Electron 对象一律由调用方传入（单测用假对象），约定本身在 mac-shell.cjs。
// 每个入口在非 macOS 上什么都不做、回 false / null，main 里的调用点因此不分平台，Windows 路径一处不变。

const path = require('node:path');
const fs = require('node:fs');
const shell = require('./mac-shell.cjs');
const menubarIcon = require('./menubar-icon.cjs');

/** 装应用菜单与「关于」面板。语言切换或窗口增减后再调一次即重建。 */
function installAppMenu({
  Menu, app, onQuit, onShowLogs, onCheckUpdate, onNewWindow, onDuplicateWindow, onScreenshot, canOpenWindow = true, windowItems,
  version = '', platform = process.platform,
}) {
  if (!shell.isMac(platform)) return false;
  const name = shell.appName(platform);
  try { app.setAboutPanelOptions(shell.aboutPanel({ name, version })); } catch { /* 老版本没有这个接口 */ }
  Menu.setApplicationMenu(Menu.buildFromTemplate(shell.appMenuTemplate({
    name, onQuit, onShowLogs, onCheckUpdate, onNewWindow, onDuplicateWindow, onScreenshot, canOpenWindow, windowItems,
  })));
  return true;
}

/** 装程序坞（Dock）图标右键菜单。非 macOS 什么都不做。 */
function installDockMenu({ Menu, app, template, platform = process.platform }) {
  if (!shell.isMac(platform) || !app || !app.dock || typeof app.dock.setMenu !== 'function') return false;
  if (!Array.isArray(template) || !template.length) return false;
  try {
    app.dock.setMenu(Menu.buildFromTemplate(template));
    return true;
  } catch {
    return false;
  }
}

/**
 * 菜单栏图标（模板图：只有形状，颜色由系统按菜单栏深浅色 / 高亮态自己上）。
 * 先读包里提交的 PNG（文件名带 Template，nativeImage 会顺带拿上 @2x）；万一包里漏了，就地画一份，不让菜单栏空着。
 */
function trayImage({ nativeImage, dir = menubarIcon.DIR, platform = process.platform }) {
  if (!shell.isMac(platform)) return null;
  const file = path.join(dir, menubarIcon.fileName(1));
  let image = null;
  try { if (fs.existsSync(file)) image = nativeImage.createFromPath(file); } catch { image = null; }
  if (!image || image.isEmpty()) {
    image = nativeImage.createEmpty();
    for (const scale of [1, 2]) {
      image.addRepresentation({ scaleFactor: scale, buffer: menubarIcon.templatePng({ scale }) });
    }
  }
  image.setTemplateImage(true);
  return image;
}

/** 菜单栏面板状态头里的应用标记（墨底象牙月桥）：Windows 用 .ico，macOS 读不了 .ico，就地画一枚。 */
function panelLogo({ nativeImage, platform = process.platform }) {
  if (!shell.isMac(platform)) return null;
  try { return nativeImage.createFromBuffer(menubarIcon.tilePng(68)); } catch { return null; }
}

/**
 * 菜单栏图标的点击与 Windows 托盘一致：左键 = 显示主窗口，右键 = 弹出面板（再点一次收起）。
 * 只有面板的位置不照搬：它在屏幕最上方，贴着图标下沿、从上往下展开。面板起不来时回落原生菜单。
 * 返回 false = 不是 macOS，调用方照旧挂自己的 click / right-click。
 */
function wireStatusItem({ tray, panel, onShow, fallback, platform = process.platform }) {
  if (!shell.isMac(platform)) return false;
  const current = () => (typeof panel === 'function' ? panel() : panel);
  tray.on('click', () => {
    try { current()?.hide(); } catch { /* 面板没起来就没有可收的 */ }
    onShow();
  });
  tray.on('right-click', (_event, bounds) => {
    const menu = current();
    if (menu && menu.isOpen()) { menu.hide(); return; }
    let anchor = bounds && bounds.width > 0 ? bounds : null;
    if (!anchor) { try { anchor = tray.getBounds(); } catch { anchor = null; } }
    if (!menu || !menu.open(anchor)) fallback();
  });
  return true;
}

/**
 * 菜单栏面板窗口：全屏幕的应用前面也要能弹出来（NSPanel 的非激活浮层 + 所有空间可见）。
 * skipTransformProcessType：不让 Electron 为此临时把进程改成「无程序坞」类型（那会让程序坞图标闪一下）。
 */
const panelWindowOptions = (platform = process.platform) => (shell.isMac(platform) ? { type: 'panel' } : {});
function floatPanel(win, platform = process.platform) {
  if (!shell.isMac(platform) || !win) return false;
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { return false; }
  return true;
}

// 正在等「退出全屏后再收起」的窗口 → 取消这次等待的函数
const pendingHides = new WeakMap();

/** 把窗口叫回来之前先调：退全屏的动画还没走完时又被叫出来，到点就不该再把它收掉。 */
function cancelHide(win) {
  const cancel = win && pendingHides.get(win);
  if (cancel) cancel();
}

/**
 * 关窗 = 收起（应用还在程序坞和菜单栏里）。全屏幕的窗口直接 hide 会在那个空间留下一整屏黑：先退出全屏，退完再收。
 */
function hideWindow(win, platform = process.platform, { settleMs = 1500 } = {}) {
  if (!win || win.isDestroyed()) return;
  if (shell.isMac(platform) && win.isFullScreen()) {
    cancelHide(win);
    let timer = null;
    const end = () => {
      clearTimeout(timer);
      pendingHides.delete(win);
      if (!win.isDestroyed()) win.removeListener('leave-full-screen', finish);
    };
    const finish = () => { end(); if (!win.isDestroyed()) win.hide(); };
    pendingHides.set(win, end);
    // 退全屏的动画万一没回 leave-full-screen（正在进 / 出全屏的半路上又点了关），过一会儿照收，别让窗口关不掉
    timer = setTimeout(finish, settleMs);
    timer.unref?.();
    win.on('leave-full-screen', finish);
    win.setFullScreen(false);
    return;
  }
  win.hide();
}

/**
 * 程序坞：图标始终在，这里只管角标（同 Windows 任务栏叠加图标的口径）与弹跳（同任务栏闪烁）。
 * 非 macOS 回一个全是空操作的对象，attention() 回 false 让调用方照旧 flashFrame。
 */
function createDock({ app, log = () => {}, platform = process.platform }) {
  if (!shell.isMac(platform) || !app || !app.dock) {
    return { indicators: () => false, attention: () => false, dispose: () => {} };
  }
  const dock = app.dock;
  let bounceId = null;
  const calm = () => {
    if (bounceId === null) return;
    try { dock.cancelBounce(bounceId); } catch {}
    bounceId = null;
  };
  app.on('browser-window-focus', calm);

  return {
    /** 角标跟着任务状态走；返回 true = 已处理（调用方不再设任务栏叠加图标 / 进度条——程序坞进度条在 Mac 上是「下载中」的意思）。 */
    indicators(counts = {}) {
      try { dock.setBadge(shell.dockBadge(counts)); } catch (error) { log('[dock] 设置角标失败：' + error.message); }
      return true;
    },
    /** 新提问：程序坞弹一下（informational 只弹一次，Mac 的克制）；回 true = 已处理。 */
    attention() {
      calm();
      try { bounceId = dock.bounce('informational'); } catch { bounceId = null; }
      return true;
    },
    dispose() {
      app.removeListener('browser-window-focus', calm);
    },
  };
}

/**
 * macOS 的版本检查：只查版本，有新版就记成 manual 状态并发一条系统通知，请用户手动替换；同一版只通知一次（记在状态里，重启也认）。
 * 不下载任何东西（下载由用户点了提示以后走 mac-update.cjs）。check 回 null = 取不到版本信息。check / set / current / notify 由 main 注入（就是它的 checkUpdate / setUpdate / updateState / 通知）。
 * manual 状态不会出现在网页里：macOS 的壳不暴露 updates 桥（见 preload.cjs），网页根本认为这个壳没有自更新能力，
 * 不会去轮询它——网页只认「下载 / 就绪 / 失败」几种状态，认不得 manual，会把它当成「下载失败」。
 */
async function manualUpdate({ check, set, current, notify }) {
  const checked = await check();
  // 取不到 Mac 版的版本信息（服务端还没提供）：什么都不改、不提示，保持原状态
  if (!checked) return current() || { state: 'none' };
  if (!checked.available) return set({ state: 'none', current: checked.current.version, latest: checked.latest.version });
  const version = checked.latest.version;
  const prev = current() || {};
  const message = shell.manualUpdateText(version);
  const state = set({ state: 'manual', current: checked.current.version, latest: version, version, message, notified: version, release: checked.latest });
  if (prev.notified !== version && typeof notify === 'function') {
    try { notify(shell.manualUpdateNotice(version)); } catch { /* 通知发不出不影响回包 */ }
  }
  return state;
}

/**
 * 网页那套「检查更新」只会下载并静默安装，macOS 上接不上，所以由壳自己查：启动后过一会儿查一次，之后每隔几小时再查。
 * 还没配对 / 网络不通时 run 会抛错，只记一行日志，下一轮再试。非 macOS 什么都不做。
 */
function watchManualUpdate({ run, log = () => {}, firstDelayMs = 60_000, everyMs = 6 * 3600_000, platform = process.platform }) {
  if (!shell.isMac(platform)) return { dispose() {} };
  let timer = null;
  let stopped = false;
  const arm = (ms) => {
    if (stopped) return;
    timer = setTimeout(tick, ms);
    timer.unref?.();
  };
  async function tick() {
    try { await run(); } catch (error) { log('[update] 检查新版失败：' + (error?.message || error)); }
    arm(everyMs);
  }
  arm(firstDelayMs);
  return { dispose() { stopped = true; clearTimeout(timer); } };
}

module.exports = {
  installAppMenu,
  installDockMenu,
  trayImage,
  panelLogo,
  wireStatusItem,
  panelWindowOptions,
  floatPanel,
  hideWindow,
  cancelHide,
  createDock,
  manualUpdate,
  watchManualUpdate,
};
