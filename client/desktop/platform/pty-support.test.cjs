'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const pty = require('./pty-support.cjs');

const DIR = path.join('/app', 'node-pty');
const HELPER = path.join(DIR, 'prebuilds', 'darwin-arm64', 'spawn-helper');

const fsFake = ({ files = [], executable = [] } = {}) => ({
  existsSync: (f) => files.includes(f),
  accessSync: (f) => { if (!executable.includes(f)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
});

test('inspect：Windows 不查；helper 在且可执行 = 没问题', () => {
  assert.deepEqual(pty.inspect(DIR, { platform: 'win32', arch: 'x64', fsApi: fsFake() }), { helper: '', problems: [] });
  const ok = pty.inspect(DIR, { platform: 'darwin', arch: 'arm64', fsApi: fsFake({ files: [HELPER], executable: [HELPER] }) });
  assert.equal(ok.helper, HELPER);
  assert.deepEqual(ok.problems, []);
});

test('inspect：helper 没有可执行位 / macOS 上找不到对应架构的 helper，都点名说出来', () => {
  const noX = pty.inspect(DIR, { platform: 'darwin', arch: 'arm64', fsApi: fsFake({ files: [HELPER] }) });
  assert.equal(noX.problems.length, 1);
  assert.match(noX.problems[0], /可执行权限/);
  assert.match(noX.problems[0], /spawn-helper/);

  const missing = pty.inspect(DIR, { platform: 'darwin', arch: 'arm64', fsApi: fsFake() });
  assert.match(missing.problems[0], /darwin-arm64/);
  // Linux 上找不到不算问题（老版本在进程内 fork）
  assert.deepEqual(pty.inspect(DIR, { platform: 'linux', arch: 'x64', fsApi: fsFake() }).problems, []);
});

test('explainSpawnError：posix_spawnp failed 补上原因；不认识的错误与 Windows 原样返回', () => {
  const opts = { platform: 'darwin', arch: 'arm64', fsApi: fsFake({ files: [HELPER] }) };
  const wrapped = pty.explainSpawnError(new Error('posix_spawnp failed.'), DIR, opts);
  assert.match(wrapped.message, /posix_spawnp failed/);
  assert.match(wrapped.message, /可执行权限/);
  assert.ok(wrapped.cause instanceof Error);

  const noProblem = pty.explainSpawnError(new Error('posix_spawnp failed.'), DIR, { ...opts, fsApi: fsFake({ files: [HELPER], executable: [HELPER] }) });
  assert.match(noProblem.message, /签名|shell/);

  const other = new Error('something else');
  assert.equal(pty.explainSpawnError(other, DIR, opts), other);
  const winErr = new Error('posix_spawnp failed.');
  assert.equal(pty.explainSpawnError(winErr, DIR, { platform: 'win32' }), winErr);
});

test('reportAtLoad：有问题逐条写日志；体检自己出错不抛', () => {
  const lines = [];
  const problems = pty.reportAtLoad(DIR, (l) => lines.push(l), { platform: 'darwin', arch: 'arm64', fsApi: fsFake({ files: [HELPER] }) });
  assert.equal(problems.length, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[device\] 终端组件有问题/);
  const boom = { existsSync: () => { throw new Error('x'); }, accessSync() {} };
  assert.deepEqual(pty.reportAtLoad(DIR, () => {}, { platform: 'darwin', arch: 'arm64', fsApi: boom }), []);
});
