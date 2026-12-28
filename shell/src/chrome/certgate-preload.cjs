'use strict';
// Cert gate preload (sandboxed): the gate renderer's tiny bridge —
// savemodal-preload.cjs shape. Buttons invoke main over the SAME chrome seam
// the save modal uses (chrome:invoke → main.cjs handlers); no state lives
// here, and the grant store is main-side only.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('terrariumCertGate', {
  init: (cb) => ipcRenderer.on('certgate:init', (_e, data) => cb(data)),
  proceed: () => ipcRenderer.invoke('chrome:invoke', 'cert_gate_proceed', {}),
  dismiss: () => ipcRenderer.invoke('chrome:invoke', 'cert_gate_dismiss', {}),
});
