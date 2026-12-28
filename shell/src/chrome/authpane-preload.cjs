'use strict';
// Auth pane preload (sandboxed): the auth renderer's tiny bridge —
// savemodal-preload.cjs shape. Sign in sends the typed credentials over the
// chrome:invoke seam (the input path — main holds the login callback and
// consumes them there); nothing else leaves this page, and no event or log
// ever carries credentials.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('terrariumAuthPane', {
  init: (cb) => ipcRenderer.on('authpane:init', (_e, data) => cb(data)),
  signin: (username, password) => ipcRenderer.invoke('chrome:invoke', 'auth_pane_signin', { username, password }),
  cancel: () => ipcRenderer.invoke('chrome:invoke', 'auth_pane_cancel', {}),
});
