import { describe, it, expect } from 'vitest'
import {
  DEFAULT_DECELERATION,
  ENERGY_DECAY_PER_HOUR,
  FEED_ENERGY,
  RUBBERBAND_CONSTANT,
  SNAP_MARGIN,
  SLEEPY_AFTER_MS,
  XP_PER_FINISHED_RUN,
  XP_PER_INTERACTION,
  XP_PER_LEVEL,
  activeSessions,
  clampSnap,
  completedRuns,
  decayEnergy,
  defaultProfile,
  feedEnergy,
  levelFromXp,
  moodFromStats,
  projectVelocity,
  resizeAroundPet,
  rubberband,
  rubberbandPosition,
  sanitizeProfile,
  settleTarget,
  sheetPlacement,
  shouldShowBadge,
  snapToNearestEdge,
  velocityOf,
  xpForLevel,
  xpProgress,
} from './petPolicy'

const idle = { running: 0, pending: 0, unread: 0 }

describe('badge visibility', () => {
  it('is hidden only when every counter is zero', () => {
    expect(shouldShowBadge(idle)).toBe(false)
    expect(shouldShowBadge({ running: 0, pending: 0, unread: 1 })).toBe(true)
    expect(shouldShowBadge({ running: 1, pending: 0, unread: 0 })).toBe(true)
    expect(shouldShowBadge({ running: 0, pending: 1, unread: 0 })).toBe(true)
  })
})

describe('level and XP', () => {
  it('levels up every XP_PER_LEVEL points', () => {
    expect(levelFromXp(0)).toBe(1)
    expect(levelFromXp(XP_PER_LEVEL - 1)).toBe(1)
    expect(levelFromXp(XP_PER_LEVEL)).toBe(2)
    expect(xpForLevel(3)).toBe(2 * XP_PER_LEVEL)
  })

  it('reports progress through the current level', () => {
    expect(xpProgress(0)).toBe(0)
    expect(xpProgress(XP_PER_LEVEL / 2)).toBe(0.5)
    expect(xpProgress(XP_PER_LEVEL)).toBe(0)
    expect(xpProgress(XP_PER_LEVEL * 2 + 25)).toBeCloseTo(0.25)
  })

  it('rewards a finished session more than a scratch', () => {
    // Finishing a run is the meaningful event; petting is a tiny bonus. The
    // relative values are what keep XP from being farmable by clicking alone.
    expect(XP_PER_FINISHED_RUN).toBeGreaterThan(XP_PER_INTERACTION)
    expect(completedRuns({ running: 3, pending: 0, unread: 0 }, { running: 1, pending: 0, unread: 0 }) * XP_PER_FINISHED_RUN)
      .toBe(2 * XP_PER_FINISHED_RUN)
  })
})

describe('profile persistence', () => {
  it('defaults and sanitizes untrusted stored data', () => {
    const now = 1_700_000_000_000
    expect(defaultProfile(now).energy).toBe(80)
    const p = sanitizeProfile({ xp: '250', energy: 999, customImagePath: 'pets/a.png', lastFeedAt: -4 }, now)
    expect(p.xp).toBe(250)
    expect(p.energy).toBe(100)
    expect(p.customImagePath).toBe('pets/a.png')
    expect(p.lastFeedAt).toBe(now)
    expect(sanitizeProfile('garbage', now)).toEqual(defaultProfile(now))
  })
})

describe('energy', () => {
  it('decays by the hour and never goes out of range', () => {
    const now = 10_000_000
    expect(decayEnergy(80, now, now)).toBe(80)
    expect(decayEnergy(80, now - 3_600_000, now)).toBe(80 - ENERGY_DECAY_PER_HOUR)
    expect(decayEnergy(5, now - 10 * 3_600_000, now)).toBe(0)
    expect(feedEnergy(90)).toBe(100)
    expect(feedEnergy(0)).toBe(FEED_ENERGY)
  })
})

describe('mood', () => {
  it('focuses while a session runs or waits for approval', () => {
    expect(moodFromStats({ running: 1, pending: 0, unread: 0 }, 80, 0)).toBe('focused')
    expect(moodFromStats({ running: 0, pending: 1, unread: 0 }, 80, 0)).toBe('focused')
  })

  it('dozes off after a long idle and droops when hungry', () => {
    expect(moodFromStats(idle, 80, SLEEPY_AFTER_MS)).toBe('sleepy')
    expect(moodFromStats(idle, 10, 0)).toBe('sad')
    expect(moodFromStats(idle, 80, 0)).toBe('happy')
  })
})

describe('activeSessions', () => {
  it('keeps only running/pending sessions and caps the list', () => {
    const payload = {
      projects: [
        {
          name: '/a',
          sessions: [
            { id: '1', title: 'one', backend: 'claude', preview: 'p1', running: true },
            { id: '2', title: 'two', backend: 'codex', pendingApproval: true },
            { id: '3', title: 'read', backend: 'qoder', unreadCount: 2 },
            { id: '4', title: 'both', running: true, pendingApproval: true },
          ],
        },
      ],
    }
    const rows = activeSessions(payload)
    expect(rows.map((r) => r.id)).toEqual(['1', '2', '4'])
    expect(rows[3]).toBeUndefined()
    expect(rows[1].pending).toBe(true)
    expect(rows[2].pending).toBe(true)
    expect(rows[2].running).toBe(false)
    expect(activeSessions(payload, 2)).toHaveLength(2)
  })

  it('tolerates malformed payloads', () => {
    expect(activeSessions(null)).toEqual([])
    expect(activeSessions({ projects: 'x' })).toEqual([])
  })
})

describe('momentum and boundaries', () => {
  it('reads velocity from the recent history', () => {
    expect(velocityOf([{ x: 0, y: 0, t: 0 }, { x: 100, y: 50, t: 100 }])).toEqual({ x: 1000, y: 500 })
    expect(velocityOf([])).toEqual({ x: 0, y: 0 })
    expect(velocityOf([{ x: 0, y: 0, t: 5 }, { x: 1, y: 1, t: 5 }])).toEqual({ x: 0, y: 0 })
  })

  it('projects a flick far beyond the release point', () => {
    expect(projectVelocity(1000)).toBeCloseTo(499)
    expect(projectVelocity(0)).toBe(0)
    expect(projectVelocity(1000, 0.9)).toBeCloseTo(9)
    expect(projectVelocity(-1000)).toBeCloseTo(-499)
  })

  it('resists progressively past an edge', () => {
    expect(rubberband(0, 1000)).toBe(0)
    expect(rubberband(1000, 1000)).toBeGreaterThan(0)
    expect(rubberband(1000, 1000)).toBeLessThan(1000)
    expect(rubberband(2000, 1000)).toBeLessThan(2 * rubberband(1000, 1000))
    expect(rubberband(100, 0)).toBe(0)
    expect(rubberband(1000, 1000, RUBBERBAND_CONSTANT)).toBeGreaterThan(0)
  })

  it('a flick picks its edge from the projection, not the release point', () => {
    const area = { x: 0, y: 0, width: 1920, height: 1080 }
    const size = { width: 104, height: 104 }
    const from = { x: 1000, y: 500 }
    // A strong rightward flick should settle on the right edge even though the
    // release point is nowhere near it.
    const target = settleTarget(from, { x: 3000, y: 0 }, size, area)
    expect(target.x).toBe(1920 - 104 - SNAP_MARGIN)
    // A strong vertical flick settles on the bottom edge.
    const down = settleTarget(from, { x: 0, y: 3000 }, size, area)
    expect(down.y).toBe(1080 - 104 - SNAP_MARGIN)
    // No velocity still produces a valid snapped position on one axis.
    const still = settleTarget(from, { x: 0, y: 0 }, size, area)
    expect(still.x).toBeGreaterThanOrEqual(0)
    expect(still.y).toBeGreaterThanOrEqual(0)
  })

  it('a dragged point resists the edge but never vanishes', () => {
    const area = { x: 0, y: 0, width: 1920, height: 1080 }
    const size = { width: 128, height: 128 }
    expect(rubberbandPosition({ x: 500, y: 500 }, size, area)).toEqual({ x: 500, y: 500 })
    const far = rubberbandPosition({ x: 5000, y: 5000 }, size, area)
    expect(far.x).toBeGreaterThan(1920 - 128)
    expect(far.x).toBeLessThan(5000) // resisted, not clamped hard
    expect(far.x).toBeLessThan(1920) // still reachable on screen
    const near = rubberbandPosition({ x: 1920 - 128 + 20, y: 500 }, size, area)
    expect(near.x).toBeGreaterThan(1920 - 128)
    expect(near.x).toBeLessThan(1920 - 128 + 20)
  })

  it('snaps only the nearest axis and keeps the other where it was', () => {
    const area = { x: 0, y: 0, width: 1920, height: 1080 }
    const size = { width: 128, height: 128 }
    expect(snapToNearestEdge({ x: 40, y: 500 }, size, area)).toEqual({ x: 16, y: 500 })
    expect(snapToNearestEdge({ x: 1000, y: 20 }, size, area)).toEqual({ x: 1000, y: 16 })
    expect(snapToNearestEdge({ x: 1800, y: 1000 }, size, area)).toEqual({ x: 1776, y: 936 })
    expect(snapToNearestEdge({ x: 1000, y: 1010 }, size, area)).toEqual({ x: 1000, y: 936 })
    const clamped = clampSnap({ x: -40, y: 900, width: 128, height: 128 }, { x: 0, y: 0, width: 100, height: 100 })
    expect(clamped.x).toBe(0)
    expect(clamped.y).toBe(0)
    expect(clamped.width).toBe(100)
  })
})

describe('resizing around the pet', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1080 }
  const anchor = (r: { x: number; y: number; width: number; height: number }) => ({
    x: r.x + r.width / 2,
    y: r.y + r.height,
  })

  it('keeps the mascot pinned when the sheet expands and collapses', () => {
    const collapsed = { x: 800, y: 400, width: 104, height: 104 }
    const expanded = resizeAroundPet(collapsed, 306, 322, area)
    // The mascot sits at the bottom-center of the window in both states.
    expect(anchor(expanded)).toEqual(anchor(collapsed))
    const back = resizeAroundPet(expanded, 104, 104, area)
    expect(anchor(back)).toEqual(anchor(collapsed))
  })

  it('expands upward and leftward, never pushing the pet off-screen', () => {
    const collapsed = { x: 1800, y: 950, width: 104, height: 104 }
    const expanded = resizeAroundPet(collapsed, 306, 322, area)
    expect(expanded.x + expanded.width).toBeLessThanOrEqual(area.width)
    expect(expanded.y + expanded.height).toBeLessThanOrEqual(area.height)
    expect(expanded.width).toBe(306)
    expect(expanded.height).toBe(322)
  })
})

describe('sheet placement around the pet', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1080 }
  const petSize = { width: 104, height: 104 }
  const sheetSize = { width: 296, height: 322 }
  // Pet center at each named screen region.
  const spots: Array<[string, { x: number; y: number }, string]> = [
    ['center', { x: 960, y: 540 }, 'top'],
    ['top', { x: 960, y: 60 }, 'bottom'],
    ['bottom', { x: 960, y: 1020 }, 'top'],
    ['left', { x: 60, y: 540 }, 'right'],
    ['right', { x: 1860, y: 540 }, 'left'],
    ['top-left', { x: 60, y: 60 }, 'bottom'],
    ['top-right', { x: 1860, y: 60 }, 'bottom'],
    ['bottom-left', { x: 60, y: 1020 }, 'top'],
    ['bottom-right', { x: 1860, y: 1020 }, 'top'],
  ]

  for (const [name, anchor, side] of spots) {
    it(`${name}: sheet opens ${side} and the pet stays put`, () => {
      const p = sheetPlacement(anchor, petSize, sheetSize, area)
      expect(p.side).toBe(side)
      // Pet center inside the window maps back to the original anchor.
      const petCenterX = p.window.x + p.pet.x + petSize.width / 2
      const petCenterY = p.window.y + p.pet.y + petSize.height / 2
      expect(petCenterX).toBeCloseTo(anchor.x, 0)
      expect(petCenterY).toBeCloseTo(anchor.y, 0)
      // The transparent window may extend off-screen in a corner; what matters
      // is that the visible SHEET stays fully on screen.
      const sheetL = p.window.x + p.sheet.left
      const sheetT = p.window.y + p.sheet.top
      expect(sheetL).toBeGreaterThanOrEqual(area.x)
      expect(sheetT).toBeGreaterThanOrEqual(area.y)
      expect(sheetL + p.sheet.width).toBeLessThanOrEqual(area.x + area.width)
      expect(sheetT + p.sheet.height).toBeLessThanOrEqual(area.y + area.height)
    })
  }

  it('keeps the sheet adjacent to the pet at the screen edge', () => {
    // Near the bottom edge the sheet has to slide into the work area. It must
    // stay glued to the mascot (4px seam) rather than drifting to the window's
    // nominal top slot.
    const p = sheetPlacement({ x: 960, y: 1020 }, petSize, sheetSize, area)
    expect(p.side).toBe('top')
    const sheetBottom = p.sheet.top + p.sheet.height
    expect(sheetBottom).toBeLessThanOrEqual(p.pet.y)
    expect(p.pet.y - sheetBottom).toBeLessThanOrEqual(8)
  })

  it('keeps the CSS-anchored corner pinned across expand/collapse', () => {
    // The mascot is docked to a window corner by CSS, so Chromium re-positions
    // it on setBounds' own frame. That only works if the two window rects share
    // the SCREEN point of that corner — otherwise the sprite shifts for the
    // ~17ms until the layout IPC lands, which read as an in-place blink.
    for (const anchor of [{ x: 960, y: 540 }, { x: 60, y: 60 }, { x: 1860, y: 1020 }, { x: 60, y: 1020 }]) {
      const open = sheetPlacement(anchor, petSize, sheetSize, area)
      // Where CSS puts the sprite: 4px inside the anchored corner, 96px square.
      const cssPetX = open.window.x + (open.anchor[0] === 'l' ? 4 : open.window.width - 4 - petSize.width)
      const cssPetY = open.window.y + (open.anchor[1] === 't' ? 4 : open.window.height - 4 - petSize.height)
      // The returned pet dock position must match CSS exactly, so no IPC-driven
      // pixel correction is needed and the sprite never jumps.
      expect(cssPetX).toBe(open.window.x + open.pet.x)
      expect(cssPetY).toBe(open.window.y + open.pet.y)
      expect(cssPetX + petSize.width / 2).toBeCloseTo(anchor.x, 0)
      expect(cssPetY + petSize.height / 2).toBeCloseTo(anchor.y, 0)
    }
  })

  it('never overlaps the sheet with the mascot at any screen spot or sheet height', () => {
    // A regression pinned the sheet at the window's top-left even when the pet
    // was anchored there. Another under-sized the window because the sheet was
    // measured while display:none (0 → fallback 152) but rendered at ~216px,
    // so the panel overflowed onto the sprite. Cover both with real heights.
    const spots = [
      { x: 960, y: 130 }, { x: 960, y: 930 }, { x: 60, y: 500 }, { x: 1860, y: 500 },
      { x: 960, y: 540 }, { x: 60, y: 60 }, { x: 1860, y: 60 }, { x: 60, y: 1020 }, { x: 1860, y: 1020 },
    ]
    for (const size of [{ width: 306, height: 216 }, { width: 306, height: 152 }, sheetSize]) {
      for (const anchor of spots) {
        const p = sheetPlacement(anchor, petSize, size, area)
        const pet = { l: p.pet.x, t: p.pet.y, r: p.pet.x + petSize.width, b: p.pet.y + petSize.height }
        const sh = { l: p.sheet.left, t: p.sheet.top, r: p.sheet.left + p.sheet.width, b: p.sheet.top + p.sheet.height }
        const overlap = pet.l < sh.r && sh.l < pet.r && pet.t < sh.b && sh.t < pet.b
        expect(overlap, `overlap at ${anchor.x},${anchor.y} h=${size.height} (${p.side}/${p.anchor})`).toBe(false)
        const screen = { l: p.window.x + sh.l, t: p.window.y + sh.t, r: p.window.x + sh.r, b: p.window.y + sh.b }
        expect(screen.l, `offscreen L ${anchor.x},${anchor.y}`).toBeGreaterThanOrEqual(-1)
        expect(screen.t, `offscreen T ${anchor.x},${anchor.y}`).toBeGreaterThanOrEqual(-1)
        expect(screen.r, `offscreen R ${anchor.x},${anchor.y}`).toBeLessThanOrEqual(area.x + area.width + 1)
        expect(screen.b, `offscreen B ${anchor.x},${anchor.y}`).toBeLessThanOrEqual(area.y + area.height + 1)
      }
    }
  })

  it('makes the window contain both the pet and the sheet at every corner', () => {
    // A window sized only to the sheet let the cross-axis-clamped sheet stick
    // out of the window and be clipped, so it appeared detached from the pet.
    for (const anchor of [{ x: 60, y: 60 }, { x: 1860, y: 60 }, { x: 60, y: 1020 }, { x: 1860, y: 1020 }]) {
      const p = sheetPlacement(anchor, petSize, sheetSize, area)
      expect(p.sheet.left).toBeGreaterThanOrEqual(0)
      expect(p.sheet.top).toBeGreaterThanOrEqual(0)
      expect(p.sheet.left + p.sheet.width).toBeLessThanOrEqual(p.window.width)
      expect(p.sheet.top + p.sheet.height).toBeLessThanOrEqual(p.window.height)
      expect(p.pet.x).toBeGreaterThanOrEqual(0)
      expect(p.pet.y).toBeGreaterThanOrEqual(0)
    }
  })

  it('keeps the full sheet width near a horizontal edge', () => {
    // The pet hugs the left edge and opens downward. A previous cross-axis crop
    // squeezed the sheet to min(left,right)=~60px, turning the header into a
    // single-character-per-line column. The sheet now slides into the screen
    // while the pet stays pinned at its anchor.
    const p = sheetPlacement({ x: 60, y: 60 }, petSize, sheetSize, area)
    expect(p.side).toBe('bottom')
    expect(p.sheet.width).toBe(sheetSize.width)
    expect(p.window.x + p.pet.x + petSize.width / 2).toBeCloseTo(60, 0)
    expect(p.window.x + p.sheet.left).toBeGreaterThanOrEqual(area.x)
  })

  it('crops the sheet to the room on the chosen side instead of shifting the window', () => {
    // Short work area: opening upward from y=320 leaves 268px above the mascot,
    // less than the requested 322px sheet. The panel must shrink to fit; moving
    // the window instead would drag the mascot off its screen anchor.
    const smallArea = { x: 0, y: 0, width: 800, height: 500 }
    const anchor = { x: 400, y: 320 }
    const p = sheetPlacement(anchor, petSize, sheetSize, smallArea)
    expect(p.side).toBe('top')
    expect(p.sheet.height).toBeLessThan(sheetSize.height)
    expect(p.sheet.height).toBeGreaterThanOrEqual(96)
    expect(p.window.y + p.pet.y + petSize.height / 2).toBeCloseTo(anchor.y, 0)
    expect(p.window.y + p.window.height).toBeLessThanOrEqual(smallArea.y + smallArea.height)
  })
})

describe('XP from polls', () => {
  it('counts runs that finished since the last snapshot', () => {
    expect(completedRuns({ running: 3, pending: 0, unread: 0 }, { running: 1, pending: 0, unread: 0 })).toBe(2)
    expect(completedRuns({ running: 1, pending: 0, unread: 0 }, { running: 3, pending: 0, unread: 0 })).toBe(0)
  })
})
