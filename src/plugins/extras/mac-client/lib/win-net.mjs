// 服务端是 Windows 时，查两样东西：映射盘符（net use）和本机共享（注册表 LanmanServer\Shares）。
// 只跑两条写死参数的系统命令：execFile、不经 shell、参数里没有任何用户输入、5 秒时限；结果缓存 60 秒。
// wmic 在新版 Windows 上已经没有，不用。
//
// 解析函数是纯函数（单测直接喂文本）；execFile、时钟、平台都可以注入。

import { execFile as nodeExecFile } from 'node:child_process';
import path from 'node:path';

const SHARES_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\LanmanServer\\Shares';

/**
 * 解析 net use 的输出 → [{ drive: 'Z:', unc: '\\\\主机\\共享' }]。
 * 表头、状态词会随系统语言变（OK / 已断开连接…），所以不读状态，只认「盘符 + \\\\ 开头的远程名」。
 * 远程名里有空格时（共享名带空格）取到两个以上连续空格为止。
 */
export function parseNetUse(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(?:\S+\s+)?([A-Za-z]:)\s+(\\\\.+?)(?:\s{2,}|\s*$)/.exec(line);
    if (m) out.push({ drive: m[1].toUpperCase(), unc: m[2].trim() });
  }
  return out;
}

/**
 * 解析 reg query …\LanmanServer\Shares 的输出 → [{ name, path }]。
 * 每个共享一行：`    名 REG_MULTI_SZ CATimeout=0\0…\0Path=<本地路径>\0…\0ShareName=<名>\0…`，
 * 其中的 \0 是两个字符（反斜杠加 0），不是真的空字符。没有 Path 的（管道共享等）和坏行跳过。
 */
export function parseRegShares(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s+(.+?)\s+REG_MULTI_SZ\s+(.*)$/.exec(line);
    if (!m) continue;
    const kv = {};
    for (const part of m[2].split(/\\0(?=[A-Za-z]+=|$)/)) {
      const eq = part.indexOf('=');
      if (eq > 0) kv[part.slice(0, eq)] = part.slice(eq + 1);
    }
    const p = String(kv.Path || '').trim();
    if (!p) continue;
    out.push({ name: String(kv.ShareName || m[1]).trim(), path: p });
  }
  return out;
}

// reg / net 按控制台代码页输出：先按 UTF-8 严格解，不行再按 GB18030（中文系统的 OEM 页）解
function decode(buf) {
  if (typeof buf === 'string') return buf;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch {}
  try { return new TextDecoder('gb18030').decode(buf); } catch { return Buffer.from(buf).toString('latin1'); }
}

/**
 * deps：{ execFile, systemRoot, now, ttlMs, platform }（单测注入）。
 * → { runNetUse(), runRegShares(), reset() }；非 Windows 一律回空列表、不跑命令。
 */
export function makeWinNet(deps = {}) {
  const execFile = deps.execFile || nodeExecFile;
  const platform = deps.platform || process.platform;
  const now = deps.now || Date.now;
  const ttl = deps.ttlMs ?? 60_000;
  const root = deps.systemRoot || process.env.SystemRoot || 'C:\\Windows';
  const cache = new Map();   // 键 → { at, value }

  const run = (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      // net use 没有任何连接时退出码可能非 0，但输出照常；真正没跑起来（stdout 空）才算失败
      if (err && !(stdout && stdout.length)) reject(err); else resolve(decode(stdout));
    });
  });

  async function cached(key, fn) {
    if (platform !== 'win32') return [];
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.value;
    let value;
    try { value = await fn(); } catch { value = hit ? hit.value : []; }
    cache.set(key, { at: now(), value });
    return value;
  }

  return {
    runNetUse: () => cached('net', async () => parseNetUse(await run(path.win32.join(root, 'System32', 'net.exe'), ['use']))),
    runRegShares: () => cached('reg', async () => parseRegShares(await run(path.win32.join(root, 'System32', 'reg.exe'), ['query', SHARES_KEY]))),
    reset: () => cache.clear(),
  };
}

const shared = makeWinNet();
export const runNetUse = () => shared.runNetUse();
export const runRegShares = () => shared.runRegShares();
