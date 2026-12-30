'use strict';

// 设备服务：让 bridge 服务端上的 agent 操作这台电脑（对标官方「云会话连接本机」里 Claude Desktop 的角色）。
//
// 纯出站：用设备令牌对 bridge 开一条 SSE（GET /api/device/stream），收到 op 在本机执行，POST /api/device/result
// 回传。不在这台电脑上开任何入站端口。服务端在本机还是在 VPS 上都走同一条路——本机时就是 127.0.0.1。
//
// 权限：设备档位 off / observe / control（托盘与设置页那三段开关，存 client.json localPc.mode）。
//   off      —— 不连接，服务端看到的就是「离线」；
//   observe  —— 能看屏幕、读界面、用 agent 自己的内置浏览器；要动鼠标键盘、跑命令、读写文件时弹窗问用户；
//   control  —— 全部放行（屏幕上方的状态条与急停一直在）。
// 分级见 local-pc-policy.cjs 的 opClass / decide。
//
// 流式 op（终端 pty.open、端口转发 http.request）：对同一个 opId 多次 POST {partial:true, chunk}，
// 最后一条不带 partial 的才算结束。同一个 op 的回传严格串行（上一块送到再送下一块），顺序不会乱。
//
// 依赖全部注入（Electron 主进程传真的，测试传假的），这个文件不 require electron。

const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { decide, isUserBrowser } = require('./local-pc-policy.cjs');
const deviceShell = require('./platform/device-shell.cjs');
const desktopControl = require('./platform/desktop-control.cjs');
const { t } = require('./i18n.cjs');

const SHELL_MAX_OUT = 200 * 1024;
// Windows PowerShell 5.1 按 [Console]::OutputEncoding 写输出——中文系统默认是 OEM 码页 936（GBK），这边按 UTF-8 解就全成乱码。
// 命令前单独一行把两个编码都切成 UTF-8：[Console]::OutputEncoding 管 PS 自己的输出和它读原生程序（cmd /c、git…）的输出，
// $OutputEncoding 管 PS 往原生程序的管道里写。不用 -EncodedCommand：那样 stderr 会变成 CLIXML。
const PS_UTF8 = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Text.UTF8Encoding]::new($false)\n';
// 长注册表路径在窄控制台会把 Format-List 的值挤成每行一个字。无控制台时允许调整失败。
const PS_WIDTH = '& { try { $b = $Host.UI.RawUI.BufferSize; if ($b.Width -lt 512) { $b.Width = 512; $Host.UI.RawUI.BufferSize = $b } } catch {} }\n';
// using / param 必须位于脚本开头，给这种命令单独的解析边界。
const psCommand = (command) => PS_UTF8 + PS_WIDTH +
  (/^\s*(using\s|param\s*\()/i.test(command) ? "& ([scriptblock]::Create('" + command.replaceAll("'", "''") + "'))" : command);
const FS_MAX_BYTES = 10 * 1024 * 1024;       // 不分块时一次读写的上限
const FS_CHUNK_MAX = 8 * 1024 * 1024;        // 分块读的单块上限
const STALL_MS = 45_000;                      // 服务端每 15s 发心跳；这么久没动静就当断了重连
const HEADER_TIMEOUT_MS = 15_000;             // 连接建立后等响应头的上限：服务端接了连接却迟迟不回头时别无限挂着
const RESULT_TIMEOUT_MS = 30_000;             // 回传一条结果的基础超时；大块（分块读文件）按体积再加
const RESULT_MIN_RATE = 48 * 1024;            // 按最慢 48KB/s 估回传大块要多久（隧道跨洋实测 ~180KB/s）
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
// 高频小 op（见 isChunkyOp）的状态广播与「正在被操作」提示最多 1 秒一次（R1/R2：预览页一次加载上百个资源，
// 以前每条都广播一遍状态、点一下状态条，主进程和网页跟着抖）
const CHUNKY_EMIT_MS = 1000;
// 端口转发的「正在被操作」提示：同一个端口最多这么久点一次（提示亮 15 秒，10 秒一点就一直亮着）。不能整个不点——
// 转发可以由 Claude 经设备工具对任意端口建出来，/fwd/<token>/ 与 pv- 子域都是不鉴权的能力链接，control 档位下不弹窗，
// 这个提示是设备主人唯一能看到的迹象；节流只是免得预览页上百个资源每条都点一下
const FORWARD_ACTIVITY_MS = 10_000;
const BASE_CAPS = ['desktop', 'browser', 'shell', 'fs', 'fs.chunk', 'fs.grep', 'consent', 'http'];
const CAPS = BASE_CAPS;                       // 老导出名；有 node-pty 时实际能力里再多一个 'pty'

// 搜文件内容（fs.grep）：用户「引用」给 agent 的文件夹按需读的主力，得在大目录里也收得住
const GREP_SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', '.next', '.cache']);
const GREP_MAX_MATCHES = 500;
const GREP_MAX_FILES = 50_000;                // 最多扫这么多个文件
const GREP_MAX_FILE_BYTES = 4 * 1024 * 1024;  // 更大的文件跳过（多半是数据 / 打包产物）
const GREP_LINE_MAX = 300;                    // 每条匹配回传的那行最多这么多字
const GREP_TIME_MS = 30_000;

// 终端
const PTY_MAX = 4;                            // 同时开着的终端
const PTY_BUF_CAP = 256 * 1024;               // 设备侧滚回缓冲（服务端重连时补快照用）
const PTY_FLUSH_MS = 24;                      // 输出攒这么久再回传一块
const PTY_PENDING_CAP = 512 * 1024;           // 网络慢、输出猛时未送出的部分最多留这么多（留尾巴）
const PTY_ORPHAN_MS = 30 * 60_000;            // 服务端不认这个终端了（回传 404）这么久就收掉
// 端口转发
const HTTP_BODY_MAX = 8 * 1024 * 1024;        // 请求体上限
const HTTP_CHUNK = 256 * 1024;                // 响应体每块上限
const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
// 逐跳头不转（Node 自己管连接与分块）
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate']);

const clampCols = (n) => Math.max(20, Math.min(320, Math.floor(+n || 100)));
const clampRows = (n) => Math.max(5, Math.min(120, Math.floor(+n || 30)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clip = (s, n) => { const a = [...String(s || '').replace(/\s+/g, ' ').trim()]; return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };
const expandHome = (p) => (/^~(?=$|[\\/])/.test(p) ? path.join(os.homedir(), p.slice(1)) : p);

// 高频小 op：端口转发（预览页的每个资源各一条 http.request）、分块读文件（offset / length，一块一条）、
// 追加写（append，大文件分块写一块一条）。它们照常执行、照常记「最近一次操作」，只是状态广播节流；
// 「正在操作这台电脑」提示也节流：端口转发按端口每 FORWARD_ACTIVITY_MS 最多点一次，分块读写一拍最多点一次。
function isChunkyOp(op, args = {}) {
  if (op === 'http.request') return true;
  if (op === 'fs.read') return args.offset != null || args.length != null;
  if (op === 'fs.write') return Boolean(args.append);
  return false;
}

// 文件名通配 → 正则：只认 * ? 与 {a,b}（够用来写 *.ts、*.{js,mjs}），按文件名（不含目录）匹配
function wildcardRe(glob) {
  let re = '';
  let brace = 0;
  for (const ch of String(glob)) {
    if (ch === '*') re += '[^/\\\\]*';
    else if (ch === '?') re += '[^/\\\\]';
    else if (ch === '{') { brace++; re += '(?:'; }
    else if (ch === '}' && brace) { brace--; re += ')'; }
    else if (ch === ',' && brace) re += '|';
    else re += ch.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', 'i');
}

function resolveAbs(p, label = 'path', platform = process.platform) {
  const raw = expandHome(String(p || '').trim());
  if (!raw) throw new Error(`缺 ${label}`);
  if (!path.isAbsolute(raw)) throw new Error(`${label} 要用这台电脑上的绝对路径（例如 ${deviceShell.absPathExample(platform)}）：${raw}`);
  return path.resolve(raw);
}

// 给弹窗与状态条用的说明：这一步要在电脑上做什么。模板即词典键（i18n-en.cjs），tr 默认只填占位、保持中文
// （回给 agent 的拒绝说明用中文）；弹窗与状态条传 i18n 的 t，按界面语言显示。
const fillZh = (s, p) => String(s).replace(/\{(\w+)\}/g, (m, k) => (p?.[k] === undefined || p?.[k] === null ? m : String(p[k])));
function describeOp(op, args = {}, platform = process.platform, tr = fillZh) {
  const home = () => tr('主目录');
  switch (op) {
    case 'shell': return tr('执行命令「{cmd}」', { cmd: clip(args.command, 60) });
    case 'fs.read': return tr('读取文件 {path}', { path: clip(args.path, 80) });
    case 'fs.write': return tr('写入文件 {path}', { path: clip(args.path, 80) });
    case 'fs.list': return tr('查看文件夹 {path}', { path: clip(args.path || home(), 80) });
    case 'fs.glob': return tr('搜索文件 {pattern}（{cwd}）', { pattern: clip(args.pattern, 40), cwd: clip(args.cwd || home(), 40) });
    case 'fs.grep': return tr('搜索文件内容「{pattern}」（{path}）', { pattern: clip(args.pattern, 30), path: clip(args.path, 50) });
    case 'fs.stat': return tr('查看文件信息 {path}', { path: clip(args.path, 80) });
    case 'fs.mkdir': return tr('新建文件夹 {path}', { path: clip(args.path, 80) });
    case 'fs.move': return tr('将 {from} 移动到 {to}', { from: clip(args.path, 50), to: clip(args.to, 50) });
    case 'fs.delete': return tr(platform === 'darwin' ? '将 {path} 移到废纸篓' : '将 {path} 移到回收站', { path: clip(args.path, 80) });
    case 'desktop': return tr('操作桌面（{action}）', { action: args.action || '?' });
    case 'browser': return isUserBrowser(args)
      ? tr('使用你的浏览器「{browser}」（{action}）', { browser: clip(args.browser, 30), action: args.action || '?' })
      : tr('使用内置浏览器（{action}）', { action: args.action || '?' });
    case 'browsers': return tr('列出安装了 Web Bridge 的浏览器');
    case 'pty.open': return tr('打开终端');
    case 'http.request': return tr('访问本机端口 {port}（{method} {path}）', { port: Number(args.port) || '?', method: clip(args.method || 'GET', 8), path: clip(args.path || '/', 60) });
    default: return op;
  }
}

/**
 * @param {object} deps
 * @param {(line:string)=>void} deps.log
 * @param {() => ({origin:string, token:string, deviceId:string}|null)} deps.getLink  当前服务端与设备令牌
 * @param {typeof fetch} deps.fetch                       Electron 里传 net.fetch（走系统代理）
 * @param {() => string} deps.getTier                     'off'|'observe'|'control'
 * @param {(tier:string) => void} deps.setTier
 * @param {() => object} deps.clientInfo                  {version, machineId}
 * @param {(action:string, args:object, who:object) => Promise<any>} deps.runDesktop
 * @param {(args:object, who:object) => Promise<any>} [deps.runBrowser]
 * @param {(args?:object) => Promise<object>} [deps.listBrowsers]       browsers：Web Bridge 连着的用户浏览器；有它才报 'webbridge' 能力
 * @param {(req:{op,args,label,who}) => Promise<'session'|'always'|'deny'>} deps.consent
 * @param {(p:string) => Promise<void>} [deps.trash]       删除走回收站
 * @param {() => Promise<object>} [deps.update]            client.update：检查并装新版
 * @param {(state:object) => void} [deps.onState]
 * @param {(who:object, label:string) => void} [deps.onActivity]  非桌面 op 也点亮「正在被操作」提示
 * @param {(file:string, args:string[], opts:object) => object} [deps.spawnPty]  node-pty 的 spawn；没有就不报 'pty' 能力
 * @param {(opts:object, onRes:Function) => object} [deps.httpRequest]           测试替身；默认 node:http.request
 */
function createDeviceAgent(deps) {
  const log = deps.log || (() => {});
  const state = { connected: false, since: 0, lastOp: '', lastOpAt: 0, error: '', attempts: 0 };
  const sessionGrants = new Map();   // 会话 id → 允许 control 级 op 到何时（本次运行内有效）
  const ptys = new Map();            // 终端 key → 见 ptyOpen
  const platform = deps.platform || process.platform;   // 注入只为单测在别的平台上验证分支；真正起子进程的地方仍按宿主平台
  const desktopOk = desktopControl.desktopSupported(platform);
  const absPath = (p, label = 'path') => resolveAbs(p, label, platform);
  // 没有桌面操控的平台（macOS）不自报 desktop，服务端据此不把桌面类动作当成可用
  const caps = [...BASE_CAPS.filter((c) => c !== 'desktop' || desktopOk), ...(deps.spawnPty ? ['pty'] : []), ...(deps.listBrowsers ? ['webbridge'] : [])];
  // 时间参数可注入（测试用小数值跑完整个退避过程）
  const backoffMin = deps.backoffMinMs || BACKOFF_MIN_MS;
  const backoffMax = deps.backoffMaxMs || BACKOFF_MAX_MS;
  const headerTimeoutMs = deps.headerTimeoutMs || HEADER_TIMEOUT_MS;
  const resultTimeoutMs = deps.resultTimeoutMs || RESULT_TIMEOUT_MS;
  const random = deps.random || Math.random;
  let abort = null;
  let looping = false;
  let wanted = false;
  let connects = 0;          // 真正连上（拿到 200 + 流）的次数：退避是否从头来按它判
  let resetBackoff = false;  // restart() 要求下一轮从最短退避开始
  let wake = null;           // 正在退避等待时，调它立刻醒（restart 用）
  let consentChain = Promise.resolve();

  const emit = () => { try { deps.onState?.(status()); } catch {} };
  // 节流版：距上次不到 chunkyMs 就排一次尾随广播（最后的状态一定会发出去），已排着就不再排
  const chunkyMs = deps.chunkyEmitMs || CHUNKY_EMIT_MS;
  let chunkyEmitAt = 0;
  let chunkyEmitTimer = null;
  let chunkyActivityAt = 0;
  const forwardActivityMs = deps.forwardActivityMs || FORWARD_ACTIVITY_MS;
  const forwardActivityAt = new Map();   // 端口 → 上次点亮提示的时间
  function emitThrottled() {
    const wait = chunkyEmitAt + chunkyMs - Date.now();
    if (wait <= 0) { chunkyEmitAt = Date.now(); emit(); return; }
    if (chunkyEmitTimer) return;
    chunkyEmitTimer = setTimeout(() => { chunkyEmitTimer = null; chunkyEmitAt = Date.now(); emit(); }, wait);
    chunkyEmitTimer.unref?.();
  }

  function status() {
    const link = deps.getLink() || {};
    return {
      registered: Boolean(link.token && link.deviceId),
      deviceId: link.deviceId || '',
      origin: link.origin || '',
      connected: state.connected,
      since: state.since,
      lastOp: state.lastOp,
      lastOpAt: state.lastOpAt,
      error: state.error,
      tier: deps.getTier(),
    };
  }

  function clientHeader() {
    const info = deps.clientInfo ? deps.clientInfo() : {};
    const tier = deps.getTier();
    return Buffer.from(JSON.stringify({
      version: info.version || '', hostname: os.hostname(), user: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
      os: `${os.type()} ${os.release()}`, arch: process.arch, machineId: info.machineId || '',
      remote: true, desktop: desktopOk && tier !== 'off', update: Boolean(deps.update), tier, caps, shell: 'desktop',
    }), 'utf8').toString('base64url');
  }

  // ── op 执行 ────────────────────────────────────────────────────────────

  // 正在跑的命令子进程（只登记自成进程组的非 Windows 子进程）：急停 / 断开 / 退出时整组收掉，
  // 否则它们脱离了客户端的进程组，客户端一走就成了没人管的孤儿
  const shells = new Set();
  function killAllShells(reason) {
    const n = shells.size;
    for (const child of [...shells]) { deviceShell.killProcessGroup(child); shells.delete(child); }
    if (n && reason) log(`[device] 收掉 ${n} 条正在执行的命令：${reason}`);
  }

  function runShell(args) {
    return new Promise((resolve) => {
      const isWin = process.platform === 'win32';
      const posix = isWin ? null : deviceShell.commandShell();   // 非 Windows：登录 shell + 自成进程组 + 补全 PATH / locale
      const file = isWin ? 'powershell.exe' : posix.file;
      const command = String(args.command || '');
      const cwd = args.cwd ? absPath(args.cwd, 'cwd') : os.homedir();
      const timeoutMs = Math.min(300_000, Math.max(1000, Number(args.timeoutMs) || 120_000));
      const argv = isWin ? ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', psCommand(command)] : posix.argsFor(command);
      let out = '', err = '', clipped = false, done = false, timedOut = false;
      let child;
      try { child = spawn(file, argv, { cwd, windowsHide: true, ...(posix ? posix.spawnOptions : {}) }); }
      catch (e) { resolve({ exitCode: -1, stdout: '', stderr: '无法启动 shell：' + e.message, clipped: false, cwd }); return; }
      if (posix) shells.add(child);
      // 一个汉字的三个字节可能被拆在两块里：按流解码，别每块各自 toString
      const dec = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
      const add = (s, which) => {
        if (!s) return;
        if (which === 'out') { if (out.length < SHELL_MAX_OUT) out += s; else clipped = true; }
        else if (err.length < SHELL_MAX_OUT) err += s; else clipped = true;
      };
      const cap = (buf, which) => add(dec[which].write(buf), which);
      child.stdout.on('data', (b) => cap(b, 'out'));
      child.stderr.on('data', (b) => cap(b, 'err'));
      let reaper = null;
      const finish = (code) => {
        if (done) return; done = true; clearTimeout(timer); clearTimeout(reaper); shells.delete(child);
        add(dec.out.end(), 'out'); add(dec.err.end(), 'err');
        resolve({ exitCode: code, stdout: out.slice(0, SHELL_MAX_OUT), stderr: err.slice(0, SHELL_MAX_OUT), clipped, cwd, ...(timedOut ? { timedOut: true } : {}) });
      };
      // 提前 4s 收整棵树：主机侧的等待与这里的超时相等时，回传到达时那边已经放弃了
      const timer = setTimeout(() => {
        timedOut = true;
        if (isWin) { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {} }
        else reaper = deviceShell.killAndReap(child, () => finish(child.exitCode));   // 逃出进程组的孙进程攥着管道时 close 不会来，兜底交回结果
      }, Math.max(1000, timeoutMs - 4000));
      child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); clearTimeout(reaper); shells.delete(child); resolve({ exitCode: -1, stdout: out, stderr: '无法启动 shell：' + e.message, clipped, cwd }); } });
      child.on('close', finish);
    });
  }

  async function runFs(op, args) {
    if (op === 'fs.read') {
      const p = absPath(args.path);
      const st = await fsp.stat(p);
      if (!st.isFile()) throw new Error('不是文件：' + p);
      const enc = args.encoding === 'base64' ? 'base64' : 'utf8';
      const chunked = args.offset != null || args.length != null;
      if (!chunked && st.size > FS_MAX_BYTES) throw new Error(`文件过大（${st.size} 字节）——用 files(action:"pull") 拷到服务器，或用 shell 分段处理`);
      const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      const length = chunked ? Math.min(FS_CHUNK_MAX, Math.max(0, Math.floor(Number(args.length) || FS_CHUNK_MAX))) : st.size;
      const fh = await fsp.open(p, 'r');
      try {
        const buf = Buffer.alloc(Math.max(0, Math.min(length, st.size - offset)));
        if (buf.length) await fh.read(buf, 0, buf.length, offset);
        return { path: p, bytes: buf.length, size: st.size, offset, eof: offset + buf.length >= st.size, encoding: enc, content: buf.toString(enc) };
      } finally { await fh.close(); }
    }
    if (op === 'fs.write') {
      const p = absPath(args.path);
      const enc = args.encoding === 'base64' ? 'base64' : 'utf8';
      const buf = Buffer.from(String(args.content ?? ''), enc);
      if (buf.length > FS_MAX_BYTES) throw new Error('单次写入过大，分块（append）写');
      await fsp.mkdir(path.dirname(p), { recursive: true });
      if (args.append) await fsp.appendFile(p, buf); else await fsp.writeFile(p, buf);
      return { path: p, bytes: buf.length, ok: true };
    }
    if (op === 'fs.list') {
      const dir = args.path ? absPath(args.path) : os.homedir();
      const names = await fsp.readdir(dir);
      const entries = [];
      for (const name of names.slice(0, 2000)) {
        try { const s = await fsp.stat(path.join(dir, name)); entries.push({ name, type: s.isDirectory() ? 'dir' : 'file', size: s.size, mtime: s.mtimeMs }); }
        catch { entries.push({ name, type: 'unknown' }); }
      }
      return { path: dir, entries, ...(names.length > 2000 ? { truncated: names.length } : {}) };
    }
    if (op === 'fs.glob') {
      const cwd = args.cwd ? absPath(args.cwd, 'cwd') : os.homedir();
      const pattern = String(args.pattern || '**/*');
      if (typeof fsp.glob !== 'function') throw new Error('这台电脑的运行时不支持 glob，请改用 shell（' + deviceShell.globFallbackHint(platform) + '）');
      const matches = [];
      for await (const m of fsp.glob(pattern, { cwd })) { matches.push(m); if (matches.length >= 2000) break; }
      return { cwd, pattern, matches };
    }
    if (op === 'fs.grep') return grepFiles(args);
    if (op === 'fs.stat') {
      const p = absPath(args.path);
      const s = await fsp.stat(p);
      return { path: p, type: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other', size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs };
    }
    if (op === 'fs.mkdir') {
      const p = absPath(args.path);
      await fsp.mkdir(p, { recursive: true });
      return { path: p, ok: true };
    }
    if (op === 'fs.move') {
      const from = absPath(args.path);
      const to = absPath(args.to, 'to');
      await fsp.mkdir(path.dirname(to), { recursive: true });
      try { await fsp.rename(from, to); }
      catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fsp.cp(from, to, { recursive: true, errorOnExist: true, force: false });
        await fsp.rm(from, { recursive: true, force: true });
      }
      return { path: from, to, ok: true };
    }
    if (op === 'fs.delete') {
      const p = absPath(args.path);
      if (deps.trash) await deps.trash(p);
      else await fsp.rm(p, { recursive: !!args.recursive, force: true });
      return { path: p, ok: true, trashed: Boolean(deps.trash) };
    }
    throw new Error('未知文件操作：' + op);
  }

  // path（文件夹或单个文件）里按正则搜内容。跳过依赖 / 版本库目录、过大与二进制文件；
  // 匹配数、扫描文件数、耗时都有上限，到顶就带 truncated / timedOut 回去，让 agent 缩小范围再搜。
  async function grepFiles(args) {
    const root = absPath(args.path);
    const pattern = String(args.pattern || '');
    if (!pattern) throw new Error('缺 pattern');
    let re;
    try { re = new RegExp(pattern, args.ignoreCase ? 'i' : ''); } catch (e) { throw new Error('正则写错了：' + e.message); }
    const include = args.include ? wildcardRe(args.include) : null;
    const t0 = Date.now();
    const out = { path: root, pattern, ignoreCase: Boolean(args.ignoreCase), matches: [], scanned: 0, skipped: 0, truncated: false, timedOut: false };
    const st = await fsp.stat(root);
    const stack = st.isDirectory() ? [root] : [];
    const files = st.isDirectory() ? [] : [root];
    const scan = async (file) => {
      if (include && file !== root && !include.test(path.basename(file))) return;
      let buf;
      try {
        const s = await fsp.stat(file);
        if (s.size > GREP_MAX_FILE_BYTES) { out.skipped++; return; }
        buf = await fsp.readFile(file);
      } catch { out.skipped++; return; }
      out.scanned++;
      if (buf.subarray(0, 8000).includes(0)) { out.skipped++; return; }   // 二进制
      const rel = file === root ? path.basename(file) : path.relative(root, file);
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        out.matches.push({ file: rel, line: i + 1, text: clip(lines[i], GREP_LINE_MAX) });
        if (out.matches.length >= GREP_MAX_MATCHES) { out.truncated = true; return; }
      }
    };
    for (const f of files) await scan(f);
    while (stack.length && !out.truncated) {
      const dir = stack.pop();
      let ents;
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { out.skipped++; continue; }
      for (const e of ents) {
        if (out.truncated) break;
        if (Date.now() - t0 > GREP_TIME_MS) { out.timedOut = true; return out; }
        if (out.scanned >= GREP_MAX_FILES) { out.truncated = true; break; }
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (!GREP_SKIP_DIRS.has(e.name)) stack.push(full); }
        else if (e.isFile()) await scan(full);
      }
    }
    return out;
  }

  function sysinfo() {
    const info = deps.clientInfo ? deps.clientInfo() : {};
    return {
      hostname: os.hostname(), platform: process.platform, arch: process.arch, user: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
      os: `${os.type()} ${os.release()}`, home: os.homedir(), clientVersion: info.version || '',
      uptimeSec: Math.round(os.uptime()), cpus: os.cpus().length, memTotal: os.totalmem(), memFree: os.freemem(),
      tier: deps.getTier(), caps, connectedSince: state.since, terminals: ptys.size,
    };
  }

  // ── 终端（pty.open / write / resize / kill）──────────────────────────────
  //
  // 一个 key 一个 PTY。pty.open 是流式 op：输出攒 24ms 回传一块，直到 shell 退出才结束。
  // 服务端重启 / 换了一条流时会对同一个 key 再发 pty.open：不重开 shell，旧流以 {replaced:true} 结束，
  // 新流先补一份快照（设备侧滚回缓冲）再接着推——终端里跑着的东西不受影响。

  // 终端的 shell、参数与环境（env 缺省 = 沿用 process.env）；非 Windows 的细节（zsh 回退、LANG / TERM / PATH 兜底）见 platform/device-shell.cjs
  function ptyShell() {
    return deviceShell.terminalShell();
  }

  // node-pty 的 kill 在 Windows 上会列出挂在这个伪控制台上的全部进程逐个杀掉（shell 里起的 dev server 也在内），
  // 跟关掉一个终端窗口一样。故意不用 taskkill /T：从终端里打开的 GUI 程序（code . 之类）不该跟着终端一起没。
  // final = 客户端马上要退出：没有 2 秒可等（计时器来不及跑），整组当场硬杀
  function killTree(t, { final = false } = {}) {
    try { t.pty.kill(); } catch {}
    // 非 Windows 上 kill 只是给 shell 发 SIGHUP：它忽略 / 卡住时终端就关不掉，急停就白按了。整组同步补发 HUP（后台任务一起收到），留 2 秒让它自己收尾，不行就整组硬杀
    if (process.platform !== 'win32') {
      deviceShell.signalPtyGroup(t.pty, 'SIGHUP');
      if (final) { deviceShell.signalPtyGroup(t.pty, 'SIGKILL'); return; }
      const hard = setTimeout(() => { if (!t.exited) deviceShell.signalPtyGroup(t.pty, 'SIGKILL'); }, 2000);
      hard.unref?.();
    }
  }

  function pumpPty(t) {
    clearTimeout(t.timer); t.timer = null;
    if (t.sending || !t.pending) return;
    const d = t.pending; t.pending = '';
    t.sending = true;
    t.sink.stream.send({ type: 'data', d })
      .then((status) => {
        if (status === 404) { if (!t.orphanSince) t.orphanSince = Date.now(); }
        else if (status) t.orphanSince = 0;
      })
      .finally(() => { t.sending = false; if (t.pending) pumpPty(t); });
  }

  async function quiescePty(t) {
    for (let i = 0; i < 400 && (t.sending || t.pending); i++) { pumpPty(t); await sleep(25); }
  }

  function ptyOpen(args, stream) {
    return new Promise((resolve, reject) => {
      const key = String(args.key || 'main').slice(0, 40);
      const cols = clampCols(args.cols), rows = clampRows(args.rows);
      const sink = { stream, resolve };
      const live = ptys.get(key);
      if (live && !live.exited) {
        const prev = live.sink;
        live.sink = sink;
        live.orphanSince = 0;
        prev.resolve({ replaced: true });
        // 快照 = 滚回缓冲（已含还没送出的部分）；pending 清空，免得快照后又重复推一遍
        live.pending = ''; clearTimeout(live.timer); live.timer = null;
        stream.send({ type: 'snapshot', d: live.chunks.join(''), cols: live.cols, rows: live.rows });
        if (cols !== live.cols || rows !== live.rows) { live.cols = cols; live.rows = rows; try { live.pty.resize(cols, rows); } catch {} }
        return;
      }
      if (!deps.spawnPty) { reject(new Error('这台电脑的客户端没有终端组件（缺 node-pty）——更新客户端后再试')); return; }
      if (ptys.size >= PTY_MAX) { reject(new Error(`这台电脑上已开着 ${PTY_MAX} 个终端，先关掉一个`)); return; }
      let cwd;
      try { cwd = args.cwd ? absPath(args.cwd, 'cwd') : os.homedir(); } catch (e) { reject(e); return; }
      const { file, args: argv, env: ptyEnv } = ptyShell();
      let pty;
      try { pty = deps.spawnPty(file, argv, { name: 'xterm-256color', cols, rows, cwd, env: ptyEnv || process.env }); }
      catch (e) { reject(new Error('无法启动终端：' + (e?.message || e))); return; }
      const t = { key, pty, sink, cols, rows, chunks: [], bytes: 0, pending: '', timer: null, sending: false, exited: false, orphanSince: 0, lastInput: Date.now() };
      ptys.set(key, t);
      pty.onData((d) => {
        t.chunks.push(d); t.bytes += d.length;
        while (t.bytes > PTY_BUF_CAP && t.chunks.length > 1) t.bytes -= t.chunks.shift().length;
        t.pending += d;
        if (t.pending.length > PTY_PENDING_CAP) t.pending = '\r\n\x1b[2m…（输出太快，中间一段没送到）…\x1b[0m\r\n' + t.pending.slice(-PTY_PENDING_CAP / 2);
        if (!t.timer && !t.sending) t.timer = setTimeout(() => pumpPty(t), PTY_FLUSH_MS);
      });
      pty.onExit(async ({ exitCode }) => {
        t.exited = true;
        if (ptys.get(key) === t) ptys.delete(key);
        // shell 自己退出后 node-pty 在 Windows 上还攥着 conpty 的输出线程与管道（实测进程因此退不掉），
        // 补一次 kill 才释放；它顺带查一遍控制台进程，此时控制台已没了会在 stderr 打一行 AttachConsole failed，无害。
        if (process.platform === 'win32') { try { pty.kill(); } catch {} }
        await quiescePty(t);
        t.sink.resolve({ exitCode: exitCode ?? null });
      });
      log(`[device] 打开终端 ${key}（${file}，${cwd}）`);
    });
  }

  function ptyOf(args) {
    const t = ptys.get(String(args.key || 'main').slice(0, 40));
    if (!t || t.exited) throw new Error('终端已结束');
    return t;
  }

  function killAllPtys(reason, opts) {
    for (const t of [...ptys.values()]) { killTree(t, opts); }
    if (ptys.size && reason) log(`[device] 收掉 ${ptys.size} 个终端：${reason}`);
  }

  // 服务端早就不认的终端（重启后没人再来接、回传一直 404）：收掉，别在这台电脑上一直挂着
  const ptyReaper = setInterval(() => {
    const now = Date.now();
    for (const t of [...ptys.values()]) if (t.orphanSince && now - t.orphanSince > PTY_ORPHAN_MS) { log(`[device] 终端 ${t.key} 已无人认领，收掉`); killTree(t); }
  }, 60_000);
  ptyReaper.unref?.();

  // ── 端口转发（http.request）──────────────────────────────────────────────
  //
  // 只打这台电脑的回环地址：服务端的预览 / 本机模型接口经它访问 127.0.0.1:<port>。
  // 回传：先一块 {type:'head', status, headers}，再若干块 {type:'body', b64}，最后结果 {bytes}。

  function httpRequest(args, stream) {
    return new Promise((resolve, reject) => {
      const port = Math.floor(Number(args.port));
      if (!(port >= 1 && port <= 65535)) { reject(new Error('端口需在 1–65535 之间')); return; }
      const method = String(args.method || 'GET').toUpperCase();
      if (!HTTP_METHODS.has(method)) { reject(new Error('不支持的方法：' + method)); return; }
      const reqPath = String(args.path || '/');
      if (!reqPath.startsWith('/') || reqPath.startsWith('//')) { reject(new Error('path 要以 / 开头')); return; }
      const body = args.body ? Buffer.from(String(args.body), 'base64') : null;
      if (body && body.length > HTTP_BODY_MAX) { reject(new Error('请求体过大')); return; }
      const headers = {};
      for (const [k, v] of Object.entries(args.headers && typeof args.headers === 'object' ? args.headers : {})) {
        const name = String(k).toLowerCase();
        if (!name || HOP_HEADERS.has(name) || name === 'host' || name === 'content-length') continue;
        headers[name] = Array.isArray(v) ? v.map(String) : String(v);
      }
      // 本机服务眼里这就是本机访问（vite 等会校验 Host）
      headers.host = `localhost:${port}`;
      if (body) headers['content-length'] = String(body.length);
      const timeoutMs = Math.min(300_000, Math.max(1000, Number(args.timeoutMs) || 120_000));
      const request = deps.httpRequest || http.request;
      let settled = false, req = null;
      const fail = (e) => { if (!settled) { settled = true; reject(e instanceof Error ? e : new Error(String(e))); } };
      // 服务端不要这个响应了（访问方断开 → 服务端撤掉这个 op，回传开始 404）：掐掉本机请求，别一直推（SSE 之类不会自己结束）
      const send = (chunk) => stream.send(chunk).then((st) => { if (st === 404 && !settled) { fail(new Error('访问方已断开')); try { req?.destroy(); } catch {} } });
      req = request({ host: '127.0.0.1', port, method, path: reqPath, headers, timeout: timeoutMs }, (res) => {
        req.setTimeout(0);   // 有响应了就不再按「没响应」算超时（长连接的流照常走）
        const outHeaders = {};
        for (const [k, v] of Object.entries(res.headers || {})) if (!HOP_HEADERS.has(k)) outHeaders[k] = v;
        send({ type: 'head', status: res.statusCode || 502, headers: outHeaders });
        let total = 0, buf = [], bufLen = 0;
        const flush = () => {
          if (!bufLen || settled) return;
          const b = Buffer.concat(buf, bufLen); buf = []; bufLen = 0;
          send({ type: 'body', b64: b.toString('base64') });
        };
        res.on('data', (c) => {
          total += c.length; buf.push(c); bufLen += c.length;
          if (bufLen >= HTTP_CHUNK) flush();
        });
        // 慢吞吞的流（SSE、LLM 流式输出）：攒不满一块也要及时送
        const tick = setInterval(flush, 40);
        res.on('end', async () => { clearInterval(tick); flush(); await stream.drain(); if (!settled) { settled = true; resolve({ bytes: total }); } });
        res.on('error', (e) => { clearInterval(tick); fail(e); });
        res.on('close', () => { clearInterval(tick); if (!res.complete) fail(new Error('本机服务中途断开')); });
      });
      req.on('timeout', () => { try { req.destroy(new Error(`本机端口 ${port} 在 ${Math.round(timeoutMs / 1000)}s 内没有响应`)); } catch {} });
      req.on('error', (e) => fail(e && e.code === 'ECONNREFUSED' ? new Error(`这台电脑的 ${port} 端口没有服务在监听`) : e));
      if (body) req.end(body); else req.end();
    });
  }

  // 在 observe 档遇到 control 级的 op：问用户。同一会话「本会话允许」后 1 小时内不再问；弹窗串行。
  async function ensureAllowed(op, args, who) {
    const verdict = decide(deps.getTier(), op, args);
    if (verdict === 'allow') return;
    if (verdict === 'deny') throw new Error('这台电脑已关闭 agent 操作（设备档位为「关闭」）。');
    const key = who.session || who.by || 'agent';
    if ((sessionGrants.get(key) || 0) > Date.now()) return;
    const ask = () => deps.consent({ op, args, label: describeOp(op, args, platform, t), who });
    const answer = await (consentChain = consentChain.then(async () => {
      if ((sessionGrants.get(key) || 0) > Date.now()) return 'session';
      return ask();
    }, ask));
    if (answer === 'always') { deps.setTier('control'); return; }
    if (answer === 'session') { sessionGrants.set(key, Date.now() + 3600_000); return; }
    throw new Error(`用户拒绝了这一步（${describeOp(op, args, platform)}）。这台电脑目前只允许观察——需要操作时请用户在提示里点「允许」，或在客户端把档位改成「控制」。`);
  }

  async function execOp(op, args, who, stream = nullStream) {
    // 这个平台没有桌面操控：直接说清楚，别先弹一个「是否允许」的窗再失败
    if (op === 'desktop' && !desktopOk) throw new Error(desktopControl.implFor(platform).message);
    await ensureAllowed(op, args, who);
    if (op === 'sysinfo' || op === 'state') return sysinfo();
    if (op === 'client.update') {
      if (!deps.update) throw new Error('这个客户端不支持远程更新');
      return deps.update();
    }
    // 已经开着的终端里打字 / 改尺寸 / 关掉：不算新的「操作」，不点亮提示（开终端那一下点过了）
    if (op === 'pty.write') { const t = ptyOf(args); t.lastInput = Date.now(); t.pty.write(String(args.d ?? '')); return { ok: true }; }
    if (op === 'pty.resize') {
      const t = ptyOf(args);
      t.cols = clampCols(args.cols); t.rows = clampRows(args.rows);
      try { t.pty.resize(t.cols, t.rows); } catch {}
      return { ok: true, cols: t.cols, rows: t.rows };
    }
    if (op === 'pty.kill') {
      const t = ptys.get(String(args.key || 'main').slice(0, 40));
      if (t && !t.exited) killTree(t);
      return { ok: true };
    }
    if (op === 'pty.list') return { terminals: [...ptys.values()].map((t) => ({ key: t.key, cols: t.cols, rows: t.rows, pid: t.pty.pid || 0 })) };
    // 点亮「正在被操作」提示：桌面 op 由执行层自己点；端口转发同一端口 10 秒最多点一次；分块读写一秒最多点一次（亮着就是 15 秒）。
    // 浏览器 op 不点：动的只是浏览器，反应留在浏览器里（Web Bridge 的标签组变色、页面描边与停止键 / 内置浏览器窗口），屏幕上不出状态条
    if (op === 'browser' || op === 'browsers') { /* 不点 */ }
    else if (op === 'http.request') {
      const key = Number(args.port) || 0;
      if (Date.now() - (forwardActivityAt.get(key) || 0) >= forwardActivityMs) {
        forwardActivityAt.set(key, Date.now());
        if (forwardActivityAt.size > 64) forwardActivityAt.delete(forwardActivityAt.keys().next().value);
        try { deps.onActivity?.(who, describeOp(op, args, platform, t)); } catch {}
      }
    } else if (op !== 'desktop') {
      const chunky = isChunkyOp(op, args);
      if (!chunky || Date.now() - chunkyActivityAt >= chunkyMs) {
        if (chunky) chunkyActivityAt = Date.now();
        try { deps.onActivity?.(who, describeOp(op, args, platform, t)); } catch {}
      }
    }
    if (op === 'pty.open') return ptyOpen(args, stream);
    if (op === 'http.request') return httpRequest(args, stream);
    if (op === 'shell') return runShell(args);
    if (op.startsWith('fs.')) return runFs(op, args).catch((e) => { throw deviceShell.explainFsError(e, platform); });
    if (op === 'desktop') {
      const action = String(args.action || '');
      // uia_action 的子动作在执行层也叫 action，服务端把它放在 uiaAction 里传来，这里换回去
      const sub = action === 'uia_action' ? { ...args, action: String(args.uiaAction || '') } : { ...args };
      return deps.runDesktop(action, sub, who);
    }
    if (op === 'browser') {
      if (!deps.runBrowser) throw new Error('这个客户端没有内置浏览器');
      return deps.runBrowser(args, who);
    }
    if (op === 'browsers') {
      if (!deps.listBrowsers) throw new Error('这个客户端版本还不支持 Web Bridge（用你自己的浏览器）——请更新桌面客户端');
      // args：{ owners: true } 带上每个浏览器里还留着标签的会话；{ release: [会话键] } 收掉已结束会话的标签组（服务端对账用）
      return deps.listBrowsers(args || {});
    }
    throw new Error(t('未知操作：{op}', { op }));
  }

  // 返回 HTTP 状态（0 = 网络不通 / 超时）。404 = 服务端已不认这个 opId（超时 / 被撤掉 / 服务端重启过）。
  // 带超时：服务端卡住时回传不会永远挂着（流式 op 的回传是串行的，一条挂死后面全堵）。大块按体积放宽。
  async function postResult(link, payload) {
    try {
      const body = JSON.stringify(payload);
      const res = await deps.fetch(link.origin + '/api/device/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + link.token },
        body,
        signal: AbortSignal.timeout(resultTimeoutMs + Math.round(body.length / RESULT_MIN_RATE * 1000)),
      });
      if (!res.ok && res.status !== 404) log('[device] 回传结果失败：HTTP ' + res.status);
      return res.status;
    } catch (e) { log('[device] 回传结果失败：' + (e?.message || e)); return 0; }
  }

  // 流式 op 的分块回传：严格串行，send 返回该块的 HTTP 状态；drain 等全部送完（最终结果在它之后发）
  function createStream(link, opId) {
    let chain = Promise.resolve();
    return {
      send(chunk) { const p = chain.then(() => postResult(link, { opId, partial: true, chunk })); chain = p.catch(() => {}); return p; },
      drain() { return chain; },
    };
  }

  async function handleOp(link, msg) {
    const op = String(msg.op || '');
    const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
    const who = {
      by: String(msg.meta?.by || 'agent').slice(0, 40),
      session: String(msg.meta?.session || '').slice(0, 80),
      title: String(msg.meta?.title || '').slice(0, 80),
    };
    // 终端里的每一下按键也是一条 op——不刷「最近一次操作」，免得状态里永远是 pty.write。
    // 高频小 op（端口转发、分块读写）照记，广播节流到 1 秒一次。
    if (!op.startsWith('pty.') || op === 'pty.open') {
      state.lastOp = op; state.lastOpAt = Date.now();
      if (isChunkyOp(op, args)) emitThrottled(); else emit();
    }
    const stream = createStream(link, msg.opId);
    let payload;
    try {
      payload = { opId: msg.opId, ok: true, result: await execOp(op, args, who, stream) };
    } catch (e) {
      payload = { opId: msg.opId, ok: false, error: String(e?.message || e).slice(0, 1000) };
    }
    await stream.drain();
    await postResult(link, payload);
  }

  // ── 连接循环 ────────────────────────────────────────────────────────────

  async function connectOnce(link) {
    const ctl = new AbortController();
    abort = ctl;
    // 首包超时：45s 卡死检测要等收到响应头后才开始计时；服务端接了连接却一直不回头（事件循环卡住、隧道半开）时
    // 以前会无限挂在这里，设备看着「正在接入」永远不动。
    let headerTimedOut = false;
    const hdr = setTimeout(() => { headerTimedOut = true; try { ctl.abort(); } catch {} }, headerTimeoutMs);
    let res;
    try {
      res = await deps.fetch(link.origin + '/api/device/stream', {
        headers: { Accept: 'text/event-stream', Authorization: 'Bearer ' + link.token, 'X-Bridge-Client': clientHeader() },
        signal: ctl.signal,
      });
    } catch (e) {
      if (headerTimedOut) throw new Error(`服务端 ${Math.round(headerTimeoutMs / 1000)} 秒没有应答设备通道`);
      throw e;
    } finally { clearTimeout(hdr); }
    if (res.status === 401) { const e = new Error('设备令牌已失效（被吊销或换了账号）'); e.revoked = true; throw e; }
    if (!res.ok || !res.body) throw new Error('服务端返回 ' + res.status);
    connects++;
    state.connected = true; state.since = Date.now(); state.error = ''; state.attempts = 0;
    emit();
    log('[device] 已连上设备通道 ' + link.origin);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let stall = null;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => { try { ctl.abort(); } catch {} }, STALL_MS); };
    arm();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buf += decoder.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = frame.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;   // 心跳注释
          let msg; try { msg = JSON.parse(line.slice(5).trim()); } catch { continue; }
          // 不 await：让读循环继续收心跳；op 天然按到达顺序开始
          if (msg && msg.opId && msg.op) handleOp(link, msg);
        }
      }
    } finally {
      clearTimeout(stall);
      state.connected = false;
      emit();
    }
  }

  // 可被 restart() 叫醒的等待
  function nap(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { wake = null; resolve(); }, ms);
      wake = () => { clearTimeout(timer); wake = null; resolve(); };
    });
  }

  // 退避：1→2→4→…→30s，±20% 抖动（服务端重启时别让所有设备同一拍涌上去）。
  // 这一轮【真连上过】（哪怕后来因网络错误断开）就从最短退避重新算——以前只有正常结束才复位，
  // 断一次之后沿用旧的 8s、16s，服务端早就回来了设备还在等（10-21 复现）。
  async function loop() {
    if (looping) return;
    looping = true;
    let backoff = backoffMin;
    try {
      while (wanted) {
        const link = deps.getLink();
        if (!link || !link.token || !link.origin || deps.getTier() === 'off') break;
        const before = connects;
        let failure = null;
        try { await connectOnce(link); }
        catch (e) { failure = e; }
        if (!wanted) break;
        const restarted = resetBackoff;   // restart() 主动断的：马上重连，不算退避
        resetBackoff = false;
        if (connects !== before || restarted) backoff = backoffMin;
        const wait = restarted ? 50 : Math.max(50, Math.round(backoff * (0.8 + random() * 0.4)));
        if (failure) {
          state.error = String(failure?.message || failure);
          state.attempts++;
          emit();
          if (failure.revoked) { log('[device] ' + state.error); deps.onRevoked?.(); break; }
          if (failure.name !== 'AbortError') log(`[device] 设备通道断开，${(wait / 1000).toFixed(1)}s 后重连：${state.error}`);
        }
        await nap(wait);
        // 等待中被 restart() 叫醒：从最短退避重新来
        if (resetBackoff) { resetBackoff = false; backoff = backoffMin; continue; }
        if (!restarted) backoff = Math.min(backoff * 2, backoffMax);
      }
    } finally { looping = false; }
  }

  return {
    status,
    /** 按当前链接与档位连上（已连就什么都不做）。档位为 off / 没令牌时保持离线。状态真变了才广播。 */
    start() {
      const was = wanted;
      wanted = true;
      loop();
      if (!was) emit();
    },
    /** 断开（急停、切服务器、退出）。开着的终端一并收掉——急停就是要这台电脑上什么都别再跑。 */
    stop(reason = '') {
      wanted = false;
      try { abort?.abort(); } catch {}
      wake?.();
      killAllPtys(reason || '断开设备通道');
      killAllShells(reason || '断开设备通道');
      if (reason) log('[device] 断开设备通道：' + reason);
      emit();
    },
    /** 换了服务器 / 令牌 / 档位：断开重连。正在退避等待的循环当场叫醒，从最短退避重新来。 */
    restart() {
      try { abort?.abort(); } catch {}
      wanted = true;
      resetBackoff = true;
      wake?.();
      setTimeout(() => loop(), 50);
    },
    forgetGrants() { sessionGrants.clear(); },
    /** 退出前：收掉终端、停掉巡检定时器。 */
    dispose() { killAllPtys('客户端退出', { final: true }); killAllShells('客户端退出'); clearInterval(ptyReaper); clearTimeout(chunkyEmitTimer); chunkyEmitTimer = null; },
    terminals: () => ptys.size,
    // 测试用
    _execOp: execOp,
    _handleOp: handleOp,
  };
}

const nullStream = { send: async () => 200, drain: async () => {} };

module.exports = { createDeviceAgent, describeOp, CAPS };
