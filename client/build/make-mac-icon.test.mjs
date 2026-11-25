// make-mac-icon.mjs 的测试：小尺寸渲染核对关键像素；提交的母版 PNG 必须是 1024×1024 的 RGBA。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { renderIcon, encodePng, DEFAULT_OUT } from './make-mac-icon.mjs';

const N = 128;
const px = (rgba, x, y) => Array.from(rgba.subarray((y * N + x) * 4, (y * N + x) * 4 + 4));

test('四角透明（留白），底板内是深色不透明', () => {
  const img = renderIcon(N, 2);
  assert.equal(px(img, 0, 0)[3], 0);
  assert.equal(px(img, N - 1, N - 1)[3], 0);
  const [r, g, b, a] = px(img, Math.round(N * 0.2), Math.round(N * 0.2));
  assert.equal(a, 255);
  assert.ok(r < 0x40 && g < 0x40 && b < 0x40, `底板应是深色：${r},${g},${b}`);
});

test('拱的位置是奶油色（标志本体）', () => {
  const img = renderIcon(N, 2);
  // 拱的圆心在画布中线、半径约 24% 画布宽度：正上方的拱顶应落在标志色上
  const x = N / 2;
  const y = Math.round(N * (0.1 + 0.8 * (262.4 - 121.6) / 512));
  const [r, g, b, a] = px(img, x, y);
  assert.equal(a, 255);
  assert.ok(r > 0xd0 && g > 0xc8 && b > 0xb8, `拱应是浅色：${r},${g},${b}`);
});

test('底板下方有淡阴影（半透明、不是纯透明）', () => {
  const img = renderIcon(N, 2);
  const below = px(img, N / 2, Math.round(N * 0.9) + 1);
  assert.ok(below[3] > 0 && below[3] < 255, `阴影 alpha：${below[3]}`);
});

test('encodePng 产出合法的 PNG 头与 IHDR', () => {
  const png = encodePng(renderIcon(32, 1), 32);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 32);
  assert.equal(png.readUInt32BE(20), 32);
  assert.equal(png[24], 8);
  assert.equal(png[25], 6);
});

test('提交的母版是 1024×1024 RGBA PNG', () => {
  const png = fs.readFileSync(DEFAULT_OUT);
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
  assert.equal(png.readUInt32BE(16), 1024);
  assert.equal(png.readUInt32BE(20), 1024);
  assert.equal(png[25], 6);
});
