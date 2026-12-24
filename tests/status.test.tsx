// The Status page.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { PANE, STATUS_LABEL } from '../hooks/pane'
import { STEP } from '../hooks/scheduler'
import { beatingRow, STATUS_NOTE, statusRows } from '../hooks/status'
import type { StatusFacts } from '../hooks/status'
import { PAGES, tabBeside } from '../hooks/settings'
import { buttons, cmd, coldSetup, M, SETTINGS_PANE, setup, statusOf, turn } from './harness'

test('bare /cachebeat opens the pane on Status and still answers its line; settings opens on Beating', async ($: Engine, on: On) => {
  const { opened } = await setup($, on)
  expect(await cmd($, '')).toBe('off')
  expect(opened).toEqual([PANE])
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await ui.find({ type: 'Text', text: 'Cache' })).toBeDefined() // the Status page
  expect(await ui.find({ key: 'session' })).toBeUndefined()
  expect(await cmd($, 'settings')).toBe('settings opened')
  expect(opened).toEqual([PANE, PANE])
  expect(await ui.find({ key: 'session' })).toBeDefined() // Beating
  await ui.unmount()
})

test('typed mid-turn, bare /cachebeat opens no pane: its line is toasted at once, as the pane would hold it', async ($: Engine, on: On) => {
  const { opened, toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  expect(await cmd($, '')).toBe('off')
  expect([opened, toasts]).toEqual([[], ['cachebeat: off']])
})

test('bare /cachebeat from a remote client or a -p run opens no pane, and answers its line all the same', async ($: Engine, on: On) => {
  const { opened } = await setup($, on)
  for (const kind of ['bridge', 'sdk'] as const) {
    const r = await $.command.run({ command: 'cachebeat', args: '', origin: { kind }, presentation: { isFullscreen: false, columns: 80 } })
    expect(r.text).toBe('off')
  }
  expect(opened).toEqual([])
})

test('Status after a sleep says cold for how long, with the conversation\'s size weighed for a one-hour cache', async ($: Engine, on: On) => {
  await coldSetup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await statusOf(ui)).toEqual({
    Cache: 'cold for 2h 14m (1h lifetime, last read 3h 14m ago)',
    Size: '184k tokens',
    Beating: 'off',
    'This session': 'no beats yet',
    'Cold guard': 'on · asks from 20k tokens',
    Usage: 'five-hour 10% · stop 90%, wait 100%',
    'Last message': '3h 14m ago',
  })
  await ui.unmount()
})

test('Status draws warm with the time left, and the beating row with its interval, next beat and keep-alive time', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { contextTokens: 184_000 })
  await cmd($, '2h')
  await $.turn.complete(turn)
  await clock.advance(12 * M)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const rows = await statusOf(ui)
  expect(rows.Cache).toBe('warm, 48m left (1h lifetime, last read 12m ago)')
  expect(rows.Beating).toBe('on · next in 38m · 1h 48m left · every 50m (auto)')
  await ui.unmount()
})

test('a cold cache reads its age rounded down, and a warm one its time left: never warmer than it is', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await setup($, on, { contextTokens: 184_000, env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.turn.complete(turn)
  await clock.advance(54_000) // 4m 6s left
  expect(await cmd($, '')).toBe('off · cache warm, 4m left')
  await clock.advance(5 * M + 28_000) // cold for 1m 22s
  expect(await cmd($, '')).toBe('off · cache cold for 1m')
  answers.push("Don't send")
  await $.prompt.submit({ text: 'go on', origin: { kind: 'composer' }, wait: false } as never)
  expect(questions[0]).toStartWith('The cache has been cold for 1m,')
})

test('Status rounds the cache left and an age down, as the turn line does (never more warmth than there is), the keep-alive time up', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { contextTokens: 184_000 })
  await cmd($, '2h')
  await $.turn.complete(turn)
  await clock.advance(12 * M + 30_000) // the cache has 47m30s left, the keep-alive time 1h 47m 30s
  const line = await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const rows = await statusOf(ui)
  expect(rows.Cache).toBe('warm, 47m left (1h lifetime, last read 12m ago)')
  expect(rows.Beating).toBe('on · next in 38m · 1h 48m left · every 50m (auto)') // the next beat and the end of the time count down, rounded up
  expect(line).toContain('1h 48m left') // the answer line says the same
  await ui.unmount()
})

test('Status hides the Usage row where no limits are reported', async ($: Engine, on: On) => {
  await setup($, on, { isSubscription: false })
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(Object.keys(await statusOf(ui))).toEqual(['Cache', 'Beating', 'Size', 'Cold guard', 'This session', 'Last message'])
  await ui.unmount()
})

test('Status rows for a cache never written, a beat or two, a session\'s own guard, and a pause', () => {
  const facts: StatusFacts = {
    cache: { state: 'unknown', ttl: '5m', lastReadMinutesAgo: null, leftMs: null, coldForMinutes: null, coldBecause: null, contextTokens: null, recacheInputTokens: null },
    session: {
      enabled: true, intervalMinutes: 4, intervalFrom: 'folder', keepAliveLeftMs: null, beats: 1, lastBeatReadTokens: 184_212, lastBeatWrittenTokens: 412,
      nextBeat: 'after the next message', skipping: null, paused: null, coldGuard: false, coldGuardFrom: 'session', coldGuardAgentMessages: false, usageLimits: [],
    },
    lastMessageMinutesAgo: null, coldGuardTokens: 20_000, stopAtUsage: 90,
  }
  const rows = (f: StatusFacts) => Object.fromEntries(statusRows(f).map(r => [r.label, r.value]))
  expect(rows(facts)).toEqual({
    Cache: 'nothing cached yet (5m lifetime)', Size: 'not counted yet',
    Beating: "on · next beat after the next message · every 4m (this folder's)",
    'This session': '1 beat · the last read 184k, wrote 412', 'Cold guard': 'off · this session', 'Last message': 'none yet',
  })
  const later = (session: Partial<StatusFacts['session']>) => rows({ ...facts, session: { ...facts.session, ...session } }).Beating
  expect(later({ paused: 'the cache went cold' })).toBe("on · beats wait for your next message · the cache went cold · every 4m (this folder's)")
  expect(later({ skipping: 'chat under 20k tokens' })).toBe("on · beats skip · chat under 20k tokens · every 4m (this folder's)")
  expect(later({ nextBeat: 'none needed', keepAliveLeftMs: 0 })).toBe("on · no beat needed · time's up · every 4m (this folder's)")
  expect(later({ nextBeat: 'due now', intervalFrom: 'auto' })).toBe('on · next beat due now · every 4m (auto)')
  expect(rows({ ...facts, session: { ...facts.session, usageLimits: [{ kind: 'five_hour', percentUsed: 42 }, { kind: 'seven_day', percentUsed: 18 }] } }).Usage)
    .toBe('five-hour 42% · seven-day 18% · stop 90%, wait 100%')
  expect(rows({ ...facts, stopAtUsage: 100, session: { ...facts.session, usageLimits: [{ kind: 'five_hour', percentUsed: 42 }] } }).Usage).toBe('five-hour 42% · wait 100%')
  expect(rows({ ...facts, cache: { ...facts.cache, state: 'warm', leftMs: 0, lastReadMinutesAgo: 5, contextTokens: 9000, recacheInputTokens: null } }).Size).toBe('9k tokens')
  // a long cold reads in days, but the interval a user typed keeps its hours
  const long = rows({ ...facts, cache: { ...facts.cache, state: 'cold', coldForMinutes: 1270 * 60 + 38, lastReadMinutesAgo: 1271 * 60 + 38 }, lastMessageMinutesAgo: 49 * 60 })
  expect([long.Cache, long['Last message']]).toEqual(['cold for 52d 22h (5m lifetime, last read 52d 23h ago)', '2d 1h ago'])
  expect(later({ intervalMinutes: 48 * 60 })).toContain('every 48h')
})

test('at 120 columns, the pane leaves a row 34 cells: the Beating row says on and the next beat within them, and a longer one cuts the interval last', () => {
  const cells = 48 - STATUS_LABEL // the pane's 48 columns at a 120-column terminal, less the label
  expect(cells).toBe(34)
  const facts = { enabled: true, intervalMinutes: 50, intervalFrom: 'auto', keepAliveLeftMs: null, beats: 0, lastBeatReadTokens: null, lastBeatWrittenTokens: null, nextBeat: 'in 38m', skipping: null, paused: null, coldGuard: true, coldGuardFrom: 'settings', coldGuardAgentMessages: true, usageLimits: [] } as const
  const row = (session: Partial<StatusFacts['session']>) => beatingRow({ ...facts, ...session })
  expect(row({ intervalMinutes: 4, nextBeat: 'in 4m' }).length).toBeLessThanOrEqual(cells)
  expect(row({ intervalMinutes: 4, nextBeat: 'in 4m', keepAliveLeftMs: 10 * M }).slice(0, cells)).toStartWith('on · next in 4m · 10m left · every') // as in the live check
  expect(row({}).slice(0, cells)).toStartWith('on · next in 38m · every 50m') // an hour's cache: only the source of the interval is cut
  expect(row({ intervalMinutes: 4, intervalFrom: 'all folders', nextBeat: 'due now' })).toBe('on · next beat due now · every 4m')
  // what is cut is the interval's end; the state and the next beat come first, then the time left
  expect(row({ keepAliveLeftMs: 108 * M }).startsWith('on · next in 38m · 1h 48m left · every')).toBe(true)
})

test('Status fits 40 rows: eleven rows with every figure, the note one line under the pane\'s 76 cells, the likeliest to be cut last', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const texts = (await ui.findAll({ type: 'Text' })).map(x => x.text ?? '')
  // the tab bar, the rule, seven rows of a label and a value, the note, the actions (their one Text, keep warm), the footer
  expect(1 + 1 + (texts.length - 4) / 2 + 1 + 1 + 1).toBe(12)
  expect(texts.filter(x => /^─+$/.test(x))).toHaveLength(1)
  expect(STATUS_NOTE.length).toBeLessThan(76)
  expect(Object.keys(await statusOf(ui))).toEqual(['Cache', 'Beating', 'Size', 'Cold guard', 'Usage', 'This session', 'Last message'])
  await ui.unmount()
})

test('Status takes the pane\'s real width, and has no settings rows: only its actions', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '')
  const ui = await $.ui.mount({ ...SETTINGS_PANE, props: { ...SETTINGS_PANE.props, bodyColumns: 60 } })
  expect((await ui.findAll({ type: 'Text' })).filter(x => /^─+$/.test(x.text ?? '')).map(x => x.text?.length)).toEqual([60])
  for (const key of ['session', 'folder', 'reset', 'resetRow']) expect(await ui.find({ key })).toBeUndefined()
  expect([...(await buttons(ui, 'act:')), ...(await buttons(ui, 'keep:')), ...(await buttons(ui, 'beat'))]).toEqual(['act:toggle', 'keep:30', 'keep:60', 'keep:120', 'keep:240', 'beatNow'])
  expect((await buttons(ui, 'row:')).length + (await buttons(ui, 'opt:')).length).toBe(0)
  await ui.unmount()
})

test('the tab bar fits the pane\'s 76 cells on one line: a row more would cut the page\'s footer at 40 rows', () => {
  expect(PAGES.map((p, i) => `${i + 1}: ${p.title}`).join(' ').length).toBeLessThanOrEqual(76) // the engine draws each hotkey as `N: ` before the title
})

test('the tab hotkeys reach every tab, Status and Stats first, and the footer counts them', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const tabs = (await ui.findAll({ type: 'Button' })).filter(b => b.key?.startsWith('tab:'))
  expect(tabs.map(b => [b.key, b.props?.hotkey])).toEqual([
    ['tab:summary', '1'], ['tab:stats', '2'], ['tab:beating', '3'], ['tab:limits', '4'], ['tab:heart', '5'], ['tab:status', '6'], ['tab:alerts', '7'],
  ])
  expect((await ui.findAll({ type: 'Text' })).map(x => x.text)).toContain('←→ tabs · ↓ in · 1-7 · esc closes')
  await ui.press({ key: 'tab:limits' })
  expect(await ui.find({ key: 'row:skipSmall' })).toBeDefined()
  await ui.press({ key: 'tab:summary' }) // a press on Status shows it, with nothing to go into
  expect(await ui.find({ type: 'Text', text: 'Cache' })).toBeDefined()
  expect(await ui.find({ key: 'folder' })).toBeUndefined()
  await ui.unmount()
})

test('the arrows along the tab bar walk Status in, and wrap from Alerts to it and back', () => {
  expect(['tab:alerts', 'tab:summary', 'tab:beating'].map((from, i) => tabBeside(from, i === 0 ? 1 : i === 1 ? -1 : 1).id)).toEqual(['summary', 'alerts', 'limits'])
  expect(tabBeside('tab:summary', 1).id).toBe('stats')
  expect(tabBeside('tab:stats', -1).id).toBe('summary')
})

test('Status counts on while beating is off and nothing else redraws it: the cold time moves each step', async ($: Engine, on: On) => {
  const { clock, sleep } = await coldSetup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await statusOf(ui)).Cache).toBe('cold for 2h 14m (1h lifetime, last read 3h 14m ago)')
  sleep(10 * M)
  await clock.advance(STEP)
  expect((await statusOf(ui)).Cache).toBe('cold for 2h 25m (1h lifetime, last read 3h 25m ago)')
  await ui.unmount()
})
