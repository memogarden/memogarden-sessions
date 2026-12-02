'use strict';
// Chrome-UI preload (renderer context — exempt from the seam rule: in a
// renderer, require('electron') is the sanctioned API). Exposes only the
// tab-strip contract; page content gets window.mg.* in the integration
// slice, never this.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('terrarium', {
  state: (cb) => ipcRenderer.on('chrome:state', (_e, s) => cb(s)),
  focusOmni: (cb) => ipcRenderer.on('chrome:focus-omni', () => cb()),
  grabNote: (cb) => ipcRenderer.on('chrome:grab-note', (_e, id) => cb(id)),
  renameSession: (cb) => ipcRenderer.on('chrome:rename-session', (_e, data) => cb(data)),
  downloads: (cb) => ipcRenderer.on('chrome:downloads', (_e, d) => cb(d)),
  invoke: (action, args) => ipcRenderer.invoke('chrome:invoke', action, args),
});
