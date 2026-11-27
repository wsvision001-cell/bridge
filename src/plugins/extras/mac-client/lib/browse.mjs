// 配对应用里「选服务端文件夹」要用的三样：列盘符、列子文件夹、给出一份候选（已经通到网络位置的文件夹）。
//
// 只回文件夹名：不回文件、大小、内容。隐藏 $ 开头的和系统目录，每屏最多 300 条，每次 5 秒时限。
// 碰得到 SMB 的调用都走 locate.mjs 的限流器。范围是本机盘符加管理员手打的 UNC：主机本来就有全盘权限，不再另设白名单。
// 谁能调由 pair-app 把关（只有服务器主机），这里不看身份。

import fsp from 'node:fs/promises';
import path from 'node:path';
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
const NET_CONCURRENCY = 2;
const BONJOUR = /\._[a-z0-9-]+\._(?:tcp|udp)(?=\.|$)/i;
const isMissingErr = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ERROR_FILE_NOT_FOUND' || e.code === 'ERROR_PATH_NOT_FOUND');
const isDeniedErr = (e) => !!e && (e.code === 'EACCES' || e.code === 'EPERM');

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
  readlink: (p) => fsp.readlink(p),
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
 * 只有确定不存在才标 missing 并排到后面；拿不准（超时、限流、预算耗尽、映射盘共享根不可达）按未知保留不误标。
 * 网络探测合并在并发上限 2 的池内走限流器；本机共享（本机盘符）直接带时限 stat，不挤占 limitUnc。
 * deps：{ ops, who, locate, netUse, regShares, listDrives, fs, limit, budgetMs, probeMs, now }。→ [{ path, label, uncText, via, source, missing?, denied?, unknown? }]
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
  // 只在底层文件系统调用确实已启动并超时时记入，排队超时 / EBUSY 不算共享挂死
  const timedOutShares = new Set();

  async function statState(p, { limited = true } = {}) {
    if (typeof fs.stat !== 'function') return 'skip';
    const ms = Math.min(probeMs, remain());
    if (!(ms > 0)) return 'budget';
    let started = false;
    const run = () => { started = true; return fs.stat(p); };
    const r = await raceMs(() => (limited ? limit(run, ms) : run()), ms);
    if (r === TIMEOUT_SYM) return started ? 'hang' : 'queued-timeout';
    if (r && r.__err) {
      if (r.__err.code === 'EBUSY') return 'busy';
      if (r.__err.code === 'ETIMEOUT') return started ? 'hang' : 'queued-timeout';
      if (isDeniedErr(r.__err)) return 'denied';
      return isMissingErr(r.__err) ? 'missing' : 'error';
    }
    return 'ok';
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
  const netUseOk = mapsRes !== TIMEOUT_SYM && !mapsRes?.__err && Array.isArray(mapsRes);
  const maps = netUseOk ? mapsRes : [];
  const shares = (sharesRes && sharesRes !== TIMEOUT_SYM && !sharesRes.__err && Array.isArray(sharesRes) ? sharesRes : [])
    .filter((s) => s && !/\$$/.test(s.name) && parsePath(s.path));

  const mappedByDrive = new Map();
  for (const m of maps) {
    const mp = parsePath(m?.unc);
    if (m?.drive && mp?.kind === 'unc') mappedByDrive.set(String(m.drive).toUpperCase(), mp);
  }
  const shareParsed = shares.map((s) => ({ s, sp: parsePath(s.path) })).filter((x) => x.sp?.kind === 'drive');

  // 不碰 SMB 就能判断是否指向网络位置：直接 UNC、映射盘路径、本地盘各级目录符号链接指向 UNC/映射盘、或落在本机共享下
  async function knownNetworkOf(p) {
    const pp = parsePath(p);
    if (!pp || pp.kind === 'posix') return null;
    if (pp.kind === 'unc') return { uncText: formatPath(pp), via: 'unc' };
    const mp = mappedByDrive.get(pp.root);
    if (mp) return { uncText: formatPath({ kind: 'unc', host: mp.host, share: mp.share, segs: [...mp.segs, ...pp.segs] }), via: 'mapped' };
    if (typeof fs.readlink === 'function' && pp.segs.length > 0) {
      let cur = pp.root + '\\';
      for (let i = 0; i < pp.segs.length; i++) {
        cur = path.win32.join(cur, pp.segs[i]);
        const target = await raceMs(() => fs.readlink(cur), Math.min(300, Math.max(50, remain())));
        if (typeof target !== 'string' || !target) continue;
        let tp = parsePath(target);
        if (!tp) tp = parsePath(path.win32.resolve(path.win32.dirname(cur), target));
        const rest = pp.segs.slice(i + 1);
        if (tp?.kind === 'unc') return { uncText: formatPath({ kind: 'unc', host: tp.host, share: tp.share, segs: [...tp.segs, ...rest] }), via: 'symlink' };
        if (tp?.kind === 'drive' && mappedByDrive.has(tp.root)) {
          const mp2 = mappedByDrive.get(tp.root);
          return { uncText: formatPath({ kind: 'unc', host: mp2.host, share: mp2.share, segs: [...mp2.segs, ...tp.segs, ...rest] }), via: 'symlink' };
        }
        break;
      }
    }
    for (const { sp } of shareParsed) {
      if (sp.root === pp.root && sp.segs.length <= pp.segs.length && sp.segs.every((x, i) => x.toLowerCase() === pp.segs[i].toLowerCase())) {
        return { uncText: '', via: 'server-share' };
      }
    }
    return null;
  }

  async function viaNetwork(p, label, source) {
    const known = await knownNetworkOf(p);
    const root = uncRootOf(known?.uncText || p);
    const fallback = () => {
      if (known) return { path: p, label, uncText: known.uncText, via: known.via, source, unknown: true };
      // net use 超时或失败时，盘符路径无法排除映射盘：定位超时 / 预算耗尽 / 限流忙时按 unknown 保留不消失
      if (!netUseOk && parsePath(p)?.kind === 'drive') return { path: p, label, uncText: '', via: 'mapped', source, unknown: true };
      return null;
    };
    if (root && timedOutShares.has(root.toLowerCase())) return fallback();
    const ms = Math.min(probeMs, remain());
    if (!(ms > 0)) return fallback();
    let activeStarted = false;
    let hung = false;
    const trackedLimit = (fn, t) => {
      let ownStarted = false;
      return limit(() => { ownStarted = true; activeStarted = true; return fn(); }, t).then(
        (v) => { activeStarted = false; return v; },
        (e) => { if (ownStarted && e?.code === 'ETIMEOUT') hung = true; activeStarted = false; throw e; },
      );
    };
    const r = await raceMs(() => locate(p, { limit: trackedLimit, timeoutMs: ms }), ms);
    if (r === TIMEOUT_SYM) {
      if ((activeStarted || hung) && root) timedOutShares.add(root.toLowerCase());
      return fallback();
    }
    if (!r || r.__err) return fallback();
    if (r.busy === true) return fallback();
    if (r.kind !== 'unc' && r.kind !== 'server-share') {
      if (known && r.kind === 'invalid' && (r.code === 'open-failed' || r.code === 'mapped-other-session')) return fallback();
      return null;
    }
    if (hung && root) timedOutShares.add(root.toLowerCase());
    return {
      path: p, label, uncText: r.uncText, via: r.via, source,
      ...(r.code === 'target-missing' ? { missing: true }
        : r.code === 'target-denied' ? { denied: true }
        : r.code === 'server-unreachable' ? { unknown: true }
        : {}),
    };
  }

  // 收集各盘根目录下的符号链接（最多 20 个）；本机盘符直接带时限 readdir，不占 limitUnc
  const linkSpecs = [];
  for (const d of drives) {
    if (linkSpecs.length >= 20 || remain() <= 0) break;
    const ms = Math.min(probeMs, remain());
    const driveRoot = String(d.path || '').slice(0, 2).toUpperCase();
    const isLocalDrive = netUseOk && !mappedByDrive.has(driveRoot);
    const entries = await raceMs(() => (isLocalDrive ? fs.readdir(d.path) : limit(() => fs.readdir(d.path), ms)), ms);
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      if (linkSpecs.length >= 20) break;
      if (!e?.isSymbolicLink?.() || isHiddenName(e.name)) continue;
      linkSpecs.push({ path: d.path + e.name, label: '链接：' + d.path + e.name });
    }
  }

  // 所有走 SMB 限流器的候选探测（项目、盘根链接、映射盘）合并在一个并发 ≤ 2 的池中，避免挤爆 limitUnc
  const netTasks = [
    ...projects.map((pr) => () => viaNetwork(String(pr.path), '项目：' + String(pr.name || pr.path).slice(0, 40), 'project')),
    ...linkSpecs.map((sp) => () => viaNetwork(sp.path, sp.label, 'link')),
    ...maps.map((m) => async () => {
      const p = m.drive + '\\';
      const mp = parsePath(m.unc);
      const root = mp?.kind === 'unc' ? formatPath({ kind: 'unc', host: mp.host, share: mp.share, segs: [] }) : '';
      let missing = false;
      let denied = false;
      let unknown = false;
      if (root && timedOutShares.has(root.toLowerCase())) {
        unknown = true;
      } else {
        const st = await statState(p, { limited: true });
        if (st === 'hang') {
          if (root) timedOutShares.add(root.toLowerCase());
          unknown = true;
        } else if (st === 'queued-timeout' || st === 'busy' || st === 'budget' || st === 'error') {
          unknown = true;
        } else if (st === 'denied') {
          denied = true;
        } else if (st === 'missing') {
          // 只有映射盘明确指向共享下子目录（segs 非空）且共享根通时才标 missing；共享根不通 / 拒绝 / 缺失 / 报错或直接映射共享根一律标 unknown
          if (mp?.kind === 'unc' && mp.segs.length > 0) {
            const stRoot = await statState(root, { limited: true });
            if (stRoot === 'ok') missing = true;
            else {
              if (stRoot === 'hang') timedOutShares.add(root.toLowerCase());
              unknown = true;
            }
          } else {
            unknown = true;
          }
        }
      }
      return {
        path: p, label: '映射盘 ' + m.drive, uncText: m.unc, via: 'mapped', source: 'mapped',
        ...(missing ? { missing: true } : denied ? { denied: true } : unknown ? { unknown: true } : {}),
      };
    }),
  ];

  // 本机共享（本机盘符路径）不走 limitUnc，直接带时限 stat
  const sharesTask = () => mapPool(shares, 4, async (s) => {
    const sp = parsePath(s.path);
    const isLocalDrive = sp?.kind === 'drive' && netUseOk && !mappedByDrive.has(sp.root);
    const st = await statState(s.path, { limited: !isLocalDrive });
    return {
      path: s.path, label: '本机共享 ' + s.name, uncText: '', via: 'server-share', source: 'share',
      ...(st === 'missing' ? { missing: true } : st === 'denied' ? { denied: true } : (st === 'hang' || st === 'queued-timeout' || st === 'busy' || st === 'budget' || st === 'error') ? { unknown: true } : {}),
    };
  });

  const [netOut, shareOut] = await Promise.all([mapPool(netTasks, NET_CONCURRENCY, (fn) => fn()), sharesTask()]);

  const alive = [];
  const gone = [];
  const seen = new Set();
  for (const c of [...netOut, ...shareOut]) {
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
