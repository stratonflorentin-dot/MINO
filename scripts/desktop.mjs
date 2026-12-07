/**
 * `npm run desktop`: open the MINO desktop app.
 *
 * Terminals inside VS Code (and other Electron editors) export
 * ELECTRON_RUN_AS_NODE=1, which turns electron.exe into plain Node — the app
 * then dies on its first line with "Cannot read properties of undefined
 * (reading 'setName')". Clearing it here makes the command work from any
 * terminal. The app is detached, so closing this terminal does not close MINO.
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const electron = createRequire(import.meta.url)('electron')
const main = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'main.cjs')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

spawn(electron, [main, ...process.argv.slice(2)], { env, detached: true, stdio: 'ignore' }).unref()
console.log('MINO is starting. Ctrl+Alt+M shows it; quit from the tray icon.')
