'use strict'
const { contextBridge, ipcRenderer } = require('electron')

// Minimal bridge for the activation window only; the main app window uses preload.cjs.
contextBridge.exposeInMainWorld('siyaghaLicense', {
  status: () => ipcRenderer.invoke('license:status'),
  activate: key => ipcRenderer.invoke('license:activate', { key: String(key || '') }),
  quit: () => ipcRenderer.invoke('license:quit'),
})
