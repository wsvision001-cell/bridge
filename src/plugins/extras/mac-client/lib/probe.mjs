// 保存前的两边实测：服务端和 Mac 是不是真的看到同一个文件夹。
//
// 插件不能叫 Mac 跑命令（devices.run 是 danger 级，ctx.ops.call 只收只读操作），所以走客户端：
//   1. 服务端在选定的文件夹里用 wx 写 .bridge-probe-<id>，内容是随机数 secret（不下发给 Mac，免得 Mac 不读文件直接回显）；
//   2. Mac 读出来回传（read），再在它那一侧的同一文件夹写 .bridge-probe-<id>.mac，内容是它自己生成的随机数 nonce；
//   3. 服务端读回 .mac 文件比对 nonce（Windows 的 SMB 客户端对「文件不存在」有几秒缓存，所以读不到时每秒重试，最多 10 秒）。
// 两个随机数分别由两边生成，只有真的落在同一个位置的文件才对得上。文件名、内容、长度全部写死，不是通用读写通道。
// 不管成没成都把这些文件清掉（连 macOS 可能顺手生成的 ._ 伴随文件）。

import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { limitUnc } from './locate.mjs';

export const PROBE_PREFIX = '.bridge-probe-';
export const PROBE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const NONCE_RE = /^[0-9a-f]{32}$/;
const IO_MS = 5000;

const FS = {
  writeFile: (p, data, opts) => fsp.writeFile(p, data, opts),
  readFile: (p, enc) => fsp.readFile(p, enc),
  unlink: (p) => fsp.unlink(p),
};

const CLIENT_MESSAGES = {
  'bad-task': 'Mac 认为实测任务不合格',
  outside: 'Mac 上这个目录不在它上报的挂载或共享里',
  'not-dir': 'Mac 上这个路径不是文件夹',
  symlink: 'Mac 上这个路径是符号链接，不能用来实测',
  'not-found': 'Mac 在这个文件夹里没有看到服务端写的探测文件（两边看到的不是同一个文件夹）',
  'read-failed': 'Mac 读不了服务端写的探测文件',
  'write-failed': 'Mac 写不进这个文件夹（共享只读或没权限）',
  exists: 'Mac 那边已有同名探测文件',
  busy: 'Mac 正在跑另一个实测，请稍后再试',
};

/** 实测结论码 → 中文。 */
export function probeMessage(code) {
  const c = String(code || '');
  if (c.startsWith('probe-mac-')) return CLIENT_MESSAGES[c.slice(10)] || 'Mac 那边实测失败';
  switch (c) {
    case 'probe-server-write-failed': return '服务端写不进这个文件夹（共享只读、没权限或连不上）';
    case 'probe-timeout': return 'Mac 在时限内没有回应实测任务（可能睡眠了，或 Bridge 没在运行）';
    case 'probe-mismatch-read': return 'Mac 读到的内容和服务端写的对不上（两边看到的不是同一个文件夹）';
    case 'probe-server-read-failed': return '服务端在 10 秒内没有读到 Mac 写的探测文件（Mac 写进去的位置不是服务端这个文件夹）';
    case 'probe-mismatch-write': return '服务端读到的内容和 Mac 写的对不上';
    default: return '实测失败';
  }
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** 探测涉及的文件：[服务端写的, Mac 写的, macOS 的 ._ 伴随文件们]。 */
export function probeFiles(dir, id, join = path.join) {
  const a = PROBE_PREFIX + id;
  return { server: join(dir, a), mac: join(dir, a + '.mac'), extra: [join(dir, '._' + a + '.mac'), join(dir, '._' + a)] };
}

/**
 * 服务端先写探测文件。deps：{ fs, random(n) → Buffer, join, limit }。
 * → { ok: true, id, secret, dir, files } | { ok: false, code: 'probe-server-write-failed', message, detail }
 */
export async function startProbe({ dir, fs = FS, random = randomBytes, join = path.join, limit = limitUnc }) {
  const id = b64url(random(16));
  const secret = random(16).toString('hex');
  const files = probeFiles(dir, id, join);
  try {
    await limit(() => fs.writeFile(files.server, secret, { flag: 'wx' }), IO_MS);
  } catch (e) {
    return { ok: false, code: 'probe-server-write-failed', message: probeMessage('probe-server-write-failed'), detail: String(e?.code || e?.message || e).slice(0, 80) };
  }
  return { ok: true, id, secret, dir, files };
}

const defaultSleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
const isEnoent = (e) => e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

/**
 * 收到 Mac 的结果后比对。result 是 mac-channel 交回的：{ ok, read, nonce, code } 或 { ok:false, timeout:true }。
 * retry：{ times, delayMs, sleep }，读不到 .mac 文件时的重试（缺省 11 次、每次隔 1 秒 = 最多等 10 秒）。
 * → { ok: true } | { ok: false, code, message }
 */
export async function finishProbe({ probe, result, fs = FS, retry = {}, limit = limitUnc }) {
  const bad = (code) => ({ ok: false, code, message: probeMessage(code) });
  if (!result || result.timeout) return bad('probe-timeout');
  if (!result.ok) return bad('probe-mac-' + String(result.code || 'unknown'));
  if (typeof result.read !== 'string' || result.read.trim() !== probe.secret) return bad('probe-mismatch-read');
  if (typeof result.nonce !== 'string' || !NONCE_RE.test(result.nonce)) return bad('probe-mismatch-write');
  const times = retry.times ?? 11;
  const delayMs = retry.delayMs ?? 1000;
  const sleep = retry.sleep || defaultSleep;
  for (let i = 0; i < times; i++) {
    try {
      const got = await limit(() => fs.readFile(probe.files.mac, 'utf8'), IO_MS);
      return String(got).trim() === result.nonce ? { ok: true } : bad('probe-mismatch-write');
    } catch (e) {
      if (!isEnoent(e) && e?.code !== 'ETIMEOUT') return bad('probe-server-read-failed');
    }
    if (i < times - 1) await sleep(delayMs);
  }
  return bad('probe-server-read-failed');
}

/** 删掉探测留下的文件。→ { failed: [删不掉的路径] }（本来就没有的不算失败）。 */
export async function cleanup({ probe, fs = FS, limit = limitUnc }) {
  const failed = [];
  for (const f of [probe.files.server, probe.files.mac, ...probe.files.extra]) {
    try { await limit(() => fs.unlink(f), IO_MS); }
    catch (e) { if (!isEnoent(e)) failed.push(f); }
  }
  return { failed };
}

/**
 * 一次完整实测：服务端写 → 交给 Mac → 比对 → 清理。channel.dispatchProbe(deviceId, { id, dir, timeoutMs }) → Promise<result>。
 * → { ok, code?, message?, leftovers: [清不掉的文件] }
 */
export async function testPairing({ serverDir, macDir, deviceId, channel, timeoutMs = 25_000, ...deps }) {
  const probe = await startProbe({ dir: serverDir, ...deps });
  if (!probe.ok) return { ok: false, code: probe.code, message: probe.message, detail: probe.detail, leftovers: [] };
  let out;
  try {
    const result = await channel.dispatchProbe(deviceId, { id: probe.id, dir: macDir, timeoutMs });
    out = await finishProbe({ probe, result, ...deps });
  } catch (e) {
    out = { ok: false, code: 'probe-timeout', message: probeMessage('probe-timeout') };
  }
  const { failed } = await cleanup({ probe, ...deps });
  return { ...out, leftovers: failed };
}
