'use strict';
// Session Manager preload (renderer context — exempt from the seam rule).
// Exposes only the session-manager IPC contract to sessions-picker.html.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('terrarium', {
  list: () => ipcRenderer.invoke('mgr:list'),
  open: (name) => ipcRenderer.invoke('mgr:open', { name }),
  newSession: (scoped) => ipcRenderer.invoke('mgr:new', { scoped: !!scoped }),
  rename: (name, label) => ipcRenderer.invoke('mgr:rename', { name, label }),
  toggleKeep: (name) => ipcRenderer.invoke('mgr:toggle_keep', { name }),
  closeSession: (name) => ipcRenderer.invoke('mgr:close', { name }),
  cull: (name, force) => ipcRenderer.invoke('mgr:cull', { name, force: !!force }),
  cancel: () => ipcRenderer.invoke('mgr:cancel'),
});
