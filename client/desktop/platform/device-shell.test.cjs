'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shell = require('./device-shell.cjs');

const exists = (...present) => (p) => present.includes(p);

test('loginShell：macOS 的 SHELL 为空或指向不存在的文件时回退 /bin/zsh，有效的 SHELL 原样用', () => {
  assert.equal(shell.loginShell({ platform: 'darwin', env: {}, exists: exists() }), '/bin/zsh');
  assert.equal(shell.loginShell({ platform: 'darwin', env: { SHELL: '  ' }, exists: exists() }), '/bin/zsh');
  assert.equal(shell.loginShell({ platform: 'darwin', env: { SHELL: '/opt/gone/fish' }, exists: exists('/bin/zsh') }), '/bin/zsh');
  assert.equal(shell.loginShell({ platform: 'darwin', env: { SHELL: '/opt/homebrew/bin/fish' }, exists: exists('/opt/homebrew/bin/fish') }), '/opt/homebrew/bin/fish');
  assert.equal(shell.loginShell({ platform: 'linux', env: {} }), 'bash');
});

test('supplementPath：只往末尾补缺的、存在的目录，已有的顺序不动也不重复', () => {
  const out = shell.supplementPath('/usr/bin:/bin', ['/opt/homebrew/bin', '/usr/bin', '/nope'], exists('/opt/homebrew/bin', '/usr/bin'));
  assert.equal(out, '/usr/bin:/bin:/opt/homebrew/bin');
  assert.equal(shell.supplementPath('', ['/a'], exists('/a')), '/a');
  assert.equal(shell.supplementPath('/a:/b', ['/b'], () => { throw new Error('boom'); }), '/a:/b');
});

test('withUtf8Locale：没有任何 locale 变量才补 LANG；用户已有的不碰', () => {
  assert.equal(shell.withUtf8Locale({ PATH: '/bin' }).LANG, 'en_US.UTF-8');
  assert.equal(shell.withUtf8Locale({ LANG: 'zh_CN.UTF-8' }).LANG, 'zh_CN.UTF-8');
  const lc = { LC_ALL: 'C' };
  assert.equal(shell.withUtf8Locale(lc), lc);
  assert.equal(shell.withUtf8Locale({ LANG: '' }).LANG, 'en_US.UTF-8');
});

test('childEnv：只有 macOS 介入；PATH 在末尾补 Homebrew 与 ~/.local/bin，不改原有顺序', () => {
  assert.equal(shell.childEnv({ platform: 'win32', env: { PATH: 'C:\\x' } }), undefined);
  assert.equal(shell.childEnv({ platform: 'linux', env: { PATH: '/bin' } }), undefined);
  const env = shell.childEnv({
    platform: 'darwin', env: { PATH: '/usr/bin:/bin' }, homedir: '/Users/alice',
    exists: exists('/opt/homebrew/bin', '/usr/local/bin', '/Users/alice/.local/bin'),
  });
  assert.equal(env.PATH, '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/Users/alice/.local/bin');
  assert.equal(env.LANG, 'en_US.UTF-8');
  // launchd 给的 PATH 缺失时也有个底
  const bare = shell.childEnv({ platform: 'darwin', env: {}, homedir: '/Users/alice', exists: exists() });
  assert.equal(bare.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
});

test('commandShell：登录 shell -lc、子进程自成进程组', () => {
  const c = shell.commandShell({ platform: 'darwin', env: { SHELL: '/bin/zsh' }, exists: exists('/bin/zsh'), homedir: '/Users/alice' });
  assert.equal(c.file, '/bin/zsh');
  assert.deepEqual(c.argsFor('echo hi'), ['-lc', 'echo hi']);
  assert.equal(c.spawnOptions.detached, true);
  assert.ok(c.spawnOptions.env.PATH);
});

test('commandShell：macOS 只用 zsh / bash，$SHELL 是别的（fish 等）回退 /bin/zsh；终端仍跟 $SHELL', () => {
  const pick = (sh, ...present) => shell.commandShell({ platform: 'darwin', env: { SHELL: sh }, exists: exists(...present), homedir: '/Users/alice' }).file;
  assert.equal(pick('/bin/bash', '/bin/bash'), '/bin/bash');
  assert.equal(pick('/opt/homebrew/bin/zsh', '/opt/homebrew/bin/zsh'), '/opt/homebrew/bin/zsh');
  assert.equal(pick('/opt/homebrew/bin/fish', '/opt/homebrew/bin/fish'), '/bin/zsh');
  assert.equal(pick('/usr/local/bin/nu', '/usr/local/bin/nu'), '/bin/zsh');
  assert.equal(pick('/bin/bash'), '/bin/zsh', 'SHELL 指向不存在的文件');
  assert.equal(shell.commandShell({ platform: 'darwin', env: {}, exists: exists() }).file, '/bin/zsh');
  assert.equal(shell.commandShell({ platform: 'linux', env: { SHELL: '/usr/bin/fish' } }).file, '/usr/bin/fish', '其它平台不变');
  const term = shell.terminalShell({ platform: 'darwin', env: { SHELL: '/opt/homebrew/bin/fish' }, exists: exists('/opt/homebrew/bin/fish'), homedir: '/Users/alice' });
  assert.equal(term.file, '/opt/homebrew/bin/fish', '终端照旧跟 SHELL');
});

test('terminalShell：Windows 仍是 PowerShell 且不动环境；macOS 是登录 zsh + TERM / UTF-8', () => {
  const win = shell.terminalShell({ platform: 'win32' });
  assert.deepEqual(win, { file: 'powershell.exe', args: ['-NoLogo'], env: undefined });
  const mac = shell.terminalShell({ platform: 'darwin', env: { TERM: 'dumb' }, exists: exists(), homedir: '/Users/alice' });
  assert.equal(mac.file, '/bin/zsh');
  assert.deepEqual(mac.args, ['-l']);
  assert.equal(mac.env.TERM, 'xterm-256color');
  assert.equal(mac.env.COLORTERM, 'truecolor');
  assert.equal(mac.env.LANG, 'en_US.UTF-8');
});

test('killProcessGroup：按负 pid 杀整组；Windows 不介入；pid 守卫挡住 0 / 1 / 自己 / 非整数', () => {
  const calls = [];
  const kill = (pid, sig) => { calls.push([pid, sig]); };
  const child = (pid) => ({ pid, kill: (s) => calls.push(['child', s]) });

  assert.equal(shell.killProcessGroup(child(4321), { platform: 'darwin', kill, selfPid: 10 }), true);
  assert.deepEqual(calls.splice(0), [[-4321, 'SIGKILL']]);

  assert.equal(shell.killProcessGroup(child(4321), { platform: 'win32', kill, selfPid: 10 }), false);
  assert.deepEqual(calls.splice(0), []);

  for (const bad of [0, 1, 10, -5, 1.5, undefined, NaN]) {
    assert.equal(shell.killProcessGroup(child(bad), { platform: 'darwin', kill, selfPid: 10 }), false, `pid=${bad}`);
    assert.deepEqual(calls.splice(0), [['child', 'SIGKILL']], `pid=${bad} 只能退回杀子进程本身`);
  }

  // 组杀失败（组已不在）→ 退回杀子进程
  const failing = () => { throw new Error('ESRCH'); };
  assert.equal(shell.killProcessGroup(child(4321), { platform: 'darwin', kill: failing, selfPid: 10 }), false);
  assert.deepEqual(calls.splice(0), [['child', 'SIGKILL']]);
  assert.equal(shell.killProcessGroup(null, { platform: 'darwin', kill }), false);
});

test('killAndReap：先收整组；到点调用方还没清掉计时器就销毁管道并交给 onStuck', async () => {
  const calls = [];
  const kill = (pid, sig) => { calls.push([pid, sig]); };
  const pipe = (name) => ({ destroy: () => calls.push(['destroy', name]) });
  const child = () => ({ pid: 4321, kill: () => {}, stdout: pipe('out'), stderr: pipe('err'), stdin: pipe('in') });
  let stuck = 0;
  const timer = shell.killAndReap(child(), () => { stuck += 1; }, { platform: 'darwin', kill, selfPid: 10, graceMs: 10 });
  assert.deepEqual(calls.splice(0), [[-4321, 'SIGKILL']]);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(stuck, 1);
  assert.deepEqual(calls.splice(0), [['destroy', 'out'], ['destroy', 'err'], ['destroy', 'in']]);
  clearTimeout(timer);

  // 子进程在期限内正常收尾（调用方清掉计时器）：不销毁管道、不触发 onStuck
  let again = 0;
  const t2 = shell.killAndReap(child(), () => { again += 1; }, { platform: 'darwin', kill, selfPid: 10, graceMs: 10 });
  calls.splice(0);
  clearTimeout(t2);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(again, 0);
  assert.deepEqual(calls, []);

  // 管道已经没了 / 销毁抛错也不影响交回结果
  let third = 0;
  shell.killAndReap({ pid: 4321, kill() {}, stdout: { destroy() { throw new Error('x'); } } }, () => { third += 1; }, { platform: 'darwin', kill, selfPid: 10, graceMs: 5 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(third, 1);
});

test('signalPtyGroup：按 pty 的 pid 整组发信号；Windows 不介入；组不在了退回只给 shell 发', () => {
  const calls = [];
  const kill = (pid, sig) => { calls.push([pid, sig]); };
  const pty = { pid: 777, kill: (s) => calls.push(['pty', s]) };
  assert.equal(shell.signalPtyGroup(pty, 'SIGHUP', { platform: 'darwin', kill, selfPid: 10 }), true);
  assert.deepEqual(calls.splice(0), [[-777, 'SIGHUP']]);
  assert.equal(shell.signalPtyGroup(pty, 'SIGKILL', { platform: 'win32', kill, selfPid: 10 }), false);
  assert.deepEqual(calls.splice(0), []);
  assert.equal(shell.signalPtyGroup({ pid: 0, kill: pty.kill }, 'SIGHUP', { platform: 'darwin', kill, selfPid: 10 }), false);
  assert.deepEqual(calls.splice(0), [['pty', 'SIGHUP']]);
  assert.equal(shell.signalPtyGroup(null, 'SIGHUP', { platform: 'darwin', kill }), false);
});

test('平台用语：绝对路径示例、glob 替代手段、回收站叫法', () => {
  assert.match(shell.absPathExample('win32'), /^C:\\Users/);
  assert.match(shell.absPathExample('darwin'), /^\/Users\//);
  assert.match(shell.globFallbackHint('win32'), /Get-ChildItem/);
  assert.doesNotMatch(shell.globFallbackHint('darwin'), /Get-ChildItem/);
  assert.equal(shell.trashName('darwin'), '废纸篓');
  assert.equal(shell.trashName('win32'), '回收站');
});

test('explainFsError：只给 macOS 的 EPERM 补隐私设置指引，且不重复补', () => {
  const eperm = Object.assign(new Error('EPERM: operation not permitted, scandir'), { code: 'EPERM' });
  assert.equal(shell.explainFsError(eperm, 'win32'), eperm);
  assert.doesNotMatch(eperm.message, /隐私/);
  const out = shell.explainFsError(eperm, 'darwin');
  assert.match(out.message, /隐私与安全性/);
  const len = out.message.length;
  assert.equal(shell.explainFsError(out, 'darwin').message.length, len);
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  assert.equal(shell.explainFsError(enoent, 'darwin').message, 'ENOENT');
});
