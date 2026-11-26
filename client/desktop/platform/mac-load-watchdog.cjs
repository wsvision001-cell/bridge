'use strict';

// macOS 上启动时偶发「整窗纯黑」的兜底：壳窗口的首次加载卡死在「等响应」上，永远不回来。
// 起因：建窗后主进程被系统的钥匙串授权弹窗同步卡住几十秒（换了签名的新包第一次读 safeStorage 时必弹），
// 这期间发出的导航（连本地 file:// 页面也一样）等不到网络服务，弹窗关掉后也不会自己恢复——
// webContents 一直 isLoading、地址是空的，窗口只剩背景色；后面排队等这次加载的启动流程也跟着停住。
// 现场验证过：对卡住的 webContents 调 stop() 再把同一个地址重新 loadURL 一次，立刻就好。
//
// 边界（只救这一种病，别伤到正常页面）：
//   · 只管调用方显式 watch 的壳窗口（主窗口、菜单栏面板、快捷提问浮窗），不挂 browser-window-created——
//     agent 的内置浏览器、设备浏览器、屏幕外渲染宿主里是别人的网页，慢就是慢，不能替它重载；
//   · 只在这个 webContents 还从未提交过任何导航（getURL() 为空）时出手；一旦有导航提交 / 加载完成，就对它永久收手，
//     之后页面里的刷新、登录跳转再慢也与这里无关；
//   · 主进程被卡过（心跳间隔被明显拉长）才走短宽限；合盖休眠 / 唤醒同样会拉长间隔，但那不是卡顿，
//     suspend / resume 时把心跳基准与各窗口的起算时刻重置；
//   · stop() 会让原来那次 loadURL 的 Promise 以 ERR_ABORTED(-3) 结束。调用方（快捷浮窗的重试、主窗口切服务端页面后的兜底亮窗）
//     都把 -3 当「被别的导航顶掉」处理，会跟这里的重发互相打断。所以原 Promise 不让它以 -3 结束，而是接着等重发那次的结果；
//   · 重发次数用完还没好：记一条日志、回调上层（放出系统红绿灯、亮窗），不再碰这个窗口。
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

/** 还没提交过任何导航（地址是空的）。读不出来当「已提交」：宁可不救，也别去碰一个状态不明的页面。 */
function uncommitted(wc) {
  try { return Boolean(wc) && !wc.isDestroyed() && !wc.getURL(); } catch { return false; }
}

/** Electron 的 loadURL 被 stop() 或新导航顶掉时的错误。 */
function isAbort(error) {
  return Boolean(error) && (error.errno === -3 || error.code === 'ERR_ABORTED');
}

/**
 * 这一拍怎么办。纯函数。回 'wait' | 'retry' | 'giveup'。
 * entry：{ at 发起（或上次重发）时刻, retries 已重发次数 }；stalledAt：最近一次发现主进程被卡的时刻（没有为 0）。
 */
function decide(entry, { now, stalledAt = 0, graceMs = GRACE_MS, hardMs = HARD_MS, maxRetries = MAX_RETRIES } = {}) {
  if (!entry) return 'wait';
  // 发起之后主进程被卡过：从卡完那一刻起算宽限；否则按长时限
  const dueAt = stalledAt >= entry.at ? stalledAt + graceMs : entry.at + hardMs;
  if (now < dueAt) return 'wait';
  return entry.retries >= maxRetries ? 'giveup' : 'retry';
}

/**
 * 回 { watch(win, opts), tick(), dispose(), size() }。非 macOS 回 null。
 * powerMonitor：Electron 的（app ready 之后才能用，所以 install 也在 ready 之后调）。
 * 心跳只在有窗口被看着时才跑，最后一个窗口收手就停。
 */
function install({
  platform = process.platform, log = () => {}, now = Date.now, powerMonitor = null,
  tickMs = TICK_MS, stallMs = STALL_MS, graceMs = GRACE_MS, hardMs = HARD_MS, maxRetries = MAX_RETRIES,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  if (!shell.isMac(platform)) return null;
  const entries = new Map();   // webContents -> entry
  let timer = null;
  let lastTick = now();
  let stalledAt = 0;
  let suspended = false;

  function startTimer() {
    if (timer) return;
    lastTick = now();
    timer = setIntervalFn(tick, tickMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  function stopTimer() {
    if (!timer) return;
    clearIntervalFn(timer);
    timer = null;
  }

  const onSuspend = () => { suspended = true; };
  // 唤醒：睡着的那段不算卡顿，也不算各窗口的等待时长
  const onResume = () => {
    suspended = false;
    const t = now();
    lastTick = t;
    stalledAt = 0;
    for (const entry of entries.values()) if (entry.url) entry.at = t;
  };
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('suspend', onSuspend);
    powerMonitor.on('resume', onResume);
  }

  /**
   * 看着一扇壳窗口。在它第一次 load 之前调。opts：
   *   name         日志里的称呼
   *   onRecovered  重发过、随后页面载完了（主窗口据此兜底亮窗：ready-to-show 可能被那次卡死吞掉）
   *   onGiveUp     重发次数用完还没好
   * 回 true = 接上了。
   */
  function watch(win, { name = 'window', onRecovered = null, onGiveUp = null } = {}) {
    let wc = null;
    try { wc = win && win.webContents; } catch { wc = null; }
    if (!wc || entries.has(wc) || typeof wc.loadURL !== 'function' || !uncommitted(wc)) return false;
    const own = Object.prototype.hasOwnProperty.call(wc, 'loadURL');
    const original = wc.loadURL;
    const load = original.bind(wc);
    const entry = { url: '', options: undefined, at: 0, retries: 0, gen: 0, attempt: 0, pending: null, done: false, recoverHooked: false };

    // 被这里重发顶掉的那次加载：不以 -3 结束，接着等最新一次重发的结果；被调用方自己的新导航顶掉的照常报 -3
    const follow = (promise, gen, attempt) => Promise.resolve(promise).catch((error) => {
      if (isAbort(error) && entry.gen === gen && entry.attempt > attempt && entry.pending) return entry.pending;
      throw error;
    });

    // loadFile 与 BrowserWindow.loadURL 最后都落到 webContents.loadURL，在这一处记就够了
    wc.loadURL = (url, options) => {
      if (entry.done) return load(url, options);
      if (entry.url !== url) entry.retries = 0;
      entry.url = url;
      entry.options = options;
      entry.at = now();
      entry.gen += 1;
      entry.attempt = 0;
      entry.pending = null;
      return follow(load(url, options), entry.gen, 0);
    };

    const committed = () => release();
    const listen = (ev, fn) => { try { wc.on(ev, fn); } catch { /* 窗口刚关 */ } };
    const unlisten = (ev, fn) => { try { wc.removeListener(ev, fn); } catch { /* 窗口已关 */ } };
    function release() {
      if (entry.done) return;
      entry.done = true;
      entries.delete(wc);
      // 还原成 Electron 自己的 loadURL：以后的导航与这里再无瓜葛
      try { if (own) wc.loadURL = original; else delete wc.loadURL; } catch { /* 窗口已关 */ }
      for (const ev of ['did-navigate', 'did-finish-load', 'destroyed']) unlisten(ev, committed);
      if (!entries.size) stopTimer();
    }

    function rescue(t) {
      entry.retries += 1;
      entry.at = t;
      log(`[window] ${name} 页面加载一直没有响应，重新加载（第 ${entry.retries} 次）`);
      if (!entry.recoverHooked && typeof onRecovered === 'function') {
        entry.recoverHooked = true;
        try {
          wc.once('did-finish-load', () => {
            try { onRecovered(); } catch (error) { log(`[window] ${name} 恢复后的收尾失败：${error?.message || error}`); }
          });
        } catch { /* 窗口刚关 */ }
      }
      entry.attempt += 1;
      const attempt = entry.attempt;
      const gen = entry.gen;
      try { wc.stop(); } catch { /* 页面正在换 */ }
      let p;
      try { p = load(entry.url, entry.options); } catch (error) { p = Promise.reject(error); }
      entry.pending = follow(p, gen, attempt);
      // 没人等它时也别冒出未处理的拒绝
      entry.pending.catch(() => {});
    }

    function giveUp() {
      log(`[window] ${name} 页面重新加载 ${entry.retries} 次仍没有响应，不再重试（窗口留着系统窗控，可以关掉）`);
      release();
      if (typeof onGiveUp === 'function') {
        try { onGiveUp(); } catch (error) { log(`[window] ${name} 放弃后的收尾失败：${error?.message || error}`); }
      }
    }

    entry.release = release;
    entry.rescue = rescue;
    entry.giveUp = giveUp;
    entries.set(wc, entry);
    listen('did-navigate', committed);
    listen('did-finish-load', committed);
    listen('destroyed', committed);
    startTimer();
    return true;
  }

  function tick() {
    const t = now();
    if (!suspended && t - lastTick >= stallMs) stalledAt = t;
    lastTick = t;
    for (const [wc, entry] of [...entries]) {
      // 窗口没了，或已经提交过导航（事件漏了也以地址为准）：永久收手
      if (!uncommitted(wc)) { entry.release(); continue; }
      if (suspended || !entry.url || !waiting(wc)) continue;
      const verdict = decide(entry, { now: t, stalledAt, graceMs, hardMs, maxRetries });
      if (verdict === 'retry') entry.rescue(t);
      else if (verdict === 'giveup') entry.giveUp();
    }
  }

  return {
    watch,
    tick,
    size: () => entries.size,
    dispose() {
      stopTimer();
      for (const entry of [...entries.values()]) entry.release();
      try { powerMonitor?.removeListener?.('suspend', onSuspend); } catch { /* 应用正在退出 */ }
      try { powerMonitor?.removeListener?.('resume', onResume); } catch { /* 应用正在退出 */ }
    },
  };
}

module.exports = { install, decide, waiting, uncommitted, isAbort, STALL_MS, GRACE_MS, HARD_MS, MAX_RETRIES };
