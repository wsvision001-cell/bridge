'use strict';

// 屏幕指示器（顶部胶囊 + 每屏覆盖层）的窗口在各平台上的差异。纯逻辑，窗口对象与平台都当参数传，不 require electron。
//
// macOS 上要同时做到五件事，缺一件都会穿帮：
//   · 全屏 App 所在的 Space 里也看得到：窗口要是 NSPanel（type:'panel'）并带「全屏辅助」集合行为（visibleOnFullScreen），
//     普通窗口会被全屏 Space 整个藏起来；
//   · 不抢焦点：panel + focusable:false + showInactive，点它不会让别的应用失去键盘焦点；
//   · 不进 Dock、不进 ⌘Tab：visibleOnFullScreen 默认会把整个进程转成 UIElement（Dock 图标消失、主窗口行为变化），
//     必须带 skipTransformProcessType 把这一步跳过，进程类型由主窗口 / Dock 那边统一管；
//   · 不出现在调度中心（Mission Control）的窗口缩略图里：hiddenInMissionControl；
//   · 层级压过菜单栏与全屏窗口：'screen-saver' 级别（Windows 上本来就用这一级）。
// Windows 的 HWND 是执行层「落点不许在胶囊里」检查要用的窗口句柄；macOS 没有 HWND，Mac 上也没有桌面执行层，不报。

/** 额外的 BrowserWindow 构造选项；非 macOS 为空对象，Windows 构造参数与原来逐字相同。 */
function extraOptions(platform = process.platform) {
  if (platform !== 'darwin') return {};
  return { type: 'panel', hiddenInMissionControl: true };
}

/** 把窗口钉到最上层。每一步单独兜底：某个 API 在这个 Electron 版本上不存在不该让指示器整个起不来。 */
function pinOnTop(win, platform = process.platform) {
  win.setAlwaysOnTop(true, 'screen-saver');
  if (platform !== 'darwin') return;
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
}

/** 窗口原生句柄转数字（Windows 的 HWND）；其它平台没有这个概念，返回 undefined。 */
function windowHandle(win, platform = process.platform) {
  if (platform !== 'win32') return undefined;
  const buf = win.getNativeWindowHandle();
  return Number(buf.length >= 8 ? buf.readBigUInt64LE(0) : buf.readUInt32LE(0));
}

module.exports = { extraOptions, pinOnTop, windowHandle };
