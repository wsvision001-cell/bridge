#!/usr/bin/env node
// 生成 macOS 应用图标的 1024 母版 PNG（月桥标志：拱、水平线、倒影弧），stage-mac.sh 在 Mac 上用 sips + iconutil 缩成 .icns。
//
// 为什么要代码画、预先算好提交：
//   · 仓库里的标志素材（web/public/icons/icon-master.svg）是满版的圆角方块，贴着画布边缘；macOS 的图标习惯是
//     约 80% 大小的圆角方块底板 + 四周透明留白 + 一层淡阴影，满版放进 Dock 会比别的图标大一圈。
//   · Mac 上没有 Node、sips 又读不了 SVG 也补不出透明边，所以这一步在开发机上做完，Mac 只缩放。
//   · 图形参数（拱的圆心与半径、线宽、渐变）逐项取自 icon-master.svg，不引入任何外部素材，也不依赖图形库：
//     自己做超采样抗锯齿、自己编 PNG（node:zlib）。
//
// 用法：node client/build/make-mac-icon.mjs [输出路径]   默认写到 client/build/assets/bridge-mac-icon-1024.png

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT = path.join(HERE, 'assets', 'bridge-mac-icon-1024.png');

// ── 取自 icon-master.svg（512 画布）的几何 ─────────────────────────────────
const SVG = 512;
const PLATE_RADIUS = 114.534;                 // 底板圆角
const PLATE_TOP = [0x28, 0x25, 0x21];         // 底板渐变：上 → 下
const PLATE_BOTTOM = [0x0f, 0x0e, 0x0c];
const RIM_WIDTH = 4;                          // 底板内沿的一圈淡白描边（透明度 .08）
const RIM_ALPHA = 0.08;
const INK = [0xf3, 0xee, 0xe4];               // 标志的颜色
const CX = 256, CY = 262.4;                   // 拱的圆心（也是水平线所在的高度）
const R = 121.6;                              // 拱的半径
const ARCH_STROKE = 47.36;                    // 拱的线宽（平头）
const LINE_X0 = 57.6, LINE_X1 = 454.4, LINE_STROKE = 14.08;   // 水平线（圆头）
const REFLECT_STROKE = 17.92;                 // 倒影弧的线宽（圆头），沿下半圆从 11° 画到 169°（y 朝下的角度）
const REFLECT_A0 = Math.atan2(3.625, 18.651), REFLECT_A1 = Math.PI - REFLECT_A0;
const REFLECT_Y0 = 262.4, REFLECT_Y1 = 393.0; // 倒影的透明度渐变范围（用户空间 y）
const REFLECT_ALPHA0 = 0.58, REFLECT_ALPHA1 = 0.12;

// ── macOS 图标模板：1024 画布上底板 824 见方、四周各留 100，淡阴影向下偏 ─────
const PLATE_PX = 824 / 1024;
const SHADOW_DY = 12 / 1024, SHADOW_BLUR = 14 / 1024, SHADOW_ALPHA = 0.35;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;

/** 点到圆角矩形边的有符号距离（内部为负）。矩形 [0,w]×[0,w]，圆角 r。 */
function roundedRectSdf(x, y, w, r) {
  const qx = Math.abs(x - w / 2) - (w / 2 - r);
  const qy = Math.abs(y - w / 2) - (w / 2 - r);
  const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

/** 点到线段的距离。 */
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = clamp01(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** 在 512 空间里一个点处的颜色，返回 [r,g,b,a]（a 0..1，非预乘）；不在底板里返回 null。 */
function sampleArt(x, y) {
  const d = roundedRectSdf(x, y, SVG, PLATE_RADIUS);
  if (d > 0) return null;
  const t = y / SVG;
  let r = lerp(PLATE_TOP[0], PLATE_BOTTOM[0], t), g = lerp(PLATE_TOP[1], PLATE_BOTTOM[1], t), b = lerp(PLATE_TOP[2], PLATE_BOTTOM[2], t);
  const over = (c, a) => { r = lerp(r, c[0], a); g = lerp(g, c[1], a); b = lerp(b, c[2], a); };
  if (d > -RIM_WIDTH) over([255, 255, 255], RIM_ALPHA);

  const dx = x - CX, dy = y - CY;
  const rad = Math.hypot(dx, dy);
  if (dy <= 0 && Math.abs(rad - R) <= ARCH_STROKE / 2) over(INK, 1);
  if (segDist(x, y, LINE_X0, CY, LINE_X1, CY) <= LINE_STROKE / 2) over(INK, 1);

  // 倒影弧：角度在 [A0, A1] 内按到圆弧的距离算，否则取两个端点圆帽里近的那个
  const ang = Math.atan2(dy, dx);
  let rd;
  if (ang >= REFLECT_A0 && ang <= REFLECT_A1) rd = Math.abs(rad - R);
  else {
    rd = Math.min(
      Math.hypot(x - (CX + R * Math.cos(REFLECT_A0)), y - (CY + R * Math.sin(REFLECT_A0))),
      Math.hypot(x - (CX + R * Math.cos(REFLECT_A1)), y - (CY + R * Math.sin(REFLECT_A1))),
    );
  }
  if (rd <= REFLECT_STROKE / 2) over(INK, lerp(REFLECT_ALPHA0, REFLECT_ALPHA1, clamp01((y - REFLECT_Y0) / (REFLECT_Y1 - REFLECT_Y0))));
  return [r, g, b, 1];
}

/** 一遍横向 + 一遍纵向的盒式模糊，三次近似高斯。 */
function blur(buf, n, radius) {
  const tmp = new Float32Array(n * n);
  const win = 2 * radius + 1;
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < n; y++) {
      let acc = 0;
      for (let x = -radius; x <= radius; x++) acc += buf[y * n + Math.min(n - 1, Math.max(0, x))];
      for (let x = 0; x < n; x++) {
        tmp[y * n + x] = acc / win;
        acc += buf[y * n + Math.min(n - 1, x + radius + 1)] - buf[y * n + Math.max(0, x - radius)];
      }
    }
    for (let x = 0; x < n; x++) {
      let acc = 0;
      for (let y = -radius; y <= radius; y++) acc += tmp[Math.min(n - 1, Math.max(0, y)) * n + x];
      for (let y = 0; y < n; y++) {
        buf[y * n + x] = acc / win;
        acc += tmp[Math.min(n - 1, y + radius + 1) * n + x] - tmp[Math.max(0, y - radius) * n + x];
      }
    }
  }
}

/** 渲染成 size×size 的 RGBA（非预乘）。ss = 每个方向的超采样数。 */
export function renderIcon(size = 1024, ss = 3) {
  const plate = PLATE_PX * size;
  const off = (size - plate) / 2;
  const scale = SVG / plate;
  // 预乘累计：r,g,b,a
  const acc = new Float32Array(size * size * 4);
  const cover = new Float32Array(size * size);
  const inv = 1 / (ss * ss);
  const y0 = Math.floor(off) - 1, y1 = Math.ceil(off + plate) + 1;
  for (let py = Math.max(0, y0); py < Math.min(size, y1); py++) {
    for (let px = Math.max(0, y0); px < Math.min(size, y1); px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss - off) * scale;
          const y = (py + (sy + 0.5) / ss - off) * scale;
          const c = sampleArt(x, y);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a += 1; }
        }
      }
      const i = py * size + px;
      acc[i * 4] = r * inv; acc[i * 4 + 1] = g * inv; acc[i * 4 + 2] = b * inv; acc[i * 4 + 3] = a * inv;
      cover[i] = a * inv;
    }
  }
  // 阴影：底板形状下移后模糊，垫在底板下面
  const shadow = new Float32Array(size * size);
  const dy = Math.round(SHADOW_DY * size);
  for (let y = 0; y < size; y++) {
    const sy = y - dy;
    if (sy < 0) continue;
    for (let x = 0; x < size; x++) shadow[y * size + x] = cover[sy * size + x];
  }
  blur(shadow, size, Math.max(1, Math.round(SHADOW_BLUR * size)));

  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const pa = acc[i * 4 + 3];                       // 底板覆盖率
    const sa = shadow[i] * SHADOW_ALPHA * (1 - pa);  // 阴影只露在底板之外
    const a = pa + sa;
    if (a <= 0) continue;
    out[i * 4] = Math.round(acc[i * 4] / a);          // 阴影是黑色，对预乘颜色没有贡献
    out[i * 4 + 1] = Math.round(acc[i * 4 + 1] / a);
    out[i * 4 + 2] = Math.round(acc[i * 4 + 2] / a);
    out[i * 4 + 3] = Math.round(a * 255);
  }
  return out;
}

/** RGBA → PNG 字节。 */
export function encodePng(rgba, size) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;   // 8 位、RGBA
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = path.resolve(process.argv[2] || DEFAULT_OUT);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const png = encodePng(renderIcon(1024, 4), 1024);
  fs.writeFileSync(out, png);
  console.log(`已写入 ${out}（${(png.length / 1024).toFixed(0)} KB）`);
}
