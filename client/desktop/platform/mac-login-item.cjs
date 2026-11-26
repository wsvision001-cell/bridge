'use strict';

// macOS 的开机自启（登录项）。开关、界面都与 Windows 是同一处：设置 › 通用 › 开机自动启动，
// 网页经 BridgeDesktop.autostart.state() / set() 调进来，这里只是它在 macOS 上的底层实现（形状同 autostart.cjs 的 createAutostart）。
//
// 与 Windows 不同的几处：
//   · Windows 靠注册表 Run 键 + 命令行 --hidden 静默；登录项没法带参数，改认「这次是不是被登录拉起的」（wasOpenedAtLogin）。
//   · 没有安装器，也就没有「启动文件夹快捷方式」「App 里关过」标记要对账。
//   · macOS 13 起登录项走系统的 SMAppService，自签的应用可能停在「待用户批准」：此时系统登记了、但没生效，
//     不能报成已开，得带用户去「系统设置 › 通用 › 登录项」点允许。
// Electron 对象一律由调用方传入（单测用假对象）；非 macOS 上 createAutostart 回 null、openedAtLogin 回 false，调用点不分平台。

const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');

const MENU = 'mac-login-item';
const mt = (zh, p) => i18n.tc(MENU, zh, p);

// 「系统设置 › 通用 › 登录项」的深链（macOS 13+）
const LOGIN_ITEMS_PANE = 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension';

/** 这次启动是不是被登录拉起的（决定要不要像 Windows 的 --hidden 那样不弹主窗）。读不出一律当「不是」，宁可弹窗也别把用户手动开的窗口藏了。 */
function openedAtLogin({ app, platform = process.platform } = {}) {
  if (!shell.isMac(platform) || !app) return false;
  try { return Boolean(app.getLoginItemSettings().wasOpenedAtLogin); } catch { return false; }
}

/**
 * 「这次启动要不要静默」（同 Windows 的 --hidden）。回一个取值函数，建主窗口时再调：
 *   · 命令行带 --hidden：直接是，不碰 app（Windows 行为原样）；
 *   · macOS：读登录项状态要等 app ready（之前读到的可能不准、或抛错被当成「不是」，开机自启就不静默了），
 *     所以 ready 之前调只看命令行、不记结果；ready 之后读一次就记住（整个进程里不会变）。
 */
function startHidden({ app, argv = process.argv, platform = process.platform } = {}) {
  const flag = Array.isArray(argv) && argv.includes('--hidden');
  let known = null;
  return () => {
    if (flag) return true;
    if (known !== null) return known;
    if (!shell.isMac(platform) || !app) { known = false; return known; }
    let ready = false;
    try { ready = typeof app.isReady === 'function' ? app.isReady() : true; } catch { ready = false; }
    if (!ready) return false;
    known = openedAtLogin({ app, platform });
    return known;
  };
}

/** 登录项停在「待批准」时的引导：说清楚去哪点允许，并直接带过去。不阻塞调用方。 */
function guideApproval({ dialog, shell: electronShell, name = shell.appName('darwin'), log = () => {} }) {
  if (!dialog) return Promise.resolve(false);
  return Promise.resolve(dialog.showMessageBox({
    type: 'info',
    message: mt('还差一步：请在系统设置里允许 {name} 开机启动', { name }),
    detail: mt('打开“系统设置 › 通用 › 登录项”，在“允许在后台”或“登录时打开”列表里打开 {name} 的开关。', { name }),
    buttons: [mt('打开系统设置'), mt('稍后')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })).then(async (r) => {
    if (r && r.response === 0 && electronShell) await electronShell.openExternal(LOGIN_ITEMS_PANE);
    return true;
  }).catch((error) => { log('[autostart] 引导批准登录项失败：' + (error?.message || error)); return false; });
}

/**
 * app：Electron 的 app；dialog / shell：开关没生效（待批准）时用来引导。
 * 回 { state(), set(enabled), turnedOffInApp() }，state() 与 IPC autostart:state 同一形状 { supported, enabled }，
 * 待批准时多一个 needsApproval: true。非 macOS 回 null，调用方换用 Windows 那套。
 */
function createAutostart({ app, dialog = null, shell: electronShell = null, platform = process.platform, log = () => {} } = {}) {
  if (!shell.isMac(platform) || !app) return null;

  function state() {
    // 开发形态（electron 本体）注册进去的是 Electron.app，不是 Bridge：和 Windows 一样不给开
    if (!app.isPackaged) return { supported: false, enabled: false };
    try {
      const s = app.getLoginItemSettings();
      const needsApproval = s.status === 'requires-approval';
      return { supported: true, enabled: Boolean(s.openAtLogin) && !needsApproval, ...(needsApproval ? { needsApproval: true } : {}) };
    } catch { return { supported: false, enabled: false }; }
  }

  function set(enabled) {
    // 不传 openAsHidden：macOS 13 起已弃用，静默靠 openedAtLogin
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    if (enabled && state().needsApproval) void guideApproval({ dialog, shell: electronShell, log });
  }

  // 没有安装器会记「App 里关过」，升级也不会把它建回来：恒为 false
  return { state, set, turnedOffInApp: () => false };
}

module.exports = { createAutostart, openedAtLogin, startHidden, guideApproval, LOGIN_ITEMS_PANE, MENU_CONTEXT: MENU };
