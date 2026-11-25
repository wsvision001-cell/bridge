'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const control = require('./desktop-control.cjs');

test('Windows 用 remote-control-desktop.mjs；Linux 直跑开发保持原样', () => {
  assert.deepEqual(control.implFor('win32'), { supported: true, file: 'remote-control-desktop.mjs', message: '' });
  assert.equal(control.implFor('linux').supported, true);
  assert.equal(control.implFor('linux').file, 'remote-control-desktop.mjs');
});

test('macOS 暂不支持：没有文件名，给一句能直接念给用户的话', () => {
  const impl = control.implFor('darwin');
  assert.equal(impl.supported, false);
  assert.equal(impl.file, '');
  assert.match(impl.message, /这台 Mac 暂不支持桌面操控/);
  assert.equal(control.desktopSupported('darwin'), false);
  assert.equal(control.desktopSupported('win32'), true);
});
