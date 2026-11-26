'use strict';

// macOS 上启动时偶发「整窗纯黑」的兜底：页面的首次加载卡死在「等响应」上，永远不回来。
// 起因：建窗后主进程被系统的钥匙串授权弹窗同步卡住几十秒（换了签名的新包第一次读 safeStorage 时必弹），
// 这期间发出的导航（连本地 file:// 页面也一样）等不到网络服务，弹窗关掉后也不会自己恢复——
// webContents 一直 isLoading、地址是空的，窗口只剩背景色；后面排队等这次加载的启动流程也跟着停住。
// 现场验证过：对卡住的 webContents 调 stop() 再把同一个地址重新 loadURL 一次，立刻就好。
//
// 做法：记下每个窗口最近一次要加载的地址；发现「主框架还在等响应」超过时限就 stop() + 重发，同一个地址最多重发几次。
//   · 主进程刚被卡过（定时器的间隔明显被拉长）：宽限几秒就重发——这就是上面那个场景；
//   · 没被卡过：等一个长得多的时限，免得把慢服务器当成卡死。
// Electron 对象一律由调用方传入（单测用假对象）；非 macOS 上什么都不做、回 null，Windows 一处不变。

const shell = require('./mac-shell.cjs');

const TICK_MS = 1000;
const STALL_MS = 5000;    // 两次心跳之间隔了这么久 = 主进程被卡过
const GRACE_MS = 3000;    // 卡过之后再等这么久还没响应就重发
const HARD_MS = 30000;    // 没卡过时的时限
const MAX_RETRIES = 3;

/** 这个 webContents 的主框架是不是还卡在「发出去了、没等到响应」。 */
function waiting(wc) {
  try {
    return Boolean(wc) && !wc.isDestroyed() && wc.isLoadingMainFrame() && wc.isWaitingForResponse();
  } catch { return false; }
}

/**
 * 判断这一拍要不要重发。纯函数。
 * entry：{ at 发起时刻, retries 已重发次数 }；stalledAt：最近一次发现主进程被卡的时刻（没有为 0）。
 */
function due(entry, { now, stalledAt = 0, graceMs = GRACE_MS, hardMs = HARD_MS, maxRetries = MAX_RETRIES } = {}) {
  if (!entry || entry.retries >= maxRetries) return false;
  // 发起之后主进程被卡过：从卡完那一刻起算宽限；否则按长时限
  if (stalledAt >= entry.at) return now - stalledAt >= graceMs;
  return now - entry.at >= hardMs;
}

/**
 * 装上看门狗。app 用来接「窗口建好了」；回 { watch(win), tick(), dispose() }。非 macOS 回 null。
 */
function install({
  app, platform = process.platform, log = () => {}, now = Date.now,
  tickMs = TICK_MS, stallMs = STALL_MS, graceMs = GRACE_MS, hardMs = HARD_MS, maxRetries = MAX_RETRIES,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  if (!shell.isMac(platform)) return null;
  const entries = new Map();   // webContents -> { url, options, at, retries, load }
  let lastTick = now();
  let stalledAt = 0;

  function watch(win) {
    let wc = null;
    try { wc = win && win.webContents; } catch { wc = null; }
    if (!wc || entries.has(wc) || typeof wc.loadURL !== 'function') return false;
    const load = wc.loadURL.bind(wc);
    const entry = { url: '', options: undefined, at: 0, retries: 0, load };
    entries.set(wc, entry);
    // loadFile 与 BrowserWindow.loadURL 最后都落到 webContents.loadURL，在这一处记就够了
    wc.loadURL = (url, options) => {
      if (entry.url !== url) entry.retries = 0;
      entry.url = url;
      entry.options = options;
      entry.at = now();
      return load(url, options);
    };
    if (typeof wc.once === 'function') wc.once('destroyed', () => entries.delete(wc));
    return true;
  }

  function tick() {
    const t = now();
    if (t - lastTick >= stallMs) stalledAt = t;
    lastTick = t;
    for (const [wc, entry] of entries) {
      let gone = false;
      try { gone = wc.isDestroyed(); } catch { gone = true; }
      if (gone) { entries.delete(wc); continue; }
      if (!entry.url || !waiting(wc)) continue;
      if (!due(entry, { now: t, stalledAt, graceMs, hardMs, maxRetries })) continue;
      entry.retries += 1;
      entry.at = t;
      log(`[window] 页面加载一直没有响应，重新加载（第 ${entry.retries} 次）`);
      // stop() 会让原来那次 loadURL 的 Promise 以「已中止」结束，等它的启动流程得以继续
      try { wc.stop(); } catch { /* 页面正在换 */ }
      try { Promise.resolve(entry.load(entry.url, entry.options)).catch(() => {}); } catch { /* 窗口刚关 */ }
    }
  }

  const onCreated = (_event, win) => { watch(win); };
  if (app && typeof app.on === 'function') app.on('browser-window-created', onCreated);
  const timer = setIntervalFn(tick, tickMs);
  if (timer && typeof timer.unref === 'function') timer.unref();

  return {
    watch,
    tick,
    dispose() {
      clearIntervalFn(timer);
      try { app?.removeListener?.('browser-window-created', onCreated); } catch { /* 应用正在退出 */ }
      entries.clear();
    },
  };
}

module.exports = { install, due, waiting, STALL_MS, GRACE_MS, HARD_MS, MAX_RETRIES };
