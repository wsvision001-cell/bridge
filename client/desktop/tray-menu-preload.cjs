'use strict';

// 托盘右键面板（tray-menu.html）专用 preload：只开四条通道，不挂主窗那一大份 BridgeDesktop。
const { contextBridge, ipcRenderer } = require('electron');

const modelListeners = new Set();
const enterListeners = new Set();
ipcRenderer.on('tray-menu:model', (_event, payload) => {
  for (const fn of modelListeners) { try { fn(payload); } catch { /* page callback */ } }
});
ipcRenderer.on('tray-menu:enter', (_event, info) => {
  // info.from = 'top'：macOS 面板挂在菜单栏下面，入场动画改成从上往下
  for (const fn of enterListeners) { try { fn(info || {}); } catch { /* page callback */ } }
});

contextBridge.exposeInMainWorld('TrayMenu', Object.freeze({
  onModel: (fn) => { if (typeof fn === 'function') modelListeners.add(fn); },
  onEnter: (fn) => { if (typeof fn === 'function') enterListeners.add(fn); },
  size: (seq, height) => ipcRenderer.send('tray-menu:size', { seq: Number(seq) || 0, height: Number(height) || 0 }),
  act: (id, value, keepOpen) => ipcRenderer.send('tray-menu:act', { id: String(id || ''), value, keepOpen: Boolean(keepOpen) }),
  close: () => ipcRenderer.send('tray-menu:close'),
}));
