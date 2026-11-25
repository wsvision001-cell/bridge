'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const browsers = require('./web-bridge-browsers.cjs');

test('macOS：在 /Applications 与 ~/Applications 里找，用 open -a 拉起，不列 Safari', () => {
  const home = '/Users/tester';
  const present = new Set([
    path.join('/Applications', 'Google Chrome.app'),
    path.join(home, 'Applications', 'Microsoft Edge.app'),
    path.join('/Applications', 'Safari.app'),
  ]);
  const list = browsers.installedBrowsers({ platform: 'darwin', homedir: home, exists: (f) => present.has(f) });
  assert.deepEqual(list.map((b) => b.name), ['Edge', 'Chrome']);
  const chrome = list.find((b) => b.name === 'Chrome');
  assert.equal(chrome.exe, '/usr/bin/open');
  assert.deepEqual(chrome.args, ['-a', path.join('/Applications', 'Google Chrome.app')]);
  assert.equal(chrome.page, 'chrome://extensions');
  assert.ok(!list.some((b) => /safari/i.test(b.name)));
  assert.deepEqual(browsers.installedBrowsers({ platform: 'darwin', homedir: home, exists: () => false }), []);
});

test('macOS：同一个浏览器两处都有时 /Applications 优先', () => {
  const home = '/Users/tester';
  const both = new Set([path.join('/Applications', 'Brave Browser.app'), path.join(home, 'Applications', 'Brave Browser.app')]);
  const [brave] = browsers.installedBrowsers({ platform: 'darwin', homedir: home, exists: (f) => both.has(f) });
  assert.equal(brave.args[1], path.join('/Applications', 'Brave Browser.app'));
});

test('Windows：沿用原来的 Edge / Chrome 查找（ProgramFiles 系列环境变量），直接起 exe、无额外参数', () => {
  const env = { 'ProgramFiles(x86)': 'C:\\PF86', ProgramFiles: 'C:\\PF', LOCALAPPDATA: 'C:\\Local' };
  const want = path.join('C:\\PF', 'Google\\Chrome\\Application\\chrome.exe');
  const list = browsers.installedBrowsers({ platform: 'win32', env, exists: (f) => f === want });
  assert.deepEqual(list.map((b) => b.name), ['Chrome']);
  assert.equal(list[0].exe, want);
  assert.deepEqual(list[0].args, []);
  assert.deepEqual(browsers.installedBrowsers({ platform: 'win32', env: {}, exists: () => true }), []);
});

test('引导文案：macOS 用 Finder 与 ⌘V，Windows 用资源管理器与 Ctrl+V', () => {
  const mac = browsers.guideSteps('darwin').join('\n');
  assert.match(mac, /Finder/);
  assert.match(mac, /⌘V/);
  assert.doesNotMatch(mac, /Ctrl|资源管理器/);
  const win = browsers.guideSteps('win32').join('\n');
  assert.match(win, /资源管理器/);
  assert.match(win, /Ctrl\+V/);
});
