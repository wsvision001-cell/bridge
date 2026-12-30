'use strict';

// Win32 原生加速桥（desktop/win32-native.node）：
//   · 同时兼容散文件目录（resources/app/win32-native.node）与归档解包目录（resources/app.asar.unpacked/win32-native.node）；
//   · 非 Windows / 非 x64 / 原生件缺失时安静返回 null，所有调用方均保留纯 JS / PowerShell 回落路径。

const fs = require('node:fs');
const path = require('node:path');

let cached = undefined;

function resolveAddonPath(baseDir = __dirname) {
  const unpackedDir = baseDir.replace(/([\\/])app\.asar(?=[\\/]|$)/i, '$1app.asar.unpacked');
  const candidates = unpackedDir !== baseDir
    ? [path.join(unpackedDir, 'win32-native.node'), path.join(baseDir, 'win32-native.node')]
    : [path.join(baseDir, 'win32-native.node')];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return file;
    } catch {}
  }
  return '';
}

function loadWin32Native() {
  if (cached !== undefined) return cached;
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.BRIDGE_DISABLE_WIN32_NATIVE === '1') {
    cached = null;
    return cached;
  }
  const file = resolveAddonPath(__dirname);
  if (!file) {
    cached = null;
    return cached;
  }
  try {
    const mod = require(file);
    if (mod && typeof mod.getListeningPids === 'function' && typeof mod.listProcesses === 'function') {
      cached = mod;
      return cached;
    }
  } catch {
    // ABI 或环境不符：安静回落旧路径
  }
  cached = null;
  return cached;
}

module.exports = {
  loadWin32Native,
  resolveAddonPath,
};
