'use strict';

// macOS 框选标记截图覆盖窗的最小隔离预载：
// contextIsolation: true / nodeIntegration: false / sandbox: true，只暴露初始化、就绪、确认与取消专用 IPC。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('BridgeAnnotateCapture', {
  onInit(cb) {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, payload) => {
      try { cb(payload); } catch {}
    };
    ipcRenderer.on('mac-annotate:init', listener);
    return () => ipcRenderer.removeListener('mac-annotate:init', listener);
  },
  onUndo(cb) {
    if (typeof cb !== 'function') return () => {};
    const listener = () => {
      try { cb(); } catch {}
    };
    ipcRenderer.on('mac-annotate:undo', listener);
    return () => ipcRenderer.removeListener('mac-annotate:undo', listener);
  },
  onDeactivate(cb) {
    if (typeof cb !== 'function') return () => {};
    const listener = () => {
      try { cb(); } catch {}
    };
    ipcRenderer.on('mac-annotate:deactivate', listener);
    return () => ipcRenderer.removeListener('mac-annotate:deactivate', listener);
  },
  activate() {
    ipcRenderer.send('mac-annotate:activate');
  },
  ready() {
    ipcRenderer.send('mac-annotate:ready');
  },
  confirm(payload) {
    if (!payload || typeof payload !== 'object') return;
    ipcRenderer.send('mac-annotate:confirm', payload);
  },
  cancel() {
    ipcRenderer.send('mac-annotate:cancel');
  },
});
