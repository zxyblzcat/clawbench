import { BrowserWindow, clipboard, ipcMain } from 'electron'
import path from 'node:path'
import { record, recordError } from './clientLog'
import {
  addFriend, listFriends, removeFriend, sendMessage, socialIdentity,
} from './petSocial'
import type { SendKind } from './petSocial'

/**
 * Standalone pet-social management window. Deliberately a separate window from
 * the hover sheet: the hover geometry has a long history of regressions and
 * social UI (text inputs, friend list) must never perturb the mascot anchor.
 */

const TAG = 'PetSocial'
const WIDTH = 460
const HEIGHT = 520
let win: BrowserWindow | null = null

function htmlPath(): string {
  return path.join(process.resourcesPath, 'pet-social.html')
}
function preloadPath(): string {
  return path.join(__dirname, '../preload/petSocialWindow.js')
}

function pushState(): void {
  if (!win || win.isDestroyed()) return
  const own = socialIdentity()
  win.webContents.send('petsocial:state', {
    own,
    friends: listFriends(),
  })
}

export function openPetSocialWindow(): void {
  if (win && !win.isDestroyed()) {
    win.focus()
    pushState()
    return
  }
  win = new BrowserWindow({
    width: WIDTH, height: HEIGHT, resizable: false,
    title: 'ClawBench Pet Social',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  win.on('closed', () => { win = null })
  void win.loadFile(htmlPath()).catch((err) => recordError(TAG, err))
}

function fromWindow(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return !!win && !win.isDestroyed() && e.sender === win.webContents
}

export function registerPetSocialIpc(): void {
  ipcMain.on('petsocial:ready', (e) => { if (fromWindow(e)) pushState() })
  ipcMain.on('petsocial:close', (e) => { if (fromWindow(e)) win?.close() })
  ipcMain.handle('petsocial:add-friend', (e, handle, publicKey, nickname) => {
    if (!fromWindow(e)) return false
    const ok = addFriend(String(handle || ''), String(publicKey || ''), String(nickname || ''))
    if (ok) { pushState(); record('I', TAG, 'friend added') }
    return ok
  })
  ipcMain.on('petsocial:remove-friend', (e, handle) => {
    if (!fromWindow(e)) return
    removeFriend(String(handle || ''))
    pushState()
  })
  ipcMain.handle('petsocial:send', (e, handle, kind, text) => {
    if (!fromWindow(e)) return false
    const friend = listFriends().find((f) => f.handle === handle)
    if (!friend) return false
    const k: SendKind = kind === 'note' ? 'note' : 'like'
    return sendMessage(friend, k, typeof text === 'string' ? text : undefined)
  })
  ipcMain.handle('petsocial:copy-address', (e) => {
    if (!fromWindow(e)) return false
    const own = socialIdentity()
    if (!own) return false
    clipboard.writeText(`${own.handle}\n${own.publicKey || ''}`)
    return true
  })
}
