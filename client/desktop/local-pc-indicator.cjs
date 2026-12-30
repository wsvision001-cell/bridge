'use strict';

// 本机 Agent / 远程操控时的屏幕指示：顶部状态胶囊 + 每块屏幕一层全屏覆盖（边缘微光、Claude 的指针、动作动效）。
//
// 设计照官方 Claude Desktop computer use（app.asar 的 cu-glow.html：透明、鼠标穿透、置顶的全屏窗口画边缘陶土色微光；
// 真鼠标按缓动滑到目标），在它之上多一枚跟着真鼠标的 Claude 指针和点击/输入/按键/截图的动效，让人看得出 Claude 在点哪、打了什么。
//
// 几个实测过的约束（2026-10-20）：
//   · 覆盖层 setIgnoreMouseEvents(true) 之后，WindowFromPoint / UIA 命中测试都会跳过它——执行层的落点检查不受影响；
//   · setContentProtection(true)（WDA_EXCLUDEFROMCAPTURE）之后，执行层的截图和画面指纹都拍不到这些窗口——
//     不会把 Claude 自己的指针截进给模型的图里，也不会被结果确认当成「画面变了」。调试时设 BRIDGE_LOCALPC_INDICATOR_CAPTURE=1 让它可截；
//   · 旧横幅「被切一半」：无边框 + 不可缩放的窗口在 150% 缩放下被 Electron 错扣一圈边框（申请 490×52、实得 444×31），
//     这里一律 transparent + useContentSize + thickFrame:false，并在显示后按实得尺寸补一次 setContentBounds；
//   · 窗口标题固定 bridge-local-pc-*：执行层按这个前缀把它们排除在窗口列表和「打开/关闭了窗口」之外。

const path = require('node:path');
const indicatorWindow = require('./platform/indicator-window.cjs');

const PILL_W = 680, PILL_H = 64;   // 状态条窗口（DIP）：胶囊居中、四周留阴影；透明处鼠标穿透
const DEFAULT_IDLE_DESTROY_MS = 30_000;   // 隐藏后连续闲置 30 秒自动销毁窗口，释放多屏透明渲染进程与显存表面

function createLocalPcIndicator({
  BrowserWindow,
  screen,
  ipcMain,
  preload,
  log = () => {},
  captureVisible = false,
  idleDestroyMs = DEFAULT_IDLE_DESTROY_MS,
}) {
  const pills = new Map();       // variant('local'|'remote') → { win, ready, queue, state }
  let overlays = new Map();      // displayId → { win, ready, queue, bounds }
  let overlayWanted = false;
  let overlayState = { active: false, glow: false, tag: 'Claude' };
  let pointerDisplay = null;
  let hideTimers = new Map();
  let pillIdleTimers = new Map();
  let overlayIdleTimer = null;

  const alive = (w) => w && !w.isDestroyed();
  const protect = (w) => { if (!captureVisible) { try { w.setContentProtection(true); } catch {} } };
  const setThrottled = (w, throttled) => {
    try { if (alive(w)) w.webContents?.setBackgroundThrottling?.(Boolean(throttled)); } catch {}
  };

  function cancelOverlayIdleDestroy() {
    if (overlayIdleTimer) { clearTimeout(overlayIdleTimer); overlayIdleTimer = null; }
  }
  function scheduleOverlayIdleDestroy() {
    cancelOverlayIdleDestroy();
    if (!(idleDestroyMs > 0) || !overlays.size) return;
    overlayIdleTimer = setTimeout(() => {
      overlayIdleTimer = null;
      if (overlayWanted) return;
      for (const o of overlays.values()) { try { if (alive(o.win)) o.win.destroy(); } catch {} }
      overlays.clear();
    }, idleDestroyMs);
    overlayIdleTimer.unref?.();
  }
  function cancelPillIdleDestroy(variant) {
    const t = pillIdleTimers.get(variant);
    if (t) { clearTimeout(t); pillIdleTimers.delete(variant); }
  }
  function schedulePillIdleDestroy(variant) {
    cancelPillIdleDestroy(variant);
    if (!(idleDestroyMs > 0)) return;
    const entry = pills.get(variant);
    if (!entry || !alive(entry.win)) return;
    const timer = setTimeout(() => {
      pillIdleTimers.delete(variant);
      const cur = pills.get(variant);
      if (cur && alive(cur.win) && !cur.win.isVisible()) {
        try { cur.win.destroy(); } catch {}
        pills.delete(variant);
      }
    }, idleDestroyMs);
    timer.unref?.();
    pillIdleTimers.set(variant, timer);
  }

  function send(entry, payload) {
    if (!entry || !alive(entry.win)) return;
    if (!entry.ready) { entry.queue.push(payload); return; }
    try { entry.win.webContents.send('local-pc:indicator', payload); } catch {}
  }
  function wire(entry, file) {
    entry.win.on('page-title-updated', (e) => e.preventDefault());
    entry.win.webContents.on('did-finish-load', () => {
      entry.ready = true;
      const q = entry.queue.splice(0);
      for (const p of q) send(entry, p);
    });
    entry.win.loadFile(path.join(__dirname, file)).catch((e) => log('[local-pc] 指示器页面加载失败：' + e.message));
  }

  // —— 顶部状态条 ——
  function pillBounds(variant) {
    const area = screen.getPrimaryDisplay().workArea;
    // 本机与远程同时在：远程在上、本机在下一格
    const stack = variant === 'local' && pills.has('remote') && alive(pills.get('remote').win) ? PILL_H - 12 : 0;
    return { x: Math.round(area.x + (area.width - PILL_W) / 2), y: area.y + stack, width: PILL_W, height: PILL_H };
  }
  function ensurePill(variant) {
    let entry = pills.get(variant);
    if (entry && alive(entry.win)) return entry;
    const b = pillBounds(variant);
    const win = new BrowserWindow({
      ...b, useContentSize: true, transparent: true, backgroundColor: '#00000000', frame: false, thickFrame: false, hasShadow: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false, ...indicatorWindow.extraOptions(),
      title: variant === 'remote' ? 'bridge-local-pc-banner-remote' : 'bridge-local-pc-banner',
      webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, backgroundThrottling: false },
    });
    indicatorWindow.pinOnTop(win);
    win.setIgnoreMouseEvents(true, { forward: true });
    protect(win);
    entry = { win, ready: false, queue: [], state: null, variant };
    pills.set(variant, entry);
    wire(entry, 'local-pc-indicator.html');
    win.once('ready-to-show', () => {
      try {
        win.showInactive();
        // 防 Electron 在缩放屏上错扣边框：按申请的内容尺寸再钉一次
        const want = pillBounds(variant);
        const got = win.getContentBounds();
        if (got.width !== want.width || got.height !== want.height) win.setContentBounds(want);
      } catch {}
    });
    win.on('closed', () => { if (pills.get(variant) === entry) pills.delete(variant); });
    return entry;
  }

  // 胶囊进出时由页面通知：进来就接鼠标（点得到停止键），出去就恢复穿透
  ipcMain.on('local-pc:indicator-hover', (event, on) => {
    for (const entry of pills.values()) {
      if (alive(entry.win) && entry.win.webContents === event.sender) {
        try { entry.win.setIgnoreMouseEvents(!on, { forward: true }); } catch {}
      }
    }
  });

  // —— 每屏覆盖层 ——
  function buildOverlays() {
    const displays = screen.getAllDisplays();
    const keep = new Set(displays.map((d) => d.id));
    for (const [id, entry] of overlays) {
      if (!keep.has(id)) { try { entry.win.destroy(); } catch {} overlays.delete(id); }
    }
    for (const d of displays) {
      let entry = overlays.get(d.id);
      if (entry && alive(entry.win)) {
        if (JSON.stringify(entry.bounds) !== JSON.stringify(d.bounds)) { entry.bounds = { ...d.bounds }; try { entry.win.setBounds(d.bounds); } catch {} }
        continue;
      }
      const win = new BrowserWindow({
        ...d.bounds, transparent: true, backgroundColor: '#00000000', frame: false, thickFrame: false, hasShadow: false, roundedCorners: false,
        resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, enableLargerThanScreen: true,
        skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false, title: 'bridge-local-pc-overlay', ...indicatorWindow.extraOptions(),
        webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, backgroundThrottling: false },
      });
      indicatorWindow.pinOnTop(win);
      win.setIgnoreMouseEvents(true);
      protect(win);
      entry = { win, ready: false, queue: [], bounds: { ...d.bounds }, id: d.id };
      overlays.set(d.id, entry);
      wire(entry, 'local-pc-overlay.html');
      send(entry, { type: 'state', ...overlayState });
      win.once('ready-to-show', () => {
        if (!overlayWanted) return;
        try { win.showInactive(); win.setBounds(d.bounds); } catch {}
        // 状态条压在覆盖层上面
        for (const p of pills.values()) if (alive(p.win) && p.win.isVisible()) { try { p.win.moveTop(); } catch {} }
      });
      win.on('closed', () => { if (overlays.get(d.id) === entry) overlays.delete(d.id); });
    }
  }
  const onDisplays = () => { if (overlayWanted) buildOverlays(); };
  screen.on('display-added', onDisplays);
  screen.on('display-removed', onDisplays);
  screen.on('display-metrics-changed', onDisplays);

  // 物理像素（执行层 per-monitor DPI aware）→ DIP → 落在哪块屏、屏内坐标
  function toLocal(pt) {
    let dip = pt;
    try { if (process.platform === 'win32') dip = screen.screenToDipPoint(pt); } catch {}
    const d = screen.getDisplayNearestPoint({ x: Math.round(dip.x), y: Math.round(dip.y) });
    return { id: d.id, x: dip.x - d.bounds.x, y: dip.y - d.bounds.y };
  }
  function rectLocal(r) {
    if (!r || !(r.w > 0) || !(r.h > 0)) return null;
    let dip = { x: r.x, y: r.y, width: r.w, height: r.h };
    try { if (process.platform === 'win32') dip = screen.screenToDipRect(null, dip); } catch {}
    const d = screen.getDisplayNearestPoint({ x: Math.round(dip.x + dip.width / 2), y: Math.round(dip.y + dip.height / 2) });
    return { id: d.id, rect: { x: dip.x - d.bounds.x, y: dip.y - d.bounds.y, w: dip.width, h: dip.height } };
  }
  const overlayOf = (id) => overlays.get(id);

  // 覆盖层淡出后藏起并开启后台节流；连续闲置超时后彻底销毁释放渲染进程
  function dropOverlays() {
    if (!overlayWanted) return;
    overlayWanted = false;
    overlayState = { ...overlayState, active: false, glow: false };
    for (const o of overlays.values()) send(o, { type: 'state', ...overlayState });
    pointerDisplay = null;
    setTimeout(() => {
      if (!overlayWanted) {
        for (const o of overlays.values()) {
          try { o.win.hide(); } catch {}
          setThrottled(o.win, true);
        }
        scheduleOverlayIdleDestroy();
      }
    }, 260).unref?.();
  }

  // overlay:false＝只亮状态条、不铺全屏覆盖层（边缘微光 / Claude 指针只属于桌面操作；浏览器、文件、终端不描屏幕）
  function show({ variant = 'local', overlay = true, ...state }) {
    clearTimeout(hideTimers.get(variant));
    hideTimers.delete(variant);
    cancelPillIdleDestroy(variant);
    const entry = ensurePill(variant);
    setThrottled(entry.win, false);
    const next = { type: 'state', variant, ...state };
    if (JSON.stringify(entry.state) !== JSON.stringify(next)) { entry.state = next; send(entry, next); }
    if (entry.ready && !entry.win.isVisible()) { try { entry.win.showInactive(); entry.win.moveTop(); } catch {} }
    if (variant === 'local' && !overlay) dropOverlays();
    else if (variant === 'local') {
      cancelOverlayIdleDestroy();
      overlayWanted = true;
      const os = { type: 'state', active: true, glow: state.mode === 'control', tag: state.tag || 'Claude' };
      const changed = JSON.stringify(os) !== JSON.stringify({ type: 'state', ...overlayState });
      overlayState = { active: os.active, glow: os.glow, tag: os.tag };
      buildOverlays();
      for (const o of overlays.values()) {
        setThrottled(o.win, false);
        if (changed) send(o, os);
        if (o.ready && !o.win.isVisible()) { try { o.win.showInactive(); o.win.setBounds(o.bounds); } catch {} }
      }
      for (const p of pills.values()) if (alive(p.win) && p.win.isVisible()) { try { p.win.moveTop(); } catch {} }
    }
  }

  function setAction(text, variant = 'local') {
    const entry = pills.get(variant);
    if (!entry) return;
    if (entry.state) entry.state = { ...entry.state, action: text };
    send(entry, { type: 'action', text });
  }

  // 淡出后再藏窗口并节流；短时间复用秒出，长时间闲置自动销毁归还内存
  function hide(variant = 'local') {
    const entry = pills.get(variant);
    if (entry) send(entry, { type: 'hide' });
    if (variant === 'local') {
      overlayWanted = false;
      overlayState = { ...overlayState, active: false, glow: false };
      for (const o of overlays.values()) send(o, { type: 'state', ...overlayState });
      pointerDisplay = null;
    }
    clearTimeout(hideTimers.get(variant));
    const timer = setTimeout(() => {
      hideTimers.delete(variant);
      if (entry && alive(entry.win)) {
        try { entry.win.hide(); } catch {}
        setThrottled(entry.win, true);
        entry.state = null;
        send(entry, { type: 'reset' });
        schedulePillIdleDestroy(variant);
      }
      if (variant === 'local' && !overlayWanted) {
        for (const o of overlays.values()) {
          try { o.win.hide(); } catch {}
          setThrottled(o.win, true);
        }
        scheduleOverlayIdleDestroy();
      }
    }, 260);
    timer.unref?.();
    hideTimers.set(variant, timer);
  }

  // 执行层的实时事件（物理像素）→ 对应屏幕的覆盖层；label＝控件高亮旁的说明（「切换『同意』」），由 main 按动作翻好
  function event(evt, label) {
    if (!overlayWanted || !evt) return;
    switch (evt.evt) {
      case 'move': {
        const to = toLocal(evt.to);
        const from = evt.from ? toLocal(evt.from) : null;
        if (pointerDisplay != null && pointerDisplay !== to.id) send(overlayOf(pointerDisplay), { type: 'leave' });
        pointerDisplay = to.id;
        send(overlayOf(to.id), { type: 'move', to: { x: to.x, y: to.y }, from: from && from.id === to.id ? { x: from.x, y: from.y } : null, ms: Number(evt.ms) || 0 });
        break;
      }
      case 'drag': {
        // 拖拽：指针从起点滑到终点
        const to = toLocal(evt.to), from = toLocal(evt.from);
        if (pointerDisplay != null && pointerDisplay !== to.id) send(overlayOf(pointerDisplay), { type: 'leave' });
        pointerDisplay = to.id;
        send(overlayOf(to.id), { type: 'move', to: { x: to.x, y: to.y }, from: from.id === to.id ? { x: from.x, y: from.y } : null, ms: 420 });
        break;
      }
      case 'click': case 'scroll': {
        const p = toLocal(evt);
        send(overlayOf(p.id), { type: evt.evt, x: p.x, y: p.y, button: evt.button, count: evt.count, amount: evt.amount });
        break;
      }
      case 'type': case 'key': case 'target': case 'shot': {
        const r = rectLocal(evt.rect);
        const id = r ? r.id : pointerDisplay ?? screen.getPrimaryDisplay().id;
        const note = evt.evt === 'target' ? (label || evt.name || undefined) : undefined;
        send(overlayOf(id), { type: evt.evt, rect: r ? r.rect : null, text: evt.text, password: evt.password, length: evt.length, keys: evt.keys, label: note });
        break;
      }
    }
  }

  // 本机状态条在屏幕上的物理矩形：执行层拒绝把点击落在这里（停止键就在里面）
  function guard() {
    const entry = pills.get('local');
    if (!entry || !alive(entry.win) || !entry.win.isVisible()) return null;
    try {
      const b = entry.win.getContentBounds();
      const phys = process.platform === 'win32' ? screen.dipToScreenRect(entry.win, b) : b;
      return { rect: [phys.x, phys.y, phys.width, phys.height], hwnd: indicatorWindow.windowHandle(entry.win) };
    } catch { return null; }
  }

  function dispose() {
    for (const t of hideTimers.values()) clearTimeout(t);
    hideTimers.clear();
    for (const t of pillIdleTimers.values()) clearTimeout(t);
    pillIdleTimers.clear();
    cancelOverlayIdleDestroy();
    for (const e of [...pills.values(), ...overlays.values()]) { try { e.win.destroy(); } catch {} }
    pills.clear(); overlays.clear();
    screen.removeListener('display-added', onDisplays);
    screen.removeListener('display-removed', onDisplays);
    screen.removeListener('display-metrics-changed', onDisplays);
  }

  return {
    show,
    hide,
    setAction,
    event,
    guard,
    dispose,
    stats: () => ({ pills: pills.size, overlays: overlays.size }),
  };
}

module.exports = { createLocalPcIndicator, PILL_W, PILL_H };
