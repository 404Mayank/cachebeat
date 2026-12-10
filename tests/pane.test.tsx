// The settings pane: its tabs, focus, pickers and the store it writes.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { PANE } from '../hooks/pane'
import { DEFAULTS } from '../hooks/settings'
import { buttons, cmd, draw, M, move, row, SETTINGS_PANE, setup, stored, turn } from './harness'

test('the settings pane: seven tabs (Status, Stats and five of settings), two choices flip in place, more open a list, help for what\'s focused', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await cmd($, 'settings')).toBe('settings opened')
  expect(await cmd($, 'config')).toBe('settings opened') // unlisted, for the hand that types it
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await buttons(ui, 'tab:')).toEqual(['tab:summary', 'tab:stats', 'tab:beating', 'tab:limits', 'tab:heart', 'tab:status', 'tab:alerts'])
  expect(await ui.find({ key: 'session' })).toBeDefined() // `settings` opens on Beating
  expect([(await ui.find({ key: 'beatNow' }))?.text, (await ui.find({ key: 'reset' }))?.text]).toEqual([undefined, 'Reset all']) // Beat now is on Status
  expect((await ui.find({ key: 'folder' }))?.text).toBe('Settings for          All folders (global)')

  await ui.press({ key: 'row:defaultOn' }) // two values: flips
  expect(stored(store).defaultOn).toBe(true)
  await move($, 'row:defaultOn') // the kit moves no focus on a press: the person's arrows do
  expect(await ui.find({ type: 'Text', text: /^Whether new sessions start beating/ })).toBeDefined() // the focused row's help
  await ui.press({ key: 'row:onModelSwitch' }) // two named choices flip too
  expect(stored(store).onModelSwitch).toBe('warm')
  expect(await buttons(ui, 'opt:')).toHaveLength(0)

  await ui.press({ key: 'row:interval' }) // more: a list, its help above it
  expect(await buttons(ui, 'opt:')).toHaveLength(6)
  expect(await ui.find({ type: 'Text', text: /^The minutes you're idle before each beat/ })).toBeDefined()
  await ui.press({ key: 'opt:1' })
  expect(stored(store).interval).toBe(4)
  expect(await ui.find({ key: 'row:interval' })).toBeDefined() // back on the tab

  await ui.press({ key: 'session' })
  expect(await cmd($, '')).toContain('on, every 4m idle')

  await ui.press({ key: 'tab:limits' })
  expect(await ui.find({ key: 'row:skipSmallTokens' })).toBeUndefined() // shows only once skipping
  await ui.press({ key: 'row:skipSmall' })
  expect(await ui.find({ key: 'row:skipSmallTokens' })).toBeDefined()
  expect(await ui.find({ key: 'beatNow' })).toBeUndefined()

  await ui.press({ key: 'tab:heart' })
  await ui.press({ key: 'row:variant' })
  expect(await buttons(ui, 'opt:')).toHaveLength(19)
  await ui.press({ key: 'opt:13' })
  expect(stored(store).variant).toBe('orbit')

  await ui.press({ key: 'row:heartTiming' }) // lub-dub, the default, flips to linear
  expect(stored(store).heartTiming).toBe('linear')
  await move($, 'row:heartTiming')
  expect(await ui.find({ type: 'Text', text: /^lub-dub beats twice, then rests/ })).toBeDefined()
  expect(await ui.find({ key: 'row:heartColor' })).toBe(undefined) // on the hint line the heart is dim: no color to pick
  expect(await ui.find({ key: 'folder' })).toBeDefined() // on every tab

  await ui.press({ key: 'tab:alerts' })
  expect(await ui.find({ key: 'reset' })).toBe(undefined)
  await ui.unmount()
})

test('on the tab bar the arrows switch tabs, and do not go down into one', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await move($, 'tab:heart')).toEqual({})
  expect(await ui.find({ key: 'row:variant' })).toBeDefined() // the page follows
  expect((await move($, 'row:variant')).deny).toBeDefined() // Enter goes in, not ↓
  await move($, 'tab:alerts')
  expect(await move($, 'row:onBeat')).toEqual({}) // off the last tab: round to the first, Status
  expect(await ui.find({ key: 'row:onBeat' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Cache' })).toBeDefined()
  expect(await move($, 'row:interval')).toEqual({}) // off the first tab, the other way: round to the last
  expect(await ui.find({ key: 'row:onBeat' })).toBeDefined()
  await move($, 'tab:beating')
  expect((await move($, 'row:interval')).deny).toBeDefined() // from a middle tab, Enter goes in
  await ui.unmount()
})

test('in a tab\'s settings the arrows do not climb out to the tab bar', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await move($, 'row:interval')).toEqual({})
  expect((await move($, 'tab:alerts')).deny).toBeDefined() // Esc does
  expect(await move($, 'row:defaultOn')).toEqual({})
  await ui.unmount()
})

test('the focused option of a picker shows in the preview before it is picked', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:status' })
  await ui.press({ key: 'row:lineColor' })
  await $.ui.focus({ component: 'Pane', requestId: PANE, element: 'opt:2', origin: { kind: 'person' } }) // permission
  const line = (await ui.findAll({ type: 'Text' })).find(t => t.text?.includes('cache kept warm'))
  expect(line?.props).toMatchObject({ color: 'permission' })
  expect(stored(store).lineColor).toBe('claude')
  await ui.unmount()
})

test('the store keeps only what differs from the defaults', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'global on')
  expect(store.get('settings')).toEqual({ defaultOn: true })
})

test('by default the beat line keeps a blank line from the turn row', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, row('r1'))
  await clock.advance(3 * M)
  const ui = await $.ui.mount(row('r1'))
  expect((await ui.findAll({ type: 'Box' })).some(b => b.props?.marginTop === 1 && b.text?.includes('kept warm'))).toBe(true)
  await ui.unmount()
})

test('settings changes keep another session\'s; reset asks twice', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:defaultOn' })
  store.set('settings', { ...stored(store), interval: 10 }) // another session's change
  await ui.press({ key: 'tab:limits' })
  await ui.press({ key: 'row:stopAtUsage' })
  await ui.press({ key: 'opt:0' })
  expect(stored(store)).toMatchObject({ interval: 10, stopAtUsage: 80, defaultOn: true })
  await ui.press({ key: 'tab:beating' })
  await ui.press({ key: 'reset' })
  expect(stored(store).interval).toBe(10)
  expect((await ui.find({ key: 'reset' }))?.text).toBe('Press again to reset all')
  await ui.press({ key: 'reset' })
  expect(stored(store)).toEqual(DEFAULTS)
  await ui.unmount()
})
