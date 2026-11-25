'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const win = require('./indicator-window.cjs');

const fakeWin = () => {
  const calls = [];
  return { calls, setAlwaysOnTop: (...a) => calls.push(['top', ...a]), setVisibleOnAllWorkspaces: (...a) => calls.push(['spaces', ...a]) };
};

test('extraOptions：macOS 是 panel + 不进调度中心；其它平台不加任何选项（Windows 构造参数不变）', () => {
  assert.deepEqual(win.extraOptions('win32'), {});
  assert.deepEqual(win.extraOptions('linux'), {});
  assert.deepEqual(win.extraOptions('darwin'), { type: 'panel', hiddenInMissionControl: true });
});

test('pinOnTop：Windows 只有 screen-saver 置顶；macOS 另加全 Space + 全屏可见，并且不转换进程类型（否则 Dock 图标消失）', () => {
  const w = fakeWin();
  win.pinOnTop(w, 'win32');
  assert.deepEqual(w.calls, [['top', true, 'screen-saver']]);
  const m = fakeWin();
  win.pinOnTop(m, 'darwin');
  assert.deepEqual(m.calls, [
    ['top', true, 'screen-saver'],
    ['spaces', true, { visibleOnFullScreen: true, skipTransformProcessType: true }],
  ]);
});

test('pinOnTop：setVisibleOnAllWorkspaces 抛错不让指示器起不来', () => {
  const m = fakeWin();
  m.setVisibleOnAllWorkspaces = () => { throw new Error('unsupported'); };
  assert.doesNotThrow(() => win.pinOnTop(m, 'darwin'));
});

test('windowHandle：只有 Windows 读 HWND，macOS 不碰原生句柄', () => {
  const buf = Buffer.alloc(8); buf.writeBigUInt64LE(0x1234n);
  assert.equal(win.windowHandle({ getNativeWindowHandle: () => buf }, 'win32'), 0x1234);
  const spy = { getNativeWindowHandle: () => { throw new Error('不该被调用'); } };
  assert.equal(win.windowHandle(spy, 'darwin'), undefined);
});
