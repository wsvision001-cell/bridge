// 配对应用里「选服务端文件夹」要用的三样：列盘符、列子文件夹、给出一份候选（已经通到网络位置的文件夹）。
//
// 只回文件夹名：不回文件、大小、内容。隐藏 $ 开头的和系统目录，每屏最多 300 条，每次 5 秒时限。
// 碰得到 SMB 的调用都走 locate.mjs 的限流器。范围是本机盘符加管理员手打的 UNC：主机本来就有全盘权限，不再另设白名单。
// 谁能调由 pair-app 把关（只有服务器主机），这里不看身份。

import fsp from 'node:fs/promises';
import { parsePath, formatPath } from './paths.mjs';
import { limitUnc, locate as realLocate } from './locate.mjs';
import { runNetUse, runRegShares } from './win-net.mjs';

export const MAX_DIRS = 300;
export const MAX_CANDIDATES = 40;
const HIDDEN = new Set(['system volume information', '$recycle.bin', 'config.msi']);
const LETTERS = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const IO_MS = 5000;

const FS = {
  stat: (p) => fsp.stat(p),
  readdir: (p) => fsp.readdir(p, { withFileTypes: true }),
};

// 按码点排，不用 localeCompare：结果不随系统区域变
const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

export const isHiddenName = (name) => name.startsWith('$') || HIDDEN.has(name.toLowerCase());

/** 上一级：盘根 / UNC 共享根的上一级是「盘符列表」，用空串表示。 */
export function parentOf(input) {
  const p = parsePath(input);
  if (!p || p.kind === 'posix' || !p.segs.length) return '';
  return formatPath({ ...p, segs: p.segs.slice(0, -1) });
}

const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms);
  timer.unref?.();
  Promise.resolve(p).then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/**
 * 本机有哪些盘符。deps：{ fs, limit, netUse, letters, statMs }。→ [{ path: 'C:\\', name: 'C:' }]
 * 只有映射盘（net use 里有的）会碰到 SMB，断连的映射盘一个 stat 就要等到超时，所以只有它们走 SMB 限流器；
 * 其余盘符是本机卷，直接 stat、各自带时限，不排队——24 个字母一股脑塞进并发 2 的限流器时，靠后的正常盘符在排队阶段就超时消失了。
 * 查不到 net use 就保守地全部走限流器。
 */
export async function listDrives(deps = {}) {
  const fs = deps.fs || FS;
  const limit = deps.limit || limitUnc;
  const letters = deps.letters || LETTERS;
  const statMs = deps.statMs ?? 1500;
  let mapped = null;
  try { mapped = new Set((await (deps.netUse || runNetUse)()).map((m) => String(m?.drive || '')[0]?.toUpperCase()).filter(Boolean)); } catch { mapped = null; }
  const found = await Promise.all(letters.map(async (l) => {
    const p = l + ':\\';
    try {
      if (mapped === null || mapped.has(l.toUpperCase())) await limit(() => fs.stat(p), statMs);
      else await withTimeout(fs.stat(p), statMs);
      return { path: p, name: l + ':' };
    } catch { return null; }
  }));
  return found.filter(Boolean);
}

/**
 * 列一个文件夹里的子文件夹。符号链接也列（link: true）：用户的 NAS 入口多半就是盘根下的目录符号链接，
 * 是不是文件夹等选中时 locate 一并查，不在这里逐个 stat（链接指向掉线的 SMB 时一个就要等好几秒）。
 * → { ok: true, path, parent, dirs: [{ name, path, link? }], truncated } | { ok: false, code, message }
 */
export async function listDirs(input, deps = {}) {
  const fs = deps.fs || FS;
  const limit = deps.limit || limitUnc;
  const p = parsePath(input);
  if (!p || p.kind === 'posix') return { ok: false, code: 'invalid', message: '这不是一个绝对路径' };
  const text = formatPath(p);
  let entries;
  try { entries = await limit(() => fs.readdir(text), deps.timeoutMs ?? IO_MS); }
  catch (e) {
    const code = e?.code === 'ETIMEOUT' ? 'timeout' : e?.code === 'ENOENT' ? 'not-found' : 'unreadable';
    return { ok: false, code, message: code === 'timeout' ? '读这个位置超时（对方可能掉线了）' : code === 'not-found' ? '没有这个文件夹' : '读不了这个文件夹（可能没有权限）' };
  }
  const dirs = [];
  let truncated = false;
  const sorted = (entries || [])
    .filter((e) => e && typeof e.name === 'string' && (e.isDirectory?.() || e.isSymbolicLink?.()) && !isHiddenName(e.name))
    .sort((a, b) => cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.name, b.name));
  for (const e of sorted) {
    if (dirs.length >= MAX_DIRS) { truncated = true; break; }
    dirs.push({ name: e.name, path: formatPath({ ...p, segs: [...p.segs, e.name] }), ...(e.isSymbolicLink?.() ? { link: true } : {}) });
  }
  return { ok: true, path: text, parent: parentOf(text), dirs, truncated };
}

/**
 * 候选：已经能通到网络位置（UNC、本机共享）的服务端文件夹。来源按顺序：
 *   1. 管理员的 Claude 项目（projects.list，只有 admin 才带 path）；
 *   2. 各盘根目录下的符号链接；
 *   3. 映射盘符；
 *   4. 服务端本机共享。
 * deps：{ ops, who, locate, netUse, regShares, listDrives, fs, limit }。→ [{ path, label, uncText, via, source }]
 */
export async function candidates(deps = {}) {
  const locate = deps.locate || realLocate;
  const fs = deps.fs || FS;
  const limit = deps.limit || limitUnc;
  const out = [];
  const seen = new Set();
  const add = (c) => {
    const k = c.path.toLowerCase();
    if (seen.has(k) || out.length >= MAX_CANDIDATES) return;
    seen.add(k);
    out.push(c);
  };
  const viaNetwork = async (path, label, source) => {
    const l = await locate(path).catch(() => null);
    if (l && (l.kind === 'unc' || l.kind === 'server-share')) add({ path, label, uncText: l.uncText, via: l.via, source });
  };

  if (deps.ops) {
    let projects = [];
    try { projects = (await deps.ops.call('projects.list', {}, deps.who ? { who: deps.who } : {}))?.projects || []; } catch {}
    for (const pr of projects.filter((x) => x && x.path && !x.temporary).slice(0, 12)) await viaNetwork(String(pr.path), '项目：' + String(pr.name || pr.path).slice(0, 40), 'project');
  }

  let drives = [];
  try { drives = await (deps.listDrives || listDrives)({ fs, limit }); } catch {}
  let links = 0;
  for (const d of drives) {
    if (links >= 20) break;
    let entries = [];
    try { entries = await limit(() => fs.readdir(d.path), IO_MS); } catch { continue; }
    for (const e of entries) {
      if (links >= 20) break;
      if (!e.isSymbolicLink?.() || isHiddenName(e.name)) continue;
      links++;
      await viaNetwork(d.path + e.name, '链接：' + d.path + e.name, 'link');
    }
  }

  let maps = [];
  try { maps = await (deps.netUse || runNetUse)(); } catch {}
  for (const m of maps) add({ path: m.drive + '\\', label: '映射盘 ' + m.drive, uncText: m.unc, via: 'mapped', source: 'mapped' });

  let shares = [];
  try { shares = await (deps.regShares || runRegShares)(); } catch {}
  for (const s of shares) {
    if (/\$$/.test(s.name) || !parsePath(s.path)) continue;
    add({ path: s.path, label: '本机共享 ' + s.name, uncText: '', via: 'server-share', source: 'share' });
  }
  return out;
}
