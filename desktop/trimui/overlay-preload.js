const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shell', {
  onShow: (fn) => ipcRenderer.on('show', (_e, view) => fn(view)),
  onButton: (fn) => ipcRenderer.on('button', (_e, name) => fn(name)),
  done: (result) => ipcRenderer.send('trimui:done', result),
  key: (key) => ipcRenderer.send('trimui:key', key),
  list: (dir) => ipcRenderer.invoke('trimui:list', dir),
  mkdir: (dir, name) => ipcRenderer.invoke('trimui:mkdir', dir, name),
});
