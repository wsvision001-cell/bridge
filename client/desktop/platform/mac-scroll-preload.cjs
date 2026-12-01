'use strict';

// macOS 滚动长截图覆盖窗与浮动控制条的最小隔离预载：
// contextIsolation: true / nodeIntegration: false / sandbox: true，只暴露选区与控制条专用 IPC。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('BridgeScrollCapture', {
  sendSelection(rect) {
    if (!rect || typeof rect !== 'object') return;
    ipcRenderer.send('mac-scroll:select', {
      x: Math.round(Number(rect.x) || 0),
      y: Math.round(Number(rect.y) || 0),
      width: Math.round(Number(rect.width) || 0),
      height: Math.round(Number(rect.height) || 0),
    });
  },
  cancel() {
    ipcRenderer.send('mac-scroll:cancel');
  },
  action(name) {
    if (name === 'auto' || name === 'done' || name === 'cancel') {
      ipcRenderer.send('mac-scroll:action', name);
    }
  },
  onState(cb) {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, payload) => {
      try { cb(payload); } catch {}
    };
    ipcRenderer.on('mac-scroll:state', listener);
    return () => ipcRenderer.removeListener('mac-scroll:state', listener);
  },
});
