'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const icon = require('./menubar-icon.cjs');

const alphaAt = (img, x, y) => img.rgba[(y * img.width + x) * 4 + 3];
function bbox(img, min = 1) {
  let x0 = img.width, y0 = img.height, x1 = -1, y1 = -1;
  for (let y = 0; y < img.height; y += 1) for (let x = 0; x < img.width; x += 1) {
    if (alphaAt(img, x, y) >= min) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  return { x0, y0, x1, y1 };
}

test('提交的四张 PNG 与生成器逐字节一致（改了几何要重新生成）', () => {
  for (const f of icon.FILES) {
    const committed = fs.readFileSync(path.join(icon.DIR, f.name));
    assert.ok(committed.equals(icon.templatePng({ scale: f.scale, attention: f.variant === 'attention' })), f.name + ' 过期了：node client/desktop/platform/menubar-icon.cjs');
  }
});

test('模板图：16pt 见方，@2x 正好两倍，只有黑色 + 透明度', () => {
  for (const scale of [1, 2]) for (const attention of [false, true]) {
    const img = icon.drawTemplate({ scale, attention });
    assert.equal(img.width, 16 * scale);
    assert.equal(img.height, 16 * scale);
    for (let i = 0; i < img.rgba.length; i += 4) {
      if (img.rgba[i + 3] === 0) continue;
      assert.deepEqual([img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]], [0, 0, 0]);
    }
  }
});

test('模板图：水面在 1x / 2x 都落在整像素上（实线不发虚）', () => {
  const one = icon.drawTemplate({ scale: 1 });
  for (let x = 2; x <= 13; x += 1) assert.equal(alphaAt(one, x, 8), 255, `1x (${x},8)`);
  const two = icon.drawTemplate({ scale: 2 });
  for (let x = 4; x <= 27; x += 1) { assert.equal(alphaAt(two, x, 16), 255); assert.equal(alphaAt(two, x, 17), 255); }
});

test('模板图：左右对称、水平居中，四周留边不顶格', () => {
  for (const scale of [1, 2]) {
    const img = icon.drawTemplate({ scale });
    for (let y = 0; y < img.height; y += 1) for (let x = 0; x < img.width / 2; x += 1) {
      assert.ok(Math.abs(alphaAt(img, x, y) - alphaAt(img, img.width - 1 - x, y)) <= 1, `@${scale}x (${x},${y})`);
    }
    const b = bbox(img);
    assert.equal(b.x0, img.width - 1 - b.x1);
    assert.ok(b.x0 >= scale && b.y0 >= scale && b.y1 <= img.height - 1 - scale, JSON.stringify(b));
  }
});

test('模板图：提问点只在 attention 版、在右上角，且和拱之间留着缝', () => {
  const plain = icon.drawTemplate({ scale: 2 });
  const att = icon.drawTemplate({ scale: 2, attention: true });
  const { cx, cy, r } = icon.TEMPLATE.dot;
  assert.equal(alphaAt(plain, Math.floor(cx * 2), Math.floor(cy * 2)), 0);
  assert.equal(alphaAt(att, Math.floor(cx * 2), Math.floor(cy * 2)), 255);
  const g = icon.TEMPLATE;
  const gap = Math.hypot(cx - g.cx, cy - g.cy) - (g.r + g.arch / 2) - r;
  assert.ok(gap >= 1, `缝只有 ${gap.toFixed(2)}pt`);
});

test('面板标记：68px 墨底圆角，四角透明、中心是象牙色的拱', () => {
  const t = icon.drawTile(68);
  assert.equal(t.width, 68);
  assert.equal(alphaAt(t, 0, 0), 0);
  assert.equal(alphaAt(t, 34, 60), 255);
  const px = (x, y) => [...t.rgba.subarray((y * 68 + x) * 4, (y * 68 + x) * 4 + 3)];
  const bottomInk = px(34, 62);
  assert.ok(bottomInk.every((c) => c < 0x30), JSON.stringify(bottomInk));
  // 拱顶：中心线 x=34 往下找第一块亮色
  let lit = null;
  for (let y = 4; y < 34 && !lit; y += 1) { const c = px(34, y); if (c[0] > 0xd0 && alphaAt(t, 34, y) === 255) lit = c; }
  assert.ok(lit, '没找到象牙色的拱');
});
