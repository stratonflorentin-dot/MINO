const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('minoWallpaper', {
  onState: (fn) => ipcRenderer.on('wallpaper:state', (_event, state) => fn(state)),
  onPointer: (fn) => ipcRenderer.on('wallpaper:pointer', (_event, p) => fn(p)),
  onApps: (fn) => ipcRenderer.on('apps:changed', (_event, snapshot) => fn(snapshot)),
  apps: () => ipcRenderer.invoke('apps:snapshot'),
  launch: (key) => ipcRenderer.invoke('apps:launch', key),
  favourite: (key) => ipcRenderer.invoke('apps:favourite', key),
  hide: () => ipcRenderer.invoke('launcher:hide'),
})
