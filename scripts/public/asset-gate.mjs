#!/usr/bin/env node
// 公开发行闸门：第三方素材 + 泄漏扫描。公开仓 CI、pre-commit、导出脚本（export.mjs）和各出包脚本
// （stage.ps1 / pack-modules.mjs / build-apk.ps1，公开版时）共用这一份规则。
//
//   node scripts/public/asset-gate.mjs [--root <目录>] [--mode source|dist] [--git | --all]
//        [--leaks-file <json>] [--blocklist-file <json>] [--allow-host <主机名>]… [--text-file <文件>] [--json] [--quiet]
//
//   --mode source（默认）：源码树。查 ① 保留路径（只给开发用、不进公开树的页面目录）② 已知第三方文件的内容哈希
//                         ③ 字体 name 表 ④ 代码里的「照搬」标记 ⑤ 泄漏（个人路径、邮箱、手机号、隧道 / 账号 id、密钥形状）。
//   --mode dist：出包目录（安装包 staging、离线包、apk 的 www）。只查 ②③，④⑤ 只查我们自己的产物（跳过 node_modules）。
//   扫哪些文件：--git = 只看 git 跟踪的文件（CI 在公开仓里跑用）；--all = 整目录遍历（跳过 .git 与 node_modules）；
//              都不给时，source 模式下 root 在 git 工作树里就看「跟踪的 + 没被 .gitignore 忽略的新文件」——运行时数据、
//              凭据、会话记录这类被忽略的文件不扫、不打印——否则整目录遍历；dist 模式总是整目录遍历。
//   --leaks-file：额外的泄漏规则（JSON 数组 [{ "re": "正则", "flags": "i", "what": "说明" }]）。个人标识不能写进公开仓，
//                 CI 从密钥里落一个文件传进来；导出脚本直接把私有规则传给 scanTree。
//   --blocklist-file：额外的已知第三方文件哈希单（格式同 third-party-blocklist.json），并进默认单子。
//   --allow-host：放行的完整主机名（例如项目自己的 *.workers.dev 中继）。
//   --text-file：只对一个文本文件做泄漏扫描（commit-msg 钩子用：--text-file .git/COMMIT_EDITMSG）。
// 报告只给「文件:行」和命中行的摘录；摘录里的密钥形状只留前 6 位、手机号中间打码。
// 有错误退出码 1；私人称呼类语境（GENERIC_LEAKS 的 warn 规则）只告警，不失败。
//
// 字体只按 name 表判断（Vite 会把文件改名成 xxx-DDbPpJLK.woff2，按文件名查不到）：
//   · 版权 / 商标 / 厂商 / 许可里出现 Anthropic PBC、Dinamo、OpenAI、BSPK → 失败（专有字体）；
//   · 版权是「Google LLC. All Rights Reserved」且许可字段里没有开源许可 → 失败；
//   · 没有许可字段（nameID 13/14 都空）且家族名不在 OPEN_FONT_FAMILIES 白名单 → 失败；
//   · 有许可字段但不像任何开源许可 → 失败；
//   · 读不出 name 表（没有这张表、文件截断、压缩格式解不开）→ 失败：无法确认许可就不放行。
// 已知第三方文件的内容哈希在 third-party-blocklist.json：{ sha256: { size, kind, type } }。
//   kind=asset：素材；导出时改了名 / 挪了位置的副本按内容剔除，还在原路径的报「还没换成自有素材」。
//   kind=source：源码，出现即失败（剔了引用它的代码会坏），等替换。

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliDecompressSync, inflateSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ── 保留路径：只给开发用的页面目录（玻璃对比页的原版拷贝），不进公开树；出现就失败（防误提交）。相对仓库根，目录以 / 结尾 ──
// Codex 分页的界面（web/public/chatgpt/）属于发行视觉资源，按 visual-assets.json 的内容哈希放行，不在这里。
export const RESERVED_PATHS = ['web/dev/lg-ref/', 'web/public/lg-ref/'];
const isUnder = (rel, p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p);
export const forbiddenPath = (rel) => RESERVED_PATHS.find((p) => isUnder(rel, p)) || null;

// ── 已知第三方文件（内容哈希）──────────────────────────────────────────────────────────────
// { sha256: { size, kind: 'asset'|'source', type?, path?, why? } }。公开树里的单子只有 size / kind / type；
// path（原路径）与 why 只在维护者私有仓的完整单子里（export.mjs 导出时用 publicBlocklist 生成精简版）。
const DEFAULT_BLOCKLIST = path.join(HERE, 'third-party-blocklist.json');
const blocklistCache = new Map();
export function loadBlocklist(file = DEFAULT_BLOCKLIST) {
  if (blocklistCache.has(file)) return blocklistCache.get(file);
  let entries = {};
  try { entries = JSON.parse(readFileSync(file, 'utf8')).files || {}; } catch {}
  const map = new Map(Object.entries(entries));
  blocklistCache.set(file, map);
  return map;
}
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// 同一份已提交的文本，Windows 上 autocrlf 检出是 CRLF、Linux / CI 上是 LF，字节不同；视觉清单与已知第三方哈希可能是在
// 任一边算的。文本按「原样 / 全 LF / 全 CRLF」三种写法比对；前 8000 字节有 NUL 的（git 判二进制的同一条线）只比原样。
// latin1 往返逐字节不变，只动 \r\n / \n。
const looksBinary = (buf) => buf.subarray(0, 8000).includes(0);
export function eolCanonical(buf) {
  if (looksBinary(buf) || !buf.includes(13)) return buf;
  return Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}
export function eolVariants(buf) {
  if (looksBinary(buf)) return [buf];
  const s = buf.toString('latin1');
  const lf = s.replace(/\r\n/g, '\n');
  return [...new Set([s, lf, lf.replace(/\n/g, '\r\n')])].map((v) => (v === s ? buf : Buffer.from(v, 'latin1')));
}
/** 清单里记的内容哈希：文本按全 LF 算，二进制原样算——在哪个平台上生成都一样。 */
export const contentHash = (buf) => sha256(eolCanonical(buf));

// 文件大类（公开单子里只留这个，不留原路径与说明）
export function fileType(rel) {
  const ext = path.extname(String(rel || '')).toLowerCase().slice(1);
  if (/^(woff2?|ttf|otf|ttc|otc|eot)$/.test(ext)) return 'font';
  if (/^(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/.test(ext)) return 'image';
  if (/^(m?js|cjs|jsx|ts|tsx|mts|svelte|wgsl|glsl)$/.test(ext)) return 'script';
  if (ext === 'css') return 'style';
  if (/^html?$/.test(ext)) return 'page';
  if (/^(json|md|txt)$/.test(ext)) return 'data';
  return 'other';
}
// 完整单子 → 公开精简版（键排序，输出稳定）
export function publicBlocklist(map) {
  const files = {};
  for (const h of [...map.keys()].sort()) {
    const e = map.get(h);
    files[h] = { size: e.size, kind: e.kind === 'source' ? 'source' : 'asset', type: e.type || fileType(e.path) };
  }
  return {
    note: '已知第三方文件的内容哈希（素材闸门 asset-gate.mjs 用）：出现即失败。kind=source 为源码文件；文本文件按两种换行形态各记一条。',
    files,
  };
}

// ── 字体 name 表 ──────────────────────────────────────────────────────────────────────────
const FONT_EXT = /\.(woff2|woff|ttf|otf|ttc|otc|eot)$/i;
// WOFF2 表目录里的已知表名（标志位低 6 位是下标；63 = 后面跟 4 字节显式表名）
const WOFF2_TAGS = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ',
  'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
  'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat',
  'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];

function sfntNameTable(buf, base) {
  const n = buf.readUInt16BE(base + 4);
  for (let i = 0; i < n; i++) {
    const rec = base + 12 + i * 16;
    if (buf.toString('latin1', rec, rec + 4) !== 'name') continue;
    const off = buf.readUInt32BE(rec + 8), len = buf.readUInt32BE(rec + 12);
    if (off + len > buf.length) return null;   // 截断
    return buf.subarray(off, off + len);
  }
  return null;
}

function woffNameTable(buf) {
  const n = buf.readUInt16BE(12);
  for (let i = 0; i < n; i++) {
    const rec = 44 + i * 20;
    if (buf.toString('latin1', rec, rec + 4) !== 'name') continue;
    const off = buf.readUInt32BE(rec + 4), comp = buf.readUInt32BE(rec + 8), orig = buf.readUInt32BE(rec + 12);
    if (off + comp > buf.length) return null;
    const data = buf.subarray(off, off + comp);
    return comp < orig ? inflateSync(data) : data;
  }
  return null;
}

function woff2NameTable(buf) {
  let p = 48;
  const u8 = () => { if (p >= buf.length) throw new Error('截断'); return buf[p++]; };
  const base128 = () => { let v = 0; for (let i = 0; i < 5; i++) { const b = u8(); v = v * 128 + (b & 0x7f); if (!(b & 0x80)) return v; } throw new Error('UIntBase128 过长'); };
  const u255 = () => { const c = u8(); if (c === 253) { const v = buf.readUInt16BE(p); p += 2; return v; } if (c === 255) return u8() + 253; if (c === 254) return u8() + 506; return c; };
  const flavor = buf.toString('latin1', 4, 8);
  const numTables = buf.readUInt16BE(12);
  const totalCompressed = buf.readUInt32BE(20);
  let srcOffset = 0, name = null;
  for (let i = 0; i < numTables; i++) {
    const flags = u8();
    const idx = flags & 0x3f, ver = flags >> 6;
    const tag = idx === 63 ? buf.toString('latin1', p, (p += 4)) : WOFF2_TAGS[idx];
    const origLength = base128();
    const transformed = tag === 'glyf' || tag === 'loca' ? ver === 0 : ver !== 0;
    const length = transformed ? base128() : origLength;
    if (tag === 'name' && !name) name = { offset: srcOffset, length };
    srcOffset += length;
  }
  if (flavor === 'ttcf') {   // 字体集合：跳过集合目录
    p += 4;
    const fonts = u255();
    for (let f = 0; f < fonts; f++) { const nt = u255(); p += 4; for (let k = 0; k < nt; k++) u255(); }
  }
  if (!name || p + totalCompressed > buf.length) return null;
  const data = brotliDecompressSync(buf.subarray(p, p + totalCompressed));
  if (name.offset + name.length > data.length) return null;
  return data.subarray(name.offset, name.offset + name.length);
}

// EOT（IE 的嵌入字体）：小端头，偏移 34 处魔数 0x504C；字体数据在尾部 FontDataSize 字节。
// MTX 压缩（Flags & 0x4）的解不开 → null（按「读不出 name 表」失败）；异或加密（0x10000000）按 0x50 还原。
function eotSfnt(buf) {
  if (buf.length < 82 || buf.readUInt16LE(34) !== 0x504c) return null;
  const eotSize = buf.readUInt32LE(0), dataSize = buf.readUInt32LE(4), flags = buf.readUInt32LE(12);
  if (flags & 0x4) return null;
  const end = Math.min(eotSize, buf.length);
  if (dataSize < 12 || dataSize > end) return null;
  const data = Buffer.from(buf.subarray(end - dataSize, end));
  if (flags & 0x10000000) for (let i = 0; i < data.length; i++) data[i] ^= 0x50;
  return data;
}

const decodeName = (platform, encoding, bytes) => {
  if (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10 || encoding === 0))) {
    const sw = Buffer.from(bytes);
    for (let i = 0; i + 1 < sw.length; i += 2) { const t = sw[i]; sw[i] = sw[i + 1]; sw[i + 1] = t; }
    return sw.toString('utf16le');
  }
  if (platform === 1) return Buffer.from(bytes).toString('latin1');
  return '';
};

const SFNT_SIGS = new Set(['\x00\x01\x00\x00', 'OTTO', 'true', 'typ1']);
// 读字体的 name 表 → { family, full, copyright, trademark, manufacturer, designer, vendorUrl, license, licenseUrl }；
// 不是字体 / 没有 name 表 / 解析失败返回 null。同一 nameID 的各语言、各平台版本都收进来（去重后用换行拼起来）。
export function readFontNames(buf) {
  if (!buf || buf.length < 12) return null;
  let table = null;
  try {
    const sig = buf.toString('latin1', 0, 4);
    if (sig === 'wOF2') table = woff2NameTable(buf);
    else if (sig === 'wOFF') table = woffNameTable(buf);
    else if (sig === 'ttcf') table = sfntNameTable(buf, buf.readUInt32BE(12));
    else if (SFNT_SIGS.has(sig)) table = sfntNameTable(buf, 0);
    else {
      const inner = eotSfnt(buf);
      if (inner && SFNT_SIGS.has(inner.toString('latin1', 0, 4))) table = sfntNameTable(inner, 0);
    }
  } catch { return null; }
  if (!table || table.length < 6) return null;
  const count = table.readUInt16BE(2), strOff = table.readUInt16BE(4);
  const byId = new Map();
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    if (r + 12 > table.length) break;
    const platform = table.readUInt16BE(r), encoding = table.readUInt16BE(r + 2), id = table.readUInt16BE(r + 6);
    const len = table.readUInt16BE(r + 8), off = table.readUInt16BE(r + 10);
    const s = decodeName(platform, encoding, table.subarray(strOff + off, strOff + off + len)).replace(/\0/g, '').trim();
    if (!s) continue;
    if (!byId.has(id)) byId.set(id, new Set());
    byId.get(id).add(s);
  }
  if (!byId.size) return null;   // 有表头没有任何记录：等于没有 name 表
  const get = (...ids) => { for (const id of ids) if (byId.has(id)) return [...byId.get(id)].join('\n'); return ''; };
  return {
    family: get(16, 1), full: get(4), copyright: get(0), trademark: get(7), manufacturer: get(8), designer: get(9),
    vendorUrl: get(11), license: get(13), licenseUrl: get(14),
  };
}

const PROPRIETARY_FONT = [
  [/Anthropic\s*PBC/i, 'Anthropic 专有字体'],
  [/Dinamo/i, 'Dinamo 字体厂（OpenAI Sans）'],
  [/\bOpenAI\b/i, 'OpenAI 专有字体'],
  [/\bBSPK\b/, 'BSPK 字体厂'],
];
const GOOGLE_ARR = /Google\s+LLC\.?\s*All\s+Rights\s+Reserved/i;
const OPEN_LICENSE = /Open\s*Font\s*License|\bOFL\b|scripts\.sil\.org|openfontlicense|Apache\s+License|apache\.org\/licenses|\bMIT\b|opensource\.org\/licenses|Bitstream\s+Vera|GNU\s+(Lesser\s+)?General\s+Public|\bGPL\b|Ubuntu\s+Font\s+Licen[cs]e|Liberation\s+Fonts?\s+licen[cs]e|Creative\s+Commons|\bCC0\b|public\s+domain|Unlicense/i;
// 没有许可字段、但许可已核实为开源的家族（子集化 / 网页版常把 nameID 13/14 剥掉）。只放核实过的，随包附许可文本。
export const OPEN_FONT_FAMILIES = [
  /^Inter(?: |$)/,                 // Inter（OFL 1.1，harness/web/src/assets/fonts/OFL-Inter.txt）
  /^JetBrains Mono(?: |$)/,        // JetBrains Mono（OFL 1.1）
  /^Noto (?:Sans|Serif)(?: |$)/,   // Noto Sans / Serif（含 CJK，OFL 1.1）
  /^Source (?:Sans|Serif|Code)(?: |$)/,  // Adobe Source 系列（OFL 1.1）
  /^Newsreader(?: |$)/,            // Newsreader（OFL 1.1）
  /^Crimson (?:Text|Pro)(?: |$)/,  // Crimson（OFL 1.1）
  /^Geist(?: Mono)?(?: |$)/,       // Geist（OFL 1.1）
  /^KaTeX_/,                       // KaTeX 数学字体（MIT，随 katex 依赖进前端构建）
];

// 一个字体是否放行：null = 放行；否则返回原因。names 为 null（读不出 name 表）一律不放行。
export function judgeFont(names) {
  if (!names) return '读不出 name 表，无法确认许可';
  const meta = [names.copyright, names.trademark, names.manufacturer, names.designer, names.vendorUrl, names.license, names.licenseUrl].join('\n');
  for (const [re, why] of PROPRIETARY_FONT) if (re.test(meta)) return why;
  const lic = names.license + '\n' + names.licenseUrl;
  const hasLicense = !!lic.trim();
  if (GOOGLE_ARR.test(names.copyright) && !OPEN_LICENSE.test(lic)) return 'Google 专有字体（All Rights Reserved，无开源许可）';
  if (!hasLicense) return OPEN_FONT_FAMILIES.some((re) => re.test(names.family)) ? null : '没有许可字段，且不在开源字体白名单里';
  if (!OPEN_LICENSE.test(lic)) return '许可字段不是开源许可：' + lic.trim().slice(0, 80);
  return null;
}

// ── 代码里的「照搬」标记 ──────────────────────────────────────────────────────────────────
// 拼接写法：本文件自己不含这些标记，免得扫到自己。
const j = (...s) => s.join('');
export const CODE_MARKERS = [
  [new RegExp(j('官方代码', '原样')), '照搬官方代码'],
  [new RegExp(j('官方常量', '原样')), '照搬官方常量'],
  [new RegExp(j('官方', '原样')), '照搬官方原件'],
  [new RegExp(j('原样', '提取')), '原样提取的第三方样式'],
  [new RegExp(j('原样', '未动')), '原样未动的第三方 path'],
  [new RegExp(j('Generated from ', 'ChatGPT'), 'i'), 'ChatGPT 生成 / 抓取的样式'],
  [new RegExp(j('Figma\\s*编辑器', '运行时[^\\n]{0,24}截获')), 'Figma 运行时截获的代码'],
  [new RegExp(j('claude\\.ai\\s*DOM\\s*', '复制')), '从 claude.ai DOM 复制的图形'],
  // 「原文照搬」只认代码语境（shader / 着色器 / 代码 / 源码 / bundle 之后），提示词里「按原文照搬保存正文」这类用法不算
  [new RegExp(j('(?:shader|着色器|代码|源码|bundle)[^\\n]{0,8}原文', '照搬'), 'i'), '照搬第三方源码原文'],
  [new RegExp(j('逐行', '移植')), '逐行移植的第三方代码'],
  [new RegExp(j('原样', '移植')), '原样移植的第三方代码'],
  [new RegExp(j('逆向官方\\s*', 'bundle'), 'i'), '逆向官方编译包得来的代码'],
  [new RegExp(j('\\bSF ', 'Symbols\\b')), 'Apple SF Symbols 字形'],
  [new RegExp(j('byte for ', 'byte'), 'i'), '按原字节照搬的第三方文件'],
];

// ── 泄漏规则（通用，可公开）。个人标识（用户名、私有域名、桶名、隧道 id、作者邮箱）由调用方传入 ──────
// kind：secret = 密钥形状（测试文件里的 FAKE / DUMMY 假值放行；报告里打码）；warn = 只告警。
// 占位用户名（文档 / 测试里的示例路径）：单个字母、you / user / mock 之类，下划线开头的系统目录（多用户根里的 _system），
// 以及 <名字> %USERNAME% ${HOME} 这类模板
const NOT_A_NAME = '(?:[A-Za-z]|you|your|yourname|user|username|USERNAME|name|me|someone|Public|Default|All Users|runneradmin|runner|Administrator|admin|example|alice|bob|xxx|foo|test|mock|demo|bridge|dev|node|ubuntu|vscode|app|<|%|\\$|\\{|\\*|\\.\\.\\.|…)';
const NAME_END = '(?![A-Za-z0-9_.-])';
// 名字不是占位符、也不以下划线开头
const NOT_PLACEHOLDER = `(?!${NOT_A_NAME}${NAME_END}|_)`;
const PHONE = /(?<![\d\w.+\-/#:=x])(?:\+?86[-\s]?)?1[3-9]\d{9}(?![\d\w])/;
const IDENTITY = 'Claude Code 身份句（冒充 Claude Code 直连）';
// 只把 CLI 自己加的这句话显示给人看、不拿它拼请求的文件。加进来之前先看清它不发模型请求
// 源码树里一处；出安装包时服务端整个放在 app-core/ 下，是同一个文件
const SHOWS_IDENTITY = new Set(['src/runtime/claude-prompt/preview.mjs', 'app-core/src/runtime/claude-prompt/preview.mjs']);
export const GENERIC_LEAKS = [
  // Windows 路径不分大小写：C:\Users\x、c:\users\x 都算
  [new RegExp(`[A-Za-z]:(?:\\\\\\\\|\\\\|/)Users(?:\\\\\\\\|\\\\|/)${NOT_PLACEHOLDER}[A-Za-z0-9_.-]+`, 'i'), '个人目录路径（Windows）'],
  [new RegExp(`(?<![A-Za-z0-9_:])/(?:[Uu]sers|home)/${NOT_PLACEHOLDER}[a-z][A-Za-z0-9_.-]*/`), '个人目录路径（macOS / Linux）'],
  // Git Bash / MSYS 写法：/c/Users/<名字>
  [new RegExp(`(?<![A-Za-z0-9_.:/-])/[A-Za-z]/[Uu]sers/${NOT_PLACEHOLDER}[A-Za-z0-9_.-]+`), '个人目录路径（Git Bash / MSYS）'],
  [/\b[A-Za-z0-9._%+-]+@(?:outlook|hotmail|live|msn|gmail|googlemail|qq|foxmail|163|126|yeah|sina|sohu|icloud|yahoo|proton|protonmail)\.(?:com|cn|net|me)\b/i, '个人邮箱'],
  [PHONE, '手机号'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.cfargotunnel\.com\b/i, 'Cloudflare 命名隧道 id'],
  [/credentials-file\s*:\s*\S*\.json/i, 'Cloudflare 隧道凭据文件'],
  [/\b(?:tunnel|TunnelID)\b["'\s:=]+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, 'Cloudflare 命名隧道 id'],
  [/\baccount[_-]?id\b["'\s:=]+[0-9a-f]{32}\b/i, 'Cloudflare 账号 id'],
  [/\b[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\b/i, 'Cloudflare Workers 个人子域'],
  [/\b[a-z0-9][a-z0-9-]{2,62}\.oss-[a-z0-9-]+\.aliyuncs\.com\b/i, '阿里云 OSS 桶'],
  [/sk-ant-[A-Za-z0-9_-]{24,}/, 'Anthropic 密钥', 'secret'],
  [/AIza[0-9A-Za-z_-]{35}/, 'Google 密钥', 'secret'],
  [/\bgh[pousr]_[0-9A-Za-z]{30,}/, 'GitHub 令牌', 'secret'],
  [/github_pat_[0-9A-Za-z_]{40,}/, 'GitHub 令牌', 'secret'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '私钥', 'secret'],
  [/xox[baps]-[0-9A-Za-z-]{10,}/, 'Slack 令牌', 'secret'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS 访问密钥', 'secret'],
  [/\bLTAI[0-9A-Za-z]{12,30}\b/, '阿里云 AccessKey', 'secret'],
  [/\beyJhIjoi[A-Za-z0-9+/=_-]{40,}/, 'Cloudflare 隧道令牌', 'secret'],
  // 拿订阅令牌、以 Claude Code 身份自己拼请求直连接口（开源路线 2.3）：Claude Code 之外的代码里出现它的身份句
  // 或订阅令牌直连用的 beta 头就失败。依赖目录（SDK 自带的 CLI）不扫。
  [new RegExp(j('official CLI ', 'for Claude')), IDENTITY],
  [new RegExp(j('oauth-2025', '-04-20')), '订阅令牌直连头（冒充 Claude Code 直连）'],
  [new RegExp(j('老', '板')), '私人语境（换成「维护者」或删掉）', 'warn'],
];
// 测试文件里的「密钥」只要不是真货就放行：带 FAKE / DUMMY / MARK 字样、私钥头（测试用来造敏感文件），或测试常量名
const isFakeInTest = (rel, line) => /\.test\.(m?js|ts|cjs|mts)$/.test(rel)
  && (/FAKE|DUMMY|MARK|MIIabc|TOKEN_[A-Z]\b/.test(line) || /PRIVATE KEY-----/.test(line));

// 报告摘录打码：密钥形状只留前 6 位，手机号中间四位换成 ****
const globalRe = (re) => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
const SECRET_RES = GENERIC_LEAKS.filter(([, , k]) => k === 'secret').map(([re]) => globalRe(re));
const PHONE_G = globalRe(PHONE);
export function redact(s) {
  let t = String(s);
  for (const re of SECRET_RES) t = t.replace(re, (m) => m.slice(0, 6) + '***');
  return t.replace(PHONE_G, (m) => m.slice(0, m.length - 8) + '****' + m.slice(-4));
}
const excerpt = (raw, n) => redact(raw.trim()).slice(0, n);

const TEXT_EXT = new Set(['.mjs', '.mts', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.svelte', '.css', '.html', '.htm', '.json', '.md', '.ps1',
  '.psm1', '.cmd', '.bat', '.vbs', '.py', '.yml', '.yaml', '.txt', '.iss', '.toml', '.sh', '.gradle', '.kts', '.xml', '.properties',
  '.java', '.kt', '.webmanifest', '.svg', '.env', '.example', '.ini', '.cfg', '.conf', '.nsi', '.rc', '.plist']);
export const isTextFile = (rel) => {
  const base = rel.split('/').pop();
  if (/^(Dockerfile|LICENSE|NOTICE|README|\.gitignore|\.dockerignore|\.gitattributes|\.env\.example|\.npmrc|\.editorconfig)$/i.test(base)) return true;
  const ext = path.extname(base).toLowerCase();
  return ext !== '' && TEXT_EXT.has(ext);
};

// 闸门自己的文件：规则里本来就写着这些标记与私人称呼的字样，只豁免这两项；泄漏规则（含调用方传入的私有规则）照扫。
const SELF = new Set(['scripts/public/asset-gate.mjs', 'scripts/public/asset-gate.test.mjs', 'scripts/public/third-party-blocklist.json']);

function walk(dir, base, out, skipDir) {
  let ents;
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of ents) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) { if (!skipDir(ent.name)) walk(p, base, out, skipDir); }
    else if (ent.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

const gitLines = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  .split('\0').filter(Boolean);

// git：true = 只看跟踪的文件；'auto' = source 模式下 root 在 git 工作树里就看「跟踪的 + 没被忽略的新文件」，否则遍历；
// false = 整目录遍历（source 跳过 .git 与 node_modules，dist 只跳过 .git）。
export function listFiles(root, { git = false, mode = 'source' } = {}) {
  const exists = (rel) => existsSync(path.join(root, rel));
  if (git === true) return gitLines(root, ['ls-files', '-z']).filter(exists);
  if (git === 'auto' && mode === 'source') {
    let list = null;
    try { list = gitLines(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).filter(exists); } catch {}
    // 不在 git 工作树里（或 root 整个被忽略、列出来是空的）：退回整目录遍历
    if (list && list.length) return [...new Set(list)];
  }
  const skip = mode === 'source' ? (n) => n === '.git' || n === 'node_modules' : (n) => n === '.git';
  return walk(root, root, [], skip);
}

function compileLeaks(list = []) {
  return list.map((x) => (Array.isArray(x) ? x : [new RegExp(x.re, x.flags || ''), x.what || '泄漏', x.kind]));
}
// 放行的完整主机名先换成占位符再匹配：主机名里的子串（如个人子域）也就不会再被别的规则抓到
const maskHosts = (line, hosts) => {
  let s = line;
  for (const h of hosts) if (h) s = s.split(h).join('«allowed-host»');
  return s;
};

// 扫一棵树。返回 { errors: [{ rule, rel, line?, detail, kind?, orig? }], warnings: […], removable: [rel…] }。
//   leaks：额外泄漏规则（[RegExp, 说明, kind?] 或 { re, flags, what }）；allowHosts：放行的完整主机名；
//   files：只扫这些（相对 root）；skipText(rel)：这些文件不做文本扫描；git：见 listFiles。
//   removable：kind=asset、知道原路径、而且不在原路径上的已知第三方副本（导出时可直接剔除）；还在原路径的照样是错误
//   （「还没换成自有素材」），不进 removable——剔掉它，引用它的代码就坏了。
export function loadVisualHashes(file = path.join(HERE, 'visual-assets.json')) {
  if (!existsSync(file)) return new Set();
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  if (manifest.schema !== 1 || !manifest.files || Object.values(manifest.files).some((v) => !/^[a-f0-9]{64}$/.test(v))) {
    throw new Error('发布视觉资源清单无效：' + file);
  }
  return new Set(Object.values(manifest.files));
}

export function scanTree(root, { mode = 'source', git = false, leaks = [], allowHosts = [], files = null, skipText = null, blocklist = null, visualHashes = loadVisualHashes() } = {}) {
  const errors = [], warnings = [], removable = [];
  const block = blocklist || loadBlocklist();
  const sizes = new Set([...block.values()].map((e) => e.size));
  const rules = [...GENERIC_LEAKS, ...compileLeaks(leaks)];
  const list = files || listFiles(root, { git, mode });
  for (const rel of list) {
    const abs = path.join(root, rel);
    let st;
    try { st = statSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    const inDeps = /(^|\/)node_modules\//.test(rel);
    let buf = null, vs = null, hs = null;
    const read = () => (buf ||= readFileSync(abs));
    const variants = () => (vs ||= eolVariants(read()));
    const hashes = () => (hs ||= variants().map(sha256));
    // 仅固定快照的精确字节可作为发行素材（文本不计换行符写法，见 eolVariants）。个人信息与密钥仍走下方完整扫描。
    const small = st.size <= 8 * 1024 * 1024;
    const visual = visualHashes.size > 0 && !inDeps && small && hashes().some((h) => visualHashes.has(h));
    if (mode === 'source' && !visual) {
      const fp = forbiddenPath(rel);
      if (fp) errors.push({ rule: 'path', rel, detail: '保留路径，不进公开树：' + fp });
    }
    // 依赖目录（npm 包，不经 autocrlf）只按原样大小预筛，免得出包扫描把 node_modules 每个文件都读一遍
    if (!visual && (sizes.has(st.size) || (small && !inDeps && variants().some((b) => sizes.has(b.length))))) {
      const hit = hashes().map((h) => block.get(h)).find(Boolean);
      if (hit) {
        const kind = hit.kind === 'source' ? 'source' : 'asset';
        const orig = hit.path || null;
        const atOrig = !!orig && rel === orig;
        const what = hit.type || fileType(orig || rel);
        const detail = (atOrig ? `还没换成自有素材（${what}，内容仍是已知第三方文件）` : `已知第三方文件（${what}${orig ? '，原 ' + orig : ''}）`)
          + (hit.why ? '：' + hit.why : '');
        errors.push({ rule: 'hash', rel, detail, kind, orig });
        if (kind === 'asset' && orig && !atOrig) removable.push(rel);
      }
    }
    if (FONT_EXT.test(rel)) {
      const names = readFontNames(read());
      const why = visual ? null : judgeFont(names);
      if (why) {
        errors.push({ rule: 'font', rel, detail: names ? `${why}（${names.family || '?'}；${(names.copyright || '').split('\n')[0].slice(0, 70)}）` : why });
      }
      continue;
    }
    if ((mode === 'dist' && inDeps) || !isTextFile(rel) || (skipText && skipText(rel))) continue;
    if (st.size > 8 * 1024 * 1024) continue;
    const self = SELF.has(rel);
    const text = read().toString('utf8');
    const lines = text.split('\n');
    if (!self && !visual) {
      for (const [re, what] of CODE_MARKERS) {
        const i = lines.findIndex((l) => re.test(l));
        if (i >= 0) errors.push({ rule: 'marker', rel, line: i + 1, detail: `${what} —— ${excerpt(lines[i], 100)}` });
      }
    }
    lines.forEach((raw, i) => {
      const line = maskHosts(raw, allowHosts);
      for (const [re, what, kind] of rules) {
        if (kind === 'warn' && self) continue;
        if (!re.test(line)) continue;
        if (kind === 'secret' && isFakeInTest(rel, line)) continue;
        if (what === IDENTITY && SHOWS_IDENTITY.has(rel)) continue;
        const hit = { rule: kind === 'warn' ? 'warn' : 'leak', rel, line: i + 1, detail: `${what} —— ${excerpt(raw, 120)}` };
        (kind === 'warn' ? warnings : errors).push(hit);
      }
    });
    // 路径本身带个人标识（如 C:\Users\<名字> 写进了文件名）
    for (const [re, what, kind] of rules) if (kind !== 'warn' && kind !== 'secret' && re.test(rel)) errors.push({ rule: 'leak', rel, detail: `${what}（路径）` });
  }
  return { errors, warnings, removable };
}

// 导出用：剔除挪了位置 / 改了名的已知第三方副本（scanTree 的 removable），再查剩下的文本文件有没有按文件名引用它们——
// 有引用说明删了会坏（构建失败、图 404），记成 rule=ref 的错误。还在原路径的原件不在 removable 里，不会被删。
// 返回 { removed: [rel…], refErrors: [{ rule: 'ref', rel, detail }] }。skipRef(rel)：这些文件不查引用。
// visualHashes：发行视觉资源的内容哈希（同 scanTree），这些字节是发行树要带的原版素材，不当副本剔除。
export function pruneCopies(root, { blocklist = null, skipRef = () => false, visualHashes } = {}) {
  const { removable } = scanTree(root, { mode: 'dist', skipText: () => true, blocklist, ...(visualHashes ? { visualHashes } : {}) });
  for (const rel of removable) rmSync(path.join(root, rel), { force: true });
  const refErrors = [];
  if (removable.length) {
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const gone = removable.map((rel) => [new RegExp(`(?:^|[^A-Za-z0-9_.-])${esc(rel.split('/').pop())}(?![A-Za-z0-9_.-])`), rel]);
    for (const rel of listFiles(root, { mode: 'dist' })) {
      if (!isTextFile(rel) || skipRef(rel)) continue;
      let s;
      try { s = readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
      for (const [re, g] of gone) if (re.test(s)) refErrors.push({ rule: 'ref', rel, detail: `引用了按内容剔除的 ${g}（换成自有素材，或删掉引用）` });
    }
  }
  return { removed: removable, refErrors };
}

// 单个文本（提交说明等）的泄漏扫描
export function scanText(text, { leaks = [], allowHosts = [] } = {}) {
  const rules = [...GENERIC_LEAKS, ...compileLeaks(leaks)];
  const errors = [], warnings = [];
  String(text).split('\n').forEach((raw, i) => {
    if (raw.startsWith('#')) return;   // git 提交说明里的注释行
    const line = maskHosts(raw, allowHosts);
    for (const [re, what, kind] of rules) {
      if (!re.test(line)) continue;
      (kind === 'warn' ? warnings : errors).push({ rule: kind === 'warn' ? 'warn' : 'leak', line: i + 1, detail: `${what} —— ${excerpt(raw, 120)}` });
    }
  });
  return { errors, warnings };
}

export function formatReport({ errors = [], warnings = [] }, { limit = 80 } = {}) {
  const out = [];
  const label = { path: '保留路径', hash: '已知第三方文件', font: '字体', marker: '照搬标记', leak: '泄漏', ref: '剔除后仍被引用' };
  const groups = new Map();
  for (const e of errors) { if (!groups.has(e.rule)) groups.set(e.rule, []); groups.get(e.rule).push(e); }
  for (const [rule, list] of groups) {
    out.push(`✖ ${label[rule] || rule}：${list.length} 处`);
    for (const e of list.slice(0, limit)) out.push(`  ${e.rel || ''}${e.line ? ':' + e.line : ''}  ${e.detail}`);
    if (list.length > limit) out.push(`  …另有 ${list.length - limit} 处`);
  }
  if (warnings.length) {
    const byFile = new Map();
    for (const w of warnings) byFile.set(w.rel || '(文本)', (byFile.get(w.rel || '(文本)') || 0) + 1);
    out.push(`⚠ 告警：${warnings.length} 处，分布在 ${byFile.size} 个文件（不阻断）`);
  }
  return out.join('\n');
}

// ── CLI ───────────────────────────────────────────────────────────────────────────────────
async function main(argv) {
  const opt = (k) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : ''; };
  const many = (k) => argv.flatMap((a, i) => (a === '--' + k && argv[i + 1] ? [argv[i + 1]] : []));
  const leaksFile = opt('leaks-file') || process.env.BRIDGE_LEAKS_FILE || '';
  const leaks = leaksFile ? JSON.parse(readFileSync(leaksFile, 'utf8')) : [];
  const allowHosts = many('allow-host');
  const json = argv.includes('--json'), quiet = argv.includes('--quiet');
  let result;
  if (opt('text-file')) {
    result = scanText(readFileSync(opt('text-file'), 'utf8'), { leaks, allowHosts });
  } else {
    const root = path.resolve(opt('root') || process.cwd());
    const mode = opt('mode') === 'dist' ? 'dist' : 'source';
    const git = argv.includes('--git') ? true : argv.includes('--all') ? false : 'auto';
    let blocklist = null;
    const extra = many('blocklist-file');
    if (extra.length) {
      blocklist = new Map(loadBlocklist());
      for (const f of extra) for (const [h, e] of Object.entries(JSON.parse(readFileSync(f, 'utf8')).files || {})) blocklist.set(h, e);
    }
    result = scanTree(root, { mode, git, leaks, allowHosts, blocklist });
  }
  if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else if (result.errors.length) console.error(formatReport(result));
  else console.log('✔ 素材闸门通过' + (result.warnings.length && !quiet ? `（${result.warnings.length} 处告警，不阻断）` : ''));
  return result.errors.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e?.stack || e); process.exit(2); });
}
