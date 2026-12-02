'use strict';
// Download pane preload (sandboxed): the pane renderer's tiny bridge.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('terrariumPane', {
  downloads: (cb) => ipcRenderer.on('pane:downloads', (_e, s) => cb(s)),
  close: () => ipcRenderer.invoke('chrome:invoke', 'hide_downloads', {}),
});
