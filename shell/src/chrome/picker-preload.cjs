'use strict';
// Scope-picker preload (renderer context — exempt from the seam rule: in a
// renderer, require('electron') is the sanctioned API). Exposes only the
// picker contract: choose a scope (string, or null = triage) with an optional
// human session label, or cancel.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('terrarium', {
  choose: (scope, label) => ipcRenderer.invoke('picker:choose', { scope, label: label || null }),
  cancel: () => ipcRenderer.invoke('picker:cancel'),
});
