import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, screen } from 'electron'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { getStore } from './store'
import { normalizeCloseAction } from './closePolicy'
import { isAppQuitting } from './closeFlow'
import { isEmbeddedServerActive, stopEmbeddedServer } from './localServer'
import { getCookieHeaderForUrl, record, recordError } from './clientLog'
import { crabPetLabels, resolveNativeLanguage } from './labels'
import { createMainWindow, getMainWindow } from './window'
import { instanceLabel } from './instance'
import { dispatchOpenSession } from './notification'
import {
  clampToWorkArea,
  colorsChanged,
  computeStats,
  isClickGesture,
  overviewUrl,
  releaseLooksLost,
  resolveColors,
  sanitizeColors,
  statsChanged,
  trayTooltip,
} from './floatingPolicy'
import type { FloatingStats, Rect, ResolvedColors } from './floatingPolicy'
import {
  XP_PER_FINISHED_RUN,
  XP_PER_INTERACTION,
  activeSessions,
  clampSnap,
  collapsedLayout,
  completedRuns,
  decayEnergy,
  defaultProfile,
  feedEnergy,
  levelFromXp,
  moodFromStats,
  rubberbandPosition,
  sanitizeProfile,
  settleTarget,
  sheetPlacement,
  shouldShowBadge,
  velocityOf,
  xpProgress,
} from './petPolicy'
import type { MotionSample, PetLayout, PetProfile } from './petPolicy'
import { openPetSocialWindow } from './petSocialWindow'
import { pollInbox, registerOwnServer } from './petSocial'

/**
 * The always-on-top desktop crab pet — the desktop counterpart of the Android
 * bubble, replacing the old status capsule.
 *
 * Unlike the capsule (an "app is in the background" affordance that appeared only
 * while the main window was hidden), the pet is a permanent, personal companion:
 * it is on screen wherever the user is working, carries养成 state locally, and
 * shows live session activity on hover.
 *
 * Three invariants worth keeping:
 * 1. Numbers come from the main process polling `/api/ai/sessions/overview`,
 *    exactly like Android — the web page never feeds them. Pet养成 (XP/energy/
 *    image) is strictly local and never touches the server or the data dir.
 * 2. Dragging is driven from the main process by following the OS cursor, NOT by
 *    `-webkit-app-region: drag` (that hands the surface to the OS as a title bar,
 *    killing DOM hover/click). Motion resumes at release with velocity handoff.
 * 3. The pet, its tray icon and "minimize to tray" share ONE tray. Losing the
 *    tray must never strand a hidden window with no way back.
 */

const TAG = 'CrabPet'


/** Collapsed pet window (matches pet.html's anchored sprite). */
const PET_WIDTH = 104
const PET_HEIGHT = 104
/** The mascot's own box inside the window (pet.html #petAnchor is 96×96). */
const PET_BOX = 96
/** Sheet-expanded window (matches pet.html's setExpanded). */
const SHEET_WIDTH = 306
const SHEET_HEIGHT = 322

const POLL_MS = 10_000
const SOCIAL_POLL_MS = 30_000
const ACTIVITY_DEBOUNCE_MS = 1_200
const REQUEST_TIMEOUT_MS = 10_000
const DRAG_TICK_MS = 16
const DRAG_MAX_MS = 15_000
const DRAG_STILL_MS = 2_000
const SAVE_DEBOUNCE_MS = 400
const HISTORY_MS = 120
/** Spring (damping 1.0 / response ~0.35) used for the post-flick settle. */
const SPRING_STIFFNESS = 170
const SPRING_DAMPING = 26
/** Only PNG/GIF/WebP/APNG are accepted — no SVG/HTML/JS (script injection). */
const IMAGE_EXT = /\.(png|gif|webp|jpe?g)$/i
const MAX_IMAGE_BYTES = 5 << 20

let win: BrowserWindow | null = null
let stats: FloatingStats = { running: 0, pending: 0, unread: 0 }
let activeRows: ReturnType<typeof activeSessions> = []
let colors: ResolvedColors = resolveColors(null)
let profile: PetProfile = defaultProfile(Date.now())
let pageReady = false
let saveTimer: NodeJS.Timeout | null = null
let pollTimer: NodeJS.Timeout | null = null
let socialPollTimer: NodeJS.Timeout | null = null
let activityTimer: NodeJS.Timeout | null = null
let tray: Tray | null = null
let requestSeq = 0
let settleTimer: NodeJS.Timeout | null = null
/** Continuous hover hit-test state (single source of truth for the sheet). */
let hoverTimer: NodeJS.Timeout | null = null
/** Last gaze offset pushed to the document; only flips are sent. */
let lastGaze: { x: number; y: number } | null = null
/** null = not yet established; forces the first tick to publish its reading. */
let lastHoverInside: boolean | null = null
/** True while the user hid the pet from the tray; distinct from the fullscreen auto-hide. */
let manuallyHidden = false
/** Set only when the FULLSCREEN watcher hid it, so only it may restore it. */
let hiddenByFullscreen = false

type DragState = {
  ox: number
  oy: number
  origin: { x: number; y: number }
  cursor: { x: number; y: number }
  stillSince: number
  moved: boolean
  since: number
  history: MotionSample[]
  timer: NodeJS.Timeout
}
let drag: DragState | null = null
/** Mascot centre in screen coordinates, updated on every layout change. */
let petAnchor: { x: number; y: number } | null = null

function petHtmlPath(): string {
  return path.join(process.resourcesPath, 'pet.html')
}
function preloadPath(): string {
  return path.join(__dirname, '../preload/pet.js')
}
function labels() {
  return crabPetLabels(resolveNativeLanguage())
}
function isAlive(): boolean {
  return !!win && !win.isDestroyed()
}
function isVisible(): boolean {
  return isAlive() && win!.isVisible()
}

function getStoreSafe() {
  try {
    const s = getStore()
    return {
      serverUrl: s.get('serverUrl'),
      petEnabled: s.get('petEnabled'),
      petBounds: s.get('petBounds'),
      petAnchor: s.get('petAnchor'),
      petStats: s.get('petStats'),
      petProfile: s.get('petProfile'),
      closeAction: s.get('closeAction'),
    } as const
  } catch {
    return {
      serverUrl: '', petEnabled: false, petBounds: null, petAnchor: null, petStats: null,
      petProfile: null, closeAction: 'ask',
    } as const
  }
}

function isEnabled(): boolean {
  return getStoreSafe().petEnabled === true
}
function closeActionNeedsTray(): boolean {
  return normalizeCloseAction(getStoreSafe().closeAction) === 'tray'
}
function trayWanted(): boolean {
  return isEnabled() || closeActionNeedsTray()
}

// ── geometry ────────────────────────────────────────────────────────────────

function currentBounds(): Rect {
  const size = { width: PET_WIDTH, height: PET_HEIGHT }
  const stored = getStoreSafe()
  // The mascot centre is authoritative: it survives a hover sheet being open at
  // quit. The old rect-width heuristic misread top/bottom layouts (whose
  // expanded window is ALSO wider than 104) and teleported the pet on restart.
  const anchor = validPoint(stored.petAnchor)
    ?? (stored.petBounds ? legacyAnchor(stored.petBounds) : null)
  if (anchor) {
    const rect = { x: Math.round(anchor.x - PET_BOX / 2 - 4), y: Math.round(anchor.y - PET_BOX / 2 - 4), ...size }
    return clampToWorkArea(rect, screen.getDisplayMatching(rect).workArea)
  }
  const area = screen.getPrimaryDisplay().workArea
  return clampToWorkArea(
    { x: area.x + area.width - size.width - 16, y: area.y + 16, ...size },
    area,
  )
}

function validPoint(v: unknown): { x: number; y: number } | null {
  if (!v || typeof v !== 'object') return null
  const p = v as { x?: unknown; y?: unknown }
  return Number.isFinite(p.x) && Number.isFinite(p.y)
    ? { x: p.x as number, y: p.y as number }
    : null
}

/** Pre-anchor builds stored only a window rect; a collapsed one docks the pet bottom-centre. */
function legacyAnchor(rect: Rect): { x: number; y: number } {
  return {
    x: rect.x + rect.width / 2,
    y: rect.height > PET_HEIGHT ? rect.y + 4 + PET_BOX / 2 : rect.y + rect.height - 4 - PET_BOX / 2,
  }
}

function persistBounds(): void {
  if (!isAlive()) return
  try {
    const b = win!.getBounds()
    getStore().set('petBounds', { x: b.x, y: b.y, width: b.width, height: b.height })
    // Persist the mascot centre separately: a hover-expanded window's rect does
    // NOT tell us where the pet is (top/bottom/side layouts dock it differently).
    const anchor = currentPetAnchor(b)
    getStore().set('petAnchor', anchor)
  } catch { /* store unavailable */ }
}
function schedulePersistBounds(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => { saveTimer = null; persistBounds() }, SAVE_DEBOUNCE_MS)
}
export function flushPetBounds(): void {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
  persistBounds()
}

function persistProfile(): void {
  try { getStore().set('petProfile', profile) } catch { /* store unavailable */ }
}

// ── state pushed into the document ──────────────────────────────────────────

function statePayload() {
  const now = Date.now()
  const energy = decayEnergy(profile.energy, profile.lastFeedAt, now)
  const idleFor = now - profile.lastActiveAt
  return {
    stats,
    showBadge: shouldShowBadge(stats),
    mood: moodFromStats(stats, energy, idleFor),
    level: levelFromXp(profile.xp),
    xp: Math.max(0, Math.round(profile.xp)),
    xpProgress: xpProgress(profile.xp),
    energy: Math.round(energy),
    sessions: activeRows,
    imageUrl: imageUrl(),
    colors,
    lang: resolveNativeLanguage(),
  }
}

/** Built-in lobster cutout (file:) or the user's uploaded image (data:). */
function imageUrl(): string {
  if (profile.customImagePath) {
    try {
      const userData = path.dirname(getStore().path)
      const full = path.join(userData, 'pets', path.basename(profile.customImagePath))
      if (fs.existsSync(full)) {
        const ext = path.extname(full).slice(1) || 'png'
        const mime = ext === 'jpg' ? 'jpeg' : ext
        return `data:image/${mime};base64,${fs.readFileSync(full).toString('base64')}`
      }
    } catch { /* fall back to the built-in lobster */ }
  }
  try {
    const p = path.join(process.resourcesPath, 'pet-lobster.png')
    if (fs.existsSync(p)) return pathToFileURL(p).toString()
  } catch { /* ignore */ }
  return ''
}

function pushState(): void {
  if (isAlive() && pageReady) {
    try { win!.webContents.send('pet:state', statePayload()) } catch { /* destroyed */ }
  }
  syncTray()
}

// ── overview poll ───────────────────────────────────────────────────────────

function fetchOverview(url: string, cookie: string | undefined): Promise<unknown | null> {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http
    let settled = false
    const finish = (v: unknown | null): void => { if (!settled) { settled = true; resolve(v) } }
    const req = lib.get(url, { headers: cookie ? { Cookie: cookie } : undefined, rejectUnauthorized: false }, (res) => {
      const status = res.statusCode ?? 0
      if (status < 200 || status >= 400) { res.resume(); record('W', TAG, `overview ${status}`); finish(null); return }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > 2_000_000) { req.destroy(); finish(null); return }
        chunks.push(c)
      })
      res.on('end', () => {
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch (err) { recordError(TAG, err); finish(null) }
      })
      res.on('error', () => finish(null))
    })
    req.setTimeout(REQUEST_TIMEOUT_MS, () => { req.destroy(); finish(null) })
    req.on('error', () => finish(null))
  })
}

export async function refreshPetStats(reason = 'poll'): Promise<void> {
  const url = overviewUrl(getStoreSafe().serverUrl)
  if (!url) return
  const seq = ++requestSeq
  try {
    const cookie = await getCookieHeaderForUrl(url)
    const overview = await fetchOverview(url, cookie)
    if (seq !== requestSeq || overview === null) return
    const next = computeStats(overview)
    const rows = activeSessions(overview)
    const gained = completedRuns(stats, next) * XP_PER_FINISHED_RUN
    const countersMoved = statsChanged(next, stats)
    stats = next
    activeRows = rows
    if (gained > 0) {
      profile.xp += gained
      profile.lastActiveAt = Date.now()
      persistProfile()
    }
    try { getStore().set('petStats', stats) } catch { /* unavailable */ }
    if (countersMoved || gained > 0) {
      record('I', TAG, `${reason}: running=${stats.running} pending=${stats.pending} unread=${stats.unread}`)
      pushState()
    }
  } catch (err) {
    recordError(TAG, err)
  }
}

export function notePetActivity(): void {
  if (!wantsPolling()) return
  if (activityTimer) clearTimeout(activityTimer)
  activityTimer = setTimeout(() => { activityTimer = null; void refreshPetStats('activity') }, ACTIVITY_DEBOUNCE_MS)
}

function wantsPolling(): boolean {
  return isVisible() || !!tray
}
function startPolling(): void {
  if (pollTimer) return
  pollTimer = setInterval(() => void refreshPetStats('poll'), POLL_MS)
  // Register this server as one of our mailbox servers, then poll for messages
  // from whitelisted friends. New ones surface in the pet speech bubble.
  registerOwnServer()
  if (!socialPollTimer) {
    socialPollTimer = setInterval(() => {
      void pollInbox((bubble, from) => sendReaction('pet', `${from}: ${bubble}`)).catch(() => { /* offline */ })
    }, SOCIAL_POLL_MS)
  }
  void pollInbox((bubble, from) => sendReaction('pet', `${from}: ${bubble}`)).catch(() => { /* offline */ })
  void refreshPetStats('open')
}
function stopPollingIfIdle(): void {
  if (wantsPolling()) return
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  if (socialPollTimer) { clearInterval(socialPollTimer); socialPollTimer = null }
  if (activityTimer) { clearTimeout(activityTimer); activityTimer = null }
}

// ── window lifecycle ────────────────────────────────────────────────────────

function createWindow(): BrowserWindow | null {
  if (isAlive()) return win
  petAnchor = null
  const b = currentBounds()
  win = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    useContentSize: true,
    show: false,
    frame: false, transparent: true, resizable: false, movable: true,
    minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true,
    webPreferences: {
      preload: preloadPath(), contextIsolation: true,
      nodeIntegration: false, sandbox: true, partition: 'clawbench-pet',
    },
  })
  win.setMenuBarVisibility(false)
  win.setAlwaysOnTop(true, 'screen-saver', 1)
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false })
  }
  win.on('moved', schedulePersistBounds)
  win.on('resize', schedulePersistBounds)
  const self = win
  win.on('blur', () => clearDrag())
  win.webContents.on('did-finish-load', () => pushState())
  win.webContents.on('destroyed', () => {
    pageReady = false
    if (win === self) win = null
  })
  void win.loadFile(petHtmlPath()).catch((err) => record('E', TAG, `pet load failed: ${String(err)}`))
  return win
}

function showPet(): void {
  // The feature switch is authoritative. The tray still exists when the close
  // action is "tray" but the pet is disabled — a "show pet" click there must not
  // resurrect a companion the settings page still reports as off.
  if (!isEnabled()) return
  if (manuallyHidden) return
  const w = createWindow()
  if (!w || w.isDestroyed()) return
  hiddenByFullscreen = false
  pushState()
  w.showInactive()
  startHoverWatch()
  syncTray()
}

type HideReason = 'user' | 'fullscreen' | 'disable' | 'teardown'

function hidePet(reason: HideReason = 'teardown'): void {
  manuallyHidden = reason === 'user'
  hiddenByFullscreen = reason === 'fullscreen'
  clearDrag()
  stopHoverWatch()
  if (!isAlive()) { stopPollingIfIdle(); return }
  persistBounds()
  pageReady = false
  const w = win
  win = null
  try { w!.destroy() } catch { /* already gone */ }
  stopPollingIfIdle()
  syncTray()
}

function togglePet(): void {
  if (isVisible() || manuallyHidden) hidePet('user')
  else { manuallyHidden = false; showPet() }
}

/**
 * Auto-hide while another app is fullscreen — a permanent topmost companion
 * must not cover a presentation or a movie. It only restores windows IT hid,
 * never one the user hid from the tray.
 */
function wireFullscreen(): void {
  const poll = (): void => {
    if (isAppQuitting()) return
    const othersFullscreen = screen.getAllDisplays().length > 0 &&
      BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w !== win && w.isFullScreen())
    if (othersFullscreen && isVisible()) {
      hidePet('fullscreen')
    } else if (!othersFullscreen && hiddenByFullscreen) {
      hiddenByFullscreen = false
      showPet()
    }
  }
  setInterval(poll, 1_000)
}

// ── tray ────────────────────────────────────────────────────────────────────

function trayImage(): Electron.NativeImage {
  try {
    const img = nativeImage.createFromPath(path.join(process.resourcesPath, 'logo.png'))
    if (!img.isEmpty()) return img.resize({ width: 16, height: 16 })
  } catch { /* missing */ }
  return nativeImage.createEmpty()
}

function trayMenu(): Menu {
  const t = labels()
  const main = getMainWindow()
  const mainOnScreen = !!main && !main.isDestroyed() && main.isVisible()
  const items: Electron.MenuItemConstructorOptions[] = []
  // The tray also serves "minimize to tray" with the pet switched off. In that
  // state pet-only rows must not appear — clicking "show pet" used to resurrect
  // the companion while the settings switch still read off.
  if (isEnabled()) {
    items.push(
      { label: t.feed, click: () => feed() },
      { label: t.petFriends, click: () => openPetSocialWindow() },
      { type: 'separator' },
      { label: t.changeImage, click: () => { void chooseImage() } },
      { type: 'separator' },
    )
  }
  items.push(
    { label: t.openMain, enabled: !mainOnScreen, click: () => openMainWindow() },
    { label: t.hideMain, enabled: mainOnScreen, click: () => { main?.hide() } },
  )
  if (isEnabled()) {
    items.push(
      { type: 'separator' },
      { label: t.resetPosition, click: () => resetPosition() },
      { label: isVisible() || manuallyHidden ? t.hide : t.showPet, click: () => togglePet() },
      { label: t.disable, click: () => applyPetEnabled(false) },
    )
  }
  if (isEmbeddedServerActive()) {
    items.push({ label: t.stopServer, click: () => {
      void stopEmbeddedServer().then(() => { if (tray) tray.setContextMenu(trayMenu()) })
    } })
  }
  items.push({ type: 'separator' }, { label: t.quit, click: () => app.quit() })
  return Menu.buildFromTemplate(items)
}

function ensureTray(): void {
  if (tray) { syncTray(); return }
  try {
    tray = new Tray(trayImage())
    tray.on('click', () => togglePet())
    tray.on('double-click', () => openMainWindow())
    syncTray()
    startPolling()
    record('I', TAG, 'tray created')
  } catch (err) {
    tray = null
    recordError(TAG, err)
  }
}
function destroyTray(): void {
  if (!tray) return
  try { tray.destroy() } catch { /* gone */ }
  tray = null
}
function syncTray(): void {
  if (!tray) return
  try {
    const tip = trayTooltip(stats, labels())
    const name = instanceLabel()
    tray.setToolTip(name ? `${name} · ${tip}` : tip)
    tray.setContextMenu(trayMenu())
  } catch { /* gone */ }
}

/** Kept for closeFlow.ts, unchanged contract. */
export function hasAppTray(): boolean { return !!tray }
export function ensureAppTray(): void { ensureTray() }
export function syncTrayForCloseAction(): void {
  if (trayWanted()) { ensureTray(); return }
  destroyTray(); stopPollingIfIdle()
}
export function notifyCloseActionChanged(action: string): void {
  const w = getMainWindow()
  if (!w || w.isDestroyed()) return
  try { w.webContents.send('clawbench-close-action-changed', action) } catch { /* gone */ }
}

// ── pet actions ─────────────────────────────────────────────────────────────

type PetToastKind = 'pet' | 'feed' | 'level'

function sendReaction(kind: PetToastKind, override?: string, part?: PetPart): void {
  if (!isAlive() || !pageReady) return
  const t = labels()
  const text = override ?? (kind === 'level' ? t.levelUp : kind === 'feed' ? t.feedReaction : t.petReaction)
  try { win!.webContents.send('pet:toast', { kind, text, part }) } catch { /* gone */ }
}

/** Petting and feeding give a tiny XP bonus and restore energy; a feed restores more. */
function reward(kind: 'pet' | 'feed', part: PetPart = 'head'): void {
  const before = levelFromXp(profile.xp)
  if (kind === 'feed') profile.energy = feedEnergy(profile.energy)
  else profile.energy = Math.min(100, profile.energy + 4)
  profile.xp += XP_PER_INTERACTION
  profile.lastFeedAt = kind === 'feed' ? Date.now() : profile.lastFeedAt
  profile.lastActiveAt = Date.now()
  persistProfile()
  pushState()
  if (levelFromXp(profile.xp) > before) sendReaction('level')
  else if (kind === 'feed') sendReaction('feed')
  else {
    const t = labels()
    const line = part === 'claw' ? t.touchClaw : part === 'body' ? t.touchBody : t.touchHead
    sendReaction('pet', line, part)
  }
}

function awardInteraction(part: PetPart = 'head'): void {
  reward('pet', part)
}

function feed(): void {
  reward('feed')
}

async function chooseImage(): Promise<void> {
  const r = await dialog.showOpenDialog({
    title: labels().changeImage,
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'gif', 'webp', 'jpg', 'jpeg'] }],
  })
  if (r.canceled || r.filePaths.length === 0) return
  const src = r.filePaths[0]
  if (!IMAGE_EXT.test(src)) {
    record('W', TAG, 'rejected image with unsupported extension')
    return
  }
  try {
    const buf = fs.readFileSync(src)
    if (buf.length > MAX_IMAGE_BYTES) {
      record('W', TAG, 'rejected oversized pet image')
      return
    }
    const userData = path.dirname(getStore().path)
    const dir = path.join(userData, 'pets')
    fs.mkdirSync(dir, { recursive: true })
    const name = `pet-${Date.now()}${path.extname(src).toLowerCase()}`
    fs.writeFileSync(path.join(dir, name), buf)
    profile.customImagePath = name
    persistProfile()
    pushState()
  } catch (err) {
    recordError(TAG, err)
  }
}

let layoutSeq = 0
/** Screen rects (mascot + optional sheet) for hover hit-test. */
let hoverRects: Array<{ x: number; y: number; w: number; h: number }> = []
function pushLayout(layout: PetLayout, window?: Rect): void {
  if (window) {
    petAnchor = {
      x: window.x + layout.pet.x + PET_BOX / 2,
      y: window.y + layout.pet.y + PET_BOX / 2,
    }
    hoverRects = [{ x: window.x + layout.pet.x, y: window.y + layout.pet.y, w: PET_BOX, h: PET_BOX }]
    const s = layout.sheet
    if (s.width > 0 && s.height > 0) {
      hoverRects.push({ x: window.x + s.left, y: window.y + s.top, w: s.width, h: s.height })
    }
  }
  const seq = ++layoutSeq
  if (!isAlive() || !pageReady) return
  try { win!.webContents.send('pet:layout', { ...layout, seq }) } catch { /* gone */ }
}

function currentPetAnchor(bounds: Rect): { x: number; y: number } {
  return petAnchor ?? {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height - 4 - PET_BOX / 2,
  }
}

/** Shrink the window around the mascot's real screen anchor, keeping it put. */
function collapsedRectFor(anchor: { x: number; y: number }, bounds: Rect): Rect {
  return clampToWorkArea({
    x: Math.round(anchor.x - PET_BOX / 2 - 4),
    y: Math.round(anchor.y - PET_BOX / 2 - 4),
    width: PET_WIDTH, height: PET_HEIGHT,
  }, screen.getDisplayMatching(bounds).workArea)
}

// ── click vs drag (main process, with velocity handoff) ──────────────────────

function startDrag(offsetX: number, offsetY: number): void {
  if (!isAlive()) return
  clearDrag()
  // A hover sheet may be open when the grab starts. Collapse to the fixed pet
  // size first, keeping the mascot's screen anchor, so every position/edge
  // calculation below uses ONE stable size instead of a size that flips
  // between 104 and 322 as hover fires mid-drag (the source of the flicker).
  const bounds = win!.getBounds()
  if (bounds.height !== PET_HEIGHT || bounds.width !== PET_WIDTH) {
    // Collapse around the REAL mascot anchor, not the window bottom-centre:
    // in a side-open layout the mascot is docked top/left/right, so
    // resizeAroundPet would teleport it to the old bottom-centre first.
    const anchor = currentPetAnchor(bounds)
    const rect = collapsedRectFor(anchor, bounds)
    // Tell the document to dock the pet back at (4,4) FIRST. If we shrink the
    // window with setBounds before the DOM applies the collapsed layout, the
    // pet is drawn at its old expanded offset inside the now-tiny window for a
    // frame — that was the "second pet flashing on the left" on release.
    // Switch the CSS corner synchronously BEFORE shrinking (ordered IPC), so
    // the sprite docks at (4,4) on setBounds' own frame even mid-drag.
    try { win!.webContents.send('pet:prepare', 'lb') } catch { /* gone */ }
    pushLayout(collapsedLayout(), rect)
    win!.setBounds(rect)
    win!.webContents.invalidate()
    // Re-send after the resize so the document's box matches the final rect.
    setImmediate(() => { if (isAlive()) pushLayout(collapsedLayout(), win!.getBounds()) })
  } else {
    try { win!.webContents.send('pet:prepare', 'lb') } catch { /* gone */ }
    pushLayout(collapsedLayout(), bounds)
  }
  // Grabbing resets the watcher baseline so the first tick after settle
  // publishes a fresh reading instead of reusing the pre-drag state.
  lastHoverInside = null
  // The renderer sends its viewport coords, which point at a different spot in
  // from the REAL mascot anchor so the pet stays under the cursor after the
  // window shrinks — otherwise it drifts by the layout delta on first move.
  const cursor = screen.getCursorScreenPoint()
  const ox = Number.isFinite(offsetX) ? cursor.x - petAnchor!.x + PET_BOX / 2 : 0
  const oy = Number.isFinite(offsetY) ? cursor.y - petAnchor!.y + PET_BOX / 2 : 0
  drag = {
    ox, oy,
    origin: { x: cursor.x, y: cursor.y },
    cursor: { x: cursor.x, y: cursor.y },
    stillSince: Date.now(), moved: false, since: Date.now(),
    history: [{ x: cursor.x, y: cursor.y, t: Date.now() }],
    timer: setInterval(dragTick, DRAG_TICK_MS),
  }
  dragTick()
}

function dragTick(): void {
  if (!drag || !isAlive()) { clearDrag(); return }
  const now = Date.now()
  if (now - drag.since > DRAG_MAX_MS) { record('W', TAG, 'drag timed out'); clearDrag(); return }
  const p = screen.getCursorScreenPoint()
  if (p.x !== drag.cursor.x || p.y !== drag.cursor.y) {
    drag.cursor = { x: p.x, y: p.y }
    drag.stillSince = now
    drag.history.push({ x: p.x, y: p.y, t: now })
    const cutoff = now - HISTORY_MS
    while (drag.history.length > 2 && drag.history[0].t < cutoff) drag.history.shift()
  } else if (releaseLooksLost(now, drag.stillSince, DRAG_STILL_MS)) {
    record('W', TAG, 'drag release lost'); endDrag(); return
  }
  if (!drag.moved && !isClickGesture(drag.origin, p)) drag.moved = true
  if (!drag.moved) return
  const bounds = win!.getBounds()
  // 1:1 follow during the gesture — no spring, the pet stays glued to the cursor.
  // Rubber-band at the display boundary so it can never be dragged out of reach.
  const area = screen.getDisplayMatching({ ...bounds, x: p.x, y: p.y }).workArea
  const t = rubberbandPosition({ x: p.x - drag.ox, y: p.y - drag.oy }, bounds, area)
  win!.setPosition(t.x, t.y, false)
  // The window is collapsed during the drag, so the mascot is docked at (4,4)
  // inside it — its centre is t + 4 + PET_BOX/2, NOT the window bottom-centre.
  petAnchor = { x: t.x + 4 + PET_BOX / 2, y: t.y + 4 + PET_BOX / 2 }
}

function clearDrag(): void {
  if (drag?.timer) clearInterval(drag.timer)
  drag = null
  if (settleTimer) { clearInterval(settleTimer); settleTimer = null }
}

/**
 * Settle from the REAL release position to the nearest edge of the projected
 * resting point. Both axes are independent springs; velocity carries through
 * the handoff so there is no seam between the drag and the animation.
 */
function settle(from: { x: number; y: number }, velocity: { x: number; y: number }): void {
  if (settleTimer) clearInterval(settleTimer)
  const area = screen.getDisplayMatching({ ...win!.getBounds(), ...from }).workArea
  const target = settleTarget(from, velocity, win!.getBounds(), area)
  let x = from.x, y = from.y
  let vx = velocity.x, vy = velocity.y
  settleTimer = setInterval(() => {
    if (!isAlive()) { clearInterval(settleTimer!); settleTimer = null; return }
    const dt = 1 / 60
    vx += (SPRING_STIFFNESS * (target.x - x) - SPRING_DAMPING * vx) * dt
    vy += (SPRING_STIFFNESS * (target.y - y) - SPRING_DAMPING * vy) * dt
    x += vx * dt
    y += vy * dt
    win!.setPosition(Math.round(x), Math.round(y), false)
    if (Math.abs(target.x - x) < 0.5 && Math.abs(target.y - y) < 0.5 && Math.abs(vx) < 1 && Math.abs(vy) < 1) {
      clearInterval(settleTimer!); settleTimer = null
      win!.setPosition(target.x, target.y, false)
      const rect = win!.getBounds()
      petAnchor = { x: rect.x + 4 + PET_BOX / 2, y: rect.y + 4 + PET_BOX / 2 }
      persistBounds()
      // hoverRects' mascot box is derived live from petAnchor in the watcher,
      // so the next tick sees the settled position — no wiggle needed.
    }
  }, DRAG_TICK_MS)
}

/**
 * After a programmatic move (drag/settle), Chromium does not fire mouseenter
 * for a pointer that the window slid under. Report ONCE, after the window has
 * settled, whether the cursor is over the mascot's 96px box (not the whole
 * window — the window grows for the sheet and would oscillate hover on/off).
 * A one-shot report lets the DOM's own mouseenter/mouseleave take over; a
 * repeating watcher caused a collapse/expand feedback loop.
 */
const HOVER_TICK_MS = 60

/**
 * Single source of truth for the hover sheet. Poll the OS cursor against the
 * mascot's real screen anchor and push ONLY actual state flips to the document.
 * DOM mouseenter/mouseleave are unreliable here: the pet re-docks inside a
 * resizing window, firing false leaves, and Chromium won't fire enter when the
 * window slides under a stationary pointer. A stable screen-space hit-test has
 * none of those problems.
 */
function startHoverWatch(): void {
  if (hoverTimer) return
  let tickCount = 0
  hoverTimer = setInterval(() => {
    if (!isAlive() || !pageReady) return
    // While dragging/settling the mouse owns the window; don't fight it.
    if (drag || settleTimer) return
    const p = screen.getCursorScreenPoint()
    // Eyes follow the cursor only while the sheet is open — a permanently
    // tracking mascot burns IPC on every desktop mouse move for no reward.
    if (lastHoverInside === true && petAnchor && ++tickCount % 3 === 0) {
      const gx = Math.max(-1, Math.min(1, (p.x - petAnchor.x) / 160))
      const gy = Math.max(-1, Math.min(1, (p.y - petAnchor.y) / 160))
      if (!lastGaze || Math.abs(gx - lastGaze.x) > 0.08 || Math.abs(gy - lastGaze.y) > 0.08) {
        lastGaze = { x: gx, y: gy }
        try { win!.webContents.send('pet:gaze', lastGaze) } catch { /* gone */ }
      }
    }
    // Derive the mascot hit-box from the LIVE anchor, not the cached rect.
    // dragTick/settle move the window every frame and update petAnchor, but do
    // not push a layout — caching the box left hover testing the OLD position
    // after a drag, so the first hover could not open the sheet. The sheet box
    // (only present while expanded, when the window is not moving) stays cached.
    const petBox = petAnchor
      ? { x: Math.round(petAnchor.x - PET_BOX / 2), y: Math.round(petAnchor.y - PET_BOX / 2), w: PET_BOX, h: PET_BOX }
      : (() => { const b = win!.getBounds(); return { x: b.x + 4, y: b.y + 4, w: PET_BOX, h: PET_BOX } })()
    const sheetBox = hoverRects.slice(1)
    const rects = [petBox, ...sheetBox]
    // Spatial hysteresis: once open, keep a small margin so a pointer skimming
    // the mascot's edge during a fast move does not flip hover on/off every
    // tick (which read as a "trembling pet"). Entering still needs a real hit.
    const margin = lastHoverInside === true ? 8 : 0
    const inside = rects.some(r => p.x >= r.x - margin && p.x <= r.x + r.w + margin
      && p.y >= r.y - margin && p.y <= r.y + r.h + margin)
    if (inside === lastHoverInside) return
    lastHoverInside = inside
    if (!inside && lastGaze) {
      lastGaze = null
      try { win!.webContents.send('pet:gaze', { x: 0, y: 0 }) } catch { /* gone */ }
    }
    try { win!.webContents.send('pet:hover', inside) } catch { /* gone */ }
  }, HOVER_TICK_MS)
}

function stopHoverWatch(): void {
  if (hoverTimer) { clearInterval(hoverTimer); hoverTimer = null }
  lastHoverInside = false
}

type PetPart = 'head' | 'claw' | 'body'

/** Classify a tap on the 96px mascot box into a reaction zone. */
function touchPart(at: { x: number; y: number }): PetPart {
  if (!petAnchor) return 'head'
  const dx = (at.x - petAnchor.x) / (PET_BOX / 2)
  const dy = (at.y - petAnchor.y) / (PET_BOX / 2)
  if (dy < -0.2 && Math.abs(dx) < 0.62) return 'head'
  if (Math.abs(dx) > 0.45) return 'claw'
  return 'body'
}

function endDrag(): void {
  if (!drag) return
  const d = drag
  drag = null
  if (d.timer) clearInterval(d.timer)
  if (isClickGesture(d.origin, d.cursor)) {
    awardInteraction(touchPart(d.origin))
    return
  }
  const b = win!.getBounds()
  const current = { x: b.x, y: b.y }
  const v = velocityOf(d.history)
  // Start the spring where the window ACTUALLY is at release. The velocity
  // projection only selects the target edge — using it as the start position
  // teleports the pet by the projected distance the instant the mouse is freed.
  settle(current, v)
}

function resetPosition(): void {
  if (!isAlive()) return
  const area = screen.getPrimaryDisplay().workArea
  const size = { width: PET_WIDTH, height: PET_HEIGHT }
  const rect = clampSnap(clampToWorkArea(
    { x: area.x + area.width - size.width - 16, y: area.y + 16, ...size }, area,
  ), area)
  win!.setBounds(rect)
  petAnchor = { x: rect.x + 4 + PET_BOX / 2, y: rect.y + 4 + PET_BOX / 2 }
  try { getStore().set('petBounds', rect) } catch { /* ignore */ }
}

export function openMainWindow(): void {
  const w = getMainWindow()
  if (!w || w.isDestroyed()) { createMainWindow(); return }
  if (w.isMinimized()) w.restore()
  if (!w.isVisible()) w.show()
  w.focus()
  startPolling()
}

export function applyPetEnabled(enabled: boolean): void {
  const on = !!enabled
  try { getStore().set('petEnabled', on) } catch { /* ignore */ }
  if (on) {
    manuallyHidden = false
    ensureTray()
    showPet()
    startPolling()
  } else {
    manuallyHidden = false
    hidePet('disable')
    if (!trayWanted()) destroyTray()
    const w = getMainWindow()
    if (!w || w.isDestroyed()) createMainWindow()
    else if (!w.isVisible()) { if (w.isMinimized()) w.restore(); w.show() }
  }
  record('I', TAG, `pet feature ${on ? 'on' : 'off'}`)
  notifyEnabledChanged(on)
}

function notifyEnabledChanged(enabled: boolean): void {
  const w = getMainWindow()
  if (!w || w.isDestroyed()) return
  try { w.webContents.send('clawbench-crabpet-enabled-changed', enabled) } catch { /* gone */ }
}

export function updatePetColors(raw: unknown): void {
  const next = sanitizeColors(raw)
  if (!next) return
  const merged = resolveColors({ ...colors, ...next })
  if (!colorsChanged(merged, colors)) return
  colors = merged
  pushState()
}

export function initPet(): void {
  const now = Date.now()
  profile = sanitizeProfile(getStoreSafe().petProfile, now)
  const last = getStoreSafe().petStats
  if (last) stats = { ...stats, ...last }
  colors = resolveColors(null)
  if (isEnabled()) {
    ensureTray()
    showPet()
    startPolling()
  } else if (closeActionNeedsTray()) {
    ensureTray()
  }
  wireFullscreen()
  screen.on('display-metrics-changed', () => {
    if (!isAlive()) return
    const b = win!.getBounds()
    win!.setBounds(clampToWorkArea(b, screen.getDisplayMatching(b).workArea))
  })
}

// ── IPC ─────────────────────────────────────────────────────────────────────

export function registerPetIpc(): void {
  // From the web app (main window renderer).
  ipcMain.on('native:pet-enabled', (_e, enabled) => applyPetEnabled(enabled === true))
  ipcMain.on('native:pet-activity', () => notePetActivity())
  ipcMain.on('native:pet-is-enabled', (e) => { e.returnValue = isEnabled() })

  // From the pet window itself — every channel is sender-checked.
  const fromPet = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
    isAlive() && e.sender === win!.webContents

  ipcMain.on('pet:ready', (e) => {
    if (!fromPet(e)) return
    pageReady = true
    pushState()
    if (isAlive() && pageReady) {
      try { win!.webContents.send('pet:labels', labels()) } catch { /* gone */ }
      const b = win!.getBounds()
      // Windows are always rebuilt collapsed, so there is no expanded layout
      // to recover here — just dock the mascot at the fixed bottom-centre.
      pushLayout(collapsedLayout(), b)
    }
  })
  ipcMain.on('pet:context', (e) => { if (fromPet(e)) popupMenu() })
  ipcMain.on('pet:activate', (e) => { if (fromPet(e)) openMainWindow() })
  ipcMain.on('pet:drag-start', (e, x, y) => { if (fromPet(e)) startDrag(Number(x), Number(y)) })
  ipcMain.on('pet:drag-end', (e) => { if (fromPet(e)) endDrag() })
  ipcMain.handle('pet:resize', (e, width, height) => {
    if (!fromPet(e)) return false
    // While a drag or its settle spring owns the window position, the hover
    // sheet's grow/shrink must not also move it. Two writers with different
    // anchor assumptions produce a visible "bottom → release point → bottom"
    // flicker loop when the mouse leaves the mascot mid-drag.
    if (drag || settleTimer) return false
    if (!isAlive()) return false
    const b = win!.getBounds()
    const collapsed = Math.round(Number(width) || PET_WIDTH) <= PET_WIDTH
      && Math.round(Number(height) || PET_HEIGHT) <= PET_HEIGHT
    if (collapsed) {
      // Collapse around the mascot's real anchor, not the window bottom-centre.
      const anchor = currentPetAnchor(b)
      const rect = collapsedRectFor(anchor, b)
      // Dock the pet back at (4,4) in the document BEFORE shrinking the window.
      // In an expanded side layout the mascot sits at an offset (e.g. y=160); if
      // setBounds lands first, that frame paints the sprite outside the tiny
      // window and it blinks out until the collapsed layout arrives — the same
      // flash startDrag already avoids. Re-send once the window settled.
      // The collapsed window is rebuilt at the real anchor; switch the CSS
      // corner to 'lb' before shrinking so the sprite is at (4,4) on that same
      // frame (all corners are equivalent at 104px, so the switch is invisible).
      try { win!.webContents.send('pet:prepare', 'lb') } catch { /* gone */ }
      pushLayout(collapsedLayout(), rect)
      win!.setBounds(rect)
      win!.webContents.invalidate() // clear stale compositing pixels after resize
      setImmediate(() => { if (isAlive()) pushLayout(collapsedLayout(), win!.getBounds()) })
    } else {
      const area = screen.getDisplayMatching(b).workArea
      const placement = sheetPlacement(currentPetAnchor(b), { width: PET_BOX, height: PET_BOX }, {
        width: Math.max(96, Math.min(SHEET_WIDTH, Math.round(Number(width) || SHEET_WIDTH))),
        height: Math.max(96, Math.min(SHEET_HEIGHT, Math.round(Number(height) || SHEET_HEIGHT))),
      }, area)
      // Switch the CSS corner BEFORE the window grows. While still 104px, all
      // corners dock the sprite at (4,4), so this is invisible; but it makes the
      // sprite re-dock on setBounds' own frame. IPC sends are ordered, so this
      // lands before the resize event.
      try { win!.webContents.send('pet:prepare', placement.anchor) } catch { /* gone */ }
      win!.setBounds(placement.window)
      win!.webContents.invalidate() // clear the old dock position's ghost pixel
      pushLayout({ side: placement.side, anchor: placement.anchor, pet: placement.pet, sheet: placement.sheet }, placement.window)
    }
    schedulePersistBounds()
    return true
  })
  ipcMain.on('pet:open-session', (e, id) => {
    if (!fromPet(e)) return
    dispatchOpenSession(typeof id === 'string' ? id : null)
  })
}

function popupMenu(): void {
  if (!isAlive()) return
  trayMenu().popup({ window: win! })
}
