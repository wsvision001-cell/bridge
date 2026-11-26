// Mac 客户端包的目录：管理员把构建好的 zip / dmg 放进去，这里列出来、认版本、算校验和、按 Range 流式发出去。
//
// 版本号：同目录下有同名加 .json 的说明文件（Bridge-mac.zip.json：{ "version": "…", "notes": "…" }）就用它，
// 否则从文件名里认（见 versions.mjs）。两样都认不出的包不发，写进 problems 给管理员看。
// 只发这个目录第一层里的普通文件：子目录、符号链接、点开头的文件一律不列，下载也只认列出来的名字。

import { createReadStream } from 'node:fs';
import { readdir, readFile, realpath, lstat } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { compareVersions, validVersion, versionFromName } from './versions.mjs';

export const PACKAGE_RE = /\.(zip|dmg)$/i;
const SIDECAR_MAX = 64 * 1024;

/**
 * 下载请求里给的文件名能不能用：只许是一个文件名（不带任何分隔符、不是 . / ..、不含控制字符），扩展名是 zip / dmg。
 * 合格回原名，否则 null。真正放行前还要在列出来的包里找得到它（见 findPackage）。
 */
export function safeName(name) {
  if (typeof name !== 'string') return null;
  if (!name || name.length > 200) return null;
  if (/[\\/:\0-\x1f\x7f]/.test(name)) return null;
  if (name.startsWith('.') || name.includes('..')) return null;
  if (!PACKAGE_RE.test(name)) return null;
  return name;
}

/** file 是不是在 dir 里面（第一层或更深）。Windows 不分大小写。两个都应是绝对路径、最好是 realpath 过的。 */
export function isInside(dir, file) {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const kindOf = (name) => (/\.dmg$/i.test(name) ? 'dmg' : 'zip');

async function readSidecar(file) {
  try {
    const st = await lstat(file);
    if (!st.isFile() || st.size > SIDECAR_MAX) return null;
    const raw = await readFile(file, 'utf8');
    const j = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch { return null; }
}

/**
 * 列出目录里的包：[{ name, kind, size, mtimeMs, version, notes, file }]，以及认不出的（problems）。
 * 目录不存在 = 空列表（还没放包），不算错。
 */
export async function scanPackages(dir) {
  const packages = [];
  const problems = [];
  let entries = [];
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (e) {
    if (e?.code !== 'ENOENT') problems.push('读不了包目录：' + (e?.code || e?.message || e));
    return { packages, problems };
  }
  for (const ent of entries) {
    const name = ent.name;
    // Dirent.isFile() 对符号链接是 false：链接出去的文件不发
    if (!ent.isFile() || !safeName(name)) continue;
    const file = path.join(dir, name);
    let st;
    try { st = await lstat(file); } catch { continue; }
    if (!st.isFile()) continue;
    const side = await readSidecar(file + '.json');
    const sideVer = side && typeof side.version === 'string' ? side.version.trim() : '';
    const version = validVersion(sideVer) ? sideVer : versionFromName(name);
    if (!version) { problems.push(`「${name}」认不出版本号：文件名里带上版本（如 Bridge-2026.11.25.1430-mac.zip），或放一个 ${name}.json 写 {"version": "…"}`); continue; }
    const notes = side && typeof side.notes === 'string' ? side.notes.slice(0, 2000) : '';
    packages.push({ name, kind: kindOf(name), size: st.size, mtimeMs: st.mtimeMs, version, notes, file });
  }
  return { packages, problems };
}

/**
 * 最新的一版：版本号最大的那一组文件（同一版可以同时有 zip 和 dmg）。组内 zip 在前（客户端「手动替换」解压即用），同类按修改时间新的在前。
 * 没有包回 null。
 */
export function latestRelease(packages) {
  if (!Array.isArray(packages) || !packages.length) return null;
  let best = null;
  for (const p of packages) if (!best || compareVersions(p.version, best) > 0) best = p.version;
  const files = packages.filter((p) => compareVersions(p.version, best) === 0)
    .sort((a, b) => (a.kind === b.kind ? b.mtimeMs - a.mtimeMs : a.kind === 'zip' ? -1 : 1));
  const notes = files.find((f) => f.notes)?.notes || '';
  return { version: files[0].version, files, notes };
}

/** 在列出来的包里按名字找（Windows 上文件名不分大小写，这里照样精确比——下载地址是我们自己发出去的，大小写不会变）。 */
export function findPackage(packages, name) {
  const n = safeName(name);
  if (!n) return null;
  return (packages || []).find((p) => p.name === n) || null;
}

/**
 * 解析 Range 头（只认单段 bytes=a-b、bytes=a-、bytes=-n）。
 * → { start, end, partial } | { invalid: true }（该回 416）。没有 Range 头 = 整个文件。
 */
export function parseRange(header, size) {
  const full = { start: 0, end: size - 1, partial: false };
  if (!header) return full;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!m || (!m[1] && !m[2])) return full;   // 看不懂的写法（多段等）按规范可以忽略，整份发
  let start, end;
  if (!m[1]) {
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return { invalid: true };
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return { invalid: true };
  return { start, end, partial: true };
}

// 校验和按（文件, 大小, 修改时间）缓存：包大，每次现算太慢；文件换了这三样总有一样变。
const shaCache = new Map();
export function sha256Of(pkg) {
  const key = pkg.file + '\0' + pkg.size + '\0' + pkg.mtimeMs;
  let p = shaCache.get(key);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      createReadStream(pkg.file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
    });
    p.catch(() => shaCache.delete(key));
    if (shaCache.size > 32) shaCache.delete(shaCache.keys().next().value);
    shaCache.set(key, p);
  }
  return p;
}

// Content-Disposition：ASCII 回落名 + RFC 5987 的 UTF-8 原名（包名可能带中文）
export function dispositionOf(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * 发一个包：先确认它真在包目录里（realpath 过，挡住换成链接的情况），再按 Range 流式发。
 * 文件在发的途中被换掉 / 删掉：还没发头就回 503，发了一半就掐断——别挂着、也别冒成未捕获异常。
 */
export async function sendPackage(req, res, dir, pkg) {
  let realDir, realFile;
  try { realDir = await realpath(dir); realFile = await realpath(pkg.file); }
  catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
  if (!isInside(realDir, realFile) || path.dirname(realFile) !== realDir) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return;
  }
  const r = parseRange(req.headers.range, pkg.size);
  if (r.invalid) { res.writeHead(416, { 'Content-Range': `bytes */${pkg.size}` }); res.end(); return; }
  const headers = {
    'Content-Type': pkg.kind === 'dmg' ? 'application/x-apple-diskimage' : 'application/zip',
    'Content-Length': pkg.size ? r.end - r.start + 1 : 0,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': dispositionOf(pkg.name),
    ...(r.partial ? { 'Content-Range': `bytes ${r.start}-${r.end}/${pkg.size}` } : {}),
  };
  if (req.method === 'HEAD' || !pkg.size) { res.writeHead(r.partial ? 206 : 200, headers); res.end(); return; }
  const stream = createReadStream(realFile, { start: r.start, end: r.end });
  stream.on('error', () => {
    if (!res.headersSent) { try { res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30' }); res.end('package changed, retry'); } catch {} }
    else res.destroy();
  });
  res.on('close', () => stream.destroy());
  stream.once('open', () => { res.writeHead(r.partial ? 206 : 200, headers); stream.pipe(res); });
}
