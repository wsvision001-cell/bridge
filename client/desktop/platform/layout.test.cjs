'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const layout = require('./layout.cjs');

test('thinClientOnly：只有 macOS 是纯瘦客户端', () => {
  assert.equal(layout.thinClientOnly('darwin'), true);
  assert.equal(layout.thinClientOnly('win32'), false);
  assert.equal(layout.thinClientOnly('linux'), false);
});

test('installRoot：打包后 Windows 往上两级，macOS 就是 Resources', () => {
  const res = path.join('X', 'Bridge.app', 'Contents', 'Resources');
  assert.equal(layout.installRoot({ packaged: true, resourcesPath: res, dirname: '', platform: 'darwin' }), path.resolve(res));
  const winRes = path.join('X', 'bridge-client', 'desktop', 'resources');
  assert.equal(layout.installRoot({ packaged: true, resourcesPath: winRes, dirname: '', platform: 'win32' }), path.resolve('X', 'bridge-client'));
});

test('installRoot：源码直跑时两个平台都是 desktop 的上一级', () => {
  const dir = path.join('repo', 'client', 'desktop');
  for (const platform of ['darwin', 'win32']) {
    assert.equal(layout.installRoot({ packaged: false, resourcesPath: '', dirname: dir, platform }), path.resolve('repo', 'client'));
  }
});

test('clientHome：BRIDGE_CLIENT_HOME 在两个平台都优先', () => {
  for (const platform of ['darwin', 'win32']) {
    const home = layout.clientHome({ env: { BRIDGE_CLIENT_HOME: path.join('custom', 'home') }, installRoot: 'R', homedir: 'H', exists: () => true, platform });
    assert.equal(home, path.resolve('custom', 'home'));
  }
});

test('clientHome：macOS 落 Application Support，不认便携标记', () => {
  const home = layout.clientHome({ env: {}, installRoot: 'R', homedir: path.join('Users', 'me'), exists: () => true, platform: 'darwin' });
  assert.equal(home, path.join('Users', 'me', 'Library', 'Application Support', 'bridge-client'));
});

test('clientHome：Windows 保持原来的算法', () => {
  const env = { LOCALAPPDATA: path.join('C', 'Local') };
  assert.equal(layout.clientHome({ env, installRoot: 'R', homedir: 'H', exists: () => false, platform: 'win32' }), path.join('C', 'Local', 'bridge-client'));
  assert.equal(layout.clientHome({ env, installRoot: 'R', homedir: 'H', exists: () => true, platform: 'win32' }), path.join('R', 'data'));
  assert.equal(layout.clientHome({ env: {}, installRoot: 'R', homedir: 'H', exists: () => false, platform: 'win32' }), path.join('H', 'AppData', 'Local', 'bridge-client'));
});

test('设备运行时：macOS 不占用 Resources/app', () => {
  assert.equal(layout.deviceRuntimeDir('R', 'darwin'), path.join('R', 'device-runtime'));
  assert.equal(layout.deviceRuntimeDir('R', 'win32'), path.join('R', 'app'));
  assert.equal(layout.deviceRuntimeProbe('darwin'), path.join('src', 'runtime', 'browser-actions.mjs'));
  assert.equal(layout.deviceRuntimeProbe('win32'), path.join('src', 'runtime', 'remote-control-desktop.mjs'));
});

test('machineGuid：macOS 读 IOPlatformUUID', () => {
  const out = '+-o Mac16,1  <class IOPlatformExpertDevice>\n    {\n      "IOPlatformUUID" = "ABCDEF01-2345-6789-ABCD-EF0123456789"\n      "model" = <"Mac16,1">\n    }\n';
  const calls = [];
  const guid = layout.machineGuid({ platform: 'darwin', exec: (file, args) => { calls.push([file, args]); return out; } });
  assert.equal(guid, 'ABCDEF01-2345-6789-ABCD-EF0123456789');
  assert.equal(calls[0][0], '/usr/sbin/ioreg');
});

test('machineGuid：Windows 读注册表的 MachineGuid', () => {
  const out = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    11111111-2222-3333-4444-555555555555\r\n';
  assert.equal(layout.machineGuid({ platform: 'win32', exec: () => out }), '11111111-2222-3333-4444-555555555555');
});

test('machineGuid：Linux 读 machine-id；读不到或命令抛错都回空串', () => {
  assert.equal(layout.machineGuid({ platform: 'linux', readFile: (f) => (f === '/etc/machine-id' ? 'abc123\n' : '') }), 'abc123');
  assert.equal(layout.machineGuid({ platform: 'linux', readFile: () => { throw new Error('ENOENT'); } }), '');
  assert.equal(layout.machineGuid({ platform: 'darwin', exec: () => { throw new Error('spawn failed'); } }), '');
  assert.equal(layout.machineGuid({ platform: 'darwin', exec: () => 'no uuid here' }), '');
});
