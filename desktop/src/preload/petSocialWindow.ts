import { contextBridge, ipcRenderer } from 'electron'

/**
 * Preload for the pet-social window ONLY. A fixed verb list — the private key
 * never crosses this bridge: the main process signs deliveries itself.
 */
contextBridge.exposeInMainWorld('PetSocialHost', {
  onState(cb: (state: unknown) => void): void {
    ipcRenderer.on('petsocial:state', (_e, state) => cb(state))
  },
  ready(): void { ipcRenderer.send('petsocial:ready') },
  close(): void { ipcRenderer.send('petsocial:close') },
  addFriend(handle: string, publicKey: string, nickname: string): Promise<boolean> {
    return ipcRenderer.invoke('petsocial:add-friend', handle, publicKey, nickname)
  },
  removeFriend(handle: string): void { ipcRenderer.send('petsocial:remove-friend', handle) },
  send(handle: string, kind: 'like' | 'note', text?: string): Promise<boolean> {
    return ipcRenderer.invoke('petsocial:send', handle, kind, text)
  },
  copyAddress(): Promise<boolean> { return ipcRenderer.invoke('petsocial:copy-address') },
})
