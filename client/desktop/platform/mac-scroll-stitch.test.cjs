'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const stitch = require('./mac-scroll-stitch.cjs');

/** 生成具有丰富独一无二纹理的合成长画布（BGRA），每一行颜色与横向花纹各不相同，用于严格验证拼接精度。 */
function makeSyntheticDocument(width, docHeight) {
  const buf = Buffer.alloc(width * docHeight * 4);
  for (let y = 0; y < docHeight; y += 1) {
    // 伪随机行特征 + 块状内容模拟文字段落与色带
    const block = Math.floor(y / 13);
    const seed = (y * 2654435761) >>> 0;
    const baseR = (block * 47 + (y % 13) * 11) & 0xff;
    const baseG = ((seed >>> 8) & 0x7f) + ((y * 7) & 0x7f);
    const baseB = ((seed >>> 16) & 0x7f) + ((block * 31) & 0x7f);
    const lineLen = Math.floor(width * (0.3 + ((seed % 60) / 100)));
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const onInk = x >= 12 && x < lineLen && ((x + (seed & 7)) % 9 < 5);
      buf[p] = onInk ? (baseB ^ 0x55) : ((baseB + (x & 31)) & 0xff);
      buf[p + 1] = onInk ? (baseG ^ 0x33) : ((baseG + ((x * 3) & 31)) & 0xff);
      buf[p + 2] = onInk ? (baseR ^ 0x66) : ((baseR + ((x * 5) & 31)) & 0xff);
      buf[p + 3] = 255;
    }
  }
  return { width, height: docHeight, data: buf };
}

/** 从合成长文档中裁出一帧视口，可选叠加固定顶栏、固定底栏与右侧移动的滚动条滑块。 */
function renderViewport(doc, scrollY, viewHeight, {
  header = null,
  footer = null,
  scrollbarPos = null,
} = {}) {
  const width = doc.width;
  const topH = header ? header.height : 0;
  const botH = footer ? footer.height : 0;
  const scrollH = viewHeight - topH - botH;
  const out = Buffer.alloc(width * viewHeight * 4);
  const stride = width * 4;

  if (header) header.data.copy(out, 0, 0, topH * stride);
  doc.data.copy(out, topH * stride, scrollY * stride, (scrollY + scrollH) * stride);
  if (footer) footer.data.copy(out, (topH + scrollH) * stride, 0, botH * stride);

  // 可选在最右侧 10px 绘制随进度下移的滚动条滑块，验证算法自动忽略右侧滚动条区域
  if (scrollbarPos != null && width >= 200) {
    const thumbTop = topH + Math.max(0, Math.min(scrollH - 30, Math.round(scrollbarPos)));
    for (let y = thumbTop; y < thumbTop + 30; y += 1) {
      for (let x = width - 10; x < width - 2; x += 1) {
        const p = y * stride + x * 4;
        out[p] = 120; out[p + 1] = 120; out[p + 2] = 120; out[p + 3] = 255;
      }
    }
  }

  return { width, height: viewHeight, data: out };
}

function makeFixedBar(width, height, seedOffset) {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const stripe = ((x + y * 3 + seedOffset) % 17 < 6) ? 40 : 200;
      buf[p] = (stripe + seedOffset) & 0xff;
      buf[p + 1] = (stripe + 30) & 0xff;
      buf[p + 2] = (stripe + 70) & 0xff;
      buf[p + 3] = 255;
    }
  }
  return { width, height, data: buf };
}

function rowsMatch(bufA, yA, bufB, yB, width, marginR = 0) {
  const stride = width * 4;
  const checkW = width - marginR;
  for (let x = 0; x < checkW; x += 1) {
    const pA = yA * stride + x * 4;
    const pB = yB * stride + x * 4;
    if (bufA[pA] !== bufB[pB] || bufA[pA + 1] !== bufB[pB + 1] || bufA[pA + 2] !== bufB[pB + 2]) {
      return false;
    }
  }
  return true;
}

test('纯竖直滚动拼接：准确计算位移、忽略右侧滚动条噪声、与真值逐行一致', () => {
  const W = 240;
  const VH = 200;
  const doc = makeSyntheticDocument(W, 600);
  const s = stitch.createScrollStitcher();

  const offsets = [0, 95, 210, 325];
  const r0 = s.addFrame(renderViewport(doc, offsets[0], VH, { scrollbarPos: 5 }));
  assert.equal(r0.status, 'init');
  assert.equal(r0.totalHeight, VH);

  const r1 = s.addFrame(renderViewport(doc, offsets[1], VH, { scrollbarPos: 40 }));
  assert.equal(r1.status, 'appended');
  assert.equal(r1.delta, 95);
  assert.equal(r1.totalHeight, 295);

  const r2 = s.addFrame(renderViewport(doc, offsets[2], VH, { scrollbarPos: 85 }));
  assert.equal(r2.status, 'appended');
  assert.equal(r2.delta, 115);
  assert.equal(r2.totalHeight, 410);

  const r3 = s.addFrame(renderViewport(doc, offsets[3], VH, { scrollbarPos: 130 }));
  assert.equal(r3.status, 'appended');
  assert.equal(r3.delta, 115);
  assert.equal(r3.totalHeight, 525);

  const out = s.finalize();
  assert.equal(out.width, W);
  assert.equal(out.height, 525);
  assert.equal(out.frames, 4);
  for (let y = 0; y < out.height; y += 1) {
    assert.ok(rowsMatch(out.data, y, doc.data, y, W, 16), `第 ${y} 行拼接与原文档不一致`);
  }
});

test('固定顶栏与固定底栏去重：顶栏仅保留在开头一次、底栏仅保留在结尾一次', () => {
  const W = 220;
  const VH = 240;
  const TOP_H = 36;
  const BOT_H = 28;
  const SCROLL_H = VH - TOP_H - BOT_H; // 176
  const doc = makeSyntheticDocument(W, 500);
  const header = makeFixedBar(W, TOP_H, 11);
  const footer = makeFixedBar(W, BOT_H, 73);

  const s = stitch.createScrollStitcher();
  s.addFrame(renderViewport(doc, 0, VH, { header, footer }));
  const r1 = s.addFrame(renderViewport(doc, 80, VH, { header, footer }));
  assert.equal(r1.status, 'appended');
  assert.equal(r1.delta, 80);
  assert.equal(r1.topBand, TOP_H);
  assert.equal(r1.bottomBand, BOT_H);

  const r2 = s.addFrame(renderViewport(doc, 170, VH, { header, footer }));
  assert.equal(r2.status, 'appended');
  assert.equal(r2.delta, 90);
  assert.equal(r2.topBand, TOP_H);
  assert.equal(r2.bottomBand, BOT_H);

  const out = s.finalize();
  // 总高度 = 顶栏(36) + 滚动内容(176 + 80 + 90 = 346) + 底栏(28) = 410
  assert.equal(out.height, TOP_H + SCROLL_H + 170 + BOT_H);
  // 开头 TOP_H 行完全等于 header
  for (let y = 0; y < TOP_H; y += 1) {
    assert.ok(rowsMatch(out.data, y, header.data, y, W), `顶栏第 ${y} 行不对`);
  }
  // 中间可滚动段完全等于 doc[0 .. 346)
  for (let y = 0; y < SCROLL_H + 170; y += 1) {
    assert.ok(rowsMatch(out.data, TOP_H + y, doc.data, y, W), `正文第 ${y} 行不对`);
  }
  // 结尾 BOT_H 行完全等于 footer
  for (let y = 0; y < BOT_H; y += 1) {
    assert.ok(rowsMatch(out.data, TOP_H + SCROLL_H + 170 + y, footer.data, y, W), `底栏第 ${y} 行不对`);
  }
});

test('静止帧、回滚帧、低置信度丢帧与画面切换判定', () => {
  const W = 200;
  const VH = 200;
  const doc = makeSyntheticDocument(W, 600);
  const otherDoc = makeSyntheticDocument(W, 300);
  // 反转 otherDoc 颜色确保与 doc 完全无关
  for (let i = 0; i < otherDoc.data.length; i += 4) {
    otherDoc.data[i] ^= 0xff;
    otherDoc.data[i + 1] ^= 0xff;
    otherDoc.data[i + 2] ^= 0xff;
  }

  const s = stitch.createScrollStitcher({ maxConsecutiveMismatch: 3 });
  s.addFrame(renderViewport(doc, 0, VH));

  // 1. 静止帧（delta=0）→ unchanged，不追加
  const same = s.addFrame(renderViewport(doc, 0, VH));
  assert.equal(same.status, 'unchanged');
  assert.equal(same.totalHeight, VH);

  // 2. 正常向下滚 100px
  const down1 = s.addFrame(renderViewport(doc, 100, VH));
  assert.equal(down1.status, 'appended');
  assert.equal(down1.delta, 100);
  assert.equal(down1.totalHeight, 300);

  // 3. 往回滚 40px（scrollY=60）→ reversed，忽略且不移动基准帧
  const rev = s.addFrame(renderViewport(doc, 60, VH));
  assert.equal(rev.status, 'reversed');
  assert.equal(rev.delta, -40);
  assert.equal(rev.totalHeight, 300);

  // 4. 偶发 1 帧无关杂帧（低置信度）→ low-confidence 丢弃，不污染基准
  const bad1 = s.addFrame(renderViewport(otherDoc, 0, VH));
  assert.equal(bad1.status, 'low-confidence');
  assert.equal(bad1.totalHeight, 300);

  // 5. 下一帧恢复正常向下滚（scrollY=180，相对基准 100 位移 +80）→ 无缝衔接
  const down2 = s.addFrame(renderViewport(doc, 180, VH));
  assert.equal(down2.status, 'appended');
  assert.equal(down2.delta, 80);
  assert.equal(down2.totalHeight, 380);

  // 6. 连续 3 帧切到完全无关页面 → 第 3 帧报 scene-changed
  assert.equal(s.addFrame(renderViewport(otherDoc, 10, VH)).status, 'low-confidence');
  assert.equal(s.addFrame(renderViewport(otherDoc, 20, VH)).status, 'low-confidence');
  assert.equal(s.addFrame(renderViewport(otherDoc, 30, VH)).status, 'scene-changed');
});

test('横向滚动检测：选区内容横向平移时识别为 horizontal', () => {
  const W = 240;
  const VH = 180;
  const wide = makeSyntheticDocument(400, VH);
  const cropX = (offsetX) => {
    const out = Buffer.alloc(W * VH * 4);
    for (let y = 0; y < VH; y += 1) {
      wide.data.copy(out, y * W * 4, (y * 400 + offsetX) * 4, (y * 400 + offsetX + W) * 4);
    }
    return { width: W, height: VH, data: out };
  };
  const s = stitch.createScrollStitcher();
  s.addFrame(cropX(0));
  const res = s.addFrame(cropX(48));
  assert.equal(res.status, 'horizontal');
});

test('高度上限与像素上限截断：触顶自动截断并标记 reachedLimit', () => {
  const W = 200;
  const VH = 160;
  const doc = makeSyntheticDocument(W, 800);

  // 按 maxHeight = 300 截断
  const s1 = stitch.createScrollStitcher({ maxHeight: 300 });
  s1.addFrame(renderViewport(doc, 0, VH)); // 160
  const r1 = s1.addFrame(renderViewport(doc, 90, VH)); // 250
  assert.equal(r1.status, 'appended');
  assert.equal(r1.totalHeight, 250);
  const r2 = s1.addFrame(renderViewport(doc, 180, VH)); // 实际需 +90 → 340，截断为 +50 → 300
  assert.equal(r2.status, 'limit-reached');
  assert.equal(r2.reachedLimit, true);
  assert.equal(r2.delta, 50);
  assert.equal(r2.totalHeight, 300);

  const out1 = s1.finalize();
  assert.equal(out1.height, 300);
  assert.equal(out1.reachedLimit, true);
  for (let y = 0; y < 300; y += 1) {
    assert.ok(rowsMatch(out1.data, y, doc.data, y, W, 12), `截断后第 ${y} 行不一致`);
  }

  // 按 maxPixels 预算截断（宽 200，maxPixels = 52000 → 上限 260px）
  assert.equal(stitch.effectiveMaxHeight(200, 20000, 52000), 260);
  const s2 = stitch.createScrollStitcher({ maxHeight: 20000, maxPixels: 52000 });
  s2.addFrame(renderViewport(doc, 0, VH));
  const p1 = s2.addFrame(renderViewport(doc, 110, VH)); // 160+110=270 → 截断到 260
  assert.equal(p1.status, 'limit-reached');
  assert.equal(p1.totalHeight, 260);
  assert.equal(s2.finalize().height, 260);
});

test('matchesLastFrame：只读校验与上一已接受帧一致，不追加不改动拼接状态', () => {
  const W = 180;
  const VH = 160;
  const doc = makeSyntheticDocument(W, 400);
  const s = stitch.createScrollStitcher();
  const f0 = renderViewport(doc, 0, VH);
  const f1 = renderViewport(doc, 80, VH);
  s.addFrame(f0);
  assert.equal(s.matchesLastFrame(f0), true);
  assert.equal(s.matchesLastFrame(f1), false);
  assert.equal(s.getState().frames, 1);
  assert.equal(s.getState().height, VH);

  s.addFrame(f1);
  assert.equal(s.matchesLastFrame(f1), true);
  assert.equal(s.matchesLastFrame(f0), false);
  assert.equal(s.getState().frames, 2);
  assert.equal(s.getState().height, VH + 80);
});

test('大尺寸 Retina 视口（coarseStep=4）下对锐利 1px 纹理的奇数位移依然精确命中', () => {
  const W = 400;
  const VH = 520; // > 400 → coarseStep = 4，依赖行哈希投票精确命中非 4 倍数位移
  const doc = makeSyntheticDocument(W, 1100);
  const s = stitch.createScrollStitcher();
  s.addFrame(renderViewport(doc, 0, VH));
  const r1 = s.addFrame(renderViewport(doc, 317, VH));
  assert.equal(r1.status, 'appended');
  assert.equal(r1.delta, 317);
  assert.equal(r1.totalHeight, VH + 317);
  const out = s.finalize();
  assert.equal(out.height, VH + 317);
  for (let y = 0; y < out.height; y += 17) {
    assert.ok(rowsMatch(out.data, y, doc.data, y, W, 24), `第 ${y} 行不一致`);
  }
});
