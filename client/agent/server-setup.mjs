// 本机服务端（安装时勾了「同时在本机装服务端」）的初始化：把这台电脑配成一台 bridge 服务器。
//
// **GUI（desktop/server-setup.html）与 CLI 共用这一份实现**：向导只是皮，写配置的手永远只有一只，两边永不走样。
//
// 只产出一个文件：数据根下的 data\config.json（bridge 原生配置；程序目录可覆盖升级，绝不落配置）。
// 向导只管「最少必要配置」——工作空间、端口、谁能连接、Claude 认证；其余（扩展、公网访问、多用户、全局助手……）
// 都在 bridge 自己的设置页 / 服务端控制台里改。
//   · Claude 订阅令牌直接写进号池（claudeAccounts / claudeActiveAccount）并设为当前号——config.oauthToken 只在号池
//     还不存在时被播种一次（claude-account.mjs），往它里写，重跑向导时号池里的旧号会照样盖过新令牌（S4）。
//   · Anthropic API Key 写 anthropicApiKey，server-run.mjs 把它作为 ANTHROPIC_API_KEY 交给 bridge（Claude Code 的
//     认证顺序里 API key 先于订阅令牌，所以两者二选一：选了订阅令牌就把 API key 删掉）。
//   · dimensio 是可选扩展，它的厂商 key 在 dimensio 自己的设置页里填、加密保存；这里不再生成 dimensio\.env（S1/S8）。
//     老安装留下的那份照旧有效：bridge 的 dimensio 扩展默认就读 <数据根>\dimensio\.env。
//   · 已退役的中继字段 relayHost 不再写；老向导写过的 {enabled:false} 顺手删掉。
//
//   node agent/server-setup.mjs                           按默认值初始化（工作空间 ~\bridge-vault、允许局域网）
//   node agent/server-setup.mjs --workspace D:\ws --port 8790 --local-only
//   node agent/server-setup.mjs --claude-token sk-ant-oat01-…   （--oauth-token 同义）
//   node agent/server-setup.mjs --anthropic-key sk-ant-api03-…

import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, statSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { DATA_DIR, appDir, parseJsonLoose } from './client-config.mjs';

export const SERVER_CONFIG_PATH = path.join(DATA_DIR, 'config.json');
// 老向导生成的 dimensio 厂商 key 文件：不再写，存在就照旧交给 bridge（server-run.mjs）。
export const HARNESS_ENV_PATH = path.join(DATA_DIR, 'dimensio', '.env');

const DEFAULT_WORKSPACE = path.join(os.homedir(), 'bridge-vault');
export const DEFAULT_PORT = 8787;

function atomicWrite(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

// ── 局域网地址（S12）─────────────────────────────────────────────────────────────
// 只报手机真能连上的地址：按网卡名排除虚拟网卡（Hyper-V / WSL 的 vEthernet、VMware、VirtualBox、代理软件的 TUN……），
// 再按 IP 段排除 198.18/15（Clash 一类 fake-ip TUN）与 169.254/16（没拿到 DHCP 的自动地址）。物理网卡（以太网 / WLAN）排前面。
const VIRTUAL_NIC = /vEthernet|WSL|VMware|VirtualBox|Hyper-V|Loopback|Meta|Clash|Mihomo|TAP|TUN|Npcap|docker|vmnet|Bluetooth|Teredo|isatap/i;
const PHYSICAL_NIC = /^(以太网|Ethernet|WLAN|Wi-?Fi|无线|本地连接|Local Area Connection|eth\d|en\d|wlan\d|wlp|enp)/i;

/** 局域网 IPv4，[{ address, name }]，物理网卡在前。ifaces 可注入（单测用）。 */
export function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (VIRTUAL_NIC.test(name)) continue;
    for (const iface of list || []) {
      if (iface.family !== 'IPv4' && iface.family !== 4) continue;
      if (iface.internal) continue;
      if (/^198\.(1[89])\./.test(iface.address) || /^169\.254\./.test(iface.address)) continue;
      out.push({ address: iface.address, name, physical: PHYSICAL_NIC.test(name) });
    }
  }
  out.sort((a, b) => Number(b.physical) - Number(a.physical));
  return out.map(({ address, name }) => ({ address, name }));
}

export function loadServerConfig() {
  try { return parseJsonLoose(readFileSync(SERVER_CONFIG_PATH, 'utf8')); } catch { return null; }
}

/** 已初始化？（config.json 存在且令牌与工作空间都有了）。与 desktop/main.cjs 的 isServerInitialized 同一判定。 */
export function isServerInitialized() {
  const cfg = loadServerConfig();
  return Boolean(cfg && cfg.token && cfg.vaultPath);
}

// 这台电脑上 Claude Code 自己登录过（~/.claude/.credentials.json）：号池里留空令牌的号就用它，不填令牌也能用。
function hasClaudeLogin() {
  try {
    const raw = parseJsonLoose(readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8'));
    return Boolean(raw?.claudeAiOauth?.accessToken);
  } catch { return false; }
}

function poolOf(cfg) {
  return Array.isArray(cfg?.claudeAccounts) ? cfg.claudeAccounts.filter((a) => a && typeof a === 'object') : [];
}

/** Claude 认证现状（给向导第三步回显，不含任何完整凭据）。 */
export function claudeAuthState(cfg = loadServerConfig()) {
  const pool = poolOf(cfg);
  const active = pool.find((a) => a.id === cfg?.claudeActiveAccount) || pool[0] || null;
  const apiKey = String(cfg?.anthropicApiKey || '').trim();
  const legacy = !pool.length && String(cfg?.oauthToken || '').trim();
  return {
    // 号池里带令牌的号数（老配置只有 oauthToken、还没启动过时也算一个）
    tokens: pool.filter((a) => String(a.token || '').trim()).length + (legacy ? 1 : 0),
    activeLabel: active ? String(active.label || '') : '',
    activeHasToken: Boolean(active ? String(active.token || '').trim() : legacy),
    apiKeyTail: apiKey ? apiKey.slice(-4) : '',
    login: hasClaudeLogin(),
  };
}

/** 给向导预填的现状：主机名、局域网地址、已有配置（重跑向导时回显）。**不含访问令牌**（S9）：令牌只在 accessInfo()。 */
export function serverState() {
  const cfg = loadServerConfig();
  return {
    initialized: isServerInitialized(),
    hostname: os.hostname(),
    lan: lanAddresses(),
    dataDir: DATA_DIR,
    configPath: SERVER_CONFIG_PATH,
    defaults: {
      workspace: cfg?.vaultPath || DEFAULT_WORKSPACE,
      port: Number(cfg?.port || DEFAULT_PORT),
      allowLan: cfg ? cfg.bindHost !== '127.0.0.1' : true,
    },
    claude: claudeAuthState(cfg),
  };
}

/** 完成页 / 「访问信息」用：访问令牌与本机、局域网地址。只经本机向导页的 IPC 给出（main.cjs）。 */
export function accessInfo() {
  const cfg = loadServerConfig();
  if (!cfg || !cfg.token) return null;
  const port = Number(cfg.port || DEFAULT_PORT);
  const allowLan = cfg.bindHost !== '127.0.0.1';
  return {
    token: String(cfg.token),
    port,
    allowLan,
    local: `http://127.0.0.1:${port}/`,
    lan: allowLan ? lanAddresses().map((x) => ({ ...x, url: `http://${x.address}:${port}/` })) : [],
    workspace: String(cfg.vaultPath || ''),
    dataDir: DATA_DIR,
    claude: claudeAuthState(cfg),
  };
}

// ── 校验 ───────────────────────────────────────────────────────────────────────
// 报错文案是给人看的中文（向导经 page-i18n 的 tr() 翻成英文；键在 page-i18n.js「server-setup.mjs 抛的报错」一节）。

function checkWorkspace(raw) {
  const s = String(raw || '').trim();
  if (!s || !path.isAbsolute(s) || (process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(s) && !/^\\\\/.test(s))) {
    throw new Error('工作空间要填一个绝对路径（例如 D:\\bridge-vault）。');
  }
  const ws = path.resolve(s);
  if (path.parse(ws).root === ws || path.parse(ws).root === ws + path.sep) throw new Error('别把整个磁盘当工作空间，选一个文件夹（例如 D:\\bridge-vault）。');
  const sysRoots = [process.env.SystemRoot || process.env.windir, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter(Boolean).map((p) => path.resolve(p).toLowerCase());
  const low = ws.toLowerCase();
  if (sysRoots.some((r) => low === r || low.startsWith(r + path.sep))) throw new Error('工作空间不能位于系统目录中：{path}'.replace('{path}', ws));
  try {
    mkdirSync(ws, { recursive: true });
    if (!statSync(ws).isDirectory()) throw new Error('not a directory');
    const probe = path.join(ws, `.bridge-write-test-${process.pid}`);
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
  } catch (error) {
    throw new Error('无法创建或写入工作空间：{path}（{error}）'.replace('{path}', ws).replace('{error}', String(error?.code || error?.message || error)));
  }
  return ws;
}

function checkPort(raw, fallback) {
  const port = raw === undefined || raw === null || raw === '' ? Number(fallback || DEFAULT_PORT) : Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口要在 1024–65535 之间。');
  return port;
}

// ── Claude 认证写进哪里（S4）─────────────────────────────────────────────────────
// 订阅令牌进号池的规则只有一份：服务端 src/set-auth.mjs 的 applyClaudeToken（命令行 npm run set-auth 也走它）——
//   没有号池：建「默认账号」并激活；令牌已在池里：切过去；激活号（找不到就第一个，与 claude-account.mjs 的口径一致）
//   还没令牌：填进它；否则追加「账号 N」并激活。账号上的其它字段原样保留。
// 本机服务端组件的程序目录（appDir()\src\set-auth.mjs）在就直接 import 它；只装了客户端、程序目录不全、
// 或老版本服务端还没有这个导出时，回落到下面逐行照抄的同口径实现（server-setup.test.mjs 有一条两边对拍的用例）。
function applyClaudeTokenFallback(cfg, token) {
  const t = String(token || '').trim();
  if (!t) throw new Error('令牌不能为空');
  const newId = () => 'a-' + randomBytes(4).toString('hex');
  cfg.oauthToken = t;
  const list = Array.isArray(cfg.claudeAccounts)
    ? cfg.claudeAccounts.filter((a) => a && typeof a === 'object').map((a) => ({ ...a, id: String(a.id || newId()), label: String(a.label || ''), token: String(a.token || '') }))
    : [];
  if (!list.length) {
    const id = newId();
    cfg.claudeAccounts = [{ id, label: '默认账号', token: t }];
    cfg.claudeActiveAccount = id;
    return { cfg, action: 'created', id };
  }
  const active = list.find((a) => a.id === cfg.claudeActiveAccount) || list[0];
  let action, id;
  const same = list.find((a) => a.token === t);
  if (same) { id = same.id; action = 'activated'; }
  else if (!active.token) { active.token = t; id = active.id; action = 'filled'; }
  else { id = newId(); list.push({ id, label: '账号 ' + (list.length + 1), token: t }); action = 'added'; }
  cfg.claudeAccounts = list;
  cfg.claudeActiveAccount = id;
  return { cfg, action, id };
}

/** 从程序目录载入服务端的 applyClaudeToken；不在 / 载不进 / 没有这个导出都回 null（由调用方回落）。 */
export async function loadServerTokenWriter(programRoot = appDir()) {
  const file = path.join(programRoot, 'src', 'set-auth.mjs');
  if (!existsSync(file)) return null;
  try {
    // 先看源码再 import：老版本的 set-auth.mjs 是纯脚本，一加载就拿 argv[2] 当令牌写配置、没参数就 process.exit(1)——
    // 在壳里 import 它会把壳带走，在 server-run 里会把「--no-open」写成令牌。只认带导出、且有「直接运行才动文件」守卫的新版。
    const text = readFileSync(file, 'utf8');
    if (!/export\s+function\s+applyClaudeToken\b/.test(text) || !/\bif\s*\(\s*isMain\s*\)/.test(text)) return null;
    const mod = await import(pathToFileURL(file).href);
    return typeof mod.applyClaudeToken === 'function' ? mod.applyClaudeToken : null;
  } catch { return null; }
}
const serverTokenWriter = await loadServerTokenWriter();
/** 这次用的是哪一份（'server' = 服务端的 set-auth.mjs；'fallback' = 本文件的同口径实现）。自检 / 单测用。 */
export const claudeTokenWriterSource = serverTokenWriter ? 'server' : 'fallback';

// claude: { kind: 'token' | 'apiKey', value }。value 为空 = 不动（向导里跳过、或重跑时留空）。
export function applyClaudeAuth(cfg, claude, { writer = serverTokenWriter || applyClaudeTokenFallback } = {}) {
  const value = String(claude?.value || '').trim();
  if (!value) return cfg;
  if (claude.kind === 'apiKey') {
    cfg.anthropicApiKey = value;
    return cfg;
  }
  writer(cfg, value);
  // 向导多管的两样（set-auth 不碰）：
  //  · 选了订阅令牌 = 不用按量 API key：Claude Code 的认证顺序里 API key 先于订阅令牌，留着它就盖过号池；
  //  · oauthToken 删掉：号池已就位，它只剩副作用——服务端启动时把它设成全局 CLAUDE_CODE_OAUTH_TOKEN，
  //    号池里令牌留空（= 用这台电脑上 Claude Code 自己的登录）的号就会被它悄悄顶替。
  delete cfg.anthropicApiKey;
  delete cfg.oauthToken;
  return cfg;
}

// 给单测对拍用
export { applyClaudeTokenFallback as _applyClaudeTokenFallback };

// 老向导往 config.json 里写过一堆空值 / 默认值（bridge 自带同样的默认）与已退役的 relayHost：重跑时收掉，配置文件只留真用的。
const STALE_EMPTY = ['model', 'oauthToken', 'geminiApiKey', 'deepseekApiKey', 'vertexProject'];
function pruneLegacy(cfg) {
  for (const k of STALE_EMPTY) if (cfg[k] === '') delete cfg[k];
  if (cfg.vertexLocation === 'global') delete cfg.vertexLocation;
  if (cfg.vertexMediaLocation === 'us-central1') delete cfg.vertexMediaLocation;
  const rh = cfg.relayHost;
  if (rh && typeof rh === 'object' && !Array.isArray(rh) && Object.keys(rh).every((k) => k === 'enabled') && !rh.enabled) delete cfg.relayHost;
  return cfg;
}

/**
 * 初始化（或重配）本机服务端。
 * opts: { workspace, port, allowLan, claude: { kind, value } }（老调用方的 oauthToken / anthropicApiKey 也认）。
 * 重跑时保留原令牌与未提及的既有字段（手加的 publicOrigin、features…），只覆盖向导管的那几项——向导绝不能变成「重置器」。
 * 校验不过直接抛（文案见上），一个字节都不写。
 */
export function initServer(opts = {}) {
  const prev = loadServerConfig() || {};
  const workspace = checkWorkspace(opts.workspace || prev.vaultPath || DEFAULT_WORKSPACE);
  const port = checkPort(opts.port, prev.port);
  const allowLan = opts.allowLan !== undefined ? Boolean(opts.allowLan) : (prev.bindHost !== '127.0.0.1');
  const claude = opts.claude && typeof opts.claude === 'object' ? opts.claude
    : String(opts.anthropicApiKey || '').trim() ? { kind: 'apiKey', value: opts.anthropicApiKey }
    : { kind: 'token', value: opts.oauthToken || '' };

  const cfg = pruneLegacy({
    ...prev,
    port,
    token: String(prev.token || '').trim() || randomBytes(24).toString('base64url'),
    vaultPath: workspace,
    // 多用户沙箱根：跟着数据根走，别用 bridge 源码里那个开发机盘符的默认值。
    usersRoot: String(prev.usersRoot || '').trim() || path.join(DATA_DIR, 'users'),
    // bridge 只认 BRIDGE_HOST 环境变量；这个字段由 server-run.mjs 翻译。
    bindHost: allowLan ? '0.0.0.0' : '127.0.0.1',
  });
  applyClaudeAuth(cfg, claude);
  // 全局助手的 DeepSeek key 目前没有设置页可填：CLI 留一个入口（--deepseek-key），向导不问。
  if (String(opts.deepseekApiKey || '').trim()) cfg.deepseekApiKey = String(opts.deepseekApiKey).trim();
  atomicWrite(SERVER_CONFIG_PATH, JSON.stringify(cfg, null, 2));

  return { token: cfg.token, port, workspace, allowLan, lan: allowLan ? lanAddresses() : [], configPath: SERVER_CONFIG_PATH, claude: claudeAuthState(cfg) };
}

// ── 端口上是谁（S5）──────────────────────────────────────────────────────────────
// 以前「GET / 回 ok 或 401 就当作自己已在运行」：本机已有一套 bridge（比如开发机上的正式服 8787）时，本机服务端会静默
// 「复用」别人的服务，壳再拿自己的令牌去种 cookie，只换来一个登录页。现在分四种：
//   free   没人占（按将来的监听地址试绑一下）
//   self   就是这份配置起的那套 bridge（带本配置的令牌问 /api/auth 回 admin）
//   bridge 别的 bridge 实例（认得出是 bridge，但不认这个令牌）
//   other  别的程序占着（或系统保留了这个端口）
// connected = TCP 握手成功过（对面有人在听）。agent:false 每次新建连接：keep-alive 复用的旧连接不发 'connect'。
function httpProbe(port, token, timeoutMs) {
  return new Promise((resolve) => {
    let connected = false;
    const req = http.get({
      host: '127.0.0.1', port, path: '/api/auth', timeout: timeoutMs, agent: false,
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 8192) body += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({ status: res.statusCode, json, connected: true });
      });
      res.on('error', () => resolve({ status: res.statusCode, json: null, connected: true }));
    });
    req.on('socket', (sock) => sock.once('connect', () => { connected = true; }));
    req.on('timeout', () => { req.destroy(); resolve({ status: -1, json: null, connected }); });
    req.on('error', (e) => resolve({ status: 0, code: e?.code || '', connected }));
  });
}
const looksLikeBridge = (json) => Boolean(json && typeof json === 'object' && ('kind' in json || 'agents' in json));

function tryListen(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (e) => resolve(e?.code || 'ERR'));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve('')));
  });
}

/**
 * 端口归属：{ status, detail }。host = 试绑用的地址（server-run 按将来的监听地址传，允许局域网时 0.0.0.0）。
 * **壳（bridge-client.exe）只传 127.0.0.1**：在 0.0.0.0 上试绑一下，Windows 防火墙就会给壳弹一次「已阻止此应用的部分功能」，
 * 而壳自己从不对外监听。回环上试绑照样能认出系统保留端口段（EACCES）；占着 0.0.0.0 的程序回环连得上，由下面的 HTTP 探测认出。
 * 管理员令牌只发给认得出是 bridge 的应答方（先不带令牌问一次）：试端口时撞上抓包代理、开发服务器，令牌不会进它们的日志。
 */
export async function probePort({ port, token = '', host = '0.0.0.0', timeoutMs = 1500 } = {}) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return { status: 'other', detail: 'bad port' };
  const r = await httpProbe(p, '', timeoutMs);
  if (r.status > 0) {
    if (!looksLikeBridge(r.json)) return { status: 'other', detail: 'http ' + r.status };
    // 不带令牌就认作管理员 = 免鉴权实例（BRIDGE_NO_AUTH 的本机调试控制台）：本机服务端从不这样跑，肯定不是自己
    if (!token || r.json.kind === 'admin') return { status: 'bridge' };
    const a = await httpProbe(p, token, timeoutMs);
    return a.status === 200 && a.json && a.json.kind === 'admin' ? { status: 'self' } : { status: 'bridge' };
  }
  // 连上了却没有像样的 HTTP 应答（超时、非 HTTP 协议、连上就断）：有别的程序在听
  if (r.connected) return { status: 'other', detail: r.code || 'timeout' };
  // 没人在听：按给定地址试绑一下（系统保留端口段；host 为 0.0.0.0 时还能认出只绑了某个具体网卡地址的程序）。
  // 回环也试：Windows 上通配地址与回环上的独占绑定不一定互斥
  for (const h of [...new Set([host, '127.0.0.1'])]) {
    const code = await tryListen(p, h);
    if (code) return { status: 'other', detail: code };
  }
  return { status: 'free' };
}

/** 从 port+1 往后找一个空闲端口（找不到回 0）。 */
export async function suggestPort(port, { host = '0.0.0.0', span = 30 } = {}) {
  for (let p = Number(port) + 1; p <= Math.min(65535, Number(port) + span); p++) {
    if (p === 8799) continue;   // bridge 的 dimensio 扩展默认占 8799
    const r = await probePort({ port: p, host, timeoutMs: 400 });
    if (r.status === 'free') return p;
  }
  return 0;
}

// ── CLI ──────────────────────────────────────────────────────────────────
// Windows 上 import.meta.url 和 'file://' + argv[1] 恒不相等（盘符斜杠差一道），必须 pathToFileURL。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name) => {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
  };
  const token = arg('claude-token') || arg('oauth-token');
  const apiKey = arg('anthropic-key');
  let result;
  try {
    result = initServer({
      workspace: arg('workspace'),
      port: arg('port') || undefined,
      allowLan: process.argv.includes('--local-only') ? false : undefined,
      claude: apiKey ? { kind: 'apiKey', value: apiKey } : { kind: 'token', value: token },
      deepseekApiKey: arg('deepseek-key'),
    });
  } catch (error) {
    console.error('\n  ✗ ' + (error?.message || error) + '\n');
    process.exitCode = 1;
  }
  if (result) {
    console.log('');
    console.log('  本机服务端已初始化');
    console.log('    配置文件  ' + result.configPath);
    console.log('    工作空间  ' + result.workspace);
    console.log('    访问令牌  ' + result.token);
    console.log('    本机地址  http://127.0.0.1:' + result.port + '/');
    for (const ip of result.lan) console.log('    局域网    http://' + ip.address + ':' + result.port + '/   （' + ip.name + '）');
    if (!result.claude.tokens && !result.claude.apiKeyTail && !result.claude.login) {
      console.log('    Claude    还没配置：进 bridge 后在「设置 › Claude Code › 账号」添加令牌');
    }
    console.log('');
    console.log('  起服务： node agent/server-run.mjs');
    console.log('');
  }
}

// 供 server-run.mjs：老安装留下的 dimensio\.env 还在就照旧交给 bridge。
export const hasLegacyHarnessEnv = () => existsSync(HARNESS_ENV_PATH);
