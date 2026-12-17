'use strict';
// Save modal preload (sandboxed): the modal renderer's tiny bridge —
// pane-preload.cjs shape. Confirm returns raw radio state + the typed name;
// the mode decision is made main-side (SaveModal.modeFor) so the R2 table
// has a single source of truth.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('terrariumSaveModal', {
  init: (cb) => ipcRenderer.on('savemodal:init', (_e, data) => cb(data)),
  confirm: (payload) => ipcRenderer.invoke('chrome:invoke', 'save_modal_confirm', payload),
  cancel: () => ipcRenderer.invoke('chrome:invoke', 'save_modal_cancel', {}),
});
