'use strict';

// node-pty 在各平台上「装得对不对」的体检，以及启动失败时把底层的一句天书翻成能照着做的话。纯逻辑，fs 与平台都当参数传。
//
// 为什么 macOS 要专门看：node-pty 开终端靠一个单独的小可执行文件 spawn-helper（posix_spawn 它再 exec 用户的 shell），
// 它丢了可执行位（从 zip / 某些拷贝里出来很常见）、或在 Apple Silicon 上没有签名时，openpty 都成功、spawn 才失败，
// 报出来只有一句 "posix_spawnp failed."。真正的 chmod / 签名在打包脚本里做；这里只负责运行时发现并说清楚。

const path = require('node:path');
const fs = require('node:fs');

/** node-pty 可能放 spawn-helper 的位置（相对它的包目录），按 1.x 的 prebuilds 与源码编译两种来源。 */
function helperCandidates(dir, platform, arch) {
  return [
    path.join(dir, 'prebuilds', `${platform}-${arch}`, 'spawn-helper'),
    path.join(dir, 'build', 'Release', 'spawn-helper'),
    path.join(dir, 'build', 'Debug', 'spawn-helper'),
  ];
}

/**
 * 体检 node-pty 包目录。返回 { helper, problems }：problems 是人话，空数组 = 没发现问题。
 * 只有 macOS / Linux 有 spawn-helper；Windows 用 conpty，不查。
 */
function inspect(dir, { platform = process.platform, arch = process.arch, fsApi = fs } = {}) {
  const problems = [];
  if (platform === 'win32') return { helper: '', problems };
  const found = helperCandidates(dir, platform, arch).filter((f) => fsApi.existsSync(f));
  if (!found.length) {
    // 没有 spawn-helper 不一定有问题（较老的 node-pty 在进程内 forkpty），只在 macOS 上当作可疑点出来
    if (platform === 'darwin') problems.push(`node-pty 目录里没找到 ${platform}-${arch} 的 spawn-helper（${dir}）：这个包可能不是为这个 CPU 架构打的`);
    return { helper: '', problems };
  }
  const helper = found[0];
  try { fsApi.accessSync(helper, fs.constants.X_OK); }
  catch { problems.push(`spawn-helper 没有可执行权限：${helper}（需要 chmod +x；打包时没保留可执行位会这样）`); }
  return { helper, problems };
}

/** 把 node-pty 起终端失败的错误补上可能的原因；不认识的错误原样返回。 */
function explainSpawnError(error, dir, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || !error) return error;
  const msg = String(error.message || error);
  if (!/posix_spawnp|spawn-helper|EACCES|EPERM|Killed/i.test(msg)) return error;
  const { problems } = dir ? inspect(dir, opts) : { problems: [] };
  const why = problems.length
    ? problems.join('；')
    : (platform === 'darwin' ? 'spawn-helper 可能没有签名（Apple Silicon 上未签名的可执行文件会被系统直接杀掉），或所选 shell 不存在 / 不可执行' : '所选 shell 不存在或不可执行');
  const wrapped = new Error(`${msg}（${why}）`);
  wrapped.cause = error;
  return wrapped;
}

/** 载入后做一次体检并写日志；返回问题列表（调用方一般不用）。 */
function reportAtLoad(dir, log, opts = {}) {
  let result;
  try { result = inspect(dir, opts); } catch { return []; }
  for (const p of result.problems) log('[device] 终端组件有问题：' + p);
  return result.problems;
}

module.exports = { helperCandidates, inspect, explainSpawnError, reportAtLoad };
