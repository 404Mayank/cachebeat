// Settings for all folders and a folder's own: the menu, the commands and the tools.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { cut } from '../hooks/pane'
import { clockText } from '../hooks/text'
import { SESSION_HELP } from '../hooks/settings'
import { buttons, call, cmd, draw, HOME, M, move, OTHER, set, SETTINGS_PANE, setup, stateNow, stored, TOOL, toolRow, turn } from './harness'

test('a folder\'s own settings win over all folders\', for starting on and the interval', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { folders: { [HOME]: { defaultOn: true, interval: 5 } } })
  expect(await cmd($, '')).toBe('on, every 5m idle (this folder\'s) · 0 beats · starts after your first message')
  expect((await stateNow($)).session.intervalFrom).toBe('folder')
  await $.turn.complete(turn)
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
  expect(await cmd($, 'local 7')).toBe(`this folder (${HOME}): every 7m idle · this session: on`)
  expect(await cmd($, '')).toBe('on, every 7m idle (this folder\'s) · 1 beat · next beat in 7m · cache warm, 1h left')
})

test('another folder\'s settings don\'t apply', async ($: Engine, on: On) => {
  await setup($, on, { folders: { [OTHER]: { defaultOn: true } } })
  expect(await cmd($, '')).toBe('off')
})

test('moved to another folder, a session takes its settings at the next turn, and stays on', async ($: Engine, on: On) => {
  const { moveTo } = await setup($, on, { folders: { [OTHER]: { interval: 5, defaultOn: false } } })
  await cmd($, 'on')
  moveTo(OTHER)
  await $.turn.complete(turn)
  expect(await cmd($, '')).toBe('on, every 5m idle (this folder\'s) · 0 beats · next beat in 5m · cache warm, 1h left')
})

test('another session\'s change to the interval moves the next beat at once', async ($: Engine, on: On) => {
  const { clock, forks, store } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  store.set('folders', { [HOME]: { interval: 5 } })
  expect((await stateNow($)).session.nextBeat).toBe('in 5m') // read when Claude asks, between turns
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
})

test('local and global commands save for this folder or all folders, and apply here too', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  store.set('folders', { [OTHER]: { interval: 9 } }) // another session's
  expect(await cmd($, 'local')).toBe(`this folder (${HOME}): follows all folders · usage: /cachebeat local on|off|<minutes>|auto|reset`)
  expect(await cmd($, 'local on')).toBe(`this folder (${HOME}): new sessions start on · this session: now on, every 50m idle`)
  expect(stored(store).defaultOn).toBe(false)
  expect(await cmd($, 'local 45')).toBe(`this folder (${HOME}): every 45m idle · this session: on`)
  expect(store.get('folders')).toEqual({ [OTHER]: { interval: 9 }, [HOME]: { defaultOn: true, interval: 45 } })
  expect(await cmd($, 'local')).toBe(`this folder (${HOME}): New sessions start on, Beat after idle 45m · usage: /cachebeat local on|off|<minutes>|auto|reset`)
  expect(await cmd($, 'global 30')).toBe('all folders: every 30m idle · this folder keeps 45m · this session: on, every 45m idle')
  expect(stored(store).interval).toBe(30)
  expect(await cmd($, 'local off')).toBe(`this folder (${HOME}): new sessions start off · this session: now off`)
  expect(await cmd($, 'local reset')).toBe(`this folder (${HOME}) follows all folders again · this session: off`)
  expect(store.get('folders')).toEqual({ [OTHER]: { interval: 9 } })
})

test('a long folder path is cut from the left, whole folders kept', async ($: Engine, on: On) => {
  const { moveTo } = await setup($, on)
  moveTo('/home/me/work/clients/acme/services/billing-api')
  await $.turn.complete(turn)
  expect(await cmd($, 'local')).toStartWith('this folder (…/services/billing-api): follows all folders')
})

test('Settings for picks where menu changes save; this folder\'s own are marked, and r or Reset folder drop them', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await buttons(ui, '')).toContain('folder')
  expect((await ui.find({ key: 'folder' }))?.props).toMatchObject({ dimColor: true }) // all folders, the usual: out of the way
  await ui.press({ key: 'folder' })
  expect((await ui.find({ key: 'folder' }))?.text).toBe(`Settings for          This folder (local) · ${HOME}`)
  await ui.press({ key: 'row:defaultOn' }) // saved for this folder alone
  await ui.press({ key: 'row:onModelSwitch' })
  expect(store.has('settings')).toBe(false)
  expect(store.get('folders')).toEqual({ [HOME]: { defaultOn: true, onModelSwitch: 'warm' } })
  expect((await ui.find({ key: 'row:defaultOn' }))?.text).toBe('New sessions start    on · this folder')
  expect((await ui.find({ key: 'row:interval' }))?.text).toBe('Beat after idle       auto · 50m now ›') // follows all folders: unmarked

  await ui.press({ key: 'folder' }) // all folders' settings, editable without turning this folder's off
  expect((await ui.find({ key: 'row:defaultOn' }))?.text).toBe('New sessions start    off · here: on')
  await ui.press({ key: 'row:onModelSwitch' })
  expect(stored(store).onModelSwitch).toBe('warm')
  expect(store.get('folders')).toEqual({ [HOME]: { defaultOn: true, onModelSwitch: 'warm' } }) // this folder's untouched

  store.set('settings', { stopAtUsage: 80 }) // another session changes all folders: it reaches what this folder didn't set
  await $.turn.complete(turn)
  await ui.press({ key: 'folder' })
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:stopAtUsage' }))?.text).toBe('Stop at usage         80% ›')
  await ui.press({ key: 'tab:beating' })

  await move($, 'row:defaultOn')
  expect((await ui.find({ key: 'resetRow' }))?.text).toBe('back to off (all folders)')
  await ui.press({ key: 'resetRow' })
  expect(store.get('folders')).toEqual({ [HOME]: { onModelSwitch: 'warm' } })
  await move($, 'row:interval')
  expect(await ui.find({ key: 'resetRow' })).toBe(undefined) // nothing of its own to drop

  expect((await ui.find({ key: 'reset' }))?.text).toBe('Reset folder')
  await ui.press({ key: 'reset' })
  await ui.press({ key: 'reset' })
  expect(store.get('folders')).toEqual({})
  expect(stored(store).stopAtUsage).toBe(80) // all folders' untouched
  await ui.unmount()
})

test('the menu opens on this folder\'s settings when it has its own; This session sits above the switch', async ($: Engine, on: On) => {
  await setup($, on, { folders: { [HOME]: { interval: 5 } } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await ui.find({ key: 'folder' }))?.text).toBe(`Settings for          This folder (local) · ${HOME}`)
  const order = await buttons(ui, '')
  expect(order.indexOf('session')).toBeLessThan(order.indexOf('folder'))
  expect((await ui.find({ key: 'row:interval' }))?.text).toBe('Beat after idle       5m · this folder ›')
  await ui.unmount()
})

test('a keep-alive time shows on the session row, r drops it, and picking an interval keeps it', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, '2h')
  const until = clockText(clock.now() + 120 * M, clock.now())
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await ui.find({ key: 'session' }))?.text).toBe(`${'This session'.padEnd(22)}on · until ${until}`)
  expect(until).toMatch(/^(\w{3} )?\d{1,2}:\d{2}/)
  await move($, 'session')
  expect(await ui.find({ type: 'Text', text: `${SESSION_HELP} It keeps the cache warm until ${until}, then turns off. r drops that time.` })).toBeDefined()
  expect((await ui.find({ key: 'resetRow' }))?.text).toBe('drop the time limit')
  await ui.press({ key: 'row:interval' })
  await ui.press({ key: 'opt:3' }) // 30m for all folders: a setting, which leaves this session's time alone
  expect(await cmd($, '')).toBe('on, every 30m idle · 2h left · 0 beats · starts after your first message')
  await ui.press({ key: 'tab:beating' }) // a bare /cachebeat opens the pane on Status
  await move($, 'session')
  await ui.press({ key: 'resetRow' })
  expect(await cmd($, '')).toBe('on, every 30m idle · 0 beats · starts after your first message')
  await ui.press({ key: 'tab:beating' })
  expect((await ui.find({ key: 'session' }))?.text).toBe(`${'This session'.padEnd(22)}on`)
  expect(await ui.find({ key: 'resetRow' })).toBeUndefined()
  await ui.unmount()
})

test('Claude sets this folder\'s own settings, names it, drops one, and drops them all', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  let r = await set($, { folder: { interval: 20, defaultOn: true } })
  expect(r.changed).toEqual(['folder.interval', 'folder.defaultOn'])
  expect(r.folder).toEqual({ path: HOME, interval: 20, defaultOn: true }) // the path, for Claude to name it
  expect(r.session.intervalFrom).toBe('folder')
  let state = await stateNow($)
  expect(state.folder).toEqual({ path: HOME, own: { interval: 20, defaultOn: true } })
  expect([state.settings.interval, state.allFolders.interval]).toEqual([20, 'auto'])
  r = await set($, { folder: { interval: null } })
  expect([r.changed, r.folder]).toEqual([['folder.interval'], { path: HOME, interval: null }])
  expect(r.session.intervalFrom).toBe('auto')
  r = await set($, { folder: null })
  expect(r.changed).toEqual(['folder.defaultOn'])
  state = await stateNow($)
  expect([state.folder.own, state.allFolders]).toEqual([{}, undefined])
  expect(store.get('folders')).toEqual({})
  expect((await call($, 'set', { folder: { interval: 90 }, settings: { showTokens: false } })).deny)
    .toBe('nothing changed: folder.interval takes auto, 1–55 minutes, or null, not 90')
  expect((await call($, 'set', { folder: 'here' })).deny).toBe('nothing changed: folder is an object or null, not "here"')
  expect(store.has('settings')).toBe(false)
  expect(await draw($, toolRow('ToolUse', TOOL.set, { folder: { interval: 20, defaultOn: null } })))
    .toEqual([`cachebeat · this folder (${HOME}): Beat after idle 20m, New sessions start as all folders`])
  expect(await draw($, toolRow('ToolUse', TOOL.set, { folder: null }))).toEqual([`cachebeat · this folder (${HOME}) follows all folders again`])
})

test('a hand-edited folder entry keeps only what the menu would take', async ($: Engine, on: On) => {
  await setup($, on, { folders: { [HOME]: { interval: 90, defaultOn: 'yes', stopAtUsage: 80, bogus: 1 } } })
  expect((await stateNow($)).folder.own).toEqual({ stopAtUsage: 80 })
})

test('a path is cut at its own separator, on Windows too', () => {
  expect(cut('C:\\Users\\me\\work\\clients\\acme\\api', 20)).toBe('…\\clients\\acme\\api')
  expect(cut('/home/me/code/api', 30)).toBe('/home/me/code/api')
  expect(cut('/x/a-very-long-folder-name-indeed', 12)).toBe('…name-indeed')
})

test('a /clear keeps this session on, with its keep-alive time; Reset all puts the interval back with the rest', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { interval: 7 } })
  await cmd($, '3h')
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect(await cmd($, '')).toBe('on, every 7m idle · 3h left · 0 beats · starts after your first message')
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'reset' })
  await ui.press({ key: 'reset' })
  expect(store.get('settings')).toEqual({})
  expect(await cmd($, '')).toBe('on, every 50m idle · 3h left · 0 beats · starts after your first message')
  await ui.unmount()
})

test("a setting the store won't take is said in one line, left as the store has it, and Claude is told nothing changed", async ($: Engine, on: On) => {
  const { logs, fillStore, store } = await setup($, on)
  fillStore('all')
  const r = await call($, 'set', { settings: { interval: 30 } })
  // the reason is the store's own words (the test kit words a refusing hook its way)
  expect(r.deny).toMatch(/^cachebeat couldn't save Beat after idle: .+\. Nothing was changed\.$/)
  expect(logs.filter(l => l.startsWith("couldn't save Beat after idle: "))).toHaveLength(1) // in the transcript (and so the debug log), led by Claude Code's own `cachebeat:`
  fillStore(null)
  expect((await stateNow($)).settings.interval).toBe('auto')
  expect(store.has('settings')).toBe(false)
})

test('a call whose settings were saved before its folder\'s failed says what was saved and what failed, and the saved part takes effect', async ($: Engine, on: On) => {
  const { logs, refuseKey, store } = await setup($, on)
  refuseKey('folders')
  const r = await call($, 'set', { settings: { interval: 30 }, folder: { interval: 7 }, session: { enabled: true } })
  expect(r.deny).toMatch(/^cachebeat couldn't save this folder's Beat after idle: .+\. Saved for all folders: Beat after idle\. Nothing else was changed\.$/)
  expect(logs.filter(l => l.startsWith("couldn't save this folder's Beat after idle: "))).toHaveLength(1)
  refuseKey('folders', false)
  expect(stored(store).interval).toBe(30)
  expect(store.has('folders')).toBe(false)
  const state = await stateNow($)
  expect(state.settings.interval).toBe(30)
  expect(state.session.enabled).toBe(false) // the session's part of the call was not applied
})

test('the pane\'s change the store refuses says so, rather than vanishing into the debug log', async ($: Engine, on: On) => {
  const { logs, fillStore } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  fillStore('all')
  await ui.press({ key: 'tab:heart' })
  const before = logs.length
  await ui.press({ key: 'row:heartTiming' }) // a flip, saved for all folders
  await ui.unmount()
  expect(logs.slice(before).some(l => l.startsWith("couldn't save Timing: "))).toBe(true)
})

test('a change another session saves meanwhile is kept: each write carries only the keys it touched', async ($: Engine, on: On) => {
  const { holdGet, elsewhere, store } = await setup($, on)
  let release = () => {}
  // the change's own versioned read of the settings (after the tool's and the change's loads), before its conditional
  // write; another session writes in between
  const parked = holdGet('settings', new Promise<void>(r => (release = r)), 3)
  const setting = set($, { settings: { interval: 30 } })
  await parked
  elsewhere('settings', { stopAfterHours: 4 })
  release()
  await setting
  expect(stored(store)).toMatchObject({ interval: 30, stopAfterHours: 4 })
  expect((await stateNow($)).settings).toMatchObject({ interval: 30, stopAfterHours: 4 })
})

test("a folder's own setting saved while another session saves its own folder's keeps both folders", async ($: Engine, on: On) => {
  const { holdGet, elsewhere, store } = await setup($, on)
  let release = () => {}
  const parked = holdGet('folders', new Promise<void>(r => (release = r)), 3)
  const setting = set($, { folder: { interval: 20 } })
  await parked
  elsewhere('folders', { [OTHER]: { interval: 7 } })
  release()
  await setting
  expect(store.get('folders')).toEqual({ [OTHER]: { interval: 7 }, [HOME]: { interval: 20 } })
})

test('custom values another session kept, or a damaged entry, are handled: kept, or replaced', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { stored: { customs: ['not', 'an', 'object'] } })
  await set($, { settings: { interval: 17 } })
  expect(store.get('customs')).toEqual({ interval: 17 })
})
