'use strict';

// macOS：执行服务端下发的「实测」任务（设计稿 §8.4）。
// 服务端在选定的文件夹里写了一个 .bridge-probe-<id>（内容是随机数），这里读出来回传，
// 再自己生成一个随机数写成 .bridge-probe-<id>.mac，让服务端读回比对——两个方向都通了，路径对照才算数。
//
// 这不是通用读写通道：文件名写死、只读一个不超过 128 字节的普通文件、只写一个全新的小文件，
// 而且只在「本机刚上报的 SMB 挂载点或共享路径」里面动手（realpath 前缀检查 + O_NOFOLLOW + O_EXCL）。
// 动手之前还要用当下的挂载表确认：落在上报挂载点里的，该路径必须真的在一个 smbfs 卷上；落在 /Volumes 下的共享路径，
// 必须在一个真实的卷上（不是启动盘上的空目录）。NAS 没挂上时 /Volumes 下可能只剩一个本机空目录，写进去就写到本机盘了。
// 挂载表读不出来就当没挂载。
// 非 darwin 上一律回 bad-task，什么文件都不碰。

const nodeFs = require('node:fs');
const nodeCrypto = require('node:crypto');
const path = require('node:path');
const macMounts = require('./mac-mounts.cjs');

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const MAX_DIR_LEN = 1024;
const MAX_READ_BYTES = 128;
const CLEANUP_MS = 120_000;
const CODES = ['bad-task', 'outside', 'not-dir', 'symlink', 'not-found', 'read-failed', 'write-failed', 'exists', 'busy'];

const MESSAGES = {
  'bad-task': '任务不合法或已过期',
  outside: '目录不在本机上报的挂载或共享里',
  'not-dir': '目标不是文件夹',
  symlink: '目标文件夹本身是符号链接',
  'not-found': '没有找到服务端写的探测文件',
  'read-failed': '探测文件读不了，或不是 128 字节以内的普通文件',
  'write-failed': '写不进探测文件',
  exists: '探测用的文件已经存在',
  busy: '上一个实测还没做完',
};

const NOT_MOUNTED = '目录所在的卷没有挂载（不是已挂载的 SMB 卷），没有读写任何文件';

const fail = (id, code, read = null, message = MESSAGES[code]) => ({ v: 1, id, ok: false, code, message, read });

/** 任务形状检查：回 { ok:true, id, dir } 或 { ok:false, code:'bad-task', message }。 */
function validateTask(task, now = Date.now()) {
  const bad = (why) => ({ ok: false, code: 'bad-task', message: MESSAGES['bad-task'] + (why ? '（' + why + '）' : '') });
  if (!task || typeof task !== 'object' || task.type !== 'probe') return bad('类型');
  if (typeof task.id !== 'string' || !ID_RE.test(task.id)) return bad('id');
  const dir = task.dir;
  if (typeof dir !== 'string' || !dir.startsWith('/') || dir.length > MAX_DIR_LEN || dir.includes('\0')) return bad('目录');
  if (dir.normalize('NFC') !== dir) return bad('目录');
  // 不含空段、. 与 ..；根目录本身也不收
  const segs = dir.slice(1).split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return bad('目录');
  const expires = typeof task.expiresAt === 'string' ? Date.parse(task.expiresAt) : NaN;
  if (!Number.isFinite(expires) || expires <= now) return bad('过期');
  return { ok: true, id: task.id, dir };
}

const within = (root, p) => p === root || p.startsWith(root.endsWith('/') ? root : root + '/');

async function realpathOrNull(fsp, p) {
  try { return await fsp.realpath(p); } catch { return null; }
}

const underVolumes = (p) => /^\/Volumes(\/|$)/.test(p);

/**
 * dir 的真实路径是否落在上报的某个挂载点或共享路径之内，而且那里现在确实是个挂着的卷。
 * 回 'ok' | 'outside'（不在上报范围里）| 'not-mounted'（在范围里，但挂载表说它没挂着）。
 */
async function checkReported(fsp, dir, report, getTable) {
  if (!report || typeof report !== 'object') return 'outside';
  const clean = (list, key) => (Array.isArray(list) ? list.map((x) => x?.[key]) : []).filter((p) => typeof p === 'string' && p.startsWith('/'));
  const roots = [
    ...clean(report.mounts, 'mountPoint').map((p) => ({ p, smb: true })),
    ...clean(report.shares, 'path').map((p) => ({ p, smb: false })),
  ];
  if (!roots.length) return 'outside';
  const real = await realpathOrNull(fsp, dir);
  if (!real) return 'outside';
  let table;
  const tableOnce = async () => {
    if (table === undefined) { try { table = await getTable(); } catch { table = null; } }
    return Array.isArray(table) ? table : null;
  };
  let verdict = 'outside';
  for (const root of roots) {
    const realRoot = await realpathOrNull(fsp, root.p);
    if (!realRoot || !within(realRoot, real)) continue;
    verdict = 'not-mounted';
    if (!root.smb && !underVolumes(real)) return 'ok';    // 用户主目录等本机位置里的共享：本来就是本机目录，不涉及挂载
    const owner = macMounts.mountOwning(real, await tableOnce());
    if (!owner) continue;
    if (root.smb ? owner.fstype === 'smbfs' : owner.mountPoint !== '/') return 'ok';
  }
  return verdict;
}

/** 读一个小文件：不跟链接、不会卡在 FIFO 上、只收 128 字节以内的普通文件。回 { text } 或 { code:'not-found' | 'read-failed' }。 */
async function readSmall(fs, file) {
  const C = fs.constants;
  let handle;
  try {
    handle = await fs.promises.open(file, (C.O_RDONLY || 0) | (C.O_NOFOLLOW || 0) | (C.O_NONBLOCK || 0));
  } catch (error) {
    return { code: error?.code === 'ENOENT' ? 'not-found' : 'read-failed' };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_READ_BYTES) return { code: 'read-failed' };
    const buf = Buffer.alloc(MAX_READ_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead > MAX_READ_BYTES) return { code: 'read-failed' };
    return { text: buf.subarray(0, bytesRead).toString('utf8').trim() };
  } catch {
    return { code: 'read-failed' };
  } finally {
    try { await handle.close(); } catch { /* 已经关了 */ }
  }
}

let running = false;

/**
 * 执行一次实测，回 §8.5 的请求体（成功 { v, id, ok:true, read, nonce }，失败 { v, id, ok:false, code, message, read }）。
 * fs 是 node:fs 形状（要 promises 与 constants）；collect() 重新采一份挂载与共享（mac-mounts.collectReport）；
 * random(n) → Buffer；now() → 毫秒；timers 用于 120 秒后的自清理。
 */
async function runProbe(task, {
  fs = nodeFs, collect, mountTable = () => macMounts.mountTable(), random =(n) => nodeCrypto.randomBytes(n), now = Date.now, timers = { setTimeout, clearTimeout }, platform = process.platform,
} = {}) {
  const idOf = typeof task?.id === 'string' ? task.id : null;
  if (platform !== 'darwin') return fail(idOf, 'bad-task');
  const checked = validateTask(task, now());
  if (!checked.ok) return { ...fail(idOf, 'bad-task'), message: checked.message };
  const { id, dir } = checked;
  // 同步占位：后来的任务在这之后的任何 await 之前就能看到它
  if (running) return fail(id, 'busy');
  running = true;
  try {
    const fsp = fs.promises;
    let report = null;
    try { report = typeof collect === 'function' ? await collect() : null; } catch { /* 采不到就当不在范围里 */ }
    const where = await checkReported(fsp, dir, report, mountTable);
    if (where === 'outside') return fail(id, 'outside');
    if (where === 'not-mounted') return fail(id, 'outside', null, NOT_MOUNTED);

    let st;
    try { st = await fsp.lstat(dir); } catch { return fail(id, 'not-dir'); }
    if (st.isSymbolicLink()) return fail(id, 'symlink');
    if (!st.isDirectory()) return fail(id, 'not-dir');

    const probeFile = path.posix.join(dir, '.bridge-probe-' + id);
    const got = await readSmall(fs, probeFile);
    if (got.code) return fail(id, got.code);
    const read = got.text;

    const nonce = random(16).toString('hex');
    const macFile = probeFile + '.mac';
    const C = fs.constants;
    let handle;
    try {
      handle = await fsp.open(macFile, (C.O_WRONLY || 0) | (C.O_CREAT || 0) | (C.O_EXCL || 0) | (C.O_NOFOLLOW || 0), 0o600);
    } catch (error) {
      return fail(id, error?.code === 'EEXIST' ? 'exists' : 'write-failed', read);
    }
    try {
      await handle.write(nonce);
    } catch {
      try { await handle.close(); } catch { /* 忽略 */ }
      handle = null;
      try { await fsp.unlink(macFile); } catch { /* 删不掉就算了 */ }
      return fail(id, 'write-failed', read);
    }
    try { await handle.close(); } catch { /* 数据已写入 */ }

    // 服务端读完会自己删；这里兜底，只删内容还是自己写的那份
    const timer = timers.setTimeout(async () => {
      try {
        const now = await readSmall(fs, macFile);
        if (now.text === nonce) await fsp.unlink(macFile);
      } catch { /* 尽力而为 */ }
    }, CLEANUP_MS);
    timer?.unref?.();

    return { v: 1, id, ok: true, read, nonce };
  } finally {
    running = false;
  }
}

module.exports = { validateTask, runProbe, readSmall, CODES, MESSAGES, ID_RE };
