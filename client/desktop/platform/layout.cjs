'use strict';

// 各平台的安装布局与身份：程序放哪、数据放哪、设备运行时在哪、这台机器的指纹从哪读。纯逻辑，不 require electron，
// 平台一律当参数传（单测在 Windows 上验 macOS 的语义）。
//
// macOS 只有「瘦客户端」一种形态：包里不带服务端、不带任何 agent 运行时，只连别处的 bridge 服务端——
// 模型请求全部从那台服务端出去，这台 Mac 只是界面和「设备」。所以 Windows 上的 attach / managed 两种本机
// 服务端形态在 macOS 上一律不成立（thinClientOnly）。
//
// macOS 的 .app 布局（Bridge.app/Contents/Resources/ 下）：
//   app/              Electron 主程序（本目录的上一级）
//   agent/            只有 config-store.cjs
//   web-bridge/       浏览器扩展
//   device-runtime/   设备执行层：src/ 是从服务端源码里拷出来的那几个零依赖 ESM，node_modules/ 只有 node-pty
//   version.json
// 这里不能照 Windows 那样把设备运行时放在 <安装根>/app：Resources/app 是 Electron 认的主程序目录。

const path = require('node:path');

const thinClientOnly = (platform = process.platform) => platform === 'darwin';

/** 安装根：Windows 是 exe 往上两级（desktop\resources 的上面），macOS 是 Contents/Resources 本身。 */
function installRoot({ packaged, resourcesPath, dirname, platform = process.platform }) {
  if (!packaged) return path.resolve(dirname, '..');
  return platform === 'darwin' ? path.resolve(resourcesPath) : path.resolve(resourcesPath, '..', '..');
}

/** 客户端的数据根（配置、日志、设备令牌）。便携模式只有 Windows 有：.app 包内不能写。 */
function clientHome({ env = process.env, installRoot: root, homedir, exists, platform = process.platform }) {
  if (env.BRIDGE_CLIENT_HOME) return path.resolve(env.BRIDGE_CLIENT_HOME);
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support', 'bridge-client');
  if (exists(path.join(root, 'portable.flag'))) return path.join(root, 'data');
  return path.join(env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local'), 'bridge-client');
}

/** 设备运行时放在安装根下的哪个目录。 */
const deviceRuntimeDir = (root, platform = process.platform) => path.join(root, platform === 'darwin' ? 'device-runtime' : 'app');

/**
 * 认「这里是不是一份设备运行时」看哪个文件。Windows 看桌面控制模块；macOS 的包里没有它
 * （那份实现是 PowerShell + UI Automation），看浏览器动作模块。
 */
const deviceRuntimeProbe = (platform = process.platform) => path.join('src', 'runtime', platform === 'darwin' ? 'browser-actions.mjs' : 'remote-control-desktop.mjs');

/**
 * 这台机器不随重装变的标识（原文，调用方再哈希）。读不到返回 ''。
 * macOS 用硬件的 IOPlatformUUID——没有 /etc/machine-id，退回主机名的话两台同名的 Mac 会被当成同一台。
 */
function machineGuid({ platform = process.platform, exec, readFile }) {
  try {
    if (platform === 'win32') {
      const out = exec('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
      return (/MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out) || [])[1] || '';
    }
    if (platform === 'darwin') {
      const out = exec('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
      return (/"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out) || [])[1] || '';
    }
    for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try { const raw = String(readFile(f) || '').trim(); if (raw) return raw; } catch {}
    }
  } catch {}
  return '';
}

module.exports = { thinClientOnly, installRoot, clientHome, deviceRuntimeDir, deviceRuntimeProbe, machineGuid };
