'use strict';

// macOS 微信式框选就地标记截图（纯客户端，不改 web/src，不落盘）：
//   1. 先通过 desktopCapturer 抓光标所在显示器原分辨率整屏图冻结画面；
//      不可用或抓取失败时返回 { fallback: true }，由调用方无缝回退 /usr/sbin/screencapture -i -c -x；
//   2. 在该显示器上铺全屏、screen-saver 置顶、setContentProtection(true) 的覆盖窗：
//      支持选区拖拽、8 控制点调大小、内部拖动、实时显示物理像素「宽 × 高」、
//      微信风工具栏（矩形 / 箭头 / 自动递增序号 ①②③… / 5 色 / 撤销 ⌘Z / 取消 Esc / 完成 Enter 或双击）；
//   3. 确认后按物理像素裁剪冻结图并等比合成标记（Retina 2x 清晰不糊），写入剪贴板，
//      交回 mac-screenshot.cjs 恢复窗口并走既有 deliverToWindow（含查看器自动关闭与直贴）。
// 非 macOS 一律不注册 IPC、全部空操作。

const path = require('node:path');
const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');
const indicatorWindow = require('./indicator-window.cjs');
const scrollCapture = require('./mac-scroll-capture.cjs');

const MENU = 'mac-menu';
const mt = (zh, p) => i18n.tc(MENU, zh, p);

const OVERLAY_HTML = path.join(__dirname, 'mac-annotate-overlay.html');
const PRELOAD_PATH = path.join(__dirname, 'mac-annotate-preload.cjs');
const MIN_SELECTION_SIZE = 10;
const READY_FALLBACK_MS = 400;

/** 微信式五色板（默认红色）。 */
const ANNOTATE_COLORS = Object.freeze([
  { id: 'red', hex: '#ef4444', textHex: '#ffffff' },
  { id: 'yellow', hex: '#facc15', textHex: '#111827' },
  { id: 'green', hex: '#22c55e', textHex: '#ffffff' },
  { id: 'blue', hex: '#3b82f6', textHex: '#ffffff' },
  { id: 'white', hex: '#ffffff', textHex: '#111827' },
]);

/**
 * 将覆盖窗本地 DIP 选区换算为物理像素裁剪矩形（兼容 Retina scaleFactor 与菜单栏/刘海 overlayBounds 偏移）。
 * 小于 MIN_SELECTION_SIZE 返回 null。
 */
function overlayRectToPhysicalCrop(localRect, display, overlayBounds = null, imageSize = null) {
  if (!localRect || !display || !display.bounds) return null;
  const db = display.bounds;
  const dw = Math.max(1, Math.round(Number(db.width) || 0));
  const dh = Math.max(1, Math.round(Number(db.height) || 0));
  const dx = Math.round(Number(db.x) || 0);
  const dy = Math.round(Number(db.y) || 0);
  const ox = overlayBounds ? Math.round(Number(overlayBounds.x) || 0) : dx;
  const oy = overlayBounds ? Math.round(Number(overlayBounds.y) || 0) : dy;
  const offX = ox - dx;
  const offY = oy - dy;

  const rawX = (Number(localRect.x) || 0) + offX;
  const rawY = (Number(localRect.y) || 0) + offY;
  const lx1 = Math.max(0, Math.min(dw, Math.round(rawX)));
  const ly1 = Math.max(0, Math.min(dh, Math.round(rawY)));
  const lx2 = Math.max(lx1, Math.min(dw, Math.round(rawX + (Number(localRect.width) || 0))));
  const ly2 = Math.max(ly1, Math.min(dh, Math.round(rawY + (Number(localRect.height) || 0))));
  const width = lx2 - lx1;
  const height = ly2 - ly1;
  if (width < MIN_SELECTION_SIZE || height < MIN_SELECTION_SIZE) return null;

  const sf = Number(display.scaleFactor) > 0 ? Number(display.scaleFactor) : 1;
  const imageWidth = Math.max(1, Math.round(Number(imageSize?.width) || dw * sf));
  const imageHeight = Math.max(1, Math.round(Number(imageSize?.height) || dh * sf));
  const scaleX = imageWidth / dw;
  const scaleY = imageHeight / dh;

  const px = Math.max(0, Math.min(imageWidth - 1, Math.round(lx1 * scaleX)));
  const py = Math.max(0, Math.min(imageHeight - 1, Math.round(ly1 * scaleY)));
  const pw = Math.max(1, Math.min(imageWidth - px, Math.round(width * scaleX)));
  const ph = Math.max(1, Math.min(imageHeight - py, Math.round(height * scaleY)));

  return {
    local: { x: lx1, y: ly1, width, height },
    overlay: { x: lx1 - offX, y: ly1 - offY, width, height },
    global: { x: dx + lx1, y: dy + ly1, width, height },
    physical: { x: px, y: py, width: pw, height: ph },
    scaleX,
    scaleY,
    imageWidth,
    imageHeight,
    offsetX: offX,
    offsetY: offY,
  };
}

/** 计算工具栏在覆盖窗内的落位：优先选区下方右对齐，放不下翻上方，全屏选区放选区内部底右。 */
function computeToolbarPosition(rect, viewportW, viewportH, {
  width = 340,
  height = 42,
  gap = 8,
  pad = 8,
} = {}) {
  const vw = Math.max(1, Math.round(Number(viewportW) || 1440));
  const vh = Math.max(1, Math.round(Number(viewportH) || 900));
  const w = Math.min(width, Math.max(200, vw - pad * 2));
  const h = height;
  const rx = Number(rect?.x) || 0;
  const ry = Number(rect?.y) || 0;
  const rw = Number(rect?.width) || 0;
  const rh = Number(rect?.height) || 0;

  const rightAligned = rx + rw - w;
  const x = Math.round(Math.max(pad, Math.min(vw - w - pad, rightAligned)));
  const belowY = Math.round(ry + rh + gap);
  const aboveY = Math.round(ry - h - gap);
  let y;
  let placement;
  if (belowY + h <= vh - pad) {
    y = belowY;
    placement = 'below';
  } else if (aboveY >= pad) {
    y = aboveY;
    placement = 'above';
  } else {
    y = Math.round(Math.max(pad, Math.min(vh - h - pad, ry + rh - h - gap)));
    placement = 'inside';
  }
  return { x, y, width: w, height: h, placement };
}

/** 纯逻辑标记栈：管理矩形、箭头、自动递增数字序号（撤销序号自动回退计数）。 */
function createAnnotationState() {
  const items = [];
  const nextNumber = () => items.reduce((m, it) => (it.type === 'number' ? Math.max(m, Number(it.num) || 0) : m), 0) + 1;
  return {
    nextNumber,
    add(raw) {
      if (!raw || typeof raw !== 'object') return null;
      if (raw.type !== 'rect' && raw.type !== 'arrow' && raw.type !== 'number') return null;
      const item = { ...raw };
      if (item.type === 'number') {
        item.num = Number(item.num) > 0 ? Math.floor(Number(item.num)) : nextNumber();
      }
      if (!item.color) item.color = ANNOTATE_COLORS[0].hex;
      items.push(item);
      return item;
    },
    undo() {
      return items.length ? items.pop() : null;
    },
    canUndo: () => items.length > 0,
    getItems: () => items.map((it) => ({ ...it })),
    clear() { items.length = 0; },
  };
}

/** 解析 #rrggbb 为 BGRA 四元组。 */
function parseHexColorBgra(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return [68, 68, 239, 255]; // 默认 #ef4444
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return [b, g, r, 255];
}

/**
 * 纯 JS 物理像素 BGRA 裁剪与标记合成（主进程兜底 & 单测像素级验证）：
 *   · 先从整屏物理 BGRA 位图裁出 cropRect；
 *   · 将覆盖窗坐标系的矩形 / 箭头 / 实心序号圆按 (scaleX, scaleY) 精确光栅化到物理裁剪图上。
 */
function compositeAnnotatedBitmap(bitmapBuf, fullWidth, fullHeight, cropRect, annotations = [], {
  scaleX = 1,
  scaleY = 1,
  offsetX = 0,
  offsetY = 0,
} = {}) {
  const cropped = scrollCapture.cropBitmapRegion(bitmapBuf, fullWidth, fullHeight, cropRect);
  const { width, height, data } = cropped;
  if (!Array.isArray(annotations) || !annotations.length) return cropped;

  const scale = Math.max(1, (scaleX + scaleY) / 2);
  const strokePx = Math.max(2, Math.round(3 * scale));

  const setPx = (x, y, bgra) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
    const p = (iy * width + ix) * 4;
    data[p] = bgra[0];
    data[p + 1] = bgra[1];
    data[p + 2] = bgra[2];
    data[p + 3] = bgra[3];
  };

  const fillDisc = (cx, cy, r, bgra) => {
    const r2 = r * r;
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(width - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(height - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y += 1) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x += 1) {
        const dx = x - cx;
        if (dx * dx + dy * dy <= r2) setPx(x, y, bgra);
      }
    }
  };

  const drawSegment = (x1, y1, x2, y2, thickness, bgra) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
    const rad = Math.max(1, thickness / 2);
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      fillDisc(x1 + dx * t, y1 + dy * t, rad, bgra);
    }
  };

  const toLocalX = (ox) => (Number(ox) + offsetX) * scaleX - cropRect.x;
  const toLocalY = (oy) => (Number(oy) + offsetY) * scaleY - cropRect.y;

  for (const ann of annotations) {
    if (!ann || typeof ann !== 'object') continue;
    const bgra = parseHexColorBgra(ann.color);
    if (ann.type === 'rect') {
      const x1 = Math.round(toLocalX(ann.x));
      const y1 = Math.round(toLocalY(ann.y));
      const x2 = Math.round(toLocalX((Number(ann.x) || 0) + (Number(ann.width) || 0)));
      const y2 = Math.round(toLocalY((Number(ann.y) || 0) + (Number(ann.height) || 0)));
      const lx = Math.min(x1, x2);
      const rx = Math.max(x1, x2);
      const ty = Math.min(y1, y2);
      const by = Math.max(y1, y2);
      for (let t = 0; t < strokePx; t += 1) {
        for (let x = lx; x <= rx; x += 1) {
          setPx(x, ty + t, bgra);
          setPx(x, by - t, bgra);
        }
        for (let y = ty; y <= by; y += 1) {
          setPx(lx + t, y, bgra);
          setPx(rx - t, y, bgra);
        }
      }
    } else if (ann.type === 'arrow') {
      const x1 = toLocalX(ann.x1);
      const y1 = toLocalY(ann.y1);
      const x2 = toLocalX(ann.x2);
      const y2 = toLocalY(ann.y2);
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(10, Math.round(14 * scale));
      const wing = Math.PI / 6;
      const sx2 = x2 - Math.cos(angle) * (headLen * 0.65);
      const sy2 = y2 - Math.sin(angle) * (headLen * 0.65);
      drawSegment(x1, y1, sx2, sy2, strokePx, bgra);
      const lx = x2 - headLen * Math.cos(angle - wing);
      const ly = y2 - headLen * Math.sin(angle - wing);
      const rx = x2 - headLen * Math.cos(angle + wing);
      const ry = y2 - headLen * Math.sin(angle + wing);
      drawSegment(x2, y2, lx, ly, Math.max(2, strokePx * 0.8), bgra);
      drawSegment(x2, y2, rx, ry, Math.max(2, strokePx * 0.8), bgra);
      drawSegment(lx, ly, rx, ry, Math.max(2, strokePx * 0.8), bgra);
    } else if (ann.type === 'number') {
      const cx = toLocalX(ann.x);
      const cy = toLocalY(ann.y);
      const radius = Math.max(8, Math.round(13 * scale));
      fillDisc(cx, cy, radius, bgra);
    }
  }

  return cropped;
}

/** 构造覆盖窗所需的本地化界面文案（纯数据，便于英文完整性测试）。 */
function annotateLabels() {
  return {
    selectHint: mt('拖选截图区域 · Esc 或右键取消'),
    rect: mt('矩形'),
    arrow: mt('箭头'),
    number: mt('序号'),
    undo: mt('撤销（⌘Z）'),
    cancel: mt('取消（Esc）'),
    done: mt('完成（Enter）'),
    colors: {
      red: mt('红色'),
      yellow: mt('黄色'),
      green: mt('绿色'),
      blue: mt('蓝色'),
      white: mt('白色'),
    },
  };
}

const noopAnnotateCapture = () => ({
  canCapture: () => false,
  capture: async () => ({ ok: false, fallback: false, reason: 'unsupported' }),
  isActive: () => false,
  cancel: () => {},
});

function createMacAnnotateCapture({
  app = null,
  BrowserWindow,
  ipcMain,
  clipboard,
  nativeImage,
  getScreen = () => null,
  getDesktopCapturer = () => null,
  log = () => {},
  platform = process.platform,
  readyFallbackMs = READY_FALLBACK_MS,
} = {}) {
  if (!shell.isMac(platform)) return noopAnnotateCapture();

  let activeSession = null;
  let ipcRegistered = false;

  const alive = (w) => Boolean(w) && !(typeof w.isDestroyed === 'function' && w.isDestroyed());

  function ensureIpc() {
    if (ipcRegistered || !ipcMain || typeof ipcMain.on !== 'function') return;
    ipcRegistered = true;
    ipcMain.on('mac-annotate:ready', (e) => {
      if (!activeSession || !alive(activeSession.overlayWin) || activeSession.overlayWin.webContents !== e.sender) return;
      activeSession.onReady();
    });
    ipcMain.on('mac-annotate:confirm', (e, payload) => {
      if (!activeSession || !alive(activeSession.overlayWin) || activeSession.overlayWin.webContents !== e.sender) return;
      activeSession.onConfirm(payload);
    });
    ipcMain.on('mac-annotate:cancel', (e) => {
      if (!activeSession || !alive(activeSession.overlayWin) || activeSession.overlayWin.webContents !== e.sender) return;
      activeSession.onCancel();
    });
  }

  async function capture({ targetWin = null } = {}) {
    if (activeSession) return { ok: false, fallback: false, reason: 'busy' };
    const screenMod = typeof getScreen === 'function' ? getScreen() : getScreen;
    const dc = typeof getDesktopCapturer === 'function' ? getDesktopCapturer() : getDesktopCapturer;
    if (!BrowserWindow || !screenMod || !dc || typeof dc.getSources !== 'function' || !nativeImage) {
      return { ok: false, fallback: true, reason: 'desktopCapturer-unavailable' };
    }

    // 1. 抓取光标所在显示器整屏原分辨率冻结图
    let display = null;
    let allDisplays = [];
    let frozenThumb = null;
    let imgSize = null;
    let pngBuf = null;
    try {
      const pt = typeof screenMod.getCursorScreenPoint === 'function' ? screenMod.getCursorScreenPoint() : { x: 0, y: 0 };
      allDisplays = typeof screenMod.getAllDisplays === 'function' ? screenMod.getAllDisplays() : [];
      display = typeof screenMod.getDisplayNearestPoint === 'function'
        ? screenMod.getDisplayNearestPoint(pt)
        : (typeof screenMod.getPrimaryDisplay === 'function' ? screenMod.getPrimaryDisplay() : allDisplays[0]);
      if (!display || !display.bounds) {
        return { ok: false, fallback: true, reason: 'no-display' };
      }
      const sf = Number(display.scaleFactor) > 0 ? Number(display.scaleFactor) : 1;
      const thumbSize = {
        width: Math.max(1, Math.round(display.bounds.width * sf)),
        height: Math.max(1, Math.round(display.bounds.height * sf)),
      };
      const sources = await dc.getSources({ types: ['screen'], thumbnailSize: thumbSize });
      const src = scrollCapture.matchDisplaySource(sources, display, allDisplays);
      frozenThumb = src && src.thumbnail;
      if (!frozenThumb || (typeof frozenThumb.isEmpty === 'function' && frozenThumb.isEmpty())) {
        return { ok: false, fallback: true, reason: 'empty-thumbnail' };
      }
      imgSize = typeof frozenThumb.getSize === 'function' ? frozenThumb.getSize() : thumbSize;
      if (!imgSize || !(imgSize.width > 0) || !(imgSize.height > 0)) {
        return { ok: false, fallback: true, reason: 'invalid-thumbnail-size' };
      }
      pngBuf = typeof frozenThumb.toPNG === 'function' ? frozenThumb.toPNG() : null;
      if (!pngBuf || !pngBuf.length) {
        // 允许单测假 nativeImage 只提供 toBitmap 而不实现 toPNG
        const bmp = typeof frozenThumb.toBitmap === 'function' ? frozenThumb.toBitmap() : null;
        if (!bmp || bmp.length < imgSize.width * imgSize.height * 4) {
          return { ok: false, fallback: true, reason: 'empty-png' };
        }
      }
    } catch (error) {
      log('[mac-annotate] desktopCapturer 抓屏失败：' + (error?.message || error));
      return { ok: false, fallback: true, reason: String(error?.message || error) };
    }

    ensureIpc();

    return await new Promise((resolve) => {
      let finished = false;
      let shown = false;
      let readyTimer = null;
      let overlayWin = null;
      let overlayBounds = { ...display.bounds };

      const clearReadyTimer = () => {
        if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
      };

      const showOverlay = () => {
        if (finished || shown || !alive(overlayWin)) return;
        shown = true;
        clearReadyTimer();
        // 隐藏 Bridge 窗口后系统会把焦点切给别的应用；这里只激活覆盖窗，确保首次按 Esc/Enter/⌘Z 立刻生效
        try { app?.focus?.({ steal: true }); } catch { try { app?.focus?.(); } catch {} }
        try { overlayWin.show(); } catch {}
        try { overlayWin.focus(); } catch {}
        try { overlayWin.webContents?.focus?.(); } catch {}
      };

      const finish = (result) => {
        if (finished) return;
        finished = true;
        activeSession = null;
        clearReadyTimer();
        const winToDestroy = overlayWin;
        overlayWin = null;
        if (alive(winToDestroy)) {
          try { winToDestroy.destroy(); } catch {}
        }
        frozenThumb = null;
        pngBuf = null;
        resolve(result);
      };

      const handleConfirm = (payload) => {
        if (finished) return;
        try {
          if (alive(overlayWin) && typeof overlayWin.getBounds === 'function') {
            try { overlayBounds = overlayWin.getBounds(); } catch {}
          }
          const mapped = overlayRectToPhysicalCrop(payload?.rect, display, overlayBounds, imgSize);
          if (!mapped) {
            finish({ ok: false, cancelled: true, reason: 'too-small' });
            return;
          }
          const annotations = Array.isArray(payload?.annotations) ? payload.annotations : [];
          let outImg = null;

          // 优先采用覆盖窗物理像素 canvas 导出的无损 PNG（Retina 清晰文字与抗锯齿矢量）
          if (typeof payload?.pngBase64 === 'string' && payload.pngBase64.length > 0
            && typeof nativeImage.createFromBuffer === 'function') {
            const rawPng = Buffer.from(payload.pngBase64, 'base64');
            if (rawPng.length > 0) {
              outImg = nativeImage.createFromBuffer(rawPng);
            }
          }

          // 若未提供渲染端 PNG（或单测无真实 canvas），直接在主进程按物理像素裁剪并合成 BGRA
          if (!outImg || (typeof outImg.isEmpty === 'function' && outImg.isEmpty())) {
            const fullBmp = typeof frozenThumb?.toBitmap === 'function' ? frozenThumb.toBitmap() : null;
            if (!fullBmp || fullBmp.length < imgSize.width * imgSize.height * 4) {
              finish({ ok: false, reason: 'compose-failed' });
              return;
            }
            const composed = compositeAnnotatedBitmap(
              fullBmp,
              imgSize.width,
              imgSize.height,
              mapped.physical,
              annotations,
              {
                scaleX: mapped.scaleX,
                scaleY: mapped.scaleY,
                offsetX: mapped.offsetX,
                offsetY: mapped.offsetY,
              },
            );
            outImg = nativeImage.createFromBitmap(composed.data, { width: composed.width, height: composed.height });
          }

          if (!outImg || (typeof outImg.isEmpty === 'function' && outImg.isEmpty())) {
            finish({ ok: false, reason: 'empty-output' });
            return;
          }

          const outSize = typeof outImg.getSize === 'function' ? outImg.getSize() : mapped.physical;
          clipboard?.writeImage?.(outImg);
          log(`[mac-annotate] 框选完成 size=${outSize.width}x${outSize.height} annotations=${annotations.length}`);
          finish({
            ok: true,
            width: outSize.width,
            height: outSize.height,
            annotationCount: annotations.length,
            targetWin,
          });
        } catch (error) {
          log('[mac-annotate] 合成截图失败：' + (error?.message || error));
          finish({ ok: false, reason: String(error?.message || error) });
        }
      };

      activeSession = {
        get overlayWin() { return overlayWin; },
        onReady: showOverlay,
        onConfirm: handleConfirm,
        onCancel: () => finish({ ok: false, cancelled: true, reason: 'cancelled' }),
      };

      try {
        overlayWin = new BrowserWindow({
          ...display.bounds,
          transparent: true,
          backgroundColor: '#00000000',
          frame: false,
          hasShadow: false,
          roundedCorners: false,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          enableLargerThanScreen: true,
          skipTaskbar: true,
          alwaysOnTop: true,
          focusable: true,
          show: false,
          title: 'bridge-annotate-overlay',
          ...indicatorWindow.extraOptions(platform),
          webPreferences: {
            preload: PRELOAD_PATH,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        indicatorWindow.pinOnTop(overlayWin, platform);
        try { overlayWin.setBounds?.(display.bounds); } catch {}
        try { overlayWin.setContentProtection(true); } catch {}
        if (typeof overlayWin.getBounds === 'function') {
          try { overlayBounds = overlayWin.getBounds(); } catch {}
        }

        overlayWin.on('closed', () => {
          if (!finished) finish({ ok: false, cancelled: true, reason: 'overlay-closed' });
        });
        // 拦截 ⌘Z 防止被 macOS 原生「编辑 › 撤销」菜单吞掉，直接转发给覆盖窗撤销上一条标记
        overlayWin.webContents.on?.('before-input-event', (event, input) => {
          if (input?.type !== 'keyDown') return;
          const key = String(input.key || '').toLowerCase();
          if ((input.meta || input.control) && !input.shift && !input.alt && key === 'z') {
            event.preventDefault();
            try { overlayWin.webContents.send('mac-annotate:undo'); } catch {}
          }
        });
        overlayWin.webContents.once('did-finish-load', () => {
          if (finished || !alive(overlayWin)) return;
          if (typeof overlayWin.getBounds === 'function') {
            try { overlayBounds = overlayWin.getBounds(); } catch {}
          }
          const pngDataUrl = pngBuf && pngBuf.length
            ? ('data:image/png;base64,' + pngBuf.toString('base64'))
            : '';
          try {
            overlayWin.webContents.send('mac-annotate:init', {
              pngDataUrl,
              displayBounds: { ...display.bounds },
              overlayBounds: { ...overlayBounds },
              scaleFactor: Number(display.scaleFactor) > 0 ? Number(display.scaleFactor) : 1,
              imageWidth: imgSize.width,
              imageHeight: imgSize.height,
              minSize: MIN_SELECTION_SIZE,
              colors: ANNOTATE_COLORS,
              labels: annotateLabels(),
            });
          } catch {}
          if (readyFallbackMs > 0) {
            readyTimer = setTimeout(showOverlay, readyFallbackMs);
            readyTimer.unref?.();
          } else {
            showOverlay();
          }
        });
        overlayWin.loadFile(OVERLAY_HTML).catch((err) => {
          log('[mac-annotate] 覆盖窗加载失败：' + (err?.message || err));
          finish({ ok: false, fallback: true, reason: 'overlay-load-failed' });
        });
      } catch (error) {
        log('[mac-annotate] 创建覆盖窗失败：' + (error?.message || error));
        finish({ ok: false, fallback: true, reason: String(error?.message || error) });
      }
    });
  }

  function canCapture() {
    try {
      const screenMod = typeof getScreen === 'function' ? getScreen() : getScreen;
      const dc = typeof getDesktopCapturer === 'function' ? getDesktopCapturer() : getDesktopCapturer;
      return Boolean(BrowserWindow && screenMod && dc && typeof dc.getSources === 'function' && nativeImage);
    } catch {
      // getter 抛错时仍交给 capture() 走统一的日志与回退分支
      return true;
    }
  }

  return {
    canCapture,
    capture,
    isActive: () => Boolean(activeSession),
    cancel: () => { activeSession?.onCancel?.(); },
  };
}

module.exports = {
  OVERLAY_HTML,
  PRELOAD_PATH,
  MIN_SELECTION_SIZE,
  ANNOTATE_COLORS,
  overlayRectToPhysicalCrop,
  computeToolbarPosition,
  createAnnotationState,
  parseHexColorBgra,
  compositeAnnotatedBitmap,
  annotateLabels,
  createMacAnnotateCapture,
};
