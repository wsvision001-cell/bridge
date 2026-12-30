#!/usr/bin/env node
// macOS 瘦客户端的「设备运行时」清单：从桌面壳动态 import 的入口出发，沿 import 求闭包，写成相对 src/ 的文件清单。
//
// 为什么要有它：Mac 上构建时没有 Node，stage-mac.sh 只能照单拷贝；而这些文件是服务端源码里的零依赖 ESM，
// 服务端一改 import 关系，包里就可能少文件（运行时才 ERR_MODULE_NOT_FOUND）或多带了服务端代码。
// 所以清单提交进仓库，build/mac-device-runtime.test.mjs 保证「提交的清单 == 现算的闭包」。
//
// 闭包里出现第三方包（裸说明符，node: 内置除外）、或出现服务端入口 / agent 驱动一类的文件，直接失败并打出 import 链。
//
// 用法：
//   node build/mac-device-runtime.mjs            重新计算并写入 build/mac-device-runtime.txt
//   node build/mac-device-runtime.mjs --check    只核对，不一致就非零退出（CI / 出包前）
//   node build/mac-device-runtime.mjs --list     只打印清单，不写文件

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const MANIFEST_PATH = path.join(HERE, 'mac-device-runtime.txt');
export const STUB_ROOT = path.join(HERE, 'mac-stubs');
export const STUBS = ['runtime/member-box.mjs'];

// 桌面壳（client/desktop/main.cjs 的 importDeviceRuntime / deviceRuntimeProbe）在 macOS 上会动态 import 的入口，相对 src/。
// 加了新的 importDeviceRuntime('…') 调用点，要同步加到这里。
export const ENTRIES = ['runtime/browser-actions.mjs', 'runtime/web-bridge.mjs'];

// 这些路径一旦进了闭包就说明设备运行时在往服务端里长：包里不许有服务端、agent 驱动、模型 / 媒体驱动、扩展。
// 写法同 shell 的 case 通配（* 可以跨 /），相对 src/。stage-mac.sh 的 src_forbidden() 按同一份规则再拦一道——
// Mac 上没有 Node，只能照单拷贝清单，所以清单被人改坏时要靠那边按路径独立拦住。
// 改这里必须同步改那边，mac-device-runtime.test.mjs 核对两边一致。
// runtime/claude-browser.mjs 是浏览器实例池，必须带进包，规则不能误伤它。
export const FORBIDDEN = [
  'server.mjs', 'cli.mjs', 'app-server.mjs',
  'agents/*', 'routes/*', 'mcp/*', 'plugins/*', 'modules/*',
  'runtime/server-run.mjs', 'runtime/server-setup.mjs',
  // 桌面操控（看屏幕 / 键鼠）在 macOS 上这一期不做；它是 PowerShell 实现，也不该被浏览器栈带进来
  'runtime/remote-control-desktop*',
  // agent 驱动、换号与供应商转接：模型请求只能从服务端发出
  'runtime/claude-cli*', 'runtime/claude-account*', 'runtime/claude-upstream*', 'runtime/claude-providers*',
  'runtime/codex-*', 'runtime/agy-*', 'runtime/vertex-*', 'runtime/model-hub*',
  // 图像 / 视频 / 语音 / 音乐生成驱动
  'runtime/imagen*', 'runtime/veo*', 'runtime/tts*', 'runtime/music*',
];

const HEADER = [
  '# macOS 设备运行时清单：相对 src/ 的文件，由 client/build/mac-device-runtime.mjs 生成，请勿手改。',
  '# 服务端源码的 import 关系变了之后，重新执行 node client/build/mac-device-runtime.mjs 并提交；',
  '# client/build/mac-device-runtime.test.mjs 会核对它与现算的闭包是否一致。',
];

/** 抹掉注释（字符串与模板字面量里的 // 不算注释），保留换行，方便按行匹配 import。 */
export function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && source[i] !== '\n') i++;
    } else if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) { if (source[i] === '\n') out += '\n'; i++; }
      i += 2;
    } else if (c === '\'' || c === '"') {
      // 单行字符串；遇到换行就认为它不是字符串（多半是正则里的引号），不让状态带到下一行去
      let j = i + 1;
      while (j < n && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      if (source[j] === c) { out += source.slice(i, j + 1); i = j + 1; } else { out += c; i++; }
    } else if (c === '`') {
      let j = i + 1;
      while (j < n && source[j] !== '`') j += source[j] === '\\' ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else { out += c; i++; }
  }
  return out;
}

const STATIC_FROM = /^[ \t]*(?:import|export)\b(?:[^;'"`]*?\bfrom)?[ \t\r\n]*(['"])([^'"\r\n]+)\1/gm;
const DYNAMIC_LITERAL = /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*[,)]/g;
const DYNAMIC_ANY = /\bimport\s*\(\s*([^'"\s)][^)]*|['"][^)]*['"][^)\s,][^)]*)\)/g;

/** 一个文件里的 import：{ specs: [...写死的说明符], dynamic: [...看不出目标的动态 import 源码片段] }。 */
export function scanImports(source) {
  const code = stripComments(source);
  const specs = new Set();
  for (const m of code.matchAll(STATIC_FROM)) specs.add(m[2]);
  for (const m of code.matchAll(DYNAMIC_LITERAL)) specs.add(m[2]);
  const dynamic = [];
  for (const m of code.matchAll(DYNAMIC_ANY)) dynamic.push(m[0].replace(/\s+/g, ' ').slice(0, 120));
  return { specs: [...specs], dynamic };
}

const posix = (p) => p.split(path.sep).join('/');

/** shell case 通配：只有 *（任意字符，含 /），其余按字面。 */
export function globMatch(pattern, text) {
  const re = pattern.split('*').map((p) => p.replace(/[\\^$.+?()[\]{}|]/g, '\\$&')).join('.*');
  return new RegExp('^' + re + '$').test(text);
}

/** 命中的禁入规则；没命中返回空串。 */
export function forbiddenReason(rel) {
  for (const f of FORBIDDEN) if (globMatch(f, rel)) return f;
  return '';
}

/**
 * 从入口求闭包。返回 { files: [相对 src/ 的路径，排序], dynamic: [{ file, code }] }；
 * 第三方包 / 禁入文件 / 找不到的文件 / 出了 src/ 的相对路径都会抛错，信息里带 import 链。
 */
export function computeClosure({
  srcRoot = path.join(REPO_ROOT, 'src'),
  entries = ENTRIES,
  forbidden = true,
  readFile = (f) => fs.readFileSync(f, 'utf8'),
  stubs,
  stubRoot = STUB_ROOT,
} = {}) {
  const effectiveStubs = new Set(stubs !== undefined ? stubs : (srcRoot === path.join(REPO_ROOT, 'src') ? STUBS : []));
  const parent = new Map();      // 相对路径 -> 是谁 import 进来的（入口为 null）
  const dynamic = [];
  const queue = [];
  for (const e of entries) { parent.set(e, null); queue.push(e); }
  const chain = (rel) => {
    const parts = [];
    for (let cur = rel; cur !== null && cur !== undefined; cur = parent.get(cur)) parts.unshift(cur);
    return parts.join(' -> ');
  };
  while (queue.length) {
    const rel = queue.shift();
    if (forbidden) {
      const hit = forbiddenReason(rel);
      if (hit) throw new Error(`设备运行时闭包里出现了不该进包的文件 src/${rel}（命中禁入规则 ${hit}）\n  import 链：${chain(rel)}`);
    }
    const isStub = effectiveStubs.has(rel);
    const abs = isStub ? path.join(stubRoot, ...rel.split('/')) : path.join(srcRoot, ...rel.split('/'));
    let source;
    try { source = readFile(abs); } catch {
      throw new Error(`找不到 ${isStub ? `mac-stubs/${rel}` : `src/${rel}`}\n  import 链：${chain(rel)}`);
    }
    const { specs, dynamic: dyn } = scanImports(source);
    for (const code of dyn) dynamic.push({ file: rel, code });
    for (const spec of specs) {
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        throw new Error(`设备运行时闭包里出现了第三方包或别名 import「${spec}」（在 src/${rel}）；Mac 包里不带 node_modules（node-pty 除外）\n  import 链：${chain(rel)} -> ${spec}`);
      }
      const next = posix(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
      if (next.startsWith('../')) throw new Error(`import 跑出了 src/：「${spec}」（在 src/${rel}）\n  import 链：${chain(rel)}`);
      if (parent.has(next)) continue;
      parent.set(next, rel);
      queue.push(next);
    }
  }
  return { files: [...parent.keys()].sort(), dynamic };
}

export function formatManifest(files) {
  return HEADER.join('\n') + '\n' + files.join('\n') + '\n';
}

/** 读清单文件：忽略 # 注释、空行与行尾 CR。 */
export function parseManifest(text) {
  return String(text).split('\n').map((l) => l.replace(/\r$/, '').trim()).filter((l) => l && !l.startsWith('#'));
}

function main() {
  const args = new Set(process.argv.slice(2));
  const { files, dynamic } = computeClosure();
  if (dynamic.length) {
    console.warn('注意：闭包里有看不出目标的动态 import，清单不一定完整，请人工确认：');
    for (const d of dynamic) console.warn(`  src/${d.file}: ${d.code}`);
  }
  if (args.has('--list')) { console.log(files.join('\n')); return; }
  if (args.has('--check')) {
    const have = fs.existsSync(MANIFEST_PATH) ? parseManifest(fs.readFileSync(MANIFEST_PATH, 'utf8')) : [];
    const missing = files.filter((f) => !have.includes(f));
    const extra = have.filter((f) => !files.includes(f));
    if (missing.length || extra.length) {
      console.error('清单与现算的闭包不一致：');
      for (const f of missing) console.error(`  清单里缺：${f}`);
      for (const f of extra) console.error(`  清单里多：${f}`);
      console.error('重新生成：node client/build/mac-device-runtime.mjs');
      process.exit(1);
    }
    console.log(`清单一致（${files.length} 个文件）`);
    return;
  }
  fs.writeFileSync(MANIFEST_PATH, formatManifest(files));
  console.log(`已写入 ${path.relative(REPO_ROOT, MANIFEST_PATH)}（${files.length} 个文件）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exit(1); }
}
