// 零依赖静态服务器：给 desktop/*.html 的设计验收用。
//
// 本地页（server-setup / connect / boot / console）自带浏览器 mock 与调试参数：?demo=<步骤>（向导、控制台）、
// ?still=1 落定动画、?theme=light|dark 强制配色（见 ink.js）。但 Browser pane 对 file:// 打开的文件渲染成
// 静态快照（JS 不跑），必须过一层 http。跑法：
//   node build/serve-desktop.mjs        → http://127.0.0.1:8124/server-setup.html（?demo=pages|pub|phone 直接摆到某一步，?mode=edit|access 两种形态，&slow=4 慢放）
//   端口被占时 DESKTOP_PREVIEW_PORT=8125 node build/serve-desktop.mjs
import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

http.createServer((req, res) => {
  try {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'server-setup.html';
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    const st = statSync(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    createReadStream(file).pipe(res);
  } catch { res.writeHead(404); res.end('not found'); }
}).listen(Number(process.env.DESKTOP_PREVIEW_PORT) || 8124, '127.0.0.1', function () { console.log('desktop static on http://127.0.0.1:' + this.address().port + '/'); });
