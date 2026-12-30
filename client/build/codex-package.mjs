// 离线扩展包里带的 Codex 程序：取 OpenAI 发布在 npm 上的 Windows 平台包（Apache-2.0），版本与 sha512 都钉死。
//
// 2026-12-27 之前取自打包机上 Codex 桌面版的 bin\<哈希>\。桌面版改走应用商店后那里不再更新，离线包一直带着 0.167.0，
// 连不上下载源的机器就看不到新模型（公开库 #41）。
// 升版：改 CODEX_VERSION，CODEX_INTEGRITY 取 `npm view @openai/codex@<版本>-win32-x64 dist.integrity`。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const CODEX_VERSION = '0.180.0';
export const CODEX_INTEGRITY = 'sha512-d2lvL89PG2IqUOoF66EeGOUP9swhXcXDrjcEUqf0oEwa6jUWbGGpi6pnZWugr4UsqsHNcPgMlA5JnHINRH6g0Q==';
const TARGET = 'x86_64-pc-windows-msvc';

const integrityOf = (file) => 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');

/**
 * 下载（已有且校验对就不下）、校验、解开，返回平台包里那棵程序目录：bin\、codex-path\、codex-resources\、codex-package.json。
 * 目录结构不能打散：codex.exe 按自己的位置找 ..\codex-resources（命令沙箱）与 ..\codex-path（rg.exe）。
 */
export async function codexPackage({ cacheDir, tar, log = () => {} }) {
  const name = `codex-${CODEX_VERSION}-win32-x64`;
  const tgz = path.join(cacheDir, name + '.tgz');
  mkdirSync(cacheDir, { recursive: true });
  if (!existsSync(tgz) || integrityOf(tgz) !== CODEX_INTEGRITY) {
    const url = `https://registry.npmjs.org/@openai/codex/-/${name}.tgz`;
    log('  下载 ' + url);
    const res = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) });
    if (!res.ok) throw new Error(`下载 Codex 失败：HTTP ${res.status}`);
    const part = tgz + '.partial';
    writeFileSync(part, Buffer.from(await res.arrayBuffer()));
    const got = integrityOf(part);
    if (got !== CODEX_INTEGRITY) { rmSync(part, { force: true }); throw new Error(`Codex 安装包校验不对：应为 ${CODEX_INTEGRITY}，实际 ${got}`); }
    renameSync(part, tgz);
  }
  const out = path.join(cacheDir, name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  execFileSync(tar, ['-xzf', tgz, '-C', out], { stdio: 'inherit' });
  const dir = path.join(out, 'package', 'vendor', TARGET);
  const exe = path.join(dir, 'bin', 'codex.exe');
  const said = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 20_000, windowsHide: true }).trim();
  if (!said.includes(CODEX_VERSION)) throw new Error(`Codex 自报版本不对：${said}`);
  // 只留这一版的缓存
  for (const f of readdirSync(cacheDir)) if (/^codex-\d.*-win32-x64(\.tgz)?$/.test(f) && !f.startsWith(name)) rmSync(path.join(cacheDir, f), { recursive: true, force: true });
  return { dir, version: CODEX_VERSION };
}
