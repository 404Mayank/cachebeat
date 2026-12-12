// The menu's keys and layout (0.12.0): ←→ between tabs, ↑↓ in and out of one, Status's actions, digits for the prompt,
// the footer as the keyboard stands, and rows cut to the pane's width rather than wrapped.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { fit, PANE } from '../hooks/pane'
import { paneKey } from '../hooks/paneController'
import { statsLines } from '../hooks/stats'
import { cmd, day, M, SETTINGS_PANE, setup, stateNow, stored, turn } from './harness'
import type { Engine as Kit } from 'claude-code/testing'

const focused = async (ui: { find: (q: { type: string; text: RegExp }) => Promise<{ text?: string } | undefined> }) => (await ui.find({ type: 'Text', text: /^(←→|↑↓|click)/ }))?.text

// the kit raises no ui.key on a pane: the keys' reading is checked here, and live in the terminal
const BAR = { tab: 'summary', picker: null }
test('← and → show the tab beside, round at either end, on the bar or in the tab as the focus was; a list takes ← as back', () => {
  expect(paneKey('right', 'tab:summary', BAR, false)).toEqual({ kind: 'tab', id: 'stats', isOnBar: true })
  expect(paneKey('left', 'tab:summary', BAR, false)).toEqual({ kind: 'tab', id: 'alerts', isOnBar: true })
  expect(paneKey('right', 'row:interval', { tab: 'beating', picker: null }, false)).toEqual({ kind: 'tab', id: 'limits', isOnBar: false })
  expect(paneKey('left', 'opt:2', { tab: 'beating', picker: 'interval' }, false)).toEqual({ kind: 'back' })
  expect(paneKey('right', 'opt:2', { tab: 'beating', picker: 'interval' }, false)).toEqual({ kind: 'none' })
})

test('↓ on the tab bar goes into the tab and ↑ from its first element climbs back; ↑ in a list stays in it', () => {
  const ring = ['folder', 'row:stopAfterHours', 'row:onCold']
  const limits = { tab: 'limits', picker: null }
  expect(paneKey('down', 'tab:limits', limits, false, ring)).toEqual({ kind: 'focus', key: 'folder' })
  expect(paneKey('up', 'tab:limits', limits, false, ring)).toEqual({ kind: 'none' })
  expect(paneKey('up', 'folder', limits, false, ring)).toEqual({ kind: 'focus', key: 'tab:limits' })
  expect(paneKey('down', 'folder', limits, false, ring)).toEqual({ kind: 'focus', key: 'row:stopAfterHours' })
  expect(paneKey('down', 'row:onCold', limits, false, ring)).toEqual({ kind: 'pass' }) // past the last: the window scrolls
  expect(paneKey('up', 'back', { tab: 'limits', picker: 'stopAfterHours' }, false, ['back', 'opt:0'])).toEqual({ kind: 'none' })
})

test('a digit jumps to a tab while the prompt is empty, and goes into the prompt after text there; a field keeps every key', () => {
  expect(paneKey('3', 'tab:summary', BAR, false)).toEqual({ kind: 'pass' })
  expect(paneKey('3', 'tab:summary', BAR, true)).toEqual({ kind: 'prompt' })
  expect(paneKey('left', 'custom', { tab: 'beating', picker: 'interval' }, false)).toEqual({ kind: 'pass' })
  expect(paneKey('4', 'heartHex', { tab: 'heart', picker: null }, true)).toEqual({ kind: 'pass' })
})

test('the footer says how to get the keys back once the prompt has them, and a press on a tab asks for them', async ($: Engine, on: On) => {
  const { opened } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount({ ...SETTINGS_PANE, props: { ...SETTINGS_PANE.props, isFocused: false } })
  expect(await focused(ui)).toBe('click a tab or /cachebeat settings to use the menu')
  const before = opened.length
  await ui.press({ key: 'tab:heart' })
  expect(opened.length).toBe(before + 1) // opened again, with focus
  await ui.unmount()
})

// a dialog or a survey (Claude Code's own: a permission prompt, /model, the session survey) takes the keys while it shows
const pane = (isFocused: boolean, isPromptCovered?: true) => ({ ...SETTINGS_PANE.props, isFocused, ...(isPromptCovered ? { isPromptCovered } : {}) })
const onPane = async ($: Kit) => $.ui.mount({ ...SETTINGS_PANE, props: pane(true) })

test('a dialog that takes the keys from the pane says so, and once it is gone the pane asks for them back', async ($: Engine, on: On) => {
  const { opened, clock } = await setup($, on)
  await cmd($, 'settings')
  const ui = await onPane($)
  const before = opened.length
  await ui.redraw(pane(false, true))
  expect(await ui.find({ type: 'Text', text: /dialog/ })).toMatchObject({ text: 'the menu takes the keys back after the dialog' })
  await clock.advance(1)
  expect(opened.length).toBe(before) // not while it shows
  await ui.redraw(pane(false))
  await clock.advance(1)
  expect(opened.slice(before)).toEqual(['cachebeat-settings']) // asked as the pane opening does: granted only over an empty prompt
  await ui.redraw(pane(false))
  await clock.advance(1)
  expect(opened.length).toBe(before + 1) // once
  await ui.unmount()
})

test('a pane opened under a dialog asks for the keys once it is gone; one that lost them to the prompt does not', async ($: Engine, on: On) => {
  const { opened, clock } = await setup($, on)
  const ui = await $.ui.mount({ ...SETTINGS_PANE, props: pane(false) }) // the prompt has the keys
  await cmd($, 'settings') // opened again while the survey shows: refused them
  await ui.redraw(pane(false, true))
  const before = opened.length
  await ui.redraw(pane(false))
  await clock.advance(1)
  expect(opened.length).toBe(before + 1)
  await ui.redraw(pane(true))
  await ui.redraw(pane(false)) // the person typed in the prompt: theirs
  await clock.advance(1)
  expect(opened.length).toBe(before + 1)
  expect(await focused(ui)).toBe('click a tab or /cachebeat settings to use the menu')
  await ui.unmount()
})

test('a pane that lost the keys to typing gets them back after a dialog, as its footer says', async ($: Engine, on: On) => {
  const { opened, clock } = await setup($, on)
  await cmd($, 'settings')
  const ui = await onPane($)
  await ui.redraw(pane(false)) // the request typed into the prompt with the menu open
  const before = opened.length
  await clock.advance(1)
  expect(opened.length).toBe(before) // typing alone never asks
  await ui.redraw(pane(false, true)) // the permission prompt for it
  expect(await ui.find({ type: 'Text', text: /dialog/ })).toMatchObject({ text: 'the menu takes the keys back after the dialog' })
  await clock.advance(1)
  expect(opened.length).toBe(before)
  await ui.redraw(pane(false)) // answered
  await clock.advance(1)
  expect(opened.slice(before)).toEqual(['cachebeat-settings'])
  await ui.redraw(pane(false))
  await clock.advance(1)
  expect(opened.length).toBe(before + 1) // once
  await ui.unmount()
})

test('Status acts: turn on or off, keep warm for a set time, beat now', async ($: Engine, on: On) => {
  await setup($, on, { contextTokens: 50_000 })
  await $.turn.complete(turn)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'act:toggle' })
  expect((await stateNow($)).session.enabled).toBe(true)
  expect((await ui.find({ key: 'act:toggle' }))?.text).toBe('Turn off')
  await ui.press({ key: 'keep:120' })
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(120)
  expect(await ui.find({ type: 'Text', text: /^this session: on until .* \(2h\)/ })).toBeDefined()
  await ui.press({ key: 'act:toggle' })
  expect((await stateNow($)).session.enabled).toBe(false)
  await ui.unmount()
})

test('a row too long for the pane is cut with an ellipsis, its › kept at the end, never wrapped', () => {
  expect(fit('  if unanswered', 'send after 10m', ' ›', 80)).toBe(`${'  if unanswered'.padEnd(22)}send after 10m ›`)
  const cut = fit('Settings for', 'This folder (local) · /home/me/a/very/long/path/to/a/project', '', 50)
  expect(cut.length).toBe(49)
  expect(cut).toEndWith('…')
  expect(fit('Animation', 'Classic', ' ›', 33)).toBe(`${'Animation'.padEnd(22)}Classic ›`)
  expect(fit('Animation', 'Classic and more', ' ›', 33)).toBe(`${'Animation'.padEnd(22)}Classic… ›`)
})

test('Stats keeps as many columns as the pane fits, the month and this session first, and no line runs past it', () => {
  const d = day({ beats: 3, read: 90_000, beatCost: 4_500 })
  const f = { today: d, week: d, month: d, session: d, strip: Array(30).fill(0) }
  const wide = statsLines(f, 76)
  expect(wide.header.trim().split(/\s{2,}/)).toEqual(['Today', '7 days', '30 days', 'This session'])
  const docked = statsLines(f, 66)
  expect(docked.header.trim().split(/\s{2,}/)).toEqual(['7 days', '30 days', 'This session'])
  const narrow = statsLines(f, 56)
  expect(narrow.header.trim().split(/\s{2,}/)).toEqual(['30 days', 'This session'])
  for (const [lines, columns] of [[wide, 76], [docked, 66], [narrow, 56]] as const) {
    for (const line of [lines.header, ...lines.rows, lines.strip]) expect([line, line.length <= columns]).toEqual([line, true])
  }
})

test('a page longer than the pane\'s window says so under the tab bar', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '')
  const short = await $.ui.mount({ ...SETTINGS_PANE, props: { ...SETTINGS_PANE.props, scroll: { offset: 0, bodyRows: 8 } } })
  expect(await short.find({ type: 'Text', text: /^── ↓ more/ })).toBeDefined()
  await short.unmount()
  const tall = await $.ui.mount(SETTINGS_PANE)
  expect(await tall.find({ type: 'Text', text: /↓ more/ })).toBeUndefined()
  await tall.unmount()
  void M
  void stored
})

test('a pane change the store refuses is said in the pane\'s footer too', async ($: Engine, on: On) => {
  const { fillStore } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  fillStore('all')
  await ui.press({ key: 'tab:heart' })
  await ui.press({ key: 'row:heartTiming' })
  expect(await ui.find({ type: 'Text', text: /^couldn't save Timing: / })).toBeDefined()
  await ui.unmount()
})

test('every footer fits a 60-column terminal\'s pane (56 cells) on one line, a dialog\'s included', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'settings')
  const props = { ...SETTINGS_PANE.props, bodyColumns: 56 }
  const ui = await $.ui.mount({ ...SETTINGS_PANE, props })
  const feet: string[] = []
  const footers = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '').filter(x => /^(←→|↑↓|click|the menu|enter or)/.test(x))
  for (const state of [{ isFocused: true }, { isFocused: false }, { isFocused: false, isPromptCovered: true as const }]) {
    await ui.redraw({ ...props, ...state })
    feet.push(...await footers())
  }
  for (const tab of ['tab:stats', 'tab:summary', 'tab:beating']) {
    await ui.press({ key: tab })
    feet.push(...await footers())
  }
  await ui.press({ key: 'row:interval' }) // a picker's
  feet.push(...await footers())
  expect(feet).toContain('the menu takes the keys back after the dialog')
  expect(feet.length).toBeGreaterThanOrEqual(7)
  expect(feet.filter(x => x.length > 56)).toEqual([])
  await ui.unmount()
})
