'use strict';

// macOS：用 NetFS 框架挂 SMB 共享（设计稿 §4.5）。
// 为什么不用 mount_smbfs：它的用法是 //[域;][用户[:密码]@]主机[/共享] 路径——没有子路径，而且密码只能写进进程参数（ps 看得到）。
// 这里经 /usr/bin/osascript -l JavaScript - 调 NetFSMountURLSync：脚本从 stdin 进去，URL、用户、密码都在脚本的一个 JSON 字面量里，
// 进程参数是固定的三个开关。NetFS 的 AllowSubMounts 选项允许挂共享下的子目录，MountAtMountDir 允许挂在指定目录上。
// osascript / umount 的 stderr 一律丢掉（secureRun 直接不收）：osascript 出错时可能把脚本片段（含密码）打到 stderr，
// 返回值只有退出码、挂载点和我们自己定的错误码。
// 非 darwin 上调用方不会走到这里。

const { secureRun } = require('./mac-secure-run.cjs');
const { accountOf } = require('./mac-keychain.cjs');

const OSASCRIPT = '/usr/bin/osascript';
const UMOUNT = '/sbin/umount';
const MOUNT_SMBFS = '/sbin/mount_smbfs';
const MOUNT_TIMEOUT_MS = 45_000;
const UMOUNT_TIMEOUT_MS = 15_000;
const MAX_POINTS = 4;

/** smb://主机/共享/子路径，共享与子路径逐段编码；不带用户和密码。 */
function urlOf({ host, share, path = '' }) {
  const segs = [share, ...String(path || '').split('/').filter(Boolean)].map(encodeURIComponent);
  return `smb://${host}/${segs.join('/')}`;
}

/** 放进脚本的 JSON 字面量：额外转义 < 和 U+2028 / U+2029，免得有人把它当 HTML 或旧式 JS 解析时被截断。 */
const literal = (value) => JSON.stringify(value)
  .replace(/</g, '\\u003c').split(String.fromCharCode(0x2028)).join('\\u2028').split(String.fromCharCode(0x2029)).join('\\u2029');

/**
 * 生成 JXA 脚本文字（纯函数）。user / password 为 null 时让系统自己去钥匙串找。
 * 脚本里所有异常都自己接住，只回 { rc:null, err:'import' | 'exception' }，不把异常文字打出来。
 */
function buildScript({ url, mountPath, user = null, password = null, sub = false, atDir = false }) {
  const cfg = { url, mountPath, user: user ?? null, password: password ?? null, sub: !!sub, atDir: !!atDir };
  return [
    `var cfg = ${literal(cfg)};`,
    'function run() {',
    '  try { ObjC.import("Foundation"); ObjC.import("NetFS"); } catch (e) { return JSON.stringify({ rc: null, err: "import" }); }',
    '  try {',
    '    var openOptions = $.NSMutableDictionary.dictionary;',
    '    openOptions.setObjectForKey($("NoUI"), $("UIOption"));',
    '    var mountOptions = $.NSMutableDictionary.dictionary;',
    '    mountOptions.setObjectForKey($.NSNumber.numberWithBool(true), $("SoftMount"));',
    '    if (cfg.sub) mountOptions.setObjectForKey($.NSNumber.numberWithBool(true), $("AllowSubMounts"));',
    '    if (cfg.atDir) mountOptions.setObjectForKey($.NSNumber.numberWithBool(true), $("MountAtMountDir"));',
    '    var out = Ref();',
    '    var rc = $.NetFSMountURLSync($.NSURL.URLWithString(cfg.url), $.NSURL.fileURLWithPath(cfg.mountPath),',
    '      cfg.user === null ? null : $(cfg.user), cfg.password === null ? null : $(cfg.password), openOptions, mountOptions, out);',
    '    var points = [];',
    '    try { var arr = ObjC.deepUnwrap(ObjC.castRefToObject(out[0])); if (Array.isArray(arr)) points = arr.map(String); } catch (e) {}',
    '    return JSON.stringify({ rc: rc, points: points });',
    '  } catch (e) { return JSON.stringify({ rc: null, err: "exception" }); }',
    '}',
    '',
  ].join('\n');
}

/**
 * 挂一项：item { host, share, path, mountPoint, method }；cred { user, password, domain } 或 null（钥匙串方式）。
 * 回 { rc, points, err? }：rc 是 NetFS 的返回码（null = 没拿到）；err 是我们自己定的码：timeout / osascript / parse / import / exception。
 */
async function mount(item, cred, { run = secureRun, timeout = MOUNT_TIMEOUT_MS } = {}) {
  const atDir = item.method === 'dir';
  const ms = Number.isFinite(timeout) ? Math.min(MOUNT_TIMEOUT_MS, Math.max(1000, timeout)) : MOUNT_TIMEOUT_MS;
  const script = buildScript({
    url: urlOf(item),
    mountPath: atDir ? item.mountPoint : '/Volumes',
    user: cred ? accountOf(cred.user, cred.domain || '') : null,
    password: cred ? cred.password : null,
    sub: !!item.path,
    atDir,
  });
  let res;
  try { res = await run(OSASCRIPT, ['-l', 'JavaScript', '-'], { input: script, timeout: ms }); } catch { return { rc: null, points: [], err: 'osascript' }; }
  if (!res || res.spawnFailed) return { rc: null, points: [], err: 'osascript' };
  if (res.timedOut) return { rc: null, points: [], err: 'timeout' };
  if (res.code !== 0) return { rc: null, points: [], err: 'osascript' };
  let parsed = null;
  try { parsed = JSON.parse(String(res.stdout || '').trim().split('\n').pop()); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') return { rc: null, points: [], err: 'parse' };
  if (parsed.err === 'import' || parsed.err === 'exception') return { rc: null, points: [], err: parsed.err };
  if (!Number.isInteger(parsed.rc)) return { rc: null, points: [], err: 'parse' };
  const points = Array.isArray(parsed.points) ? parsed.points.filter((p) => typeof p === 'string').slice(0, MAX_POINTS) : [];
  return { rc: parsed.rc, points };
}

// EAUTH、EACCES、用户取消；NetFS 的 -6003 账号受限 / -6004 需先改密码 / -6005 不符合密码策略（都是服务端拒了这个账号，重试只会把它锁掉）
const AUTH_RC = new Set([80, 13, -128, -6003, -6004, -6005]);
const UNREACHABLE_RC = new Set([60, 64, 65, 50, 51, 61]);     // 超时、主机关机、主机不可达、网络断、网络不可达、拒绝连接

/** NetFS 的返回码（或 mount 的 err）→ 状态：ok / exists / auth-failed / path-missing / host-unreachable / unsupported / mount-failed。 */
function rcToState(rc, err = '') {
  if (rc === null || rc === undefined) {
    if (err === 'timeout') return 'host-unreachable';
    if (err === 'import' || err === 'osascript') return 'unsupported';
    return 'mount-failed';
  }
  if (rc === 0) return 'ok';
  if (rc === 17) return 'exists';
  if (AUTH_RC.has(rc)) return 'auth-failed';
  if (rc === 2) return 'path-missing';
  if (UNREACHABLE_RC.has(rc)) return 'host-unreachable';
  return 'mount-failed';
}

/** 推出一个卷（不加 -f）；成功 true。 */
async function unmount(path, { run = secureRun } = {}) {
  if (typeof path !== 'string' || !path.startsWith('/') || path === '/') return false;
  try {
    const res = await run(UMOUNT, [path], { timeout: UMOUNT_TIMEOUT_MS });
    return !!res && res.code === 0;
  } catch { return false; }
}

/**
 * 备选：mount_smbfs -N，只给钥匙串方式、挂整个共享、挂到用户自己目录（dir）的项用；用法里没有子路径，bridge 方式绝不走这里。
 * -N 会不会去钥匙串找密码没有依据，真机实测（设计稿 §11 第 14 项）。
 */
async function mountSmbfsFallback(item, { run = secureRun, timeout = MOUNT_TIMEOUT_MS } = {}) {
  if (item.method !== 'dir' || item.path) return { rc: null, err: 'unsupported' };
  const ms = Number.isFinite(timeout) ? Math.min(MOUNT_TIMEOUT_MS, Math.max(1000, timeout)) : MOUNT_TIMEOUT_MS;
  try {
    const res = await run(MOUNT_SMBFS, ['-N', `//${item.host}/${encodeURIComponent(item.share)}`, item.mountPoint], { timeout: ms });
    if (!res || res.spawnFailed) return { rc: null, err: 'unsupported' };
    if (res.timedOut) return { rc: null, err: 'timeout' };
    return { rc: res.code };
  } catch { return { rc: null, err: 'unsupported' }; }
}

module.exports = { buildScript, urlOf, mount, rcToState, unmount, mountSmbfsFallback, OSASCRIPT };
