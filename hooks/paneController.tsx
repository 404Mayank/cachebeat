// The settings pane as this session runs it: opening it, moving its focus and pages, and what each action in it does.
// What it draws is pane.tsx's.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'
import type { BeatSettings, Folder, PanePage, Pulse } from '../types'
import { fireAndForget } from './alerts'
import { cut, PANE, settingsPane, STATUS_ACTIONS } from './pane'
import { AUTO, DEFAULTS, frameMs, HEX_KEYS, isObject, lookOf, PAGES, READ_ONLY, rowOf, tabBeside, TABS } from './settings'
import { rt } from './runtime'
import type { Runtime } from './runtime'
import { label } from './tools'
import { beatNow } from './beat'
import { turnOn } from './commands'
import { changeSettings, SettingsError, setSettings, syncSettings } from './config'
import type { Target } from './config'
import { save, statsFacts } from './records'
import { schedule, STEP, stop } from './scheduler'
import { clockText, PATH } from './text'
import { factsOf } from './toolHandlers'
import { autoContinueMs, readTtl } from './ttl'
import { stopPaneTicker } from './view'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const pulse = atom({ plugin: 'cachebeat', key: 'pulse' } as const, 'hidden' as Pulse)
const settingsAtom = atom({ plugin: 'cachebeat', key: 'settings' } as const, DEFAULTS)
const folderAtom = atom({ plugin: 'cachebeat', key: 'folder' } as const, { root: '', own: {} } as Folder)
const tickAtom = atom({ plugin: 'cachebeat', key: 'tick' } as const, 0)
const pageAtom = atom({ plugin: 'cachebeat', key: 'page' } as const, { tab: 'beating', picker: null } as PanePage)
const focusAtom = atom({ plugin: 'cachebeat', key: 'focus' } as const, '')

/**
 * Whether the pane held the keyboard when it last drew: typing in the prompt takes it away, with nothing else to say so.
 * A press on a tab then asks for it back.
 */
let isPaneFocused = true

/**
 * A dialog or a survey (Claude Code's, or a question asked meanwhile) covers a pane that doesn't have the keys: it held
 * them when the dialog came, was opened under it and refused them, or had lost them to typing before. Once it's gone the
 * pane asks for them back, once; Claude Code grants that only over an empty prompt, so typing that goes on keeps them.
 */
let isLostToCover = false

/** The pane as `openSettings` opens it, and as a press or Esc asks for the keyboard again. */
const OPEN = { id: PANE, title: 'cachebeat', focus: true, closeOnEscape: true, holdToasts: true, rows: 24 } as const

/** Opens the pane on `tab`: the Beating tab for the settings, Status for a bare /cachebeat. */
export async function openSettings($: EngineInterface, tab = 'beating') {
  await syncSettings($)
  const stored = await $.store.get('customs')
  rt.customs = isObject(stored) ? (stored as Runtime['customs']) : {} // a hand-edited store may hold anything there
  await readTtl($)
  rt.autoContinue = await autoContinueMs($)
  rt.notice = ''
  rt.isResetArmed = false
  rt.others = null // read afresh
  rt.editsFolder = Object.keys(rt.own).length > 0 // a folder with settings of its own opens on them
  rt.isPaneOpen = true
  await update($, pageAtom, () => ({ tab, picker: null }))
  isLostToCover = false
  await $.ui.open(OPEN)
  await focusOn($, `tab:${tab}`, true)
}

/**
 * Moves the pane's focus; a move this plugin makes skips its own ui.focus hook, so it notes it here.
 * A desktop's Tab and clicks move its own focus, and a move made for it after a press lands where the
 * person didn't look: there it moves only to land somewhere new, the pane or a list of choices opening.
 */
async function focusOn($: EngineInterface, key: string, isLanding = false) {
  if (rt.paneSurface !== 'terminal' && !isLanding) return
  // a focus that cannot move leaves the page as it is (`claude plugin test` has no focus to move)
  const focusing = $.ui.focus({ requestId: PANE, key })
  const moved = await focusing.catch((err: unknown) => ({ deny: String(err) }))
  if (moved.deny) {
    $.ui.log(`focus ${key}: ${moved.deny}`, { to: 'debug' })
    return
  }
  await update($, focusAtom, () => key)
  const scrolling = $.ui.scroll({ to: { key }, in: PANE })
  const scrolled = await scrolling.catch((err: unknown) => ({ deny: String(err) }))
  if (scrolled.deny) $.ui.log(`scroll to ${key}: ${scrolled.deny}`, { to: 'debug' })
}

/**
 * The keys back after the dialog that took them: asked as the pane opening does, which Claude Code grants only over an
 * empty prompt, so a person who went on typing there keeps it. The focus lands where it was.
 */
async function regain($: EngineInterface) {
  if (!rt.isPaneOpen) return
  $.ui.log('pane: the dialog that took the keys is gone; asking for them back', { to: 'debug' })
  const page = await read($, pageAtom)
  const focus = await read($, focusAtom)
  await $.ui.open(OPEN)
  await focusOn($, focus || `tab:${page.tab}`, true)
}

/** Shows a page of the pane and puts the focus on `key` there; `isLanding` as `focusOn` takes it. */
async function goTo($: EngineInterface, page: PanePage, key: string, isLanding = false) {
  rt.isResetArmed = false
  rt.notice = '' // the last outcome was about where the person was, not where they go
  await update($, pageAtom, () => page)
  await focusOn($, key, isLanding)
}

/**
 * The first element of a tab, where going into it lands: Status's first action, a settings tab's first row. Stats has
 * none, so the focus stays on the tab bar.
 */
const firstOf = (id: string, c: BeatSettings) =>
  id === 'summary' ? STATUS_ACTIONS[0]! : READ_ONLY.some(p => p.id === id) ? `tab:${id}` : id === 'beating' ? 'session' : `row:${TABS.find(t => t.id === id)!.rows.find(r => !r.show || r.show(c))!.key}`

/** What a key the pane hooks does: pass it on, put it in the prompt, take it for nothing, go back from a list, or show a tab. */
export type PaneKey = { kind: 'pass' } | { kind: 'prompt' } | { kind: 'none' } | { kind: 'back' } | { kind: 'tab'; id: string; isOnBar: boolean } | { kind: 'focus'; key: string }

/**
 * A key the pane hooks (←, →, a digit), by where the focus is and whether the prompt holds text. A field (a custom
 * value, a hex) keeps every key; a digit after text in the prompt was meant for it; ←→ in a list go back (←) or nowhere
 * (→); anywhere else they show the tab beside, on the bar or in the tab as the focus was.
 */
export function paneKey(key: string, focus: string, page: PanePage, hasPromptText: boolean, ring: readonly string[] = []): PaneKey {
  if (key === 'up' || key === 'down') {
    // ↑↓ walk the page's own elements: ↓ on the tab bar goes in, ↑ from the first climbs back to it; past the last, the
    // window scrolls on (a list's own first, its ‹, stays put)
    const isOnBar = focus.startsWith('tab:') || focus === ''
    if (isOnBar) return key === 'down' && ring.length ? { kind: 'focus', key: ring[0]! } : { kind: 'none' }
    const i = ring.indexOf(focus)
    const j = i < 0 ? 0 : i + (key === 'down' ? 1 : -1)
    if (j < 0) return page.picker ? { kind: 'none' } : { kind: 'focus', key: `tab:${page.tab}` }
    return j < ring.length ? { kind: 'focus', key: ring[j]! } : { kind: 'pass' }
  }
  if (focus === 'custom' || HEX_KEYS.includes(focus)) return { kind: 'pass' }
  if (/^\d$/.test(key)) return hasPromptText ? { kind: 'prompt' } : { kind: 'pass' }
  if (page.picker) return key === 'left' ? { kind: 'back' } : { kind: 'none' }
  return { kind: 'tab', id: tabBeside(`tab:${page.tab}`, key === 'left' ? -1 : 1).id, isOnBar: focus.startsWith('tab:') || focus === '' }
}

/**
 * Runs a pane action that saves settings: a save the store refuses (a `SettingsError`, already said in the transcript)
 * is said in the footer too, where the person is looking, and the notice its `.then` would give is skipped.
 */
function saving($: EngineInterface, job: Promise<unknown>, label: string) {
  fireAndForget($, job.catch((err: unknown) => {
    if (!(err instanceof SettingsError)) throw err
    say($, err.message)
  }), label)
}

/** Puts a line in the pane's footer. */
function say($: EngineInterface, text: string) {
  rt.notice = text
  fireAndForget($, update($, tickAtom, t => t + 1), 'pane notice')
}

/** The settings pane: its drawing, focus, scrolling and closing. */
export function paneHooks(on: On) {
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const c = await read($, settingsAtom)
    const page = await read($, pageAtom)
    const tick = await read($, tickAtom)
    const focus = await read($, focusAtom)
    const place = await read($, folderAtom)
    const now = await $.clock.now()
    await read($, pulse) // redraws "This session" as it turns on or off
    // the preview's clock runs only while there is a preview to move
    const picked = page.picker ? rowOf(page.picker) : undefined
    const isMoving = picked ? picked.row.key === 'variant' || !!picked.tab.preview : !!TABS.find(t => t.id === page.tab)?.preview
    // at the speed of the part on show: the turn line's on its tab, the heart's elsewhere
    const part = (picked?.tab.id ?? page.tab) === 'status' ? 'line' : 'heart'
    // the Status tab reads the session as it is now, and nothing else redraws it while beats wait or are off: one redraw a step
    const status = page.tab === 'summary' ? await factsOf($) : null
    const stats = page.tab === 'stats' ? await statsFacts($) : null
    const wanted = !rt.isPaneOpen ? 0 : isMoving ? frameMs(lookOf(c, part)) : status || stats ? STEP : 0
    if (wanted !== rt.paneEvery) {
      stopPaneTicker()
      if (wanted) rt.paneTicker = $.clock.every(wanted, () => fireAndForget($, update($, tickAtom, () => ++rt.paneTick), 'pane tick'))
      rt.paneEvery = wanted
    }
    const els = $.ui.resolve(e)
    rt.paneSurface = e.surface
    const isCovered = e.props.isPromptCovered === true
    if (e.surface === 'terminal' && rt.isPaneOpen) {
      // a dialog covers a pane without the keys (it took them, held them at its open, or the person had typed in the prompt):
      // asked back once it's gone, which Claude Code grants only over an empty prompt, as the footer says
      if (isCovered && !e.props.isFocused) isLostToCover = true
      else if (isLostToCover && !isCovered) {
        isLostToCover = false
        if (!e.props.isFocused) $.clock.after(0, () => fireAndForget($, regain($), 'pane keys'))
      }
    }
    isPaneFocused = e.props.isFocused
    const { Text } = els // every surface has it: taken before the check, which may narrow `els` to never
    // a read-only page needs no input: Status draws where the settings can't be changed
    if (!('Input' in els) && !READ_ONLY.some(p => p.id === page.tab)) return <Text>Open cachebeat's settings in the terminal.</Text>
    // the menu shows the settings it saves to: this folder's own over all folders', or all folders'
    const shownSettings = rt.editsFolder ? c : rt.global
    const to: Target = rt.editsFolder ? 'folder' : 'global'
    const where = cut(place.root, PATH)
    const view = {
      page, tick, focus, columns: e.props.bodyColumns, status, stats, isOn: rt.s.enabled, keepUntil: rt.s.keepUntil === null ? null : clockText(rt.s.keepUntil, now), guard: rt.s.guard, mine: rt.s.mine,
      autoMinutes: AUTO[rt.ttl], autoContinue: rt.autoContinue, notice: rt.notice, isResetArmed: rt.isResetArmed, isTerminal: e.surface === 'terminal', customs: rt.customs,
      own: place.own, path: where, editsFolder: rt.editsFolder, allFolders: rt.global,
      isFocused: e.props.isFocused, isCovered, bodyRows: e.props.scroll.bodyRows, offset: e.props.scroll.offset,
    }
    const { tree, ring: walk } = settingsPane(els as never, shownSettings, view, {
      set: patch => saving($, setSettings($, patch, to), 'set'),
      // a press on a tab (Enter, 1-7, a click) shows it and goes into its settings. A click on a pane that lost the keyboard
      // to the prompt asks for it back first; Claude Code gives it only over an empty prompt
      tab: id => fireAndForget($, (isPaneFocused || rt.paneSurface !== 'terminal' ? Promise.resolve() : $.ui.open(OPEN).then(() => undefined))
        .then(() => goTo($, { tab: id, picker: null }, firstOf(id, shownSettings), !isPaneFocused)), 'tab'),
      at: key => fireAndForget($, focusOn($, key), 'focus'),
      open: key => {
        // the focus starts on the value set: one of the choices, or the custom field
        const { row } = rowOf(key)!
        const i = row.values.indexOf(shownSettings[key])
        fireAndForget($, goTo($, { ...page, picker: key }, i >= 0 ? `opt:${i}` : row.custom ? 'custom' : 'opt:0', true), 'open')
      },
      pick: (key, value) => saving($, setSettings($, { [key]: value }, to).then(() => (say($, ''), goTo($, { ...page, picker: null }, `row:${key}`))), 'pick'),
      refuse: text => say($, text),
      resetRow: key => {
        if (!rt.editsFolder) return saving($, setSettings($, { [key]: DEFAULTS[key] }, 'global').then(() => say($, `${label(key)} back to its default`)), 'reset row')
        saving($, changeSettings($, { drop: [key] }).then(() => say($, `${label(key)} follows all folders again`)), 'reset row')
      },
      dropGuard: () => {
        rt.s.guard = null
        const { coldGuard: _, ...mine } = rt.s.mine
        rt.s.mine = mine
        fireAndForget($, save($).then(() => say($, 'Cold guard follows the settings again in this session')), 'drop guard')
      },
      dropMine: key => {
        const { [key]: _, ...mine } = rt.s.mine
        rt.s.mine = mine
        fireAndForget($, save($).then(() => say($, `${label(key)} follows the settings again in this session`)), 'drop session setting')
      },
      dropKeep: () => {
        rt.s.keepUntil = null
        fireAndForget($, schedule($).then(() => say($, 'this session beats with no time limit')), 'drop keep-alive')
      },
      toggleFolder: () => {
        rt.editsFolder = !rt.editsFolder
        say($, `menu changes now save for ${rt.editsFolder ? `${where} only` : 'all folders'}`)
      },
      back: () => fireAndForget($, goTo($, { ...page, picker: null }, `row:${page.picker}`), 'back'),
      toggleSession: () => fireAndForget($, (rt.s.enabled ? stop($) : turnOn($)).then(t => say($, `this session: ${t}`)), 'this session'),
      keep: minutes => fireAndForget($, turnOn($, undefined, minutes).then(t => say($, `this session: ${t}`)), 'keep warm'),
      beatNow: () => fireAndForget($, beatNow($).then(t => say($, t)), 'beat now'),
      reset: () => {
        if (!rt.isResetArmed) {
          rt.isResetArmed = true
          return say($, '')
        }
        rt.isResetArmed = false
        if (rt.editsFolder) return saving($, changeSettings($, { drop: 'all' }).then(() => say($, `${where}'s own settings dropped: it follows all folders`)), 'reset')
        saving($, changeSettings($, { global: DEFAULTS }).then(() => say($, 'settings reset to the defaults')), 'reset')
      },
    })
    rt.ring = walk
    return tree
  })

  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    // a desktop moves its own focus (Tab, a click): the pane notes where, and a tab opens when pressed
    if (rt.paneSurface !== 'terminal') {
      const r = await next(e)
      if (!r.deny) await update($, focusAtom, () => e.element ?? '')
      return r
    }
    // the tab bar and a tab's settings are two levels: the arrows never cross between them
    let to = e.element
    if (e.origin.kind === 'person' && to) {
      const from = await read($, focusAtom)
      const isToTab = to.startsWith('tab:')
      // with nothing focused yet, the first move goes anywhere
      if (from && from.startsWith('tab:') !== isToTab) {
        // off either end of the tab bar, round to the other end; between the levels, Enter and Esc
        const at = PAGES.findIndex(t => `tab:${t.id}` === from)
        const end = !isToTab && at === PAGES.length - 1 ? PAGES[0] : !isToTab && at === 0 ? PAGES.at(-1) : undefined
        if (!end) return { deny: 'Enter goes into a tab, Esc back out' }
        to = `tab:${end.id}`
      }
      const tab = to.startsWith('tab:') ? to.slice(4) : undefined
      if (tab) await update($, pageAtom, () => ({ tab, picker: null })) // the page follows the tabs
    }
    const r = await next(to === e.element ? e : { ...e, element: to })
    if (!r.deny) await update($, focusAtom, () => to ?? '')
    return r
  })

  // ↑↓ walk the focus ring, and the window follows it; the wheel and page keys scroll. On the tab bar ↓ goes into the
  // tab; from a tab's first element ↑ climbs back to the bar
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    if (rt.paneSurface !== 'terminal' || e.origin.kind !== 'person' || e.pointer || Math.abs(e.by) !== 1) return next(e)
    const focus = await read($, focusAtom)
    const page = await read($, pageAtom)
    if (focus.startsWith('tab:')) {
      if (e.by > 0 && rt.ring.length) await focusOn($, rt.ring[0]!)
      return {}
    }
    const i = rt.ring.indexOf(focus)
    const j = i < 0 ? (e.by > 0 ? 0 : rt.ring.length - 1) : i + e.by
    if (j < 0 && !page.picker) {
      await focusOn($, `tab:${page.tab}`)
      return {}
    }
    if (j < 0 || j >= rt.ring.length) return next(e) // past either end, the window scrolls on to its edge
    await focusOn($, rt.ring[j]!)
    return {}
  })

  // ←→ move between tabs wherever the focus is (in a list, ← goes back to its row), so neither reaches the prompt, where
  // ← on an empty one opens the agents view. A digit jumps to a tab only while the prompt is empty: typed after text
  // there, it was meant for the prompt. A field of the pane (a custom value, a hex) keeps every key it takes
  on('ui.key', { component: 'Pane', requestId: 'cachebeat-settings', key: ['left', 'right', 'up', 'down', '1', '2', '3', '4', '5', '6', '7'] }, async ($, e, next) => {
    if (rt.paneSurface !== 'terminal' || e.ctrl || e.meta || e.shift) return next(e)
    const focus = await read($, focusAtom)
    const page = await read($, pageAtom)
    const hasText = /^\d$/.test(e.key) && (await $.prompt.read()).text !== ''
    const to = paneKey(e.key, focus, page, hasText, rt.ring)
    if (to.kind === 'pass') return next(e)
    if (to.kind === 'focus') {
      if (to.key.startsWith('tab:')) await update($, pageAtom, () => ({ tab: page.tab, picker: null }))
      await focusOn($, to.key)
    }
    if (to.kind === 'prompt') await $.prompt.fill({ text: e.key, mode: 'insert' })
    if (to.kind === 'back') await goTo($, { ...page, picker: null }, `row:${page.picker}`)
    if (to.kind === 'tab') await goTo($, { tab: to.id, picker: null }, to.isOnBar ? `tab:${to.id}` : firstOf(to.id, rt.editsFolder ? rt.cfg : rt.global))
    return {}
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    const page = await read($, pageAtom)
    // Esc steps back a level: a picker to its row, a tab's settings to the tab bar; the tab bar closes.
    // A desktop has no levels to its focus: there Esc leaves a picker, and otherwise closes
    const focus = await read($, focusAtom)
    const isInTab = rt.paneSurface === 'terminal' && !focus.startsWith('tab:')
    if (e.origin.kind === 'person' && (page.picker || isInTab)) {
      // Esc has handed the keys back to the prompt: open asks for them again
      await $.ui.open(OPEN)
      await goTo($, { ...page, picker: null }, page.picker ? `row:${page.picker}` : `tab:${page.tab}`, true)
      return { value: undefined }
    }
    rt.isPaneOpen = false
    stopPaneTicker()
    return next(e)
  })
}
