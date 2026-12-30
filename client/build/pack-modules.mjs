// 出四个功能扩展的离线包（Media Studio / Codex / Antigravity / dimensio），与基础版共用同一个打包号。
//
//   node build\pack-modules.mjs [--stage <staging>] [--out <dir>] [--only codex,agy] [--public]
//
// --public（或环境变量 BRIDGE_EDITION=public）= 公开版出包：
//   · 与私有版一样支持 Codex，页面由发行树内置的完整前端资源提供；
//   · 每个包压缩前过素材闸门（bridge 仓库 scripts/public/asset-gate.mjs，dist 模式：字体 name 表 + 已知第三方文件哈希），
//     不过就失败。
// modules.json 写明 edition（public / private）：发往公开 Release 的环节只认 edition=public 的那份。
// stage-meta.json 也带 edition 时两边必须一致（同一次出包不能一半公开版、一半私有版）。
//
// 先跑 build\stage.ps1：它写 stage-meta.json（buildId / version / bridgeRepo / 干净前端构建目录）。
// 每个包 = bridge-module.json（写入 version + buildId）+ server\（仓库 modules\<id>\server）+ web\（干净前端构建里
// 归它的 chunk，见 web/scripts/module-chunks.mjs 的 bridge-modules.json）+ 各自的载荷：
//   studio    node_modules\（@google/genai、google-auth-library——基础版已卸掉）+ local-image\ 脚本
//   codex     bin\（codex.exe 与辅助程序、rg.exe）、codex-path\、codex-resources\：OpenAI 官方发布的那一份，见 codex-package.mjs
//   agy       没有额外载荷（2026-11-18 经 ACP 重做的分页）：只有服务端与前端，不带 agy.exe——Antigravity CLI 是 Google 的专有程序，
//             和不内嵌 claude.exe 同理；用户在自己电脑上装好并登录 agy，扩展按 %LOCALAPPDATA%\agy\bin\agy.exe / PATH 找它
//             （modules/agy/server/acp/binary.mjs）。第三方依赖（zod、MCP SDK）都在主包，经 core-resolve 回落取用。
//   dimensio  harness\（server、web\dist、tools、生产依赖）
// 产物：<out>\bridge-module-<id>-<version>.zip + <out>\modules.json（make-installer.ps1 并进 latest.json）。
// 包里只放程序，不放任何凭据：Codex、Antigravity 的登录态都在用户自己机器上。

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codexPackage } from './codex-package.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = path.resolve(HERE, '..');
const arg = (k, d = '') => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };

const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const STAGE = path.resolve(arg('stage', path.join(LOCALAPPDATA, 'bridge-client-build', 'stage')));
const OUT = path.resolve(arg('out', path.join(CLIENT_ROOT, 'dist', 'modules')));
const WORK = path.join(LOCALAPPDATA, 'bridge-client-build', 'modules');
const ONLY = arg('only') ? new Set(arg('only').split(',')) : null;
const PUBLIC = process.argv.includes('--public') || process.env.BRIDGE_EDITION === 'public';
const TAR = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'bsdtar';
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const readJson = (f) => { const raw = readFileSync(f, 'utf8'); return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw); };
const log = (m) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
const npm = (cwd, args) => execFileSync(NPM, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

const metaFile = path.join(STAGE, 'stage-meta.json');
if (!existsSync(metaFile)) throw new Error(`找不到 ${metaFile} —— 先跑 build\\stage.ps1`);
const meta = readJson(metaFile);
const REPO = meta.bridgeRepo;
const WEB = meta.webOut;
const EDITION = PUBLIC ? 'public' : 'private';
if (meta.edition && meta.edition !== EDITION) {
  throw new Error(`stage.ps1 出的是 ${meta.edition} 版，这里却按 ${EDITION} 版打包——两边要一致（BRIDGE_EDITION=public 或都不设）`);
}
const chunks = readJson(path.join(WEB, 'bridge-modules.json'));
log(`打包号 ${meta.buildId}（仓库 ${REPO}，${EDITION === 'public' ? '公开版' : '私有版'}）`);

// 拷目录，跳过测试文件
function copyTree(src, dst, { skip = () => false } = {}) {
  cpSync(src, dst, {
    recursive: true,
    filter: (s) => !/\.test\.(mjs|ts|cjs)$/.test(s) && !skip(s),
  });
}

function stripDebug(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) stripDebug(p);
    else if (/\.(pdb|map)$/i.test(ent.name)) rmSync(p, { force: true });
  }
}

// 前端：某个扩展在干净构建里的文件 + public 目录 → <pkg>\web\
function copyWeb(id, dest) {
  const m = chunks.modules[id];
  if (!m) throw new Error('bridge-modules.json 里没有 ' + id);
  for (const f of m.files) {
    mkdirSync(path.dirname(path.join(dest, f)), { recursive: true });
    cpSync(path.join(WEB, f), path.join(dest, f));
  }
  for (const d of m.publicDirs || []) {
    // Codex 的 chatgpt/ = Codex 分页的界面（bridge 仓库 web/public/chatgpt/，随前端构建进产物，见 web/scripts/chatgpt-page.mjs）
    if (!existsSync(path.join(WEB, d))) throw new Error(`前端构建里没有 ${d}/（${id} 扩展要用）——bridge 仓库 web/public/chatgpt/ 缺了 Codex 分页的界面，补齐后重跑 stage.ps1`);
    copyTree(path.join(WEB, d), path.join(dest, d));
  }
  return m.files.length;
}

const PACKERS = {
  // Media Studio（2026-11-04 接替 vertex 扩展，服务端 registry 的 RETIRED_MODULES 把旧 id 指过来）
  studio(pkg) {
    cpSync(path.join(REPO, 'modules', 'studio', 'local-image'), path.join(pkg, 'local-image'), { recursive: true });
    // 依赖版本跟仓库实装的一致
    const ver = (name) => readJson(path.join(REPO, 'node_modules', ...name.split('/'), 'package.json')).version;
    const deps = { '@google/genai': ver('@google/genai'), 'google-auth-library': ver('google-auth-library') };
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'bridge-module-studio', private: true, type: 'module', dependencies: deps }, null, 2));
    log('  装 Vertex 依赖 ' + JSON.stringify(deps));
    npm(pkg, ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock']);
    stripDebug(path.join(pkg, 'node_modules'));
  },
  agy() {},
  async codex(pkg) {
    const { dir, version } = await codexPackage({ cacheDir: path.join(HERE, '.cache'), tar: TAR, log });
    log('  Codex ' + version);
    // 语音运行库 app-server 用不上，不带
    const voice = path.join(dir, 'codex-resources', 'voice');
    cpSync(dir, pkg, { recursive: true, filter: (s) => s !== voice });
    // 服务端把 bin\ 放进 PATH 最前，agent 的命令从那里找 rg.exe
    cpSync(path.join(dir, 'codex-path', 'rg.exe'), path.join(pkg, 'bin', 'rg.exe'));
    for (const f of ['codex-LICENSE.txt', 'codex-NOTICE.txt']) cpSync(path.join(HERE, 'licenses', f), path.join(pkg, f));
  },
  dimensio(pkg) {
    const src = path.join(REPO, 'harness'), dst = path.join(pkg, 'harness');
    if (!existsSync(path.join(src, 'web', 'dist', 'index.html'))) throw new Error('缺 harness\\web\\dist —— stage.ps1 加 -Rebuild 或先在 harness 里 npm run build');
    copyTree(path.join(src, 'server'), path.join(dst, 'server'));
    // 已删除的两个嵌入页（deepseek / zhipu，2026-10-22）：harness 前端没重建前 dist 里还留着旧拷贝，不能带
    copyTree(path.join(src, 'web', 'dist'), path.join(dst, 'web', 'dist'), { skip: (s) => /[\\/]dist[\\/](deepseek|zhipu)([\\/]|$)/.test(s) });
    copyTree(path.join(src, 'tools'), path.join(dst, 'tools'), { skip: (s) => /[\\/](\.venv|__pycache__)([\\/]|$)/.test(s) });
    for (const f of ['package.json', 'package-lock.json', 'tsconfig.json']) if (existsSync(path.join(src, f))) cpSync(path.join(src, f), path.join(dst, f));
    log('  装 harness 生产依赖');
    npm(dst, ['ci', '--omit=dev', '--no-audit', '--no-fund']);
    stripDebug(path.join(dst, 'node_modules'));
  },
};

// 公开版：包里不能有第三方受版权素材。闸门脚本取自本次打包的 bridge 仓库（规则跟源码同版本）。
async function assetGate(dir, id) {
  const gateFile = path.join(REPO, 'scripts', 'public', 'asset-gate.mjs');
  if (!existsSync(gateFile)) throw new Error('公开版出包要素材闸门，但仓库里没有 ' + gateFile);
  const gate = await import(pathToFileURL(gateFile).href);
  const r = gate.scanTree(dir, { mode: 'dist' });
  if (r.errors.length) { console.error(gate.formatReport(r)); throw new Error(`素材闸门没过：${id} 离线包里有第三方受版权素材`); }
  log(`  素材闸门通过（${id}）`);
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

mkdirSync(OUT, { recursive: true });
const manifestOut = { version: meta.version, buildId: meta.buildId, edition: EDITION, modules: {} };
const prev = existsSync(path.join(OUT, 'modules.json')) ? readJson(path.join(OUT, 'modules.json')) : null;
// --only 时沿用上一次的其余包：只认同一个打包号、同一个版本（edition）的——旧清单没写 edition 的都是私有版出的
const prevSame = prev?.buildId === meta.buildId && (prev.edition || 'private') === EDITION;

for (const id of ['studio', 'codex', 'agy', 'dimensio']) {
  // 这份源码里没有的扩展（modules\<id>\bridge-module.json 不在）不出包
  if (!existsSync(path.join(REPO, 'modules', id, 'bridge-module.json'))) { log(`跳过 ${id}（这份源码里没有）`); continue; }
  if (ONLY && !ONLY.has(id)) {
    if (prevSame && prev.modules?.[id]) manifestOut.modules[id] = prev.modules[id];
    continue;
  }
  log(`打包 ${id}`);
  const pkg = path.join(WORK, id);
  rmSync(pkg, { recursive: true, force: true });
  mkdirSync(pkg, { recursive: true });
  const repoMod = path.join(REPO, 'modules', id);
  const manifest = readJson(path.join(repoMod, 'bridge-module.json'));
  copyTree(path.join(repoMod, 'server'), path.join(pkg, 'server'));
  writeFileSync(path.join(pkg, 'bridge-module.json'), JSON.stringify({ ...manifest, version: meta.version, buildId: meta.buildId }, null, 2));
  log(`  前端 ${copyWeb(id, path.join(pkg, 'web'))} 个文件`);
  await PACKERS[id](pkg);
  if (PUBLIC) await assetGate(pkg, id);

  const file = `bridge-module-${id}-${meta.version}.zip`;
  const zip = path.join(OUT, file);
  rmSync(zip, { force: true });
  log('  压缩…');
  execFileSync(TAR, ['--options', 'hdrcharset=UTF-8', '-a', '-cf', zip, '-C', pkg, '.'], { stdio: 'inherit' });
  const size = statSync(zip).size;
  manifestOut.modules[id] = { file, size, sha256: await sha256(zip), version: meta.version };
  log(`  → ${file}（${(size / 1048576).toFixed(1)} MB）`);
}

writeFileSync(path.join(OUT, 'modules.json'), JSON.stringify(manifestOut, null, 2));
// 清掉别的打包号留下的旧离线包（dist 里只留这一版）
const keep = new Set(Object.values(manifestOut.modules).map((m) => m.file));
for (const f of readdirSync(OUT)) if (/^bridge-module-.*\.zip$/.test(f) && !keep.has(f)) rmSync(path.join(OUT, f), { force: true });
log(`完成：${OUT}`);
