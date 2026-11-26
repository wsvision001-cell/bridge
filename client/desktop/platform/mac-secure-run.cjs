'use strict';

// 跑一条可能经 stdin 带着密码的命令（security、osascript）。
// 与 mac-mounts 的 defaultRun 不同：
//   · 不抛错，只回 { code, stdout, timedOut, spawnFailed }——node 的 execFile 错误文字里带着 stderr，
//     而这两个命令出错时可能把脚本或命令片段（含密码）打到 stderr，所以 stderr 在这里就丢掉，谁也拿不到；
//   · 输入走 stdin，进程参数里只有调用方给的固定开关。

const { spawn } = require('node:child_process');
const nodePath = require('node:path');

const DEFAULT_MAX_BYTES = 64 * 1024;

/**
 * file 必须是绝对路径；opts：{ input（写进 stdin）, timeout（毫秒，到点杀进程）, maxBytes（stdout 上限）}。
 * 回 { code, stdout, timedOut, spawnFailed }；code 为 null 表示被信号杀掉或没起来。
 */
function secureRun(file, args = [], { input = null, timeout = 10_000, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  return new Promise((resolve) => {
    if (typeof file !== 'string' || !nodePath.isAbsolute(file)) { resolve({ code: null, stdout: '', timedOut: false, spawnFailed: true }); return; }
    let child;
    let done = false;
    let timedOut = false;
    let timer = null;
    const chunks = [];
    let size = 0;
    const finish = (code, spawnFailed = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks).toString('utf8').slice(0, maxBytes), timedOut, spawnFailed });
    };
    try {
      child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, LANG: 'C', LC_ALL: 'C' } });
    } catch { finish(null, true); return; }
    timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* 已经退出 */ } }, timeout);
    timer.unref?.();
    child.stdout.on('data', (buf) => {
      if (size >= maxBytes) return;
      chunks.push(buf);
      size += buf.length;
    });
    child.on('error', () => finish(null, true));
    child.on('close', (code) => finish(timedOut ? null : code));
    // 子进程不读 stdin 就退出时写入会报 EPIPE：吞掉
    child.stdin.on('error', () => {});
    try { child.stdin.end(input == null ? undefined : input); } catch { /* 子进程已经没了 */ }
  });
}

module.exports = { secureRun };
