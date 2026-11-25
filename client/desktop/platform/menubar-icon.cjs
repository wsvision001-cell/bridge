'use strict';

// macOS 菜单栏图标（模板图）与菜单栏面板状态头的应用标记，全部用代码画：月桥——一道拱、一条水面、一道渐隐的倒影，
// 与 ink.js 的应用图标同一套几何。零依赖：超采样覆盖率抗锯齿 + badge-icon.cjs 的 PNG 编码器。
//
// 模板图只有黑色 + 透明度，菜单栏的深浅色、按下高亮由系统自己上色。16pt 下照搬大图标的线宽会糊成一团，
// 所以小尺寸单独定了一套「光学尺寸」：拱 2pt、水面 1pt 且落在整像素上（1x / 2x 都是实线不发虚），倒影 1pt 渐隐。
//
// 生成提交用的 PNG：node client/desktop/platform/menubar-icon.cjs（写进同目录的 menubar/）。单测会核对提交的文件与这里画出的逐字节一致。

const path = require('node:path');
const fs = require('node:fs');
const { pngRgba } = require('../badge-icon.cjs');

const DIR = path.join(__dirname, 'menubar');
const SS = 8;   // 每像素 8×8 个采样点

// ── 形状（坐标单位由调用方定，y 向下）──
const clamp01 = (v) => Math.max(0, Math.min(1, v));
function segDist(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const k = clamp01(((px - x0) * dx + (py - y0) * dy) / (dx * dx + dy * dy || 1));
  return Math.hypot(px - (x0 + k * dx), py - (y0 + k * dy));
}
const capsule = (x0, y0, x1, y1, w) => (x, y) => segDist(x, y, x0, y0, x1, y1) <= w / 2;
const disc = (cx, cy, r) => (x, y) => Math.hypot(x - cx, y - cy) <= r;
/** 圆弧描边：角度按 y 向下量（0 = 右，π/2 = 正下）；from..to 顺时针；round = 圆头。 */
function arcStroke(cx, cy, r, w, from, to, round = false) {
  const ends = round
    ? [[cx + r * Math.cos(from), cy + r * Math.sin(from)], [cx + r * Math.cos(to), cy + r * Math.sin(to)]]
    : [];
  return (x, y) => {
    const d = Math.hypot(x - cx, y - cy);
    if (Math.abs(d - r) <= w / 2) {
      let a = Math.atan2(y - cy, x - cx);
      while (a < from) a += Math.PI * 2;
      if (a <= to) return true;
    }
    return ends.some(([ex, ey]) => Math.hypot(x - ex, y - ey) <= w / 2);
  };
}
function roundRect(x0, y0, w, h, r) {
  return (x, y) => {
    if (x < x0 || y < y0 || x > x0 + w || y > y0 + h) return false;
    const qx = Math.max(x0 + r - x, 0, x - (x0 + w - r));
    const qy = Math.max(y0 + r - y, 0, y - (y0 + h - r));
    return qx * qx + qy * qy <= r * r;
  };
}

/**
 * 逐像素超采样、按层叠加（source-over），回 RGBA。
 * layers: [{ hit(x,y), color: [r,g,b,a] | (x,y)=>[r,g,b,a] }]；unit = 每像素多少个坐标单位。
 */
function raster(width, height, unit, layers) {
  const out = Buffer.alloc(width * height * 4);
  const n = SS * SS;
  for (let py = 0; py < height; py += 1) {
    for (let px = 0; px < width; px += 1) {
      let sr = 0, sg = 0, sb = 0, sa = 0;
      for (let j = 0; j < SS; j += 1) {
        for (let i = 0; i < SS; i += 1) {
          const x = (px + (i + 0.5) / SS) * unit;
          const y = (py + (j + 0.5) / SS) * unit;
          let r = 0, g = 0, b = 0, a = 0;   // 预乘
          for (const layer of layers) {
            if (!layer.hit(x, y)) continue;
            const c = typeof layer.color === 'function' ? layer.color(x, y) : layer.color;
            const la = c[3];
            r = c[0] * la + r * (1 - la);
            g = c[1] * la + g * (1 - la);
            b = c[2] * la + b * (1 - la);
            a = la + a * (1 - la);
          }
          sr += r; sg += g; sb += b; sa += a;
        }
      }
      const o = (py * width + px) * 4;
      const alpha = sa / n;
      out[o + 3] = Math.round(alpha * 255);
      if (sa > 0) {
        out[o] = Math.round(sr / sa);
        out[o + 1] = Math.round(sg / sa);
        out[o + 2] = Math.round(sb / sa);
      }
    }
  }
  return out;
}

// ── 菜单栏模板图（16×16pt）──
// 水面中心线落在 y=8.5（1x 正好占满第 8 行像素）；半径 4.5 让拱顶的上下沿也落在整像素上（1x 下最显眼的那道横边不发虚）。
// 拱与倒影同心同半径；有提问时右上角加一颗小点（离拱留出 1pt 以上的缝）。
const TEMPLATE = Object.freeze({
  size: 16,
  cx: 8, cy: 8.5, r: 4.5,
  arch: 2, line: 1, lineFrom: 1.5, lineTo: 14.5,
  reflection: 1, reflectionGap: 0.75, reflectionAlpha: [0.6, 0.22],
  dot: { cx: 14, cy: 2.4, r: 1.6 },
});

function templateLayers({ attention = false } = {}) {
  const g = TEMPLATE;
  const ink = (a) => [0, 0, 0, a];
  // 倒影从水面下 reflectionGap 处起笔（加上两边的半线宽与圆头），不和水面粘成一片
  const lift = g.line / 2 + g.reflectionGap + g.reflection / 2;
  const a0 = Math.asin(Math.min(1, lift / g.r));
  const [top, bottom] = g.reflectionAlpha;
  const depth = g.r + g.reflection / 2;
  const layers = [
    { hit: arcStroke(g.cx, g.cy, g.r, g.reflection, a0, Math.PI - a0, true), color: (x, y) => ink(top + (bottom - top) * clamp01((y - g.cy) / depth)) },
    { hit: arcStroke(g.cx, g.cy, g.r, g.arch, Math.PI, Math.PI * 2), color: ink(1) },
    { hit: capsule(g.lineFrom, g.cy, g.lineTo, g.cy, g.line), color: ink(1) },
  ];
  if (attention) layers.push({ hit: disc(g.dot.cx, g.dot.cy, g.dot.r), color: ink(1) });
  return layers;
}

/** 模板图的 RGBA（scale = 1 / 2 对应 @1x / @2x）。 */
function drawTemplate({ scale = 1, attention = false } = {}) {
  const size = TEMPLATE.size * scale;
  return { width: size, height: size, rgba: raster(size, size, 1 / scale, templateLayers({ attention })) };
}
function templatePng(opts = {}) {
  const { width, height, rgba } = drawTemplate(opts);
  return pngRgba(width, height, rgba);
}

// ── 面板状态头的应用标记：照 ink.js 的应用图标（52 单位画布，墨色渐变圆角底 + 象牙月桥 + 一圈极淡的亮边）──
const IVORY = [0xf3, 0xee, 0xe4];
function tileLayers() {
  const k = 0.65, o = -9.1;   // ink.js 的 translate(-9.1 -9.1) scale(.65)
  const X = (v) => v * k + o;
  const top = [0x28, 0x25, 0x21], bottom = [0x0f, 0x0e, 0x0c];
  const mix = (t) => top.map((c, i) => c + (bottom[i] - c) * clamp01(t));
  const outer = roundRect(0, 0, 52, 52, 11.6);
  const inner = roundRect(1, 1, 50, 50, 10.6);
  const cx = X(54), cy = X(55), r = 19 * k;
  const a0 = Math.asin(3.625 / 19);
  return [
    { hit: outer, color: (_x, y) => [...mix(y / 52), 1] },
    { hit: (x, y) => outer(x, y) && !inner(x, y), color: [255, 255, 255, 0.08] },
    { hit: arcStroke(cx, cy, r, 2.8 * k, a0, Math.PI - a0, true), color: (_x, y) => [...IVORY, 0.58 + (0.12 - 0.58) * clamp01((y - cy) / (20.4 * k))] },
    { hit: arcStroke(cx, cy, r, 7.4 * k, Math.PI, Math.PI * 2), color: [...IVORY, 1] },
    { hit: capsule(X(23), cy, X(85), cy, 2.2 * k), color: [...IVORY, 1] },
  ];
}
function drawTile(size = 68) {
  return { width: size, height: size, rgba: raster(size, size, 52 / size, tileLayers()) };
}
function tilePng(size = 68) {
  const { width, height, rgba } = drawTile(size);
  return pngRgba(width, height, rgba);
}

// ── 提交的文件 ──
const fileName = (variant = 'normal', scale = 1) =>
  `BridgeTray${variant === 'attention' ? 'Attention' : ''}Template${scale === 2 ? '@2x' : ''}.png`;
const FILES = Object.freeze(['normal', 'attention'].flatMap((variant) => [1, 2].map((scale) => ({
  variant, scale, name: fileName(variant, scale),
}))));

function writeIcons(dir = DIR) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of FILES) fs.writeFileSync(path.join(dir, f.name), templatePng({ scale: f.scale, attention: f.variant === 'attention' }));
  return FILES.map((f) => path.join(dir, f.name));
}

if (require.main === module) {
  for (const file of writeIcons(process.argv[2] ? path.resolve(process.argv[2]) : DIR)) console.log(file);
}

module.exports = { DIR, TEMPLATE, FILES, fileName, drawTemplate, templatePng, drawTile, tilePng, writeIcons };
