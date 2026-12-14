import { contextBridge, ipcRenderer } from 'electron'

/**
 * Preload for the crab pet window ONLY.
 *
 * Same rule as the old floating capsule preload: a fixed verb list rather than
 * the main window's full bridge. The pet shows session titles from the main
 * process and must never hold server credentials or tunnel controls itself.
 */
contextBridge.exposeInMainWorld('PetHost', {
  onState(cb: (state: unknown) => void): void {
    ipcRenderer.on('pet:state', (_e, state) => cb(state))
  },
  onLabels(cb: (labels: unknown) => void): void {
    ipcRenderer.on('pet:labels', (_e, labels) => cb(labels))
  },
  onToast(cb: (event: { kind: 'pet' | 'feed' | 'level'; text: string; part?: 'head' | 'claw' | 'body' }) => void): void {
    ipcRenderer.on('pet:toast', (_e, event) => cb(event))
  },
  onLayout(cb: (layout: {
    seq?: number
    side: 'collapsed' | 'top' | 'bottom' | 'left' | 'right'
    anchor: 'lt' | 'lb' | 'rt' | 'rb'
    pet: { x: number; y: number }
    sheet: { left: number; top: number; width: number; height: number }
  }) => void): void {
    ipcRenderer.on('pet:layout', (_e, layout) => cb(layout))
  },
  /** Sent just before the window grows, while it is still 104px: switch the
   * CSS corner anchor so the sprite re-docks correctly on setBounds' own frame. */
  onPrepare(cb: (anchor: 'lt' | 'lb' | 'rt' | 'rb') => void): void {
    ipcRenderer.on('pet:prepare', (_e, anchor) => cb(anchor))
  },
  onHover(cb: (inside: boolean) => void): void {
    ipcRenderer.on('pet:hover', (_e, inside) => cb(inside))
  },
  onGaze(cb: (gaze: { x: number; y: number }) => void): void {
    ipcRenderer.on('pet:gaze', (_e, gaze) => cb(gaze))
  },
  ready(): void {
    ipcRenderer.send('pet:ready')
  },
  context(): void {
    ipcRenderer.send('pet:context')
  },
  activate(): void {
    ipcRenderer.send('pet:activate')
  },
  dragStart(x: number, y: number): void {
    ipcRenderer.send('pet:drag-start', x, y)
  },
  dragEnd(): void {
    ipcRenderer.send('pet:drag-end')
  },
  /** Ask the main process to grow/shrink the window for the hover sheet. */
  resize(width: number, height: number): Promise<boolean> {
    return ipcRenderer.invoke('pet:resize', width, height)
  },
  openSession(id: string): void {
    ipcRenderer.send('pet:open-session', id)
  },
})
