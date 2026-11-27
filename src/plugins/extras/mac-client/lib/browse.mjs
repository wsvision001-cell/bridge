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
export const MAX_NETWORK_LOCATIONS = 60;
const HIDDEN = new Set(['system volume information', '$recycle.bin', 'config.msi']);
const LETTERS = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const IO_MS = 5000;
const CAND_BUDGET_MS = 6000;
const CAND_PROBE_MS = 2000;
const BONJOUR = /\._[a-z0-9-]+\._(?:tcp|udp)(?=\.|$)/i;
const isMissingErr = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
const isThrottleErr = (e) => !!e && (e.code === 'ETIMEOUT' || e.code === 'EBUSY');

function uncRootOf(raw) {
  const p = parsePath(String(raw || ''));
  if (!p || p.kind !== 'unc') return '';
  return formatPath({ kind: 'unc', host: p.host, share: p.share, segs: [] });
}

function cleanMountHost(raw) {
  let h = String(raw || '').trim().replace(/\.$/, '').replace(BONJOUR, '');
  if (/\.local$/i.test(h)) h = h.slice(0, -6);
  return h;
}

const FS = {
  stat: (p) => fsp.stat(p),
  readdir: (p) => fsp.readdir(p, { withFileTypes: true }),
};

// 按码点排，不用 localeCompare：结果不随系统区域变
const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

export const isHiddenName = (name) => name.startsWith('$') || HIDDEN.has(name.toLowerCase());

/** 上一级：盘根 / UNC 共享根的上一级是顶层列表（盘符与网络位置），用空串表示。 */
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

const TIMEOUT_SYM = Symbol('timeout');

function raceMs(fn, ms) {
  if (!(ms > 0)) return Promise.resolve(TIMEOUT_SYM);
  const pr = Promise.resolve().then(() => (typeof fn === 'function' ? fn() : fn));
  pr.catch(() => {});
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(TIMEOUT_SYM), ms);
    t.unref?.();
    pr.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); resolve({ __err: e }); },
    );
  });
}

async function mapPool(list, concurrency, fn) {
  const out = new Array(list.length);
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  return out;
}

/**
 * 候选：已经能通到网络位置（UNC、本机共享）的服务端文件夹。来源按顺序：
 *   1. 管理员的 Claude 项目（projects.list，只有 admin 才带 path）；
 *   2. 各盘根目录下的符号链接；
 *   3. 映射盘符；
 *   4. 服务端本机共享。
 * 目标文件夹已不存在的条目带 missing: true 并排到后面；探测走限流器且受总耗时上限（budgetMs）约束，不因单个挂死共享卡住整页。
 * deps：{ ops, who, locate, netUse, regShares, listDrives, fs, limit, budgetMs, probeMs, now }。→ [{ path, label, uncText, via, source, missing? }]
 */
export async function candidates(deps = {}) {
  const locate = deps.locate || realLocate;
  const fs = deps.fs || FS;
  const limit = deps.limit || limitUnc;
  const now = deps.now || Date.now;
  const budgetMs = deps.budgetMs ?? CAND_BUDGET_MS;
  const probeMs = deps.probeMs ?? CAND_PROBE_MS;
  const deadline = now() + budgetMs;
  const remain = () => Math.max(0, deadline - now());
  const timedOutShares = new Set();

  async function statState(p) {
    if (typeof fs.stat !== 'function') return 'skip';
    const ms = Math.min(probeMs, remain());
    if (!(ms > 0)) return 'timeout';
    const r = await raceMs(() => limit(() => fs.stat(p), ms), ms);
    if (r === TIMEOUT_SYM) return 'timeout';
    if (r && r.__err) {
      if (isThrottleErr(r.__err)) return 'timeout';
      return isMissingErr(r.__err) ? 'missing' : 'error';
    }
    return 'ok';
  }

  async function viaNetwork(p, label, source) {
    const root = uncRootOf(p);
    if (root && timedOutShares.has(root.toLowerCase())) return null;
    const ms = Math.min(probeMs, remain());
    if (!(ms > 0)) return null;
    const r = await raceMs(() => locate(p, { limit, timeoutMs: ms }), ms);
    if (r === TIMEOUT_SYM) {
      if (root) timedOutShares.add(root.toLowerCase());
      return null;
    }
    if (!r || r.__err) return null;
    if (r.kind !== 'unc' && r.kind !== 'server-share') return null;
    return { path: p, label, uncText: r.uncText, via: r.via, source, ...(r.code === 'target-missing' ? { missing: true } : {}) };
  }

  // 四类来源的元数据先并行拿齐，防止慢来源拖住后面的来源
  const [projRes, drivesRes, mapsRes, sharesRes] = await Promise.all([
    deps.ops ? raceMs(() => deps.ops.call('projects.list', {}, deps.who ? { who: deps.who } : {}), Math.min(probeMs, remain())) : Promise.resolve(null),
    raceMs(() => (deps.listDrives || listDrives)({ fs, limit, ...(deps.netUse ? { netUse: deps.netUse } : {}), statMs: Math.min(1500, remain()) }), Math.min(probeMs, remain())),
    raceMs(() => (deps.netUse || runNetUse)(), Math.min(probeMs, remain())),
    raceMs(() => (deps.regShares || runRegShares)(), Math.min(probeMs, remain())),
  ]);

  const projects = (projRes && projRes !== TIMEOUT_SYM && !projRes.__err && Array.isArray(projRes.projects) ? projRes.projects : [])
    .filter((x) => x && x.path && !x.temporary).slice(0, 12);
  const drives = drivesRes && drivesRes !== TIMEOUT_SYM && !drivesRes.__err && Array.isArray(drivesRes) ? drivesRes : [];
  const maps = mapsRes && mapsRes !== TIMEOUT_SYM && !mapsRes.__err && Array.isArray(mapsRes) ? mapsRes : [];
  const shares = (sharesRes && sharesRes !== TIMEOUT_SYM && !sharesRes.__err && Array.isArray(sharesRes) ? sharesRes : [])
    .filter((s) => s && !/\$$/.test(s.name) && parsePath(s.path));

  // 收集各盘根目录下的符号链接（最多 20 个），与项目/映射盘/本机共享并发探测
  const linksTask = async () => {
    const specs = [];
    for (const d of drives) {
      if (specs.length >= 20 || remain() <= 0) break;
      const ms = Math.min(probeMs, remain());
      const entries = await raceMs(() => limit(() => fs.readdir(d.path), ms), ms);
      if (!Array.isArray(entries)) continue;
      for (const e of entries) {
        if (specs.length >= 20) break;
        if (!e?.isSymbolicLink?.() || isHiddenName(e.name)) continue;
        specs.push({ path: d.path + e.name, label: '链接：' + d.path + e.name });
      }
    }
    return mapPool(specs, 4, (sp) => viaNetwork(sp.path, sp.label, 'link'));
  };

  const projectsTask = () => mapPool(projects, 4, (pr) => viaNetwork(String(pr.path), '项目：' + String(pr.name || pr.path).slice(0, 40), 'project'));

  const mappedTask = () => mapPool(maps, 4, async (m) => {
    const p = m.drive + '\\';
    const mp = parsePath(m.unc);
    const root = mp?.kind === 'unc' ? formatPath({ kind: 'unc', host: mp.host, share: mp.share, segs: [] }) : '';
    let missing = false;
    if (!(root && timedOutShares.has(root.toLowerCase()))) {
      const st = await statState(p);
      if (st === 'timeout') {
        if (root) timedOutShares.add(root.toLowerCase());
      } else if (st === 'missing') {
        if (mp?.kind === 'unc' && mp.segs.length > 0) {
          const stRoot = await statState(root);
          if (stRoot === 'ok') missing = true;
          else if (stRoot === 'timeout') timedOutShares.add(root.toLowerCase());
        } else {
          missing = true;
        }
      }
    }
    return { path: p, label: '映射盘 ' + m.drive, uncText: m.unc, via: 'mapped', source: 'mapped', ...(missing ? { missing: true } : {}) };
  });

  const sharesTask = () => mapPool(shares, 4, async (s) => {
    const st = await statState(s.path);
    return { path: s.path, label: '本机共享 ' + s.name, uncText: '', via: 'server-share', source: 'share', ...(st === 'missing' ? { missing: true } : {}) };
  });

  const [projOut, linkOut, mapOut, shareOut] = await Promise.all([projectsTask(), linksTask(), mappedTask(), sharesTask()]);

  const alive = [];
  const gone = [];
  const seen = new Set();
  for (const c of [...projOut, ...linkOut, ...mapOut, ...shareOut]) {
    if (!c) continue;
    const k = c.path.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    (c.missing ? gone : alive).push(c);
  }
  return [...alive, ...gone].slice(0, MAX_CANDIDATES);
}

/**
 * 浏览顶层的「网络位置」列表（UNC 共享根）。列表阶段不做 stat，连不上的点进去走 listDirs 再报超时 / 不可读。
 * 来源：服务端 net use 的映射 UNC 根、已保存对照表里的 UNC 共享根、各 Mac 上报 mounts 的 host+share（去 .local / Bonjour 后缀）、候选里出现过的 UNC 共享根。
 * 按大小写不敏感去重。→ [{ name, path, desc }]
 */
export async function networkLocations({ netUse, mappings = [], reports = [], candidates: cands = [] } = {}) {
  const out = [];
  const seen = new Set();
  const add = (raw, desc) => {
    const root = uncRootOf(raw);
    if (!root) return;
    const k = root.toLowerCase();
    if (seen.has(k) || out.length >= MAX_NETWORK_LOCATIONS) return;
    seen.add(k);
    out.push({ name: root, path: root, desc });
  };

  let maps = [];
  try { maps = await (netUse || runNetUse)(); } catch {}
  for (const m of Array.isArray(maps) ? maps : []) add(m?.unc, m?.drive ? '映射盘 ' + m.drive : '映射盘');

  for (const r of Array.isArray(mappings) ? mappings : []) add(r?.server, '已保存对照');

  for (const e of Array.isArray(reports) ? reports : []) {
    const mounts = e?.report?.mounts || e?.mounts || [];
    const label = e?.deviceName ? 'Mac 挂载（' + e.deviceName + '）' : 'Mac 挂载';
    for (const m of Array.isArray(mounts) ? mounts : []) {
      const host = cleanMountHost(m?.host);
      const share = String(m?.share || '').trim();
      if (!host || !share) continue;
      add('\\\\' + host + '\\' + share, label);
    }
  }

  for (const c of Array.isArray(cands) ? cands : []) {
    add(c?.uncText, '候选');
    add(c?.path, '候选');
  }

  return out;
}
