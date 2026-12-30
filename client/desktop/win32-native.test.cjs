'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { loadWin32Native, resolveAddonPath } = require('./win32-native.cjs');
const { createFileClipboard } = require('./file-clipboard.cjs');

test('resolveAddonPath 兼容普通目录与 app.asar.unpacked 路径转换', () => {
  const fakeAsarDir = 'C:\\Users\\demo\\AppData\\Local\\Programs\\bridge-client\\desktop\\resources\\app.asar';
  const unpacked = fakeAsarDir.replace(/([\\/])app\.asar(?=[\\/]|$)/i, '$1app.asar.unpacked');
  assert.equal(unpacked, 'C:\\Users\\demo\\AppData\\Local\\Programs\\bridge-client\\desktop\\resources\\app.asar.unpacked');
  if (process.platform === 'win32' && process.arch === 'x64') {
    const found = resolveAddonPath(__dirname);
    assert.equal(found, path.join(__dirname, 'win32-native.node'));
  }
});

test('win32-native 原生模块在 Windows x64 下正常加载并导出全部加速接口', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  const native = loadWin32Native();
  assert.ok(native, 'win32-native.node 应成功加载');
  assert.equal(typeof native.clipboardReadFiles, 'function');
  assert.equal(typeof native.clipboardWriteFiles, 'function');
  assert.equal(typeof native.getListeningPids, 'function');
  assert.equal(typeof native.listProcesses, 'function');
  assert.equal(typeof native.isTaskRegistered, 'function');
});

test('getListeningPids 精确识别 TCP 监听端口（无网络 NSI 权限的沙箱中诚实返回 null 而不假报空表）', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, async (t) => {
  const native = loadWin32Native();
  // 先探测当前进程是否处于禁用了 \Device\Nsi 的无网络沙箱
  if (native.getListeningPids(135) === null) {
    assert.deepEqual(native.getListeningPids(0), []);
    t.diagnostic('当前处于无网络沙箱（GetExtendedTcpTable 被内核拒绝），已验证诚实返回 null');
    return;
  }
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const port = srv.address().port;
  try {
    const t0 = performance.now();
    const pids = native.getListeningPids(port);
    const dt = performance.now() - t0;
    assert.ok(Array.isArray(pids) && pids.includes(process.pid), `应包含当前进程 PID ${process.pid}，实得 ${JSON.stringify(pids)}`);
    assert.ok(dt < 50, `原生端口查询应极快（实测 ${dt.toFixed(2)}ms）`);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
  const after = native.getListeningPids(port);
  assert.ok(Array.isArray(after) && !after.includes(process.pid));
});

test('listProcesses 能微秒级读取本进程名、运行时长与完整命令行', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  const native = loadWin32Native();
  const t0 = performance.now();
  const list = native.listProcesses(['node.exe'], [process.pid]);
  const dt = performance.now() - t0;
  assert.ok(Array.isArray(list) && list.length >= 1);
  const me = list.find((p) => p.pid === process.pid);
  assert.ok(me, '应在进程列表中找到当前进程');
  assert.equal(me.name.toLowerCase(), path.basename(process.execPath).toLowerCase());
  assert.equal(typeof me.uptimeSec, 'number');
  assert.ok(me.uptimeSec >= 0);
  assert.ok(me.commandLine.includes('win32-native.test.cjs'), `命令行应包含当前测试文件名，实得：${me.commandLine}`);
  assert.ok(dt < 100, `原生进程过滤查询应远快于 WMI（实测 ${dt.toFixed(2)}ms）`);
});

test('isTaskRegistered 查询不存在的计划任务返回 false 且零子进程开销', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  const native = loadWin32Native();
  const t0 = performance.now();
  const res = native.isTaskRegistered('Bridge_NonExistent_Task_Test_987654');
  const dt = performance.now() - t0;
  assert.equal(res, false);
  assert.ok(dt < 100, `ITaskService 查询耗时应极短（实测 ${dt.toFixed(2)}ms）`);
});

test('clipboardReadFiles 无损只读系统剪贴板，createFileClipboard 优先走原生桥', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, async () => {
  const native = loadWin32Native();
  // 只读测试：绝不清空或覆盖用户当前剪贴板里可能存着的内容
  const snap = native.clipboardReadFiles();
  assert.ok(snap && Array.isArray(snap.paths) && typeof snap.cut === 'boolean');

  // 参数校验测试（在打开剪贴板前即拦截，不触碰系统剪贴板）
  assert.throws(() => native.clipboardWriteFiles([], false));

  // 验证 createFileClipboard 注入原生桥时不调用 PowerShell
  let psCalled = false;
  let store = { paths: [], cut: false };
  const clip = createFileClipboard({
    platform: 'win32',
    run: async () => { psCalled = true; return { ok: false, error: 'should not spawn ps' }; },
    native: {
      clipboardWriteFiles(paths, cut) { store = { paths: [...paths], cut }; return true; },
      clipboardReadFiles() { return store; },
    },
  });
  const w = await clip.write(['D:\\Notes\\a.txt', 'D:\\Notes\\中文 目录\\b.md'], { cut: true });
  assert.deepEqual(w, { ok: true, count: 2, cut: true });
  assert.equal(psCalled, false);
  const r = await clip.read();
  assert.deepEqual(r, {
    paths: ['D:\\Notes\\a.txt', 'D:\\Notes\\中文 目录\\b.md'],
    cut: true,
    ours: true,
  });
});
