'use strict';

// 托盘右键面板：取代 Win32 原生菜单（灰底细字、括号说明、emoji 急停、三条「本机 Agent：xx」单选挤成一列）。
//
// 一个预热好的透明无边框窗口（tray-menu.html），右键时按光标与任务栏位置摆好再显示，失焦即收。
// 内容是 main 按当前状态现拼的一份「模型」（纯数据：状态头、急停条、分组的动作 / 开关 / 分段），
// 点了什么只回一个 id，动作本身留在 main。同一份模型也能转成原生菜单模板——面板起不来时回落原生菜单，
// 两条路一个数据源，不会出现「面板里有、原生菜单里没有」。
//
// 几个约束：
//   · 透明 + 无边框 + 不可缩放在 150% 缩放下会被 Electron 错扣一圈边框（见 local-pc-indicator.cjs 头注释），
//     一律 useContentSize + thickFrame:false，显示后按申请尺寸再钉一次 setContentBounds；
//   · 卡片四周留 PAD 的透明边给 CSS 阴影，窗口尺寸 = 卡片尺寸 + 2×PAD；
//   · 再点一次托盘图标＝关：点击先让面板失焦收起，紧跟着的右键事件要认出来，别又把它打开。

const path = require('node:path');
const macApp = require('./platform/mac-app.cjs');
const { placeUnderMenuBar } = require('./platform/mac-shell.cjs');

const CARD_W = 316;        // 卡片宽（DIP）
const PAD = 16;            // 阴影留白
const GAP = 6;             // 离任务栏 / 屏幕边的距离
const REOPEN_GUARD_MS = 260;

/**
 * 面板窗口（含阴影留白）放在哪：任务栏在下（最常见）就贴着工作区底边、横向以光标为中心；
 * 任务栏在上 / 左 / 右同理贴对应边。最后整体夹进工作区。纯函数，单测覆盖。
 */
function placeMenu({ cursor, workArea, width, height }) {
  const wa = workArea;
  const right = wa.x + wa.width, bottom = wa.y + wa.height;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let x = Math.round(cursor.x - width / 2);
  let y = Math.round(cursor.y - height / 2);
  if (cursor.y >= bottom) y = bottom - height - GAP + PAD;          // 任务栏在下
  else if (cursor.y < wa.y) y = wa.y + GAP - PAD;                   // 在上
  else if (cursor.x >= right) x = right - width - GAP + PAD;        // 在右
  else if (cursor.x < wa.x) x = wa.x + GAP - PAD;                   // 在左
  else y = Math.round(cursor.y - height + PAD);                     // 光标不在任务栏上（如溢出区弹窗）：面板底边对着光标
  // 夹的是卡片（去掉阴影留白）而不是窗口：留白本来就透明，伸出工作区一点没关系。
  x = clamp(x, wa.x + GAP - PAD, right - width - GAP + PAD);
  y = clamp(y, wa.y + GAP - PAD, bottom - height - GAP + PAD);
  return { x, y, width, height };
}

/** 同一份模型 → Electron 原生菜单模板（面板不可用时的兜底）。run(id, value) 执行动作。 */
function toNativeTemplate(model, run) {
  const out = [];
  const sep = () => { if (out.length && out[out.length - 1].type !== 'separator') out.push({ type: 'separator' }); };
  if (model.head?.action) out.push({ label: model.head.actionLabel || model.head.title, click: () => run(model.head.action) });
  for (const a of model.alerts || []) out.push({ label: a.label, click: () => run(a.id) });
  for (const section of model.sections || []) {
    sep();
    for (const item of section.items || []) {
      if (item.kind === 'toggle') {
        out.push({ label: item.label, type: 'checkbox', checked: !!item.checked, enabled: item.disabled !== true, click: () => run(item.id, !item.checked) });
      } else if (item.kind === 'segment') {
        for (const opt of item.options || []) {
          out.push({ label: item.label + (/[一-鿿]/.test(item.label) ? '：' : ': ') + opt.label, type: 'radio', checked: opt.value === item.value, click: () => run(item.id, opt.value) });
        }
      } else if (item.kind === 'note') {
        out.push({ label: item.label, enabled: false });
      } else {
        out.push({ label: item.label, enabled: item.disabled !== true, click: () => run(item.id) });
      }
    }
  }
  if (model.quit) { sep(); out.push({ label: model.quit.label, click: () => run(model.quit.id) }); }
  return out;
}

const DEFAULT_TRAY_IDLE_DESTROY_MS = 60_000;

// onWindow：面板窗口建好、还没开始加载时调一次（macOS 的加载看门狗在这里接上，见 platform/mac-load-watchdog.cjs）
function createTrayMenu({
  BrowserWindow,
  screen,
  ipcMain,
  buildModel,
  onAction,
  onWindow = () => {},
  log = () => {},
  idleDestroyMs = DEFAULT_TRAY_IDLE_DESTROY_MS,
}) {
  let win = null;
  let ready = false;
  let wanted = false;          // 正在打开 / 已打开
  let cursor = null;           // 本次打开时的光标（DIP），刷新内容时按它重摆
  let anchor = null;           // macOS：菜单栏图标的矩形，面板贴着它下沿摆（不按光标）
  let height = 420;            // 卡片内容高度（含留白），页面量好后回报
  let seq = 0;
  let hiddenAt = 0;
  let showTimer = null;
  let idleTimer = null;

  const alive = () => Boolean(win && !win.isDestroyed());
  const setThrottled = (throttled) => {
    try { if (alive()) win.webContents?.setBackgroundThrottling?.(Boolean(throttled)); } catch {}
  };
  function cancelIdleDestroy() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }
  function scheduleIdleDestroy() {
    cancelIdleDestroy();
    if (!(idleDestroyMs > 0) || !alive()) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!wanted && alive() && !win.isVisible()) {
        try { win.destroy(); } catch {}
        win = null;
        ready = false;
      }
    }, idleDestroyMs);
    idleTimer.unref?.();
  }

  function ensure() {
    cancelIdleDestroy();
    if (alive()) {
      setThrottled(false);
      return win;
    }
    ready = false;
    win = new BrowserWindow({
      width: CARD_W + PAD * 2, height, useContentSize: true,
      transparent: true, backgroundColor: '#00000000', frame: false, thickFrame: false, hasShadow: false, roundedCorners: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, show: false, title: 'bridge-tray-menu',
      ...macApp.panelWindowOptions(),
      webPreferences: {
        preload: path.join(__dirname, 'tray-menu-preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false,
      },
    });
    win.setAlwaysOnTop(true, 'pop-up-menu');
    macApp.floatPanel(win);
    win.on('page-title-updated', (e) => e.preventDefault());
    win.on('blur', () => hide());
    win.on('closed', () => { win = null; ready = false; wanted = false; });
    win.webContents.on('did-finish-load', () => { ready = true; if (wanted) push(); });
    win.webContents.on('render-process-gone', () => { try { win?.destroy(); } catch {} });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    try { onWindow(win); } catch (e) { log('[tray] 面板窗口的附加处理失败：' + e.message); }
    win.loadFile(path.join(__dirname, 'tray-menu.html')).catch((e) => log('[tray] 面板页面加载失败：' + e.message));
    return win;
  }

  function bounds() {
    if (anchor) {
      const display = screen.getDisplayMatching(anchor);
      return placeUnderMenuBar({ anchor, workArea: display.workArea, width: CARD_W + PAD * 2, height, pad: PAD });
    }
    const display = screen.getDisplayNearestPoint(cursor);
    return placeMenu({ cursor, workArea: display.workArea, width: CARD_W + PAD * 2, height });
  }

  function push() {
    if (!alive() || !ready) return;
    let model;
    try { model = buildModel(); } catch (e) { log('[tray] 拼面板模型失败：' + e.message); return; }
    win.webContents.send('tray-menu:model', { seq: ++seq, model, opening: !win.isVisible() });
  }

  function reveal() {
    clearTimeout(showTimer);
    showTimer = null;
    if (!alive() || !wanted) return;
    const b = bounds();
    try {
      win.setContentBounds(b);
      if (!win.isVisible()) {
        win.show();
        win.focus();
        const got = win.getContentBounds();
        if (got.width !== b.width || got.height !== b.height) win.setContentBounds(b);
        if (anchor) win.webContents.send('tray-menu:enter', { from: 'top' });   // 从菜单栏往下展开
        else win.webContents.send('tray-menu:enter');
      }
    } catch (e) { log('[tray] 面板显示失败：' + e.message); }
  }

  /** 右键托盘时调（macOS 点菜单栏图标时带上图标矩形 at）。返回 false = 面板这次用不了（调用方回落原生菜单）。 */
  function open(at) {
    if (Date.now() - hiddenAt < REOPEN_GUARD_MS) return true;   // 刚被这次点击收起：这次点击的意思是「关」
    anchor = at && at.width > 0 && at.height > 0 ? at : null;
    try { cursor = screen.getCursorScreenPoint(); } catch { if (!anchor) return false; }
    ensure();
    if (!alive()) return false;
    wanted = true;
    if (ready) push();
    // 页面量完高度会回报再显示；万一没回报（页面还在加载 / 崩了），稍后按上次的高度硬显示。
    clearTimeout(showTimer);
    showTimer = setTimeout(reveal, ready ? 180 : 900);
    return true;
  }

  function hide() {
    clearTimeout(showTimer);
    showTimer = null;
    if (!wanted && !(alive() && win.isVisible())) return;
    wanted = false;
    hiddenAt = Date.now();
    if (alive()) {
      try { win.hide(); } catch {}
      setThrottled(true);
      scheduleIdleDestroy();
    }
  }

  /** 状态变了（main 的 refreshTray）：开着就换内容，关着什么都不做——下次打开现拼。 */
  function refresh() { if (wanted && alive() && ready) push(); }

  const fromMenu = (event) => alive() && event.sender === win.webContents;

  ipcMain.on('tray-menu:size', (event, payload = {}) => {
    if (!fromMenu(event)) return;
    const h = Math.round(Number(payload.height));
    if (!(h > 40 && h < 2000)) return;
    height = h + PAD * 2;
    if (!wanted) return;
    if (win.isVisible()) reveal(); else if (payload.seq === seq) reveal();
  });
  ipcMain.on('tray-menu:act', (event, payload = {}) => {
    if (!fromMenu(event)) return;
    const id = String(payload.id || '');
    if (!id) return;
    // 动作（开窗口、开目录、重启……）先收起面板；开关 / 分段留着，让人看见它真的切过去了。
    if (!payload.keepOpen) hide();
    Promise.resolve()
      .then(() => onAction(id, payload.value))
      .catch((e) => log('[tray] 动作 ' + id + ' 失败：' + e.message))
      .finally(() => refresh());
  });
  ipcMain.on('tray-menu:close', (event) => { if (fromMenu(event)) hide(); });

  function dispose() {
    clearTimeout(showTimer);
    cancelIdleDestroy();
    ipcMain.removeAllListeners('tray-menu:size');
    ipcMain.removeAllListeners('tray-menu:act');
    ipcMain.removeAllListeners('tray-menu:close');
    if (alive()) { try { win.destroy(); } catch {} }
    win = null;
  }

  return { open, hide, refresh, prewarm: ensure, dispose, isOpen: () => wanted, isAlive: alive };
}

module.exports = { createTrayMenu, placeMenu, toNativeTemplate, CARD_W, PAD };
