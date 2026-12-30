'use strict';
// 壳本地页的原版字体（visuals-css.cjs）：读安装包自带的 visuals/client/overlay.css、相对 url 改绝对、只认本目录的 file:// 页。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { absolutizeCss, createVisualsCss } = require('./visuals-css.cjs');

test('本地页使用随安装包内置的原版字体（<pageDir>/visuals/client/overlay.css）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcss-bundled-'));
  try {
    const bundled = path.join(tmp, 'visuals', 'client');
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(bundled, 'overlay.css'), '@font-face{src:url(fonts/original.woff2)}');
    const v = createVisualsCss({ pageDir: tmp });
    assert.ok(v.css().includes(pathToFileURL(path.join(bundled, 'fonts', 'original.woff2')).href));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('仓库里带着本地页字体（安装包 desktop/visuals/ 的来源）', () => {
  const dir = path.join(__dirname, 'visuals', 'client');
  const css = fs.readFileSync(path.join(dir, 'overlay.css'), 'utf8');
  for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)/g)) assert.ok(fs.existsSync(path.join(dir, m[1])), '缺 ' + m[1]);
  assert.match(css, /--ov-font-sans/);
});

test('absolutizeCss：相对路径换成 file://，绝对 / data: 不动', () => {
  const base = path.join(os.tmpdir(), 'ov', 'client');
  const out = absolutizeCss('a{src:url(fonts/x.woff2)} b{src:url("y.woff2")} c{background:url(data:image/png;base64,AA)} d{background:url(https://e/x.png)}', base);
  assert.ok(out.includes('url("' + pathToFileURL(path.join(base, 'fonts', 'x.woff2')).href + '")'));
  assert.ok(out.includes('url("' + pathToFileURL(path.join(base, 'y.woff2')).href + '")'));
  assert.ok(out.includes('url(data:image/png;base64,AA)'));
  assert.ok(out.includes('url(https://e/x.png)'));
});

test('只给本目录下的 file:// 页注入；没有样式表时为空', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcss-'));
  const pages = path.join(tmp, 'desktop');
  fs.mkdirSync(pages);
  const v = createVisualsCss({ pageDir: pages });
  assert.equal(v.css(), '');
  const dir = path.join(pages, 'visuals', 'client');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'overlay.css'), ':root{--ov-font-sans:"X"}@font-face{font-family:"X";src:url(fonts/x.woff2)}');
  assert.match(v.css(), /--ov-font-sans:"X"/);
  assert.match(v.css(), /file:\/\/\/.*client\/fonts\/x\.woff2/);

  const injected = [];
  const wc = Object.assign(new EventEmitter(), { url: '', getURL() { return this.url; }, insertCSS(t) { injected.push(t); return Promise.resolve(); } });
  v.attach(wc);
  wc.url = pathToFileURL(path.join(pages, 'boot.html')).href + '?lang=zh';
  wc.emit('dom-ready');
  wc.url = 'https://bridge.example.com/app/';
  wc.emit('dom-ready');
  wc.url = pathToFileURL(path.join(tmp, 'elsewhere.html')).href;
  wc.emit('dom-ready');
  assert.equal(injected.length, 1);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('归档模式（app.asar）：自动从同级 app.asar.unpacked/visuals 读取真实磁盘字体并注入 app.asar 内的本地页', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcss-asar-'));
  try {
    const asarDir = path.join(tmp, 'resources', 'app.asar');
    const unpackedVisuals = path.join(tmp, 'resources', 'app.asar.unpacked', 'visuals', 'client');
    fs.mkdirSync(asarDir, { recursive: true });
    fs.mkdirSync(unpackedVisuals, { recursive: true });
    fs.writeFileSync(path.join(unpackedVisuals, 'overlay.css'), '@font-face{src:url(fonts/b.woff2)}');

    const v = createVisualsCss({ pageDir: asarDir });
    const out = v.css();
    assert.ok(out.includes('app.asar.unpacked/visuals/client/fonts/b.woff2'), out);
    assert.equal(v.isLocalPage(pathToFileURL(path.join(asarDir, 'boot.html')).href), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
