'use strict';

// 「桌面操控」（看屏幕、鼠标键盘、读界面）按平台取实现：这是唯一的接入点。
//
// Windows 的实现是 bridge 源码里的 remote-control-desktop.mjs（PowerShell + UI Automation）。macOS 这一期没有桌面操控：
// 包里没有那个文件，设备不自报 desktop 能力，服务端派来 desktop 类 op 时回一句人话，而不是 import 失败的堆栈。
// 以后加 macOS 实现，只需要在 IMPLS 里填 darwin 一项（file 相对设备运行时的 src/runtime），并在 deviceRuntimeProbe 之外
// 保证包里带上它；device-agent、main 里没有第二处要改。
//
// 纯逻辑，不 require electron，平台当参数传。

const IMPLS = {
  win32: { file: 'remote-control-desktop.mjs' },
  // darwin: 暂无。填了 { file } 就是支持：能力位、加载、op 分派都会跟着打开。
};

// 没列出的平台（Linux 直跑开发）保持原样走 Windows 那份文件名，行为不变
const FALLBACK = IMPLS.win32;

const UNSUPPORTED_TEXT = {
  darwin: '这台 Mac 暂不支持桌面操控（看屏幕、鼠标键盘）。命令、文件、终端、端口转发和浏览器可以正常使用。',
};

/** { supported, file, message }：file 是设备运行时 src/runtime 下的文件名；不支持时 message 是给 agent / 用户看的一句话。 */
function implFor(platform = process.platform) {
  const impl = IMPLS[platform] || (platform === 'darwin' ? null : FALLBACK);
  if (impl) return { supported: true, file: impl.file, message: '' };
  return { supported: false, file: '', message: UNSUPPORTED_TEXT[platform] || '这台电脑暂不支持桌面操控。' };
}

const desktopSupported = (platform = process.platform) => implFor(platform).supported;

module.exports = { implFor, desktopSupported };
