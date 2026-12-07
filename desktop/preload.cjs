const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('minoDesktop', {
  unlock: (passcode) => ipcRenderer.invoke('mino:unlock', passcode),
  status: () => ipcRenderer.invoke('mino:status'),
  onStatus: (fn) => ipcRenderer.on('mino:status', (_event, status) => fn(status)),
})

/**
 * Window controls drawn over every page in MINO's window: hide to the tray,
 * and exit. Exit asks once ("EXIT?" — click again within three seconds) so a
 * stray click does not end MINO. Injected from here rather than added to the
 * React app so the passcode screen gets them too.
 */
window.addEventListener('DOMContentLoaded', () => {
  const bar = document.createElement('div')
  bar.setAttribute('style', [
    'position:fixed', 'top:14px', 'right:18px', 'z-index:2147483647', 'display:flex', 'gap:8px',
    'font:600 11px Bahnschrift,Segoe UI,sans-serif', 'letter-spacing:.2em',
  ].join(';'))
  const button = (label, title) => {
    const b = document.createElement('button')
    b.textContent = label
    b.title = title
    b.setAttribute('style', [
      'padding:7px 12px', 'background:rgba(2,14,22,.72)', 'color:#a9eeff', 'border:1px solid rgba(95,227,255,.35)',
      'cursor:pointer', 'font:inherit', 'letter-spacing:inherit', 'transition:all .15s',
    ].join(';'))
    b.onmouseenter = () => { b.style.borderColor = '#5fe3ff'; b.style.boxShadow = '0 0 14px rgba(95,227,255,.4)' }
    b.onmouseleave = () => { b.style.borderColor = 'rgba(95,227,255,.35)'; b.style.boxShadow = 'none' }
    bar.appendChild(b)
    return b
  }
  const hide = button('—', 'Hide to the tray (MINO keeps listening) · Ctrl+Alt+M brings it back')
  hide.onclick = () => ipcRenderer.invoke('mino:hide')
  const exit = button('⏻ EXIT', 'Exit MINO completely · Ctrl+Alt+Q')
  let armed = 0
  exit.onclick = () => {
    if (Date.now() - armed < 3000) return ipcRenderer.invoke('mino:quit')
    armed = Date.now()
    exit.textContent = 'EXIT?'
    exit.style.color = '#ffb0b0'
    exit.style.borderColor = '#ff5d5d'
    setTimeout(() => { exit.textContent = '⏻ EXIT'; exit.style.color = '#a9eeff'; exit.style.borderColor = 'rgba(95,227,255,.35)' }, 3000)
  }
  document.body.appendChild(bar)
})
