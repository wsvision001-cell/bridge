'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { secureRun } = require('./mac-secure-run.cjs');

const NODE = process.execPath;

test('secureRun：stdin 里的内容交给子进程，stdout 原样回来，退出码 0', async () => {
  const r = await secureRun(NODE, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hello 中文', timeout: 10_000 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'hello 中文');
});

test('secureRun：非 0 退出码不抛错，stderr 一律丢掉（不出现在返回值里）', async () => {
  const r = await secureRun(NODE, ['-e', 'console.error("SECRET-IN-STDERR"); process.exit(7)'], { timeout: 10_000 });
  assert.equal(r.code, 7);
  assert.ok(!JSON.stringify(r).includes('SECRET-IN-STDERR'));
});

test('secureRun：超时杀掉子进程并标 timedOut', async () => {
  const r = await secureRun(NODE, ['-e', 'setTimeout(()=>{}, 60000)'], { timeout: 300 });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
});

test('secureRun：命令不存在回 spawnFailed，不抛；只收绝对路径', async () => {
  const r = await secureRun(process.platform === 'win32' ? 'C:\\no\\such\\file.exe' : '/no/such/file', [], { timeout: 2000 });
  assert.equal(r.spawnFailed, true);
  const rel = await secureRun('node', [], { timeout: 2000 });
  assert.equal(rel.spawnFailed, true);
});

test('secureRun：输出超过上限时截断', async () => {
  const r = await secureRun(NODE, ['-e', 'process.stdout.write("x".repeat(500000))'], { timeout: 10_000, maxBytes: 1000 });
  assert.ok(r.stdout.length <= 1000);
});
