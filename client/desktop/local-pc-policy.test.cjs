'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  OBSERVE_ACTIONS,
  CONTROL_ACTIONS,
  normalizeMode,
  canRun,
} = require('./local-pc-policy.cjs');

test('Local-PC permission tiers are fail-closed', () => {
  assert.equal(normalizeMode('anything-else'), 'off');
  for (const action of CONTROL_ACTIONS) assert.equal(canRun('off', action), false);
  for (const action of OBSERVE_ACTIONS) assert.equal(canRun('observe', action), true);
  for (const action of CONTROL_ACTIONS) {
    assert.equal(canRun('observe', action), OBSERVE_ACTIONS.has(action));
    assert.equal(canRun('control', action), true);
  }
  assert.equal(canRun('control', 'shell'), false);
  // batch 能夹带点击和输入：只看模式下必须拒绝；放大/等窗口是纯观察
  assert.equal(canRun('observe', 'batch'), false);
  assert.equal(canRun('control', 'batch'), true);
  assert.equal(canRun('observe', 'zoom'), true);
  assert.equal(canRun('observe', 'wait_for_window'), true);
  assert.equal(canRun('control', '__proto__'), false);
});

test('设备 op 分级：开终端与转发端口是 control 级，已开终端里的输入 / 改尺寸 / 关闭不再逐条问', () => {
  const { opClass, decide } = require('./local-pc-policy.cjs');
  assert.equal(opClass('pty.open'), 'control');
  assert.equal(opClass('http.request'), 'control');
  for (const op of ['pty.write', 'pty.resize', 'pty.kill', 'pty.list']) assert.equal(opClass(op), 'always');
  assert.equal(decide('observe', 'pty.open'), 'ask');
  assert.equal(decide('control', 'pty.open'), 'allow');
  assert.equal(decide('observe', 'http.request'), 'ask');
  assert.equal(decide('off', 'http.request'), 'deny');
});

test('浏览器：内置浏览器是 observe 级；用户自己的浏览器（Web Bridge，带他的登录态）读页面也算 control', () => {
  const { opClass, decide, isUserBrowser } = require('./local-pc-policy.cjs');
  for (const b of [undefined, '', 'builtin', ' 内置 ', 'BUILTIN']) assert.equal(opClass('browser', { action: 'read_page', browser: b }), 'observe', String(b));
  for (const b of ['edge', 'chrome', 'a1b2c3d4', '工作 Edge']) assert.equal(opClass('browser', { action: 'read_page', browser: b }), 'control', b);
  assert.equal(opClass('browser', { action: 'browsers', browser: 'edge' }), 'observe', '只列浏览器不算动用户的浏览器');
  assert.equal(opClass('browsers'), 'observe');
  assert.equal(decide('observe', 'browser', { action: 'screenshot', browser: 'edge' }), 'ask');
  assert.equal(decide('control', 'browser', { action: 'click', browser: 'edge' }), 'allow');
  assert.equal(isUserBrowser({ browser: 'edge' }), true);
  assert.equal(isUserBrowser({}), false);
});

test('无障碍树按需开：只有读界面类动作要它；档位关闭、留用期过了且没在跑就该关', () => {
  const { AX_ACTIONS, AX_LINGER_MS, accessibilityWanted } = require('./local-pc-policy.cjs');
  for (const a of ['uia_tree', 'uia_action', 'wait_for_window', 'batch']) assert.equal(AX_ACTIONS.has(a), true, a);
  for (const a of ['screenshot', 'click', 'type', 'zoom']) assert.equal(AX_ACTIONS.has(a), false, a);
  const now = 1_000_000;
  assert.equal(accessibilityWanted({ mode: 'observe', inFlight: 1, now, until: 0 }), true);
  assert.equal(accessibilityWanted({ mode: 'control', inFlight: 0, now, until: now + AX_LINGER_MS }), true);
  assert.equal(accessibilityWanted({ mode: 'control', inFlight: 0, now, until: now - 1 }), false);
  assert.equal(accessibilityWanted({ mode: 'off', inFlight: 3, now, until: now + 5000 }), false);
  assert.equal(accessibilityWanted({}), false);
});

test('控制档下的可选项：默认不收紧，认不得的值回默认', () => {
  const { normalizeOptions } = require('./local-pc-policy.cjs');
  assert.deepEqual(normalizeOptions(), { scope: 'all', pointer: 'foreground', escStop: true });
  assert.deepEqual(normalizeOptions({ scope: 'apps', pointer: 'background', escStop: false }), { scope: 'apps', pointer: 'background', escStop: false });
  assert.deepEqual(normalizeOptions({ scope: 'whatever', pointer: 1, escStop: 0 }), { scope: 'all', pointer: 'foreground', escStop: true });
  assert.equal(canRun('control', 'drag'), true);
  assert.equal(canRun('observe', 'drag'), false);
});

test('按应用授权：不限制时一律放行；按应用时认路径、会话放行、敏感程序不能始终允许', () => {
  const { decideApp, appKey, isSensitiveApp, appLabel } = require('./local-pc-policy.cjs');
  const notepad = { path: 'C:\\Windows\\System32\\notepad.exe', process: 'notepad', description: '记事本' };
  const keepass = { path: 'C:\\Program Files\\KeePassXC\\KeePassXC.exe', process: 'KeePassXC' };
  assert.equal(decideApp({ scope: 'all' }, notepad), 'allow');
  assert.equal(decideApp({ scope: 'all' }, keepass), 'allow');
  assert.equal(decideApp({ scope: 'apps' }, notepad), 'ask');
  // 路径不分大小写、正反斜杠都认
  assert.equal(decideApp({ scope: 'apps', allowed: [{ path: 'c:/windows/system32/NOTEPAD.EXE' }] }, notepad), 'allow');
  assert.equal(decideApp({ scope: 'apps', allowed: [{ path: 'C:\\other\\notepad.exe' }] }, notepad), 'ask');
  assert.equal(decideApp({ scope: 'apps', granted: new Set([appKey(notepad)]) }, notepad), 'allow');
  // 敏感程序：在「始终允许」名单里也照问，只认会话放行
  assert.equal(isSensitiveApp(keepass), true);
  assert.equal(isSensitiveApp({ process: 'bridge-client' }), true);
  assert.equal(isSensitiveApp(notepad), false);
  assert.equal(decideApp({ scope: 'apps', allowed: [keepass] }, keepass), 'ask');
  assert.equal(decideApp({ scope: 'apps', granted: new Set([appKey(keepass)]) }, keepass), 'allow');
  // 拿不到路径时按进程名认
  assert.equal(appKey({ process: 'Foo' }), 'name:foo');
  assert.equal(appLabel(notepad), '记事本');
  assert.equal(appLabel({ path: 'D:\\x\\My App.exe' }), 'My App');
});
