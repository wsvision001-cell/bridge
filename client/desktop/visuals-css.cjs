'use strict';
// 壳本地页（boot / connect / server-setup / console …）的原版字体：随安装包带在 desktop/visuals/client/
// （overlay.css + fonts/），只给本目录下的 file:// 页面 insertCSS（相对 url 换成 file:// 绝对地址）。
// 服务端网页用前端自己构建进去的资源，不经这里。

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// 样式表文本 → 可直接 insertCSS 的文本：相对 url() 换成 baseDir 下的 file:// 地址
function absolutizeCss(css, baseDir) {
  return String(css).replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, ref) => {
    const r = ref.trim();
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(r)) return m;   // 已是绝对地址 / data: / 片段
    return 'url("' + pathToFileURL(path.resolve(baseDir, r)).href + '")';
  });
}

// visualsDir：资源目录（默认 <pageDir>/visuals；归档模式下优先取 app.asar.unpacked/visuals 真实磁盘目录），样式表在它下面的 client/overlay.css
function resolveDefaultVisualsDir(pageDir) {
  const absPage = path.resolve(pageDir);
  const unpackedPage = absPage.replace(/([\\/])app\.asar(?=[\\/]|$)/i, '$1app.asar.unpacked');
  if (unpackedPage !== absPage) {
    const cand = path.join(unpackedPage, 'visuals');
    try { if (fs.existsSync(cand)) return cand; } catch {}
  }
  return path.join(absPage, 'visuals');
}

function createVisualsCss({ pageDir, visualsDir = resolveDefaultVisualsDir(pageDir) }) {
  let cache = { file: '', mtime: 0, css: '' };
  const pagePrefix = pathToFileURL(path.resolve(pageDir)).href.replace(/\/?$/, '/');
  const file = path.join(path.resolve(visualsDir), 'client', 'overlay.css');

  function css() {
    let st;
    try { st = fs.statSync(file); } catch { return ''; }
    if (cache.file === file && cache.mtime === st.mtimeMs) return cache.css;
    let text = '';
    try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return ''; }
    cache = { file, mtime: st.mtimeMs, css: absolutizeCss(text, path.dirname(file)) };
    return cache.css;
  }

  const isLocalPage = (url) => typeof url === 'string' && url.toLowerCase().startsWith(pagePrefix.toLowerCase());

  function attach(wc) {
    if (!wc || typeof wc.on !== 'function') return;
    wc.on('dom-ready', () => {
      let url = '';
      try { url = wc.getURL(); } catch { return; }
      if (!isLocalPage(url)) return;
      const text = css();
      if (text) wc.insertCSS(text).catch(() => {});
    });
  }

  function install(app) { app.on('web-contents-created', (_e, wc) => attach(wc)); }

  return { css, isLocalPage, attach, install };
}

module.exports = { absolutizeCss, createVisualsCss };
