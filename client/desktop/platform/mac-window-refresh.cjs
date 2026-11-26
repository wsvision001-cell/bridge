'use strict';

// macOS 无边框主窗口在屏幕锁定时被创建（常见于开机自启后卡在钥匙串弹窗）时，偶发整窗纯黑：
// 页面其实渲染正常（capturePage 截得到内容），只是窗口的画面层没呈现，重启应用才恢复。
// 没抓到确切原因，这里只加一道便宜的保护：窗口显示、解锁、从睡眠恢复时，让页面强制重绘一次。
// 只作用于自绘窗控接管的窗口（无边框的那种）；窗口自己有系统标题栏的不碰。
// Electron 对象一律由调用方传入（单测用假对象）；非 macOS 上什么都不做、回 false，Windows 一处不变。

const chrome = require('./window-chrome.cjs');
const shell = require('./mac-shell.cjs');

// 解锁 / 恢复后窗口服务器还要一会儿才把窗口接回来，立刻重绘可能还是落进黑层里，所以补一次延后的
const LATE_MS = 800;

/** 强制这个窗口的页面重绘一次。窗口没了 / 看不见 / 页面正在换都当没事。 */
function repaint(win) {
  try {
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return false;
    const wc = win.webContents;
    if (!wc || wc.isDestroyed()) return false;
    wc.invalidate();
    return true;
  } catch { return false; }
}

/**
 * 接到主窗口上。getWindow 每次现取（主窗口会被重建）；powerMonitor 由调用方传入。
 * 回 { dispose() }。非 macOS 回 null。
 */
function install({ getWindow, powerMonitor, platform = process.platform, lateMs = LATE_MS, log = () => {} } = {}) {
  if (!shell.isMac(platform)) return null;
  const timers = new Set();
  const refresh = () => {
    const win = getWindow();
    // 只管自绘窗控接管的窗口：__hasWco 与 mac-window-chrome.attach 用的是同一个判据
    if (!win || !chrome.customControls(platform, win.__hasWco)) return;
    repaint(win);
    const timer = setTimeout(() => { timers.delete(timer); if (getWindow() === win) repaint(win); }, lateMs);
    timer.unref?.();
    timers.add(timer);
  };
  const hooks = [];
  const hook = (emitter, event, fn) => {
    if (!emitter || typeof emitter.on !== 'function') return;
    emitter.on(event, fn);
    hooks.push(() => { try { emitter.removeListener(event, fn); } catch { /* 对象已销毁 */ } });
  };
  for (const ev of ['unlock-screen', 'resume']) hook(powerMonitor, ev, () => { log('[window] ' + ev + '：重绘主窗口'); refresh(); });

  return {
    /** 主窗口每次新建后调一次：之后它每次 show 都重绘一次。 */
    watch(win) {
      if (!win) return false;
      const onShow = () => refresh();
      win.on('show', onShow);
      hooks.push(() => { try { win.removeListener('show', onShow); } catch { /* 窗口已销毁 */ } });
      return true;
    },
    dispose() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const off of hooks.splice(0)) off();
    },
  };
}

module.exports = { install, repaint, LATE_MS };
