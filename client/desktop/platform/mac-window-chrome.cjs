'use strict';

// macOS 自绘窗控的主进程粘合：隐藏红绿灯、给渲染端下发样式 / 图标 / 配色 / 文案、执行按钮动作、按规则用 Esc 退全屏。
// 约定与纯逻辑在 window-chrome.cjs；渲染端在 mac-window-chrome-preload.cjs（会话级预载，只在 macOS 上注册）。
// Electron 对象一律由调用方传入（单测用假对象）。非 macOS 上每个入口什么都不做、回 false：不注册任何 IPC、不加预载，Windows 一处不变。
//
// 按钮画在哪：页面里一个封闭 Shadow DOM 的小部件（挂在 <html> 最后），不是另起一个子视图。
//   · 子视图（WebContentsView）挡不住拖拽：macOS 上整窗的可拖区域由主页面算，页面顶部那条 drag 会把子视图上的点击当成拖窗；
//     还要多一个渲染进程、跟着窗口缩放挪位置会慢一拍。
//   · 页面里的小部件：位置跟页面同一帧排版，-webkit-app-region:no-drag 在页面的拖拽条上挖洞；样式走可构造样式表、
//     图标用 createElementNS，页面的 CSP / Trusted Types 都拦不到；封闭 Shadow DOM 让页面的样式与脚本碰不到它。
//   · 整页导航时它随页面重建（每次文档创建预载都会再跑），页面加载失败、渲染进程崩溃、或被导航到不受信任的地址（拿不到初始化）时，
//     主进程把系统红绿灯放出来兜底，窗口永远关得掉。首次加载卡住（预载迟迟不跑）时也一样：建窗后过一小会儿还没报到，
//     先放出红绿灯，报到了再藏回去。

const path = require('node:path');
const i18n = require('../i18n.cjs');
const chrome = require('./window-chrome.cjs');

const PRELOAD_ID = 'bridge-mac-window-chrome';
const PRELOAD_PATH = path.join(__dirname, 'mac-window-chrome-preload.cjs');
// 建窗后等预载报到的时限：正常的本地页几十毫秒就报到；过了这个时限还没有，多半是首次加载卡住了
const INIT_WAIT_MS = 2500;

function createMacWindowChrome({
  BrowserWindow, ipcMain, height = 40, platform = process.platform, preloadPath = PRELOAD_PATH, log = () => {},
  initWaitMs = INIT_WAIT_MS, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  isServerWindow = null, onWindowAction = null, onScreenshotAction = null,
} = {}) {
  const mac = platform === 'darwin';
  const windows = new WeakMap();   // BrowserWindow -> { colors, ready, initTimer }
  let installed = false;

  const alive = (w) => Boolean(w) && !(typeof w.isDestroyed === 'function' && w.isDestroyed());
  const nativeButtons = (w, visible) => { try { w.setWindowButtonVisibility(visible); } catch { /* 窗口已关 */ } };
  const frameUrlOf = (e, w) => {
    try { return String(e?.senderFrame?.url || e?.sender?.getURL?.() || w?.webContents?.getURL?.() || ''); } catch { return ''; }
  };
  const hasMultiWindow = (w, url = '') => {
    if (!alive(w) || typeof isServerWindow !== 'function') return false;
    try { return Boolean(isServerWindow(w, url || w.webContents?.getURL?.() || '')); } catch { return false; }
  };
  const hasScreenshot = (w, url = '') => hasMultiWindow(w, url) && typeof onScreenshotAction === 'function';

  function stateOf(w, url = '') {
    const st = windows.get(w);
    return {
      palette: chrome.palette(st ? st.colors : undefined),
      focused: Boolean(w.isFocused()),
      fullscreen: Boolean(w.isFullScreen()),
      labels: chrome.labels(i18n.tc, { multiWindow: hasMultiWindow(w, url), screenshot: hasScreenshot(w, url) }),
    };
  }

  function push(w) {
    if (!alive(w) || !windows.has(w)) return;
    try { w.webContents.send('mac-chrome:state', stateOf(w)); } catch { /* 页面正在换 */ }
  }

  // 只认这扇窗的主框架（非子框架、非附着子视图）
  function topWindowOf(e) {
    let w = null;
    try { w = BrowserWindow.fromWebContents(e.sender); } catch { w = null; }
    if (!alive(w) || w.webContents !== e.sender) return null;
    if (e.senderFrame && e.senderFrame.parent) return null;
    return w;
  }

  // 只认这扇自绘窗的主框架：子框架、别的窗口、附在窗上的子视图一律不给
  function ownerOf(e) {
    const w = topWindowOf(e);
    if (!w || !windows.has(w)) return null;
    return w;
  }

  /** 会话级预载 + 四个 IPC。IPC 都走 main 顶部的来源守卫（ipcMain 已被包过），不受信任的页面拿到的是 null / 报错。 */
  function install(session) {
    if (!mac || installed) return false;
    installed = true;
    try {
      if (typeof session.registerPreloadScript === 'function') {
        session.registerPreloadScript({ type: 'frame', id: PRELOAD_ID, filePath: preloadPath });
      } else {
        session.setPreloads([...session.getPreloads(), preloadPath]);
      }
    } catch (error) {
      log(`[window] macOS 窗控预载注册失败：${error?.message || error}`);
    }

    ipcMain.on('mac-chrome:init', (e) => {
      const w = ownerOf(e);
      if (!w) { e.returnValue = null; return; }
      const st = windows.get(w);
      st.ready = true;
      clearInitTimer(st);
      nativeButtons(w, false);
      const url = frameUrlOf(e, w);
      const multiWindow = hasMultiWindow(w, url);
      const screenshot = hasScreenshot(w, url);
      const inset = chrome.controlsInset({ multiWindow, screenshot });
      e.returnValue = {
        inset,
        height,
        multiWindow,
        screenshot,
        css: chrome.css(height),
        icons: chrome.ICONS,
        fakeWco: chrome.fakeWcoScript({ inset, height }),
        state: stateOf(w, url),
      };
    });
    // 语言换了渲染端来取一次（labels 跟着当前界面语言）
    ipcMain.handle('mac-chrome:sync', (e) => {
      const w = ownerOf(e);
      return w ? stateOf(w, frameUrlOf(e, w)) : null;
    });
    // 窗控动作：minimize / fullscreen / close 仅认已 attach 的自绘窗；
    // 多窗口动作（duplicate-window / new-window / window-menu）与截图动作（screenshot-region / screenshot-fullscreen / screenshot-menu）
    // 同时覆盖走原生标题栏的服务端窗口（快捷键 ⌘D / ⇧⌘D / ⇧⌘A）。
    ipcMain.on('mac-chrome:action', (e, name, extra) => {
      if (name === 'duplicate-window' || name === 'new-window' || name === 'window-menu') {
        const w = topWindowOf(e);
        if (!w || !hasMultiWindow(w, frameUrlOf(e, w)) || typeof onWindowAction !== 'function') return;
        try { onWindowAction(w, name, extra); } catch (error) { log(`[window] 多窗口动作失败（${name}）：${error?.message || error}`); }
        return;
      }
      if (name === 'screenshot-region' || name === 'screenshot-fullscreen' || name === 'screenshot-scroll' || name === 'screenshot-menu') {
        const w = topWindowOf(e);
        if (!w || !hasScreenshot(w, frameUrlOf(e, w))) return;
        try { onScreenshotAction(w, name, extra); } catch (error) { log(`[window] 截图动作失败（${name}）：${error?.message || error}`); }
        return;
      }
      const w = ownerOf(e);
      if (!w) return;
      if (name === 'minimize') w.minimize();
      else if (name === 'fullscreen') w.setFullScreen(!w.isFullScreen());
      else if (name === 'close') w.close();
    });
    ipcMain.on('mac-chrome:esc', (e, facts) => {
      const w = ownerOf(e);
      if (!w || !facts || typeof facts !== 'object') return;
      if (chrome.escExitsFullscreen({ ...facts, fullscreen: Boolean(w.isFullScreen()) })) w.setFullScreen(false);
    });
    return true;
  }

  function clearInitTimer(st) {
    if (!st.initTimer) return;
    try { clearTimeoutFn(st.initTimer); } catch { /* 已触发 */ }
    st.initTimer = null;
  }

  /** 建窗后调一次。只接管 macOS 上走无标题栏（__hasWco）的窗口。 */
  function attach(w) {
    if (!mac || !alive(w) || !chrome.customControls(platform, w.__hasWco)) return false;
    let bg = '';
    try { bg = w.getBackgroundColor(); } catch { bg = ''; }
    const st = { colors: chrome.initialColors(bg), ready: false, initTimer: null };
    windows.set(w, st);
    nativeButtons(w, false);
    // 自绘三键要等预载跑完才出现；首次加载卡住时预载一直不跑，窗口上就什么按钮都没有：到点还没报到先放出红绿灯
    st.initTimer = setTimeoutFn(() => {
      st.initTimer = null;
      if (!st.ready && alive(w)) nativeButtons(w, true);
    }, initWaitMs);
    st.initTimer?.unref?.();
    w.on('closed', () => clearInitTimer(st));
    for (const ev of ['focus', 'blur']) w.on(ev, () => push(w));
    // 退出原生全屏时系统会把红绿灯重置成可见：自绘三键在场时再藏一次，免得左上红绿灯与右上三键并存
    for (const ev of ['enter-full-screen', 'leave-full-screen']) {
      w.on(ev, () => {
        if (st.ready) nativeButtons(w, false);
        push(w);
      });
    }
    const wc = w.webContents;
    // 换文档：等新页面的预载来报到；报到之前旧按钮还在，不急着放红绿灯
    wc.on('did-start-navigation', (event, _url, legacyInPlace, legacyMainFrame) => {
      const mainFrame = event?.isMainFrame ?? legacyMainFrame;
      const sameDocument = event?.isSameDocument ?? legacyInPlace;
      if (mainFrame && !sameDocument) st.ready = false;
    });
    // 载完了还没报到 = 这一页没有自绘窗控（不受信任的地址、预载没跑起来）：放出红绿灯，窗口至少关得掉
    wc.on('did-finish-load', () => { if (!st.ready) nativeButtons(w, true); });
    wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
      if (isMainFrame === false || code === -3) return;
      st.ready = false;
      nativeButtons(w, true);
    });
    wc.on('render-process-gone', () => {
      st.ready = false;
      nativeButtons(w, true);
    });
    return true;
  }

  /** chrome:overlay 的 macOS 分支：记下配色推给页面。回 true = 已处理（调用方别再 setTitleBarOverlay）。 */
  function setColors(w, opts) {
    if (!mac || !alive(w) || !windows.has(w)) return false;
    windows.get(w).colors = chrome.overlayColors(opts);
    push(w);
    return true;
  }

  /** 页面救不回来（加载看门狗放弃了）：放出系统红绿灯，窗口至少关得掉。新页面报到时会再藏回去。 */
  function fallback(w) {
    if (!mac || !alive(w) || !windows.has(w)) return false;
    const st = windows.get(w);
    st.ready = false;
    clearInitTimer(st);
    nativeButtons(w, true);
    return true;
  }

  return {
    install,
    attach,
    setColors,
    fallback,
    /** 建窗选项：非 macOS 原样返回（Windows 的 titleBarOverlay 不变），macOS 去掉 titleBarOverlay。 */
    frameOptions: (opts) => chrome.frameOptions(opts, platform),
  };
}

module.exports = { createMacWindowChrome, PRELOAD_ID, PRELOAD_PATH, INIT_WAIT_MS };
