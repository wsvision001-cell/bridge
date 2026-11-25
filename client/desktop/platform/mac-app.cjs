'use strict';

// macOS 壳层的 Electron 粘合：应用菜单、菜单栏图标与面板、程序坞（角标 / 弹跳 / 露面）、关窗、新版提示。
// Electron 对象一律由调用方传入（单测用假对象），约定本身在 mac-shell.cjs。
// 每个入口在非 macOS 上什么都不做、回 false / null，main 里的调用点因此不分平台，Windows 路径一处不变。

const path = require('node:path');
const fs = require('node:fs');
const shell = require('./mac-shell.cjs');
const menubarIcon = require('./menubar-icon.cjs');

/** 装应用菜单与「关于」面板。语言切换后再调一次即重建。 */
function installAppMenu({ Menu, app, onQuit, onShowLogs, version = '', platform = process.platform }) {
  if (!shell.isMac(platform)) return false;
  const name = shell.appName(platform);
  try { app.setAboutPanelOptions(shell.aboutPanel({ name, version })); } catch { /* 老版本没有这个接口 */ }
  Menu.setApplicationMenu(Menu.buildFromTemplate(shell.appMenuTemplate({ name, onQuit, onShowLogs })));
  return true;
}

/**
 * 菜单栏图标（模板图：只有形状，颜色由系统按菜单栏深浅色 / 高亮态自己上）。
 * 先读包里提交的 PNG（文件名带 Template，nativeImage 会顺带拿上 @2x）；万一包里漏了，就地画一份，不让菜单栏空着。
 */
function trayImage({ nativeImage, variant = 'normal', dir = menubarIcon.DIR, platform = process.platform }) {
  if (!shell.isMac(platform)) return null;
  const file = path.join(dir, menubarIcon.fileName(variant, 1));
  let image = null;
  try { if (fs.existsSync(file)) image = nativeImage.createFromPath(file); } catch { image = null; }
  if (!image || image.isEmpty()) {
    image = nativeImage.createEmpty();
    for (const scale of [1, 2]) {
      image.addRepresentation({ scaleFactor: scale, buffer: menubarIcon.templatePng({ scale, attention: variant === 'attention' }) });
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
 * 菜单栏图标的点击：Mac 的惯例是左键、右键都弹出菜单（这里是自绘面板），面板贴着图标下沿出现；再点一次收起。
 * 面板起不来时回落原生菜单。返回 false = 不是 macOS，调用方照旧挂自己的 click / right-click。
 */
function wireStatusItem({ tray, panel, fallback, platform = process.platform }) {
  if (!shell.isMac(platform)) return false;
  try { tray.setIgnoreDoubleClickEvents(true); } catch { /* 连点两下也按两次单击处理 */ }
  const open = (_event, bounds) => {
    const menu = typeof panel === 'function' ? panel() : panel;
    if (menu && menu.isOpen()) { menu.hide(); return; }
    let anchor = bounds && bounds.width > 0 ? bounds : null;
    if (!anchor) { try { anchor = tray.getBounds(); } catch { anchor = null; } }
    if (!menu || !menu.open(anchor)) fallback();
  };
  tray.on('click', open);
  tray.on('right-click', open);
  return true;
}

/**
 * 菜单栏面板窗口：全屏幕的应用前面也要能弹出来（NSPanel 的非激活浮层 + 所有空间可见）。
 * skipTransformProcessType：不让 Electron 为此临时把进程改成「无程序坞」类型（那会让程序坞图标闪一下，还和下面的露面逻辑打架）。
 */
const panelWindowOptions = (platform = process.platform) => (shell.isMac(platform) ? { type: 'panel' } : {});
function floatPanel(win, platform = process.platform) {
  if (!shell.isMac(platform) || !win) return false;
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { return false; }
  return true;
}

/**
 * 关窗 = 收起（应用还在菜单栏里）。全屏幕的窗口直接 hide 会在那个空间留下一整屏黑：先退出全屏，退完再收。
 */
function hideWindow(win, platform = process.platform, { settleMs = 1500 } = {}) {
  if (!win || win.isDestroyed()) return;
  if (shell.isMac(platform) && win.isFullScreen()) {
    // 退全屏的动画万一没回 leave-full-screen（正在进 / 出全屏的半路上又点了关），过一会儿照收，别让窗口关不掉
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); if (!win.isDestroyed()) win.hide(); };
    const timer = setTimeout(finish, settleMs);
    win.once('leave-full-screen', finish);
    win.setFullScreen(false);
    return;
  }
  win.hide();
}

/** 本地页（启动页、连接页）的窗口标题统一显示应用名：macOS 的标准标题栏会把 <title> 原样摆在窗口正中。 */
function pinLocalTitle(win, platform = process.platform) {
  if (!shell.isMac(platform) || !win) return false;
  const name = shell.appName(platform);
  win.on('page-title-updated', (event) => {
    let local = false;
    try { local = /^file:/i.test(win.webContents.getURL()); } catch { local = false; }
    if (!local) return;
    event.preventDefault();
    win.setTitle(name);
  });
  return true;
}

/**
 * 程序坞：露面（有窗口才出现，见 mac-shell 的 wantsDock）、角标（等你回答的提问数）、弹跳（新提问）。
 * 非 macOS 回一个全是空操作的对象，attention() 回 false 让调用方照旧 flashFrame。
 */
function createDock({ app, BrowserWindow, log = () => {}, platform = process.platform, hideDelayMs = 400 }) {
  if (!shell.isMac(platform) || !app || !app.dock) {
    return { indicators: () => false, attention: () => false, sync: () => {}, dispose: () => {} };
  }
  const dock = app.dock;
  let hideTimer = null;
  let bounceId = null;
  let disposed = false;

  const describe = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => ({
    visible: w.isVisible(),
    minimized: w.isMinimized(),
    focusable: typeof w.isFocusable === 'function' ? w.isFocusable() : true,
    alwaysOnTop: w.isAlwaysOnTop(),
  }));

  // 显：窗口一出来就显（晚了这扇窗会先以「无程序坞」的身份出现，菜单栏不切过来）；
  // 藏：稍等一下再藏，换窗（旧窗关、新窗开）和关一扇开另一扇时不闪。
  function sync(opts = {}) {
    if (disposed) return;
    const want = shell.wantsDock(describe());
    if (want) {
      clearTimeout(hideTimer);
      hideTimer = null;
      if (!dock.isVisible()) {
        const focused = opts.window && !opts.window.isDestroyed() && opts.window.isFocused();
        Promise.resolve(dock.show()).then(() => {
          // 从「无程序坞」切回普通应用时，刚亮出来的那扇窗口可能被压到别的应用后面：原本就该在前面的，再请到前面
          if (focused && !opts.window.isDestroyed() && opts.window.isVisible()) opts.window.focus();
        }).catch((error) => log('[dock] 显示程序坞图标失败：' + error.message));
      }
      return;
    }
    if (hideTimer || !dock.isVisible()) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (disposed || shell.wantsDock(describe())) return;
      try { dock.hide(); } catch (error) { log('[dock] 隐藏程序坞图标失败：' + error.message); }
    }, hideDelayMs);
    hideTimer.unref?.();
  }

  const watch = (_event, w) => {
    for (const ev of ['hide', 'minimize', 'closed']) w.on(ev, () => sync());
    // 露面晚一拍：调用方通常 show() 之后紧跟 focus()，等它落定再看这扇窗该不该在最前（showInactive 的不抢焦点）
    for (const ev of ['show', 'restore']) w.on(ev, () => setImmediate(() => sync({ window: w })));
  };
  const calm = () => {
    if (bounceId === null) return;
    try { dock.cancelBounce(bounceId); } catch {}
    bounceId = null;
  };
  app.on('browser-window-created', watch);
  app.on('browser-window-focus', calm);

  return {
    sync,
    /** 角标跟着提问数走；返回 true = 已处理（调用方不再设任务栏叠加图标 / 进度条——程序坞进度条在 Mac 上是「下载中」的意思）。 */
    indicators({ askCount = 0 } = {}) {
      try { dock.setBadge(shell.dockBadge({ askCount })); } catch {}
      return true;
    },
    /** 新提问：程序坞弹一下（informational 只弹一次，Mac 的克制）；回 true = 已处理。 */
    attention() {
      calm();
      try { bounceId = dock.bounce('informational'); } catch { bounceId = null; }
      return true;
    },
    dispose() {
      disposed = true;
      clearTimeout(hideTimer);
      app.removeListener('browser-window-created', watch);
      app.removeListener('browser-window-focus', calm);
    },
  };
}

/**
 * macOS 的「下载更新」：只查版本，有新版就回 manual 状态，说清楚请手动替换；同一版只发一次系统通知。
 * 不下载任何东西。check / set / current / notify 由 main 注入（就是它的 checkUpdate / setUpdate / updateState / 通知）。
 */
async function manualUpdate({ check, set, current, notify }) {
  const checked = await check();
  if (!checked.available) return set({ state: 'none', current: checked.current.version, latest: checked.latest.version });
  const version = checked.latest.version;
  const prev = current() || {};
  const message = shell.manualUpdateText(version);
  const state = set({ state: 'manual', current: checked.current.version, latest: version, version, message, error: message, notified: version });
  if (prev.notified !== version && typeof notify === 'function') {
    try { notify(shell.manualUpdateNotice(version)); } catch { /* 通知发不出不影响回包 */ }
  }
  return state;
}

module.exports = {
  installAppMenu,
  trayImage,
  panelLogo,
  wireStatusItem,
  panelWindowOptions,
  floatPanel,
  hideWindow,
  pinLocalTitle,
  createDock,
  manualUpdate,
};
