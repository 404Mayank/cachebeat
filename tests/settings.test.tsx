// The settings and their formatting: durations, readers, custom values, normalizing, animations and effects.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { cells, loopIndex, previewFrame, variant, VARIANTS } from '../hooks/animations'
import { DEFAULTS, durationText, EPISODE, floored, fmt, lookOf, mixedMode, normalize, parseDuration, parseFrameMs, parseHours, parseMinutes, parsePercent, parseTokens, spans, TABS, tokens } from '../hooks/settings'
import { cmd, M, SETTINGS_PANE, setup, stored } from './harness'

test('fmt counts down by the minute, in hours past one', () => {
  expect([fmt(49.2 * M), fmt(10_000), fmt(60 * M), fmt(125 * M)]).toEqual(['50m', '1m', '1h', '2h 5m'])
})

test('a time gone by, or left before something lapses, rounds down, and under a minute says so', () => {
  expect([floored(82_000), floored(246_000), floored(59_999), floored(0), floored(60 * M), floored(125.9 * M), floored(48 * 60 * M + 59 * M)])
    .toEqual(['1m', '4m', 'under 1m', 'under 1m', '1h', '2h 5m', '2d'])
})

test('fmt reads from 24 hours as days and hours, the minutes dropped, and never as 0d or 24h', () => {
  const h = 60 * M
  expect([fmt(23 * h + 59 * M), fmt(23 * h + 59.5 * M), fmt(24 * h), fmt(24 * h + 59 * M), fmt(24 * h + 60 * M), fmt(47 * h + 59 * M), fmt(48 * h), fmt(72 * h), fmt(1270 * h + 38 * M)])
    .toEqual(['23h 59m', '1d', '1d', '1d', '1d 1h', '1d 23h', '2d', '3d', '52d 22h'])
  expect([durationText(1439), durationText(1440), durationText(1500), durationText(2879), durationText(4320)]).toEqual(['23h 59m', '1d', '1d 1h', '1d 23h', '3d'])
})

test('every frame of a variant is as wide as the rest of it', () => {
  expect(VARIANTS.length).toBe(19)
  for (const x of VARIANTS) {
    const widths = new Set([...x.loop, ...x.blast].map(cells))
    expect([x.id, widths.size]).toEqual([x.id, 1])
  }
})

test('lub-dub plays the loop twice, then rests as long as one pass; an endless loop slows, never stops', () => {
  const heart = { id: 'h', name: 'h', loop: ['a', 'b', 'c'], blast: [], isEndless: false }
  const line = { ...heart, isEndless: true }
  expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(t => loopIndex(heart, t, 'lubdub'))).toEqual([0, 1, 2, 0, 1, 2, 0, 0, 0, 0])
  expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(t => loopIndex(line, t, 'lubdub'))).toEqual([0, 1, 2, 0, 1, 2, 0, 0, 1, 1, 2, 2, 0])
  expect([0, 1, 2, 3].map(t => loopIndex(heart, t, 'linear'))).toEqual([0, 1, 2, 0])
  expect(VARIANTS.filter(x => x.isEndless).map(x => x.id)).toEqual(['ecg', 'beam', 'dash', 'sine', 'orbit', 'garland', 'bounce'])
})

test('the preview plays five loops, then the blast', () => {
  const x = variant('classic')
  expect(previewFrame(x, 5 * x.loop.length - 1, 'linear')).toBe(x.loop.at(-1))
  expect(previewFrame(x, 5 * x.loop.length, 'linear')).toBe(x.blast[0])
  expect(previewFrame(x, 5 * x.loop.length + x.blast.length, 'linear')).toBe(x.loop[0])
})

test('custom values read their units and keep to their ranges', () => {
  expect(['35k', '0.5m', '40,000', ' 2K ', '500', '1.5m', 'lots'].map(parseTokens)).toEqual([35_000, 500_000, 40_000, 2_000, undefined, undefined, undefined])
  expect(['35', '12m', '56', '0'].map(parseMinutes)).toEqual([35, 12, undefined, undefined])
  expect(['10', '90m', '1.5h', '49', '0.25'].map(parseHours)).toEqual([10, 1.5, 1.5, undefined, undefined])
  expect(['85', '85%', '101', '5'].map(parsePercent)).toEqual([85, 85, undefined, undefined])
  expect(['65', '65ms', '10', '600'].map(parseFrameMs)).toEqual([65, 65, undefined, undefined])
})

test('custom numbers through the pane: an interval, a frame time', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:interval' })
  await ui.input({ key: 'custom', text: '90' }) // out of range: the footer says why, nothing changes
  expect(await ui.find({ type: 'Text', text: 'Beat after idle takes 1–55 minutes, not "90"' })).toBeDefined()
  expect(stored(store).interval).toBe('auto')
  await ui.input({ key: 'custom', text: '35' })
  expect(stored(store).interval).toBe(35)
  expect(await cmd($, 'on')).toBe('this session: on, every 35m idle · starts after your first message')
  await ui.press({ key: 'tab:heart' })
  await ui.press({ key: 'row:heartSpeed' })
  await ui.input({ key: 'custom', text: '65ms' })
  expect(stored(store).heartSpeed).toBe(65)
  expect((await ui.find({ key: 'row:heartSpeed' }))?.text).toContain('65ms ›')
  await ui.unmount()
})

test('every reader reads back the text it writes, across its range', () => {
  for (const r of [parseTokens, parseMinutes, parseHours, parsePercent, parseFrameMs, parseDuration]) {
    for (const n of [r.min, r.max, (r.min + r.max) / 2, r.min + 1, 35_501, 10.25, 7]) {
      const v = r(String(n)) ?? r(r.text(n)) // a value the reader takes, as typed or with its unit
      if (v === undefined) continue
      expect([r.unit, r.text(v), r(r.text(v))]).toEqual([r.unit, r.text(v), v])
    }
  }
  expect([parseTokens.text(35_500), parseHours.text(10.5), parseDuration.text(90)]).toEqual(['35.5k', '10.5h', '1h 30m'])
})

test('a setting\'s number reads one way, as it is typed: shown in the list, filled in, and read back the same', () => {
  for (const row of TABS.flatMap(tab => tab.rows).filter(r => r.custom)) {
    const r = row.custom!.parse
    for (const v of [...row.values.filter(x => typeof x === 'number'), r.min, r.max]) {
      const text = row.fmt ? row.fmt(v, DEFAULTS) : String(v)
      expect([row.key, text, r(text)]).toEqual([row.key, r.text(Number(v)), v])
    }
  }
})

test('every custom value is one Enter from coming back: its field reads back as the same value', async ($: Engine, on: On) => {
  const values: Record<string, number> = { interval: 35, stopAfterHours: 10.5, stopAtUsage: 85, skipSmallTokens: 35_500, coldGuardTokens: 35_500, coldGuardUnanswered: 7, coldSendWait: 7, heartSpeed: 65, lineSpeed: 65 }
  const rows = TABS.flatMap(tab => tab.rows.filter(r => r.custom).map(r => [tab.id, r.key] as const))
  expect(rows.map(([, key]) => key).sort()).toEqual(Object.keys(values).sort()) // a new row with a typed value joins this list
  const { store } = await setup($, on, { settings: { ...values, skipSmall: true, coldGuard: true } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  for (const [tab, key] of rows) {
    await ui.press({ key: `tab:${tab}` })
    await ui.press({ key: `row:${key}` })
    const field = (await ui.find({ key: 'custom' }))?.props.value as string
    await ui.input({ key: 'custom', text: field })
    const refused = (await ui.findAll({ type: 'Text' })).map(x => x.text).filter(x => x.includes(' takes '))
    expect({ key, field, refused, value: stored(store)[key] }).toEqual({ key, field, refused: [], value: values[key] })
  }
  await ui.unmount()
})

test('smaller than takes a custom count', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { skipSmall: true } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  await ui.press({ key: 'row:skipSmallTokens' })
  await ui.input({ key: 'custom', text: 'lots' })
  expect(stored(store).skipSmallTokens).toBe(20_000)
  await ui.input({ key: 'custom', text: '35k' })
  expect(stored(store).skipSmallTokens).toBe(35_000)
  expect((await ui.find({ key: 'row:skipSmallTokens' }))?.text).toContain('35k ›')
  await ui.unmount()
})

test('settings from an older store fall back to the defaults one by one', () => {
  expect(normalize({ interval: 5, variant: 'gone', speed: 3, extra: 1, statusLine: 'inline' })).toEqual({ ...DEFAULTS, interval: 5 })
  expect(normalize(undefined)).toEqual(DEFAULTS)
  // a fixed list's setting takes only its choices
  expect(normalize({ notices: 'loud', onBeat: 'toast', onStop: 'shout', lineTiming: 'swing', heartEffect: 'glow', heartPlacement: 'line' }))
    .toEqual({ ...DEFAULTS, onBeat: 'toast', heartPlacement: 'line' })
  // a typed value keeps to its reader's range, as the menu and `set` do: out of it, or unreadable, it falls back
  expect(normalize({ stopAtUsage: 0, stopAfterHours: -3, skipSmallTokens: 5, heartSpeed: 'turbo', lineSpeed: 'fast', heartHex: 'zz', lineHex: '#AABBCC' }))
    .toEqual({ ...DEFAULTS, lineSpeed: 'fast', lineHex: '#aabbcc' })
  expect(normalize({ stopAtUsage: 85, stopAfterHours: 12, skipSmallTokens: 35_000, heartSpeed: 65, interval: '30' }))
    .toEqual({ ...DEFAULTS, stopAtUsage: 85, stopAfterHours: 12, skipSmallTokens: 35_000, heartSpeed: 65, interval: 30 })
  // names every object has are no settings
  expect(normalize(JSON.parse('{"toString": 1, "__proto__": {"interval": 7}, "constructor": "x"}'))).toEqual(DEFAULTS)
  // one setting at a time: [stored, read as]
  const cases: [Partial<Record<keyof typeof DEFAULTS, unknown>>, Partial<typeof DEFAULTS>][] = [
    [{ coldGuardTokens: 5, coldGuardUnanswered: 90 }, { coldGuardTokens: 20_000, coldGuardUnanswered: 'drop' }],
    [{ coldGuardTokens: 35_000, coldGuardUnanswered: 7 }, { coldGuardTokens: 35_000, coldGuardUnanswered: 7 }],
    [{ coldGuardUnanswered: 'later' }, { coldGuardUnanswered: 'drop' }],
    [{ statusHeart: 'nope' }, { statusHeart: 'beat' }], [{ statusHeart: 'ecg' }, { statusHeart: 'ecg' }],
    [{ onCold: 'never' }, { onCold: 'wait' }], [{ onCold: 'stop' }, { onCold: 'stop' }],
  ]
  for (const [stored, read] of cases) expect(normalize(stored)).toEqual({ ...DEFAULTS, ...read })
})

test('flow sweeps a highlight across the text; flash lights it on a full heart', () => {
  const s = { ...lookOf(DEFAULTS, 'line'), color: 'claude', effect: 'flow' as const }
  expect(spans('abcdefgh', s, 5, false)).toEqual([
    { text: 'a', color: 'claude', dim: false },
    { text: 'bcd', color: 'claudeShimmer', dim: false },
    { text: 'efgh', color: 'claude', dim: false },
  ])
  const flash = { ...s, effect: 'flash' as const }
  expect(spans('x', flash, 0, true)).toEqual([{ text: 'x', color: 'claudeShimmer', dim: false }])
  expect(spans('x', flash, 0, false)).toEqual([{ text: 'x', color: 'claude', dim: false }])
  expect(spans('x', { ...flash, color: 'custom', customColor: '#000000' }, 0, true)).toEqual([{ text: 'x', color: '#737373', dim: false }])
})

test('mixed holds a mode for an episode, never repeats one, and plays all three', () => {
  const modes = Array.from({ length: 30 }, (_, n) => mixedMode(n * EPISODE))
  expect(new Set(modes)).toEqual(new Set(['flash', 'flow', 'both']))
  modes.slice(1).forEach((m, n) => expect(m).not.toBe(modes[n]))
  expect(mixedMode(EPISODE + 1)).toBe(mixedMode(2 * EPISODE - 1))
})

test('both flashes and flows at once: lit, the sweep dips to the resting tone', () => {
  const s = { ...lookOf(DEFAULTS, 'line'), color: 'claude', effect: 'mixed' as const }
  const start = Array.from({ length: 30 }, (_, n) => n * EPISODE).find(k => mixedMode(k) === 'both')!
  const t = start + ((5 - (start % 14)) + 14) % 14 // the sweep centred on 'c', as at tick 5 in an 8-glyph text
  expect(spans('abcdefgh', s, t, true)).toEqual([
    { text: 'a', color: 'claudeShimmer', dim: false },
    { text: 'bcd', color: 'claude', dim: false },
    { text: 'efgh', color: 'claudeShimmer', dim: false },
  ])
})

test('tokens rounds first, then picks the unit: 999,600 is 1M, not 1000k', () => {
  expect([0, 999, 1000, 1499, 1500, 184_000, 999_400, 999_600, 1_000_000, 1_250_000, 1_950_000].map(tokens))
    .toEqual(['0', '999', '1k', '1k', '2k', '184k', '999k', '1M', '1M', '1.3M', '2M'])
})
