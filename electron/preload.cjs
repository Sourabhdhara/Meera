const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('meera', {
  close: () => ipcRenderer.send('meera:close'),
  toggleMenu: () => ipcRenderer.send('meera:toggle-menu'),
  dragStart: (x, y) => ipcRenderer.send('meera:drag-start', { x, y }),
  dragMove: (x, y) => ipcRenderer.send('meera:drag-move', { x, y }),
  dragEnd: () => ipcRenderer.send('meera:drag-end'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('meera:set-ignore-mouse', ignore),
  onVideoFrame: (callback) => ipcRenderer.on('meera:video-frame', (_event, value) => callback(value)),
  showNotification: (title, message, duration) => ipcRenderer.send('meera:show-notification', { title, message, duration }),
  openStudyBoard: (payload) => ipcRenderer.send('meera:open-study-board', payload),
  closeStudyBoard: () => ipcRenderer.send('meera:close-study-board'),
  onStudyBoardPayload: (callback) => ipcRenderer.on('meera:study-board-payload', (_event, value) => callback(value)),
});
