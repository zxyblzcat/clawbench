import { isIdle, sessionsOf } from './floatingPolicy'
import type { FloatingStats, Rect } from './floatingPolicy'
import type { Point, Size, WorkArea } from './geometry'

export type SheetSide = 'top' | 'bottom' | 'left' | 'right'
/** Window corner the mascot is CSS-anchored to: horizontal + vertical (e.g. 'lb').
 * In the 104px collapsed window all four corners dock the 96px sprite at (4,4),
 * so switching corners is invisible while collapsed. */
export type PetAnchor = 'lt' | 'lb' | 'rt' | 'rb'

/** The corner whose screen position stays fixed while the window grows. For a
 * sheet opening UP the mascot anchors to the window's bottom ('lb'/'rb'); the
 * horizontal side is chosen so the window grows toward the roomier edge. */
export function anchorForSide(side: SheetSide, anchor: Point, petSize: Size, area: WorkArea): PetAnchor {
  const room = {
    top: anchor.y - petSize.height / 2 - area.y,
    bottom: area.y + area.height - (anchor.y + petSize.height / 2),
    left: anchor.x - petSize.width / 2 - area.x,
    right: area.x + area.width - (anchor.x + petSize.width / 2),
  }
  if (side === 'top' || side === 'bottom') {
    const h = room.right >= room.left ? 'l' : 'r'
    return side === 'top' ? (`${h}b` as PetAnchor) : (`${h}t` as PetAnchor)
  }
  const v = room.bottom >= room.top ? 't' : 'b'
  return side === 'left' ? (`r${v}` as PetAnchor) : (`l${v}` as PetAnchor)
}

/** Where the sheet and mascot sit inside the expanded window, plus the window rect. */
export interface SheetPlacement {
  side: SheetSide
  anchor: PetAnchor
  window: Rect
  /** Pet position inside the expanded window, in CSS pixels. */
  pet: Point
  /** Sheet position/size inside the expanded window, in CSS pixels. */
  sheet: { left: number; top: number; width: number; height: number }
}

/** What the document needs to dock the mascot and sheet inside the window. */
export interface PetLayout {
  side: SheetSide | 'collapsed'
  anchor: PetAnchor
  /** Top-left of the mascot box inside the window. */
  pet: Point
  sheet: SheetPlacement['sheet']
}

/**
 * Place the hover sheet on whichever side of the mascot has the most room.
 *
 * The mascot's screen position NEVER changes: the window grows around a fixed
 * anchor (the pet center). At the top edge the sheet opens downward, at the
 * left edge it opens rightward, etc. Corners naturally pick the roomier axis.
 * Coordinates returned are window-relative so pet.html can dock both elements.
 */
export function sheetPlacement(
  anchor: Point,
  petSize: Size,
  sheetSize: Size,
  area: WorkArea,
  gap = 4,
): SheetPlacement {
  const room = {
    top: anchor.y - petSize.height / 2 - area.y,
    bottom: area.y + area.height - (anchor.y + petSize.height / 2),
    left: anchor.x - petSize.width / 2 - area.x,
    right: area.x + area.width - (anchor.x + petSize.width / 2),
  }
  // Decide by which edge the pet is closest to. In the open middle (the sheet
  // fits on every side) keep the default: open upward, as before. Near an edge
  // the panel opens toward the screen interior — top edge → downward, left
  // edge → rightward, and so on. A corner picks the axis whose opposite side
  // has more room for the panel.
  const needV = sheetSize.height + gap
  const needH = sheetSize.width + gap
  const OPPOSITE: Record<SheetSide, SheetSide> = {
    top: 'bottom', bottom: 'top', left: 'right', right: 'left',
  }
  const oppositeRoom: Record<SheetSide, number> = {
    top: room.bottom, bottom: room.top, left: room.right, right: room.left,
  }
  const nearest = (Object.keys(room) as SheetSide[]).reduce((a, b) => room[a] <= room[b] ? a : b)
  let side: SheetSide
  if (room[nearest] >= (nearest === 'top' || nearest === 'bottom' ? needV : needH)) {
    side = 'top' // comfortably inside the work area — default upward
  } else {
    side = OPPOSITE[nearest]
    // Corner case ONLY: when two adjacent edges are both too tight, prefer the
    // axis whose opposite side can actually fit the panel.
    const tight = (axis: 'vertical' | 'horizontal'): boolean => axis === 'vertical'
      ? Math.min(room.top, room.bottom) < needV
      : Math.min(room.left, room.right) < needH
    if (tight('vertical') && tight('horizontal')) {
      const vRoom = oppositeRoom[side] >= (side === 'top' || side === 'bottom' ? needV : needH)
      const hRoom = oppositeRoom[room.left >= room.right ? 'left' : 'right'] >= needH
      if (!vRoom && hRoom) side = room.left >= room.right ? 'left' : 'right'
    }
  }

  const pad = 4
  const petW = petSize.width
  const petH = petSize.height
  const vertical = side === 'top' || side === 'bottom'
  const roomForSide = vertical
    ? (side === 'top' ? room.top : room.bottom)
    : (side === 'left' ? room.left : room.right)
  const openingAxis = vertical ? sheetSize.height : sheetSize.width
  const crossAxis = vertical ? sheetSize.width : sheetSize.height
  const available = Math.max(0, Math.floor(roomForSide - gap - pad))
  const opening = Math.max(vertical ? 96 : 120, Math.min(Math.round(openingAxis), available))

  // The mascot is CSS-anchored to a window CORNER. The window grows only AWAY
  // from that corner, so the corner's screen position is invariant: Chromium
  // re-docks the sprite in the SAME frame as setBounds. The lagging pet:layout
  // IPC no longer has to move the sprite — that lag was the blink.
  const corner = anchorForSide(side, anchor, petSize, area)
  const hAnchor = corner[0] // 'l' or 'r'
  const vAnchor = corner[1] // 't' or 'b'

  // Cross axis: crop only when the growth direction lacks room, never shift the
  // window (that would drag the mascot off its screen anchor).
  const crossRoom = vertical
    ? (hAnchor === 'l' ? area.x + area.width - (anchor.x - petW / 2 - pad) : (anchor.x + petW / 2 + pad) - area.x)
    : (vAnchor === 't' ? area.y + area.height - (anchor.y - petH / 2 - pad) : (anchor.y + petH / 2 + pad) - area.y)
  const cross = Math.max(vertical ? 120 : 96, Math.min(Math.round(crossAxis), Math.floor(crossRoom - 2 * pad)))

  const winW = vertical ? cross + 2 * pad : petW + gap + opening + 2 * pad
  const winH = vertical ? petH + gap + opening + 2 * pad : cross + 2 * pad
  const winX = hAnchor === 'l' ? Math.round(anchor.x - petW / 2 - pad) : Math.round(anchor.x + petW / 2 + pad - winW)
  const winY = vAnchor === 't' ? Math.round(anchor.y - petH / 2 - pad) : Math.round(anchor.y + petH / 2 + pad - winH)
  const win: Rect = { x: winX, y: winY, width: winW, height: winH }

  // These match pet.html's CSS corner anchors exactly.
  const petX = hAnchor === 'l' ? pad : winW - pad - petW
  const petY = vAnchor === 't' ? pad : winH - pad - petH
  // The sheet sits on the side OPPOSITE the mascot's anchored edge. For a
  // horizontal sheet: side=left opens left (pet anchored right) → sheet at left;
  // side=right opens right (pet anchored left) → sheet at right.
  const sheetX = vertical
    ? (hAnchor === 'l' ? pad : winW - pad - cross)
    : (side === 'left' ? pad : winW - pad - opening)
  // Vertical sheet: side=top opens upward (pet anchored bottom) → sheet at top;
  // side=bottom opens downward (pet anchored top) → sheet at bottom.
  // side=top opens upward (pet anchored bottom) → sheet at window top;
  // side=bottom opens downward (pet anchored top) → sheet at window bottom.
  const sheetY = vertical
    ? (side === 'top' ? pad : winH - pad - opening)
    : (vAnchor === 't' ? pad : winH - pad - cross)
  return {
    side,
    anchor: corner,
    window: win,
    pet: { x: petX, y: petY },
    sheet: { left: sheetX, top: sheetY, width: vertical ? cross : opening, height: vertical ? opening : cross },
  }
}

/** Collapsed state: just the mascot, docked bottom-center in a 104×104 window. */
export function collapsedLayout(): PetLayout {
  return {
    side: 'collapsed',
    anchor: 'lb',
    pet: { x: 4, y: 4 },
    sheet: { left: 4, top: 4, width: 0, height: 0 },
  }
}


/** The shell's own copy of a session, enough to render a hover row and navigate. */
export interface PetSession {
  id: string
  title: string
  backend: string
  preview: string
  running: boolean
  pending: boolean
}

export type PetMood = 'happy' | 'focused' | 'sleepy' | 'sad'

export interface PetProfile {
  customImagePath: string | null
  xp: number
  energy: number
  lastFeedAt: number
  lastActiveAt: number
  createdAt: number
}

export const XP_PER_LEVEL = 100
export const ENERGY_DECAY_PER_HOUR = 12
export const FEED_ENERGY = 25
export const DEFAULT_DECELERATION = 0.998
export const RUBBERBAND_CONSTANT = 0.55
export const SNAP_MARGIN = 16
/** Idle this long and the crab dozes off. */
export const SLEEPY_AFTER_MS = 30 * 60 * 1000
/** XP awarded per session that finished between two polls. */
export const XP_PER_FINISHED_RUN = 10
/** XP awarded for a scratch or a feed. */
export const XP_PER_INTERACTION = 2

export function defaultProfile(now: number): PetProfile {
  return {
    customImagePath: null,
    xp: 0,
    energy: 80,
    lastFeedAt: now,
    lastActiveAt: now,
    createdAt: now,
  }
}

function objectOf(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? v as Record<string, unknown> : {}
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function sanitizeProfile(raw: unknown, now: number): PetProfile {
  const src = objectOf(raw)
  const path = typeof src.customImagePath === 'string' && src.customImagePath
    ? src.customImagePath
    : null
  return {
    customImagePath: path,
    xp: Math.floor(num(src.xp, 0)),
    energy: Math.min(100, num(src.energy, 80)),
    lastFeedAt: num(src.lastFeedAt, now),
    lastActiveAt: num(src.lastActiveAt, now),
    createdAt: num(src.createdAt, now),
  }
}

export function levelFromXp(xp: number): number {
  return 1 + Math.floor(Math.max(0, xp) / XP_PER_LEVEL)
}

export function xpForLevel(level: number): number {
  return (Math.max(1, level) - 1) * XP_PER_LEVEL
}

/** 0..1 through the current level, for the progress bar. */
export function xpProgress(xp: number): number {
  return (Math.max(0, xp) % XP_PER_LEVEL) / XP_PER_LEVEL
}

export function decayEnergy(energy: number, lastFeedAt: number, now: number): number {
  const hours = Math.max(0, now - lastFeedAt) / 3_600_000
  return Math.max(0, Math.min(100, energy - hours * ENERGY_DECAY_PER_HOUR))
}

export function feedEnergy(energy: number): number {
  return Math.min(100, energy + FEED_ENERGY)
}

export function completedRuns(prev: FloatingStats, next: FloatingStats): number {
  return Math.max(0, prev.running - next.running)
}

/** Idle means a clean crab: no badge until there is something to look at. */
export function shouldShowBadge(stats: FloatingStats): boolean {
  return !isIdle(stats)
}

export function moodFromStats(stats: FloatingStats, energy: number, idleForMs: number): PetMood {
  if (stats.pending > 0) return 'focused'
  if (stats.running > 0) return 'focused'
  if (stats.unread > 0) return 'happy'
  if (energy <= 15) return 'sad'
  if (idleForMs >= SLEEPY_AFTER_MS) return 'sleepy'
  return 'happy'
}

function text(session: Record<string, unknown>, key: string): string {
  const v = session[key]
  return typeof v === 'string' ? v : ''
}

/** Running or pending sessions from the overview, newest first, bounded for the panel. */
export function activeSessions(overview: unknown, limit = 6): PetSession[] {
  const out: PetSession[] = []
  for (const s of sessionsOf(overview)) {
    const running = s.running === true
    const pending = s.pendingApproval === true
    if (!running && !pending) continue
    out.push({
      id: text(s, 'id'),
      title: text(s, 'title'),
      backend: text(s, 'backend'),
      preview: text(s, 'preview'),
      running: running && !pending,
      pending,
    })
  }
  return out.slice(0, Math.max(0, limit))
}

export interface MotionSample {
  x: number
  y: number
  t: number
}

/** Cursor velocity in px/s from the recent drag history. */
export function velocityOf(history: MotionSample[]): Point {
  if (history.length < 2) return { x: 0, y: 0 }
  const first = history[0]
  const last = history[history.length - 1]
  const dt = last.t - first.t
  if (dt <= 0) return { x: 0, y: 0 }
  return { x: ((last.x - first.x) / dt) * 1000, y: ((last.y - first.y) / dt) * 1000 }
}

/**
 * Apple's exponential-decay projection: where a flick would come to rest.
 * The physics-textbook v²/(2a) is not what iOS ships; this is the scroll-decel form.
 */
export function projectVelocity(velocityPerSec: number, decelerationRate = DEFAULT_DECELERATION): number {
  return (velocityPerSec / 1000) * (decelerationRate / (1 - decelerationRate))
}

/** Progressive resistance past an edge instead of a hard clamp. */
export function rubberband(overshoot: number, dimension: number, constant = RUBBERBAND_CONSTANT): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot))
}

/**
 * Keep a dragged point inside the display union with rubber-band resistance:
 * 1:1 while inside, progressively harder past an edge, never lost off-screen.
 */
export function rubberbandPosition(pos: Point, size: Size, area: WorkArea, constant = RUBBERBAND_CONSTANT): Point {
  const loX = area.x
  const hiX = area.x + area.width - size.width
  const loY = area.y
  const hiY = area.y + area.height - size.height
  const axis = (v: number, lo: number, hi: number): number => {
    // Cap the overshoot to half the pet: it resists at the edge but always keeps
    // more than half of itself on screen, where it can be grabbed again.
    const cap = Math.max(1, size.width * 0.5)
    if (v < lo) return Math.round(lo - Math.min(cap, rubberband(lo - v, area.width, constant)))
    if (v > hi) return Math.round(hi + Math.min(cap, rubberband(v - hi, area.width, constant)))
    return Math.round(v)
  }
  return { x: axis(pos.x, loX, hiX), y: axis(pos.y, loY, hiY) }
}

/**
 * Snap to the nearest SINGLE edge (iOS Picture-in-Picture behaviour): the closer
 * axis lands on its edge and the other axis is only clamped into reach. Snapping
 * both axes drags the pet away from where the user left it along the axis they
 * never flicked.
 */
export function snapToNearestEdge(pos: Point, size: Size, area: WorkArea, margin = SNAP_MARGIN): Point {
  const left = area.x + margin
  const right = area.x + area.width - size.width - margin
  const top = area.y + margin
  const bottom = area.y + area.height - size.height - margin
  const clampAxis = (v: number, lo: number, hi: number): number =>
    Math.round(Math.min(Math.max(v, lo), Math.max(lo, hi)))
  const dH = Math.min(Math.abs(pos.x - left), Math.abs(pos.x - right))
  const dV = Math.min(Math.abs(pos.y - top), Math.abs(pos.y - bottom))
  if (dH <= dV) {
    return {
      x: Math.round(Math.abs(pos.x - left) <= Math.abs(pos.x - right) ? left : right),
      y: clampAxis(pos.y, top, bottom),
    }
  }
  return {
    x: clampAxis(pos.x, left, right),
    y: Math.round(Math.abs(pos.y - top) <= Math.abs(pos.y - bottom) ? top : bottom),
  }
}

/**
 * Where a flick should settle. The target uses the momentum projection, but
 * the spring must START at `from` (the real position at release) — starting at
 * the projected point teleports the window by up to half the release velocity.
 */
export function settleTarget(from: Point, velocity: Point, size: Size, area: WorkArea): Point {
  return snapToNearestEdge(
    { x: from.x + projectVelocity(velocity.x), y: from.y + projectVelocity(velocity.y) },
    size,
    area,
  )
}

/**
 * Grow/shrink the pet window while keeping the MASCOT fixed on screen.
 *
 * The document docks the mascot at the bottom-center of the window. Growing the
 * window for the hover sheet therefore has to compensate BOTH axes: the window
 * top moves up by the height delta and its left edge moves left by half the
 * width delta. Without the x compensation the mascot jumps sideways ~100px and
 * looks like it re-centers itself, which is exactly what must not happen.
 */
export function resizeAroundPet(current: Rect, width: number, height: number, area: WorkArea): Rect {
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  // Mascot anchor = bottom-center of the window, in screen coordinates.
  const anchorX = current.x + current.width / 2
  const anchorY = current.y + current.height
  const raw = { x: anchorX - w / 2, y: anchorY - h, width: w, height: h }
  // Keep the whole window reachable; when clamped the anchor may shift slightly
  // near a display edge, which is preferable to an off-screen panel.
  const clamped = clampSnap(raw, area)
  return {
    x: Math.round(clamped.x),
    y: Math.round(clamped.y),
    width: Math.round(clamped.width),
    height: Math.round(clamped.height),
  }
}

/** Keep a snapped rect reachable even on a tiny work area. */
export function clampSnap(rect: Rect, area: WorkArea): Rect {
  const width = Math.min(rect.width, area.width)
  const height = Math.min(rect.height, area.height)
  return {
    width: Math.round(width),
    height: Math.round(height),
    x: Math.round(Math.min(Math.max(rect.x, area.x), area.x + area.width - width)),
    y: Math.round(Math.min(Math.max(rect.y, area.y), area.y + area.height - height)),
  }
}
