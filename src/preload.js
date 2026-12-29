const { contextBridge, ipcRenderer } = require('electron');

const calls = ['platform', 'texts', 'setLanguage', 'drives', 'chooseFolder', 'asksForAdmin', 'scan', 'cancelScan', 'open', 'mayDelete', 'reveal', 'copyPath', 'openTrash', 'preview', 'snapshots', 'deleteSnapshots', 'systemData', 'remove', 'stopRemoving', 'leftOver', 'decideLeftOver', 'freeing', 'stopFreeing'];
const disk = Object.fromEntries(calls.map((c) => [c, (...args) => ipcRenderer.invoke(c, ...args)]));
disk.onProgress = (fn) => { ipcRenderer.on('progress', (_event, p) => fn(p)); };
disk.onFreeing = (fn) => { ipcRenderer.on('freeing', (_event, p) => fn(p)); };
disk.onNotFreed = (fn) => { ipcRenderer.on('notFreed', (_event, p) => fn(p)); };
disk.onDeleting = (fn) => { ipcRenderer.on('deleting', (_event, p) => fn(p)); };
contextBridge.exposeInMainWorld('disk', disk);
