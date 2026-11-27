// 服务端路径 → 它真实的网络位置（UNC）。
//
// 服务端项目选择器看不到网络路径，管理员会用本地盘上的目录符号链接（mklink /D）指向 UNC，或者映射盘符、或者直接写 UNC。
// 这里顺着这些写法找到最后的 \\主机\共享\…，供配对时去 Mac 的挂载 / 共享里对。
// 依赖（fs、net use、本机共享、dns、限流）全部可注入，单测不碰真盘。
//
// 保护服务端：所有可能碰到 SMB 的文件调用都走并发上限 2 的限流器，每次 5 秒时限。
// SMB 卡住时会一直占着 libuv 线程池（默认 4 个线程），不限的话整个服务端的文件读写都会被拖住。
// 超时只是不再等：占着的名额要等底层调用真的返回才还，免得越攒越多。一律不用同步的 fs 调用。

import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parsePath, formatPath } from './paths.mjs';
import { runNetUse, runRegShares } from './win-net.mjs';

const MAX_LINK_DEPTH = 8;

/** 并发上限 max 的限流器：limit(fn, ms) → Promise；超过 ms 没完成就拒绝（code 'ETIMEOUT'），等候的人太多直接拒绝（code 'EBUSY'）。 */
export function createLimiter(max = 2, queueMax = 32) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < max && queue.length) { active++; queue.shift()(); }
  };
  return function limit(fn, ms = 5000) {
    return new Promise((resolve, reject) => {
      if (queue.length >= queueMax) { reject(Object.assign(new Error('busy'), { code: 'EBUSY' })); return; }
      let settled = false;
      const done = (f) => { if (settled) return; settled = true; clearTimeout(timer); f(); };
      const timer = setTimeout(() => {
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        done(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })));
      }, ms);
      timer.unref?.();
      const release = () => { active--; next(); };
      function job() {
        Promise.resolve().then(fn).then(
          (v) => { release(); done(() => resolve(v)); },
          (e) => { release(); done(() => reject(e)); },
        );
      }
      queue.push(job);
      next();
    });
  };
}

/** 全局共用的那一个（浏览、定位、实测写文件都走它）。 */
export const limitUnc = createLimiter(2);

const FS = { realpath: (p) => fsp.realpath(p), lstat: (p) => fsp.lstat(p), readlink: (p) => fsp.readlink(p), stat: (p) => fsp.stat(p) };

function fullDeps(deps = {}) {
  return {
    fs: deps.fs || FS,
    netUse: deps.netUse || runNetUse,
    regShares: deps.regShares || runRegShares,
    os: deps.os || os,
    lookup: deps.lookup || ((host) => import('node:dns').then((m) => m.promises.lookup(host, { all: true }))),
    limit: deps.limit || limitUnc,
    timeoutMs: deps.timeoutMs ?? 5000,
    lookupMs: deps.lookupMs ?? 2000,
  };
}

/** 服务端自己的身份：主机名和非回环网卡地址，给主机名匹配用。 */
export function serverIdentity(deps = {}) {
  const o = deps.os || os;
  const addrs = [];
  try {
    for (const list of Object.values(o.networkInterfaces() || {})) {
      for (const a of list || []) if (a && !a.internal && a.address) addrs.push(String(a.address));
    }
  } catch {}
  let name = '';
  try { name = String(o.hostname() || ''); } catch {}
  return { names: name ? [name] : [], addrs };
}

const safeList = async (fn) => { try { const v = await fn(); return Array.isArray(v) ? v : []; } catch { return []; } };
const isMissingErr = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ERROR_FILE_NOT_FOUND' || e.code === 'ERROR_PATH_NOT_FOUND');
const isDeniedErr = (e) => !!e && (e.code === 'EACCES' || e.code === 'EPERM');
const isThrottleErr = (e) => !!e && (e.code === 'ETIMEOUT' || e.code === 'EBUSY');

// UNC 主机名解析成地址（配对时和 Mac 报的地址对）。解析不出就空，不影响别的
async function hostAddrs(host, d) {
  if (!host || net.isIP(host)) return net.isIP(host) ? [host] : [];
  try {
    const r = await Promise.race([
      Promise.resolve().then(() => d.lookup(host)),
      new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('timeout')), d.lookupMs); t.unref?.(); }),
    ]);
    return (Array.isArray(r) ? r : []).map((x) => String(x.address || x)).filter(Boolean);
  } catch { return []; }
}

const fail = (input, kind, code, extra = {}) => ({ input, kind, via: null, chain: [], reachable: false, code, ...extra });

async function uncResult(input, unc, { via, chain, reachable, probe = false, probeTarget = false, cause = null, busy = false, timedOut = false }, d) {
  const uncText = formatPath({ kind: 'unc', ...unc });
  let ok = reachable;
  let err = cause;
  let isBusy = !!busy;
  let isTimedOut = !!timedOut;
  if (probe) {
    try { await d.limit(() => d.fs.stat(uncText), d.timeoutMs); ok = true; }
    catch (e) { ok = false; err = e; if (e?.code === 'EBUSY') isBusy = true; if (e?.code === 'ETIMEOUT') isTimedOut = true; }
  } else if (!ok && probeTarget) {
    // 经符号链接落到 UNC 但 realpath 已失败：先 stat 链接目标拿到真实错误码再区分原因（不把 reachable 改回 true）
    try { await d.limit(() => d.fs.stat(uncText), d.timeoutMs); err = null; }
    catch (e) { err = e; if (e?.code === 'EBUSY') isBusy = true; if (e?.code === 'ETIMEOUT') isTimedOut = true; }
  }
  let code;
  if (!ok) {
    if (isDeniedErr(err)) {
      code = 'target-denied';
    } else if (isMissingErr(err) && unc.segs.length > 0) {
      // 只有明确得到找不到文件/路径且指向共享下子目录时，才再探共享根 \\host\share 区分 target-missing 与 server-unreachable
      const shareRoot = formatPath({ kind: 'unc', host: unc.host, share: unc.share, segs: [] });
      try { await d.limit(() => d.fs.stat(shareRoot), d.timeoutMs); code = 'target-missing'; }
      catch (e) { if (e?.code === 'EBUSY') isBusy = true; if (e?.code === 'ETIMEOUT') isTimedOut = true; code = 'server-unreachable'; }
    } else {
      code = 'server-unreachable';
    }
  }
  return {
    input, kind: 'unc', unc: { host: unc.host, share: unc.share, segs: [...unc.segs] }, uncText, via, chain,
    reachable: ok, hostAddrs: await hostAddrs(unc.host, d),
    ...(ok ? {} : { code }),
    ...(isBusy ? { busy: true } : {}),
    ...(isTimedOut ? { timedOut: true } : {}),
  };
}

// 本地盘符路径：看是不是服务端本机共享出去的位置（注册表里的共享，按最长前缀选）
async function localResult(input, p, chain, d) {
  const shares = await safeList(d.regShares);
  let best = null;
  for (const s of shares) {
    const sp = parsePath(s.path);
    if (!sp || sp.kind !== 'drive' || sp.root !== p.root || sp.segs.length > p.segs.length) continue;
    if (!sp.segs.every((x, i) => x.toLowerCase() === p.segs[i].toLowerCase())) continue;
    if (!best || sp.segs.length > best.sp.segs.length) best = { s, sp };
  }
  if (!best) return fail(input, 'local', 'not-network', { chain });
  const id = serverIdentity({ os: d.os });
  return {
    input, kind: 'server-share', unc: { host: id.names[0] || '', share: best.s.name, segs: p.segs.slice(best.sp.segs.length) },
    uncText: formatPath({ kind: 'unc', host: id.names[0] || '', share: best.s.name, segs: p.segs.slice(best.sp.segs.length) }),
    via: 'server-share', chain, reachable: true, hostAddrs: id.addrs,
  };
}

// realpath 走不通（目标连不上或不存在）：从盘根往下逐段 lstat，碰到第一个符号链接就读它指向哪，再把剩下的段接上
async function walkLinks(input, p, mapped, d, depth, realErr = null) {
  const realBusy = realErr?.code === 'EBUSY';
  const realTimedOut = realErr?.code === 'ETIMEOUT';
  const throttled = realBusy || realTimedOut;
  const throttleExtra = (e) => ({
    ...(realBusy || e?.code === 'EBUSY' ? { busy: true } : {}),
    ...(realTimedOut || e?.code === 'ETIMEOUT' ? { timedOut: true } : {}),
  });
  const root = p.root + '\\';
  try { await d.limit(() => d.fs.lstat(root), d.timeoutMs); }
  catch (e) {
    if (mapped) {
      // 映射盘盘根打不开（断开、不可用、或限流超时）：一律不探共享根、不报 target-missing
      return uncResult(input, uncOfMapped(mapped, p.segs), {
        via: 'mapped', chain: [input, mapped.unc], reachable: false,
        busy: realBusy || e?.code === 'EBUSY', timedOut: realTimedOut || e?.code === 'ETIMEOUT',
      }, d);
    }
    if (e?.code === 'EBUSY' || e?.code === 'ETIMEOUT') return fail(input, 'invalid', 'open-failed', throttleExtra(e));
    return fail(input, 'invalid', 'mapped-other-session');
  }
  let cur = root;
  for (let i = 0; i < p.segs.length; i++) {
    cur = path.win32.join(cur, p.segs[i]);
    let st;
    try { st = await d.limit(() => d.fs.lstat(cur), d.timeoutMs); }
    catch (e) {
      if (mapped) {
        const cause = throttled || isThrottleErr(e) ? null : e;
        return uncResult(input, uncOfMapped(mapped, p.segs), {
          via: 'mapped', chain: [input, mapped.unc], reachable: false, cause,
          busy: realBusy || e?.code === 'EBUSY', timedOut: realTimedOut || e?.code === 'ETIMEOUT',
        }, d);
      }
      return fail(input, 'invalid', isMissingErr(e) ? 'not-found' : 'open-failed', throttleExtra(e));
    }
    if (!st.isSymbolicLink()) continue;
    let target;
    try { target = await d.limit(() => d.fs.readlink(cur), d.timeoutMs); }
    catch (e) { return fail(input, 'invalid', 'open-failed', throttleExtra(e)); }
    let tp = parsePath(target);
    if (!tp) tp = parsePath(path.win32.resolve(path.win32.dirname(cur), String(target)));
    if (!tp || tp.kind === 'posix') return fail(input, 'invalid', 'open-failed');
    const rest = p.segs.slice(i + 1);
    if (tp.kind === 'unc') {
      const unc = { host: tp.host, share: tp.share, segs: [...tp.segs, ...rest] };
      return uncResult(input, unc, { via: 'symlink', chain: [input, formatPath({ kind: 'unc', ...unc })], reachable: false, probeTarget: !throttled, busy: realBusy, timedOut: realTimedOut }, d);
    }
    if (depth >= MAX_LINK_DEPTH) return fail(input, 'invalid', 'open-failed');
    const again = await inner(formatPath({ ...tp, segs: [...tp.segs, ...rest] }), d, depth + 1);
    return { ...again, input, chain: [input, ...again.chain.filter((x) => x !== input)] };
  }
  // 每一段都在、都不是链接，realpath 却失败了（没权限或超时之类）
  return fail(input, 'invalid', 'open-failed', throttleExtra(null));
}

const uncOfMapped = (m, segs) => {
  const mp = parsePath(m.unc);
  return { host: mp.host, share: mp.share, segs: [...mp.segs, ...segs] };
};

async function inner(input, d, depth) {
  const p = parsePath(input);
  if (!p || p.kind === 'posix') return fail(String(input ?? '').slice(0, 200), 'invalid', 'invalid');
  const text = formatPath(p);
  if (p.kind === 'unc') {
    return uncResult(text, { host: p.host, share: p.share, segs: p.segs }, { via: 'unc', chain: [text], probe: true }, d);
  }
  const maps = await safeList(d.netUse);
  const mappedRaw = maps.find((m) => m.drive === p.root);
  const mapped = mappedRaw && parsePath(mappedRaw.unc)?.kind === 'unc' ? mappedRaw : null;
  let real = null;
  let realErr = null;
  try { real = await d.limit(() => d.fs.realpath(text), d.timeoutMs); } catch (e) { realErr = e; }
  if (real) {
    const rp = parsePath(real);
    if (rp?.kind === 'unc') {
      return uncResult(text, { host: rp.host, share: rp.share, segs: rp.segs }, { via: mapped ? 'mapped' : 'symlink', chain: [text, formatPath(rp)], reachable: true }, d);
    }
    if (rp?.kind === 'drive') {
      // realpath 把映射盘符原样留着：靠 net use 的表补出 UNC
      const m2 = rp.root === p.root ? mapped : maps.find((m) => m.drive === rp.root);
      if (m2 && parsePath(m2.unc)?.kind === 'unc') {
        return uncResult(text, uncOfMapped(m2, rp.segs), { via: 'mapped', chain: [text, m2.unc], reachable: true }, d);
      }
      const chain = formatPath(rp) === text ? [text] : [text, formatPath(rp)];
      return localResult(text, rp, chain, d);
    }
  }
  return walkLinks(text, p, mapped, d, depth, realErr);
}

/**
 * 定位一个服务端路径。deps 可注入：fs { realpath, lstat, readlink, stat }、netUse()、regShares()、os、lookup(host)、limit(fn, ms)、timeoutMs。
 * → {
 *     input, kind: 'unc' | 'server-share' | 'local' | 'invalid',
 *     unc?: { host, share, segs }, uncText?, via: 'unc' | 'symlink' | 'mapped' | 'server-share' | null,
 *     chain: [经过的写法…], reachable: boolean, hostAddrs?: [UNC 主机解析出的地址],
 *     code?: 'invalid' | 'not-network' | 'mapped-other-session' | 'server-unreachable' | 'target-missing' | 'target-denied' | 'not-found' | 'open-failed',
 *     busy?: true
 *   }
 */
export function locate(input, deps = {}) {
  return inner(input, fullDeps(deps), 0);
}
