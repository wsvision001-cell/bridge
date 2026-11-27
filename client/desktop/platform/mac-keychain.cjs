'use strict';

// macOS：把统一的 NAS 凭据存进登录钥匙串、再取出来给挂载用（设计稿 §5.4）。
// 密码绝不进进程参数（ps 看得到）：
//   · 写入：/usr/bin/security -i（交互模式，命令从 stdin 读），整条 add-internet-password 连密码都在 stdin 里；
//   · 读取：find-internet-password … -w，密码从 stdout 出来，参数里没有它；
//   · 查 rev：不带 -w 只读属性（备注里存着 rev），不碰密码。
// security 的 stderr 一律不看、不记（secureRun 直接丢掉）；抛出的错误只带分类码，不带命令输出。
// 非 darwin 上调用方不会构造它（run 默认指向 /usr/bin/security）。

const { secureRun } = require('./mac-secure-run.cjs');

const SECURITY = '/usr/bin/security';
const LABEL = 'Bridge member NAS';
const PROTOCOL = 'smb ';           // 访达存 SMB 条目用的协议码，结尾有一个空格
const COMMENT_PREFIX = 'bridge-mac-client rev=';
const TIMEOUT_MS = 10_000;
const REMOVE_LIMIT = 5;

// security 的退出码是 OSStatus 的低 8 位：-25300 找不到 → 44；-25308 不允许交互（钥匙串锁着）→ 36；用户取消 → 128
const EXIT_NOT_FOUND = 44;
const EXIT_LOCKED = new Set([36, 128]);

class KeychainError extends Error {
  constructor(code) { super(code); this.name = 'KeychainError'; this.code = code; }
}

/** 给 security -i 的一个参数加双引号并转义 " 和 \；换行 / 回车 / 空字符没法安全表达，直接拒绝。 */
function quoteForSecurityI(value) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new KeychainError('keychain-error');
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** 钥匙串里的账号：有域时是「域;用户」。 */
const accountOf = (user, domain = '') => (domain ? `${domain};${user}` : String(user));

/** 解开一个属性值的十六进制或引号表示。 */
function decodeBlob(hex, quoted) {
  if (hex !== undefined) return hex.length % 2 === 0 ? Buffer.from(hex, 'hex').toString('utf8') : null;
  return quoted.replace(/\\(["\\])/g, '$1');
}

/**
 * 从 security 的属性输出里取一个 blob 属性。纯 ASCII 的值是 "…" 引号串（里面的 \" 和 \\ 要还原）；
 * 含非 ASCII 字符时输出的是 0x十六进制 后面再跟一份转义过的引号串，以十六进制为准按 UTF-8 解开。取不到（含 <NULL>）回 null。
 */
function blobAttr(stdout, key) {
  const m = new RegExp(`"${key}"<blob>=(?:0x([0-9A-Fa-f]+)|"((?:[^"\\\\]|\\\\.)*)")`).exec(stdout);
  return m ? decodeBlob(m[1], m[2]) : null;
}

/** 条目标签（security 输出为 0x00000007 <blob>=… 或 "labl"<blob>=…）。 */
function labelAttr(stdout) {
  const m = /(?:0x00000007\s+|"labl")<blob>=(?:0x([0-9A-Fa-f]+)|"((?:[^"\\]|\\.)*)")/.exec(stdout);
  return m ? decodeBlob(m[1], m[2]) : null;
}

/** 时间属性（security 输出为 "mdat"<timedate>=0x… "20261126120000Z\000" 或 <blob>）；取不到回 ''。 */
function dateAttr(stdout, key) {
  const m = new RegExp(`"${key}"<(?:timedate|blob)>=(?:0x([0-9A-Fa-f]+)|"((?:[^"\\\\]|\\\\.)*)")`).exec(stdout);
  if (!m) return '';
  const val = decodeBlob(m[1], m[2]);
  return val ? val.replace(/\0+$/g, '').trim() : '';
}

function createKeychain({ run = secureRun, timeout = TIMEOUT_MS } = {}) {
  /** 跑一条 security；回 { code, stdout }；超时 / 被锁 / 其它失败分别抛 keychain-locked / keychain-error，找不到回 notFound。 */
  async function exec(args, input, timeoutMs) {
    const t = timeoutMs === undefined ? timeout : Math.min(timeout, Math.max(500, timeoutMs));
    let res;
    try { res = await run(SECURITY, args, { input, timeout: t }); } catch { throw new KeychainError('keychain-error'); }
    if (!res || res.spawnFailed) throw new KeychainError('keychain-error');
    if (res.timedOut) throw new KeychainError('keychain-locked');
    if (res.code === 0) return { notFound: false, stdout: String(res.stdout ?? '') };
    if (res.code === EXIT_NOT_FOUND) return { notFound: true, stdout: '' };
    if (EXIT_LOCKED.has(res.code)) throw new KeychainError('keychain-locked');
    throw new KeychainError('keychain-error');
  }

  function selectors({ host, user, domain }) {
    const args = ['-s', String(host)];
    if (user) args.push('-a', accountOf(user, domain));
    args.push('-r', PROTOCOL, '-l', LABEL);
    return args;
  }

  /** 有没有我们写的条目：回 { rev, account } 或 null。不读密码。 */
  async function hasItem({ host, user = '', domain = '' }) {
    const r = await exec(['find-internet-password', ...selectors({ host, user, domain })]);
    if (r.notFound) return null;
    const acct = blobAttr(r.stdout, 'acct');
    const comment = blobAttr(r.stdout, 'icmt') ?? '';
    return { rev: comment.startsWith(COMMENT_PREFIX) ? comment.slice(COMMENT_PREFIX.length) : '', account: acct ?? String(accountOf(user, domain)) };
  }

  /** 读密码；没有条目回 null。 */
  async function read({ host, user, domain = '' }) {
    const r = await exec(['find-internet-password', ...selectors({ host, user, domain }), '-w']);
    if (r.notFound) return null;
    return r.stdout.replace(/\r?\n$/, '');
  }

  /** 一直删到「找不到」，最多 5 次；回删掉了几条。 */
  async function removeAll() {
    let n = 0;
    while (n < REMOVE_LIMIT) {
      const r = await exec(['delete-internet-password', '-r', PROTOCOL, '-l', LABEL]);
      if (r.notFound) break;
      n++;
    }
    return n;
  }

  /** 写入并读回比较；读回对不上就删掉这条并抛 keychain-error。 */
  async function write({ host, user, domain = '', password, rev }) {
    const account = accountOf(user, domain);
    const line = 'add-internet-password -U'
      + ` -s ${quoteForSecurityI(String(host))} -a ${quoteForSecurityI(account)} -r ${quoteForSecurityI(PROTOCOL)}`
      + ` -l ${quoteForSecurityI(LABEL)} -j ${quoteForSecurityI(COMMENT_PREFIX + String(rev))}`
      + ` -T ${SECURITY} -w ${quoteForSecurityI(String(password))}\n`;
    const r = await exec(['-i'], line);
    if (r.notFound) throw new KeychainError('keychain-error');
    let back = null;
    try { back = await read({ host, user, domain }); } catch (error) { await removeAll().catch(() => {}); throw error; }
    if (back !== String(password)) {
      await removeAll().catch(() => {});
      throw new KeychainError('keychain-error');
    }
    return true;
  }

  /**
   * 查钥匙串里有没有这一主机写法的 SMB 条目：只传 -s <host> -r 'smb '（不带 -g / -w / -l，不读密码、不弹窗）。
   * 回 { host, account, isMember } 或 null；参数里只出现主机名，绝不出现密码。
   */
  async function findSmbHost(host, timeoutMs) {
    if (typeof host !== 'string' || !host || /[\r\n\0]/.test(host)) return null;
    const r = await exec(['find-internet-password', '-s', host, '-r', PROTOCOL], undefined, timeoutMs);
    if (r.notFound) return null;
    const account = blobAttr(r.stdout, 'acct') ?? '';
    const label = labelAttr(r.stdout) ?? '';
    const comment = blobAttr(r.stdout, 'icmt') ?? '';
    const mdat = dateAttr(r.stdout, 'mdat');
    return {
      host, account, isMember: label === LABEL || comment.startsWith(COMMENT_PREFIX),
      ...(mdat ? { mdat } : {}),
    };
  }

  /** 查本客户端写入的成员统一凭据条目（不带 -g / -w，不读密码）；供管理员规则避让成员统一账号。 */
  async function findMemberItem(timeoutMs) {
    const r = await exec(['find-internet-password', '-r', PROTOCOL, '-l', LABEL], undefined, timeoutMs);
    if (r.notFound) return null;
    const account = blobAttr(r.stdout, 'acct') ?? '';
    const host = blobAttr(r.stdout, 'srvr') ?? '';
    const comment = blobAttr(r.stdout, 'icmt') ?? '';
    return { account, host, rev: comment.startsWith(COMMENT_PREFIX) ? comment.slice(COMMENT_PREFIX.length) : '' };
  }

  return { hasItem, read, write, removeAll, findSmbHost, findMemberItem };
}

module.exports = { createKeychain, quoteForSecurityI, accountOf, KeychainError, LABEL, PROTOCOL, SECURITY };
