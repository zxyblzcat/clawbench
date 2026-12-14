import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Wiring guards for the desktop crab pet.
 *
 * `pet.ts` imports `electron` at module scope, so no unit test can load it.
 * Its failure modes are silent — a bridge method under the wrong name is a dead
 * switch, a stopped poll is a frozen badge, a bad sender check lets any renderer
 * drive the pet. These tests assert the wiring in source, where a regression
 * shows. Same convention as `splashWiring.test.ts` / `closeWiring.test.ts`.
 */

const repoRoot = resolve(__dirname, '../../..')
const read = (rel: string): string => readFileSync(resolve(repoRoot, rel), 'utf8')

const PET = 'desktop/src/main/pet.ts'
const PET_HTML = 'desktop/assets/pet.html'
const PRELOAD_PET = 'desktop/src/preload/pet.ts'
const PRELOAD_MAIN = 'desktop/src/preload/index.ts'
const BRIDGE = 'desktop/src/main/bridge.ts'
const NATIVE = 'web/src/utils/clawbenchNative.ts'
const SETTINGS = 'web/src/components/settings/settingsFieldMap.ts'
const CONFIG = 'web/src/composables/useSettingsConfig.ts'

describe('the pet is always on top, never a background-only capsule', () => {
  it('shows on launch and does not track the main window being hidden', () => {
    const src = read(PET)
    expect(src).toContain('export function initPet()')
    const init = src.match(/export function initPet\(\): void \{([\s\S]*?)\n\}/)
    expect(init, 'initPet not found').not.toBeNull()
    expect(init![1], 'startup must show the pet').toContain('showPet()')
    // The old capsule derived visibility from the main window; the pet must NOT.
    expect(src, 'the background-only sync must be gone').not.toContain('syncCapsuleToMainWindow')
  })

  it('hides while another app is fullscreen and restores afterwards', () => {
    const src = read(PET)
    const fn = src.match(/function wireFullscreen\(\): void \{([\s\S]*?)\n  \}/)
    expect(fn, 'wireFullscreen not found').not.toBeNull()
    expect(fn![1]).toContain('isFullScreen()')
    expect(fn![1]).toContain("hidePet('fullscreen')")
    expect(fn![1]).toContain('showPet()')
    expect(src, 'fullscreen watcher must be installed').toContain('wireFullscreen()')
    // A manual hide must not be undone by the fullscreen watcher.
    expect(fn![1], 'only restore windows this watcher hid').toContain('hiddenByFullscreen')
  })
})

describe('the badge appears only while something is active', () => {
  it('the main process decides badge visibility and the document only renders it', () => {
    const src = read(PET)
    const payload = src.match(/function statePayload\(\) \{([\s\S]*?)\n\}/)
    expect(payload, 'statePayload not found').not.toBeNull()
    expect(payload![1], 'badge rule must come from petPolicy').toContain('shouldShowBadge(stats)')
  })
  it('the document must not invent its own badge rule', () => {
    const html = read(PET_HTML)
    expect(html, 'the document must not invent its own badge rule').not.toContain('n.pending > 0 || n.unread')
    expect(html).toContain("classList.toggle('show', s.showBadge === true)")
  })

  it('apply() references only declared variables', () => {
    // An undeclared name throws a ReferenceError mid-render: the badge still
    // paints, but renderSessions() below it never runs and the hover sheet
    // silently shows no sessions. That exact bug shipped as "UI garbled".
    const html = read(PET_HTML)
    const apply = html.match(/function apply\(s\) \{([\s\S]*?)\n  \}/)
    expect(apply, 'apply not found').not.toBeNull()
    expect(apply![1], 'the badge decision is pushed from the main process').toContain("s.showBadge === true")
    expect(apply![1], 'session rows must be rendered on every state push').toContain('renderSessions(s.sessions)')
    expect(apply![1], 'no undeclared badgeOn — it broke rendering').not.toContain('badgeOn')
    expect(html).not.toMatch(/els\.xp\.classList\.toggle\('show',\s*badgeOn/)
    // The badge must stay anchored to the pet, not drift to the window edge
    // once setExpanded() grows the window for the hover sheet.
    expect(html).toMatch(/#badge \{[\s\S]*?left:\s*\d+px/)
    expect(html).not.toMatch(/#badge \{[\s\S]*?right:\s*\d+px/)
  })

  it('the hover sheet shows live XP, energy and mood', () => {
    const html = read(PET_HTML)
    expect(html, 'an XP bar with numbers, not a bare level').toContain('id="xpVal"')
    expect(html, 'energy must be visible').toContain('id="energyVal"')
    expect(html, 'mood must be visible').toContain('id="mood"')
    const apply = html.match(/function apply\(s\) \{([\s\S]*?)\n  \}/)!
    expect(apply[1]).toContain('els.xpVal.textContent')
    expect(apply[1]).toContain('els.energyVal.textContent')
    expect(apply[1]).toContain('els.mood.textContent')
    const src = read(PET)
    const payload = src.match(/function statePayload\(\) \{([\s\S]*?)\n\}/)!
    expect(payload[1], 'main process must push raw xp and energy').toContain('xp: Math.max')
    expect(payload[1]).toContain('energy: Math.round')
  })

  it('a pat or a feed produces visible feedback', () => {
    const src = read(PET)
    expect(src, 'both actions share one reward loop').toContain('function reward(')
    expect(src).toContain("sendReaction('level')")
    expect(src, 'reactions must be sent to the document').toContain("webContents.send('pet:toast', { kind, text, part })")
    const html = read(PET_HTML)
    expect(html, 'feedback must animate the mascot').toContain("classList.add('react')")
    expect(html, 'feedback particles').toContain("className = 'particle'")
    const preload = read(PRELOAD_PET)
    expect(preload, 'toast carries a structured event').toContain("kind: 'pet' | 'feed' | 'level'")
  })

  it('tap position picks a reaction zone and the gaze follows only while open', () => {
    const src = read(PET)
    expect(src, 'taps are classified into head/claw/body').toContain('function touchPart(')
    expect(src).toContain("awardInteraction(touchPart(d.origin))")
    const watch = src.match(/function startHoverWatch\(\): void \{([\s\S]*?)\n\}/)
    expect(watch, 'hover watcher not found').not.toBeNull()
    expect(watch![1], 'gaze is gated on the open sheet').toContain('lastHoverInside === true')
    expect(watch![1], 'gaze is throttled').toContain('tickCount % 3')
    expect(watch![1], 'gaze crosses the bridge').toContain("send('pet:gaze'")
    expect(src, 'gaze resets when the pointer leaves').toContain("send('pet:gaze', { x: 0, y: 0 })")
    const preload = read(PRELOAD_PET)
    expect(preload, 'the document can subscribe to gaze').toContain('onGaze(')
    const html = read(PET_HTML)
    expect(html, 'personality lines get a speech balloon').toContain("id=\"speech\"")
    expect(html, 'gaze leans the sprite toward the cursor').toContain("classList.toggle('gaze'")
    expect(html, 'claw and body taps have their own poses').toContain("classList.add(part)")
  })
})

describe('motion follows Apple fluid-interface rules', () => {
  it('drag follows the cursor 1:1 with no spring during the gesture', () => {
    const src = read(PET)
    const tick = src.match(/function dragTick\(\): void \{([\s\S]*?)\n\}/)
    expect(tick, 'dragTick not found').not.toBeNull()
    expect(tick![1], 'must set the position straight from pointer - grab offset').toContain('p.x - drag.ox')
    expect(tick![1], 'no spring may run mid-gesture').not.toContain('settle(')
    expect(tick![1], 'the drag must rubber-band at the display edge').toContain('rubberbandPosition(')
  })

  it('release starts the spring at the real position and snaps to a projected edge', () => {
    const src = read(PET)
    const end = src.match(/function endDrag\(\): void \{([\s\S]*?)\n\}/)
    expect(end, 'endDrag not found').not.toBeNull()
    expect(end![1], 'must read release velocity').toContain('velocityOf(d.history)')
    // Regression: settling from the projected point teleported the pet by ~200px
    // on release ("drift"). The spring must start where the window actually is.
    expect(end![1], 'must settle from the real release position').toContain('settle(current, v)')
    expect(end![1], 'must NOT start from the momentum projection').not.toContain('settle(projected')
    const settle = src.match(/function settle\([\s\S]*?\n\}/)
    expect(settle, 'settle spring not found').not.toBeNull()
    expect(settle![0], 'target must use momentum projection').toContain('settleTarget(')
    expect(settle![0]).toMatch(/SPRING_STIFFNESS/)
  })

  it('drag and hover resize never fight over the window position', () => {
    const src = read(PET)
    const resize = src.match(/ipcMain\.handle\('pet:resize'[\s\S]*?\n  \}\)/)
    expect(resize, 'pet:resize handler not found').not.toBeNull()
    // Two writers (settle's setPosition and the hover resize) with different
    // anchor assumptions caused a bottom → release → bottom flicker loop.
    expect(resize![0], 'ignore hover resize while drag/settle owns the window').toContain('if (drag || settleTimer) return false')
    const start = src.match(/function startDrag\([\s\S]*?\n\}/)
    expect(start, 'startDrag not found').not.toBeNull()
    // Collapse around the REAL mascot anchor; resizeAroundPet used the window
    // bottom-centre and teleported a side-docked pet before the drag began.
    expect(start![0], 'collapse around the mascot anchor, not the window bottom').toContain('collapsedRectFor(anchor, bounds)')
    expect(src, 'the resize handler must collapse around the same anchor').toContain('collapsedRectFor(anchor, b)')
    // On mouse-out the resize handler shrinks the window too. Dock the pet in
    // the document FIRST, or its expanded offset is clipped by the small window
    // for one frame — the same "pet blinks in place" as the drag grab path.
    const collapse = resize![0].slice(resize![0].indexOf('if (collapsed)'))
    const dock = collapse.indexOf('pushLayout(collapsedLayout(), rect)')
    expect(dock, 'hover collapse must dock the pet before shrinking').toBeGreaterThan(-1)
    expect(dock, 'hover collapse must dock the pet before shrinking').toBeLessThan(collapse.indexOf('win!.setBounds(rect)'))
    // A stale wide sheet from a refused resize used to cover the mascot mid-drag.
    expect(start![0], 'always collapse the document layout on grab').toContain('pushLayout(collapsedLayout()')
    // Dock the pet at (4,4) in the DOM BEFORE shrinking the window, or the pet
    // shows at its old expanded offset inside the tiny window for one frame.
    const grab = start![0]
    expect(grab.indexOf('pushLayout(collapsedLayout(), rect)'), 'layout before resize').toBeLessThan(grab.indexOf('win!.setBounds(rect)'))
    // The renderer's viewport offset is stale after the window shrinks from a
    // side-open layout; recompute it from the real anchor or the pet drifts.
    expect(start![0], 'recompute grab offset from the mascot anchor').toContain('cursor.x - petAnchor!.x + PET_BOX / 2')
    const tick = src.match(/function dragTick\(\): void \{([\s\S]*?)\n\}/)
    expect(tick![1], 'track the collapsed mascot centre, not the window bottom').toContain('t.x + 4 + PET_BOX / 2')
    // The hover hit-box must be derived LIVE from petAnchor. dragTick/settle
    // move the window and update petAnchor every frame but never refresh the
    // cached hoverRects — using the cache left hover stuck on the pre-drag
    // position (first hover after a drag did nothing until a click).
    expect(start![0], 'startDrag must not rely on cached rects').toContain('lastHoverInside = null')
    expect(src, 'hover box must follow the live anchor').toContain('x: Math.round(petAnchor.x - PET_BOX / 2)')
    expect(src, 'sheet rect still comes from the layout cache').toContain('hoverRects.slice(1)')
    const html = read(PET_HTML)
    expect(html, 'collapsed layout must hide the sheet entirely').toContain("layout.side === 'collapsed'")
    expect(html, 'a hidden sheet must not paint padding over the mascot').toContain("sheet.style.display = 'none'")
  })

  it('rebuilds a collapsed window on launch, never restoring a stale hover sheet', () => {
    const src = read(PET)
    const bounds = src.match(/function currentBounds\(\): Rect \{([\s\S]*?)\n\}/)
    expect(bounds, 'currentBounds not found').not.toBeNull()
    expect(bounds![1], 'always use the fixed mascot size').toContain('width: PET_WIDTH, height: PET_HEIGHT')
    expect(bounds![1], 'recover the mascot anchor, not the expanded window corner').toContain('validPoint(stored.petAnchor)')
    expect(bounds![1], 'fall back to a legacy rect only for pre-anchor profiles').toContain('legacyAnchor(stored.petBounds)')
    const persisted = src.match(/function persistBounds\(\): void \{([\s\S]*?)\n\}/)
    expect(persisted![1], 'persist the authoritative mascot centre').toContain("set('petAnchor', anchor)")
    const ready = src.match(/ipcMain\.on\('pet:ready'[\s\S]*?\n  \}\)/)
    expect(ready![0], 'ready must dock a collapsed layout').toContain('pushLayout(collapsedLayout(), b)')
  })

  it('the hover sheet is spring-driven from the current value, not a CSS transition', () => {
    const html = read(PET_HTML)
    const tick = html.match(/function tick\(\) \{([\s\S]*?)\n  \}/)
    expect(tick, 'hover spring tick not found').not.toBeNull()
    expect(tick![1], 'spring integrates toward a retargetable target').toContain('sheetTarget - sheetValue')
    expect(tick![1], 'velocity carries across a reversal').toContain('sheetVel')
    const sheet = html.match(/#sheet \{([\s\S]*?)\n  \}/)
    expect(sheet![1], 'no CSS transition may fight the spring').not.toContain('transition:')
    expect(html, 'hover comes from the host, not DOM events').toContain('host.onHover(')
    // A persistent will-change compositing layer on the pet leaves a stale
    // sprite pixel at the old dock spot when the transparent window resizes.
    const petRule = html.match(/#pet \{([^}]*)\}/)
    expect(petRule![1], 'pet must not keep a persistent compositing layer').not.toContain('will-change')
  })

  it('drives hover from a single main-process screen-space hit-test', () => {
    const html = read(PET_HTML)
    const src = read(PET)
    // DOM mouseenter/mouseleave fire false events when the pet re-docks inside
    // a resizing window. Hover must come solely from the main process polling
    // stable screen rects, so wiggling around the pet can never oscillate.
    expect(html, 'no DOM mouseleave driving collapse').not.toContain("addEventListener('mouseleave'")
    expect(html, 'no DOM mouseenter driving expand').not.toContain("addEventListener('mouseenter'")
    expect(html, 'onHover is the single hover entry').toContain('host.onHover(function (inside)')
    const watch = src.match(/function startHoverWatch\(\): void \{([\s\S]*?)\n\}/)
    expect(watch, 'hover watcher not found').not.toBeNull()
    expect(watch![1], 'must poll continuously').toContain('setInterval(')
    expect(watch![1], 'must push only state flips').toContain('inside === lastHoverInside')
    expect(watch![1], 'spatial hysteresis prevents edge trembling').toContain('lastHoverInside === true ? 8 : 0')
    expect(src, 'hit-test must cover the mascot and sheet rects').toContain('rects.some(')
  })

  it('press feedback lands on pointerdown, not on release', () => {
    const html = read(PET_HTML)
    const down = html.match(/addEventListener\('pointerdown', function \(e\) \{([\s\S]*?)\n  \}\)/)
    expect(down, 'pointerdown handler not found').not.toBeNull()
    expect(down![1]).toContain("scale(0.94)")
  })

  it('the mascot is corner-anchored so window resizes never move it', () => {
    const html = read(PET_HTML)
    // The sprite is CSS-anchored to one of four window corners; the main process
    // grows the window away from that corner. This is what keeps the mascot's
    // screen position fixed in the SAME frame as setBounds (no IPC lag blink).
    const anchor = html.match(/#petAnchor \{([\s\S]*?)\n  \}/)
    expect(anchor, 'petAnchor not found').not.toBeNull()
    expect(anchor![1], 'sprite must be 96px square').toContain('width: 96px; height: 96px')
    for (const corner of ['lt', 'lb', 'rt', 'rb']) {
      expect(html, `missing ${corner} corner anchor`).toContain(`#petAnchor[data-anchor="${corner}"]`)
    }
    expect(html, 'the document consumes the computed corner').toContain("setAttribute('data-anchor', anchor)")
    const sheet = html.match(/#sheet \{([\s\S]*?)\n  \}/)!
    expect(sheet[1], 'the sheet has a default upward slot').toContain('bottom: 100px')
    expect(html, 'the badge must live inside the pet anchor').toMatch(/<div id="petAnchor">[\s\S]*?<div id="badge"/)
    // Mood must never darken the mascot into a black blob after a long idle.
    expect(html, 'sleepy must not grayscale/brighten the mascot').not.toMatch(/#pet\.sleepy[^}]*filter:\s*(grayscale|brightness)/)
    expect(html, 'sad must not desaturate the mascot').not.toMatch(/#pet\.sad[^}]*filter:\s*saturate/)
    // Exactly one progress bar id — a duplicate silently broke the sheet's bar.
    expect(html.match(/id="xpbar"/g), 'only one xpbar may exist').toHaveLength(1)
    const src = read(PET)
    expect(src, 'hover must place the sheet by side, keeping the mascot anchored')
      .toContain('sheetPlacement(currentPetAnchor(b)')
    expect(src, 'the computed layout must reach the document').toContain('pushLayout({ side: placement.side')
  })
})

describe('pet IPC is wired end to end and sender-checked', () => {
  it('every pet-window channel validates its sender', () => {
    const src = read(PET)
    const fromPet = src.match(/const fromPet = \(e:[\s\S]*?\n\s*isAlive\(\) && e\.sender === win!\.webContents/)
    expect(fromPet, 'fromPet guard not found').not.toBeNull()
    const resizeStart = src.indexOf("ipcMain.handle('pet:resize'")
    expect(resizeStart, 'pet:resize must be registered').toBeGreaterThan(-1)
    const resizeBlock = src.slice(resizeStart, resizeStart + 200)
    expect(resizeBlock, 'pet:resize must check the sender').toContain('fromPet(e)')
    for (const channel of [
      'pet:ready', 'pet:context', 'pet:activate',
      'pet:drag-start', 'pet:drag-end', 'pet:open-session',
    ]) {
      expect(src, `${channel} must be registered`).toContain(`ipcMain.on('${channel}'`)
      const lines = src.split('\n')
      const start = lines.findIndex((l) => l.includes(`ipcMain.on('${channel}'`))
      const block = lines.slice(start, start + 5).join('\n')
      expect(block, `${channel} must check the sender`).toContain('fromPet(e)')
    }
  })

  it('the preload exposes exactly the verbs the document calls', () => {
    const preload = read(PRELOAD_PET)
    const src = read(PET)
    for (const verb of ['onState', 'onLabels', 'onToast', 'onLayout', 'onPrepare', 'onHover', 'ready', 'context', 'activate', 'dragStart', 'dragEnd', 'resize', 'openSession']) {
      expect(preload, `preload missing ${verb}`).toMatch(new RegExp(`\\b${verb}\\s*\\(`))
    }
    const html = read(PET_HTML)
    expect(html).toContain('window.PetHost')
    expect(html, 'the document must consume the computed layout').toContain('host.onLayout(applyLayout)')
    // The CSS corner anchor must be switched BEFORE setBounds, or the sprite
    // re-docks one IPC late and blinks. Both directions send pet:prepare first.
    expect(src, 'main must push the anchor before expand').toContain("send('pet:prepare', placement.anchor)")
    expect(src, 'main must reset the anchor before collapse').toContain("send('pet:prepare', 'lb')")
    expect(html, 'document must consume prepare').toContain('host.onPrepare(')
    expect(html, 'sprite must be CSS-anchored to a corner').toContain("setAttribute('data-anchor'")
    expect(src, 'the main process must report hover after a programmatic move').toContain("send('pet:hover', inside)")
    expect(html, 'the document must react to the reported hover').toContain('host.onHover(')
    // Collapsed layout is visual-only; hover state belongs solely to pet:hover.
    expect(html, 'collapsed layout must not overwrite hover state').not.toMatch(/layout\.side === 'collapsed'[\s\S]{0,200}hover = false/)
    // The sheet must size to its CONTENT: a fixed 322px height left a large
    // empty box when no sessions were active. setExpanded measures offsetHeight
    // and passes the real height to resize so the window matches the content.
    expect(html, 'applyLayout must NOT force a tall sheet height').toContain('sheet.style.height = \'\'')
    expect(html, 'setExpanded must size the window to measured content').toContain('sheet.offsetHeight')
    // A display:none sheet measures 0, and the old `|| 152` fallback under-sized
    // the window while the visible sheet grew to ~216px and covered the mascot.
    // It must be temporarily shown (invisible) for an honest measurement.
    expect(html, 'measure the sheet while it is laid out').toContain("if (wasHidden) sheet.style.display = ''")
    expect(html, 'restore hidden state after measuring').toContain("if (wasHidden) sheet.style.display = 'none'")
    expect(html, 'measureSheetH helper exists').toContain('function measureSheetH()')
    expect(html, 'track content height while expanded').toContain('if (expanded) {')
    // The rendered sheet must be capped at the window's reserved height (322),
    // otherwise a long session list grows past the window and covers the mascot
    // at the bottom edge. offsetHeight === render height.
    const sheetCss = html.match(/#sheet \{([\s\S]*?)\n  \}/)!
    expect(sheetCss[1], 'sheet height must be hard-capped').toContain('max-height: 322px')
    expect(sheetCss[1], 'sheet must clip to its cap').toContain('overflow: hidden')
    // Window size is the single source of truth: reveal only fires when the
    // window actually grew (resize event / innerWidth check), so a refused
    // resize never paints a big sheet over the 104px mascot window.
    expect(html, 'resize handler must gate sheet reveal').toContain("window.addEventListener('resize'")
    expect(html, 'reveal only when the window actually grew').toContain('innerWidth > 150')
    // The expanded layout can arrive before the resize event, when the mascot
    // is still docked inside a 104px window. Applying x=109 then blinks the
    // sprite out for a frame; hold that layout until resize really happened.
    expect(html, 'expanded layouts must wait for the window to grow').toContain("if (layout.side !== 'collapsed' && innerWidth <= 150)")
    expect(html, 'resize must flush a held layout').toContain('var l = pendingLayout; pendingLayout = null; applyLayoutNow(l)')
  })

  it('bridge registers the pet IPC once and feeds theme colors to it', () => {
    const bridge = read(BRIDGE)
    expect(bridge).toContain("import { registerPetIpc")
    expect(bridge).toContain('registerPetIpc()')
    expect(bridge).not.toContain('registerFloatingIpc')
    expect(bridge).toContain('updatePetColors({ bg, text, textSecondary, accent })')
    const src = read(PET)
    expect(src, 'state pushed to the pet must carry the palette').toContain('colors,')
    expect(read(PET_HTML), 'the document applies the palette').toContain('hexToRgba(c.bg')
  })
})

describe('the desktop settings switch is live and Android keeps its bubble', () => {
  it('the web bridge declares both hosts, with pet methods optional', () => {
    const native = read(NATIVE)
    expect(native).toContain('setFloatingWindowEnabled(enabled: boolean): void')
    expect(native).toContain('setCrabPetEnabled?(enabled: boolean): void')
    expect(native).toContain('isCrabPetEnabled?(): boolean')
    expect(native).toContain('notifyPetActivity?(): void')
  })

  it('the main-window preload implements the pet methods', () => {
    const preload = read(PRELOAD_MAIN)
    expect(preload).toContain('setCrabPetEnabled: (enabled: boolean)')
    expect(preload).toContain("ipcRenderer.send('native:pet-enabled'")
    expect(preload).toContain("ipcRenderer.on('clawbench-crabpet-enabled-changed'")
  })

  it('the settings row is desktop-only and Android keeps the old row', () => {
    const settings = read(SETTINGS)
    const pet = settings.match(/\{[^{}]*key:\s*'desktopCrabPet'[^{}]*\}/)
    expect(pet, 'desktopCrabPet row not found').not.toBeNull()
    expect(pet![0]).toContain('hideInAndroidApp: true')
    expect(pet![0]).toContain('appOnly: true')
    const bubble = settings.match(/\{[^{}]*key:\s*'floatingStatusWindow'[^{}]*\}/)
    expect(bubble![0]).toContain('hideInElectronApp: true')
  })

  it('the config writes and reconciles the pet flag', () => {
    const config = read(CONFIG)
    expect(config).toContain('setCrabPetEnabled')
    expect(config).toContain('isCrabPetEnabled')
    expect(config).toContain("'clawbench-crabpet-enabled-changed'")
  })
})

describe('the mascot is a cutout character, not the square app icon', () => {
  it('loads the transparent cutout as the built-in image', () => {
    const src = read(PET)
    expect(src).toContain("'pet-lobster.png'")
    const image = src.match(/function imageUrl\(\): string \{([\s\S]*?)\n\}/)
    expect(image, 'imageUrl not found').not.toBeNull()
    expect(image![1], 'the square sunburst logo must not be the pet').not.toContain('logo.png')
    const builder = read('desktop/electron-builder.yml')
    expect(builder, 'the cutout must ship in resources').toContain('from: assets/pet-lobster.png')
  })

  it('user-facing copy calls it a desktop pet', () => {
    const labels = read('desktop/src/main/labels.ts')
    expect(labels).toContain('关闭桌面宠物')
    expect(labels).toContain('摸摸宠物')
    expect(labels).not.toContain('桌面螃蟹')
    expect(labels).not.toContain('桌面小龙虾')
    const zh = read('web/src/i18n/locales/zh.ts')
    expect(zh).toContain("desktopCrabPet: '桌面宠物'")
    expect(zh).not.toContain('桌面螃蟹伙伴')
    const en = read('web/src/i18n/locales/en.ts')
    expect(en).toContain("desktopCrabPet: 'Desktop Pet'")
    expect(en).not.toContain('Desktop Crab Companion')
  })
})

describe('the pet never pauses itself out of sight', () => {
  it('there is no rest-for-an-hour toggle anywhere', () => {
    // The "rest for an hour" menu item hid the pet with no visible way back and
    // read as a bug. Manual hide (tray) and fullscreen auto-hide are enough.
    const pet = read(PET)
    for (const dead of ['isPaused', 'togglePause', 'pauseTimer', 'petPausedUntil', "'pause'"]) {
      expect(pet, `${dead} must be gone`).not.toContain(dead)
    }
    expect(pet, 'initPet must always show an enabled pet').toMatch(/if \(isEnabled\(\)\) \{\s*ensureTray\(\)\s*showPet\(\)/)
    const labels = read('desktop/src/main/labels.ts')
    expect(labels).not.toContain('pauseHour')
    expect(labels).not.toContain('歇一小时')
    const store = read('desktop/src/main/store.ts')
    expect(store).not.toContain('petPausedUntil')
  })
})

describe('养成 state stays local', () => {
  it('the profile lives in the Electron store, not the server', () => {
    const src = read(PET)
    expect(src).toContain("getStore().set('petProfile', profile)")
    expect(src, 'pet state must be read back from the local store').toContain("getStoreSafe().petProfile")
    const store = read('desktop/src/main/store.ts')
    expect(store, 'the profile field must live in the local electron-store schema').toContain('petProfile: PetProfile | null')
  })

  it('the protocol was bumped for the breaking bridge change', () => {
    const protocol = read('internal/version/client_protocol.txt').trim()
    expect(Number(protocol)).toBeGreaterThanOrEqual(2)
    expect(read('desktop/src/shared/protocol.ts')).toContain(`CLIENT_PROTOCOL = ${protocol}`)
  })
})

describe('cross-user pet social wiring', () => {
  it('the private key never crosses a renderer bridge', () => {
    const preload = read('desktop/src/preload/petSocialWindow.ts')
    expect(preload, 'no private-key verb on the social bridge').not.toMatch(/privateKey|decryptPrivate|signEnvelope/)
    const social = read('desktop/src/main/petSocial.ts')
    expect(social, 'signing happens in the main process').toContain('signEnvelope(')
    expect(social, 'friend messages are whitelisted').toContain('filterFriendMessages(')
  })

  it('a standalone window owns social UI; the hover sheet geometry is untouched', () => {
    const win = read('desktop/src/main/petSocialWindow.ts')
    expect(win, 'separate BrowserWindow for friend management').toContain('new BrowserWindow(')
    expect(win, 'IPC is sender-checked').toContain('fromWindow(e)')
    expect(read('desktop/electron-builder.yml'), 'social page ships as a resource').toContain('pet-social.html')
    const pet = read(PET)
    expect(pet, 'tray opens the social window without touching the hover sheet').toContain('openPetSocialWindow()')
    expect(pet, 'inbox polls from the main process').toContain('pollInbox(')
    expect(pet, 'own server is registered for mailbox reads').toContain('registerOwnServer()')
  })

  it('the Go verifier expects the same raw public-key format the shell sends', () => {
    const identity = read('desktop/src/main/petIdentity.ts')
    expect(identity, 'strip the SPKI DER header to raw 32 bytes').toContain('.subarray(12)')
    const go = read('internal/petsocial/petsocial.go')
    expect(go, 'Go checks for raw 32-byte ed25519 key').toContain('ed25519.PublicKeySize')
  })
})
