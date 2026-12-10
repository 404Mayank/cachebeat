// What a person sees of cachebeat before turning it on, and on coming back: the first-run line, the cooling hint, the
// away line; and the heart's still and narrow forms.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { narrowAt, variant } from '../hooks/animations'
import { BEAT, cmd, draw, HINT, M, row, setup, submit, SWITCH, TICK, turn } from './harness'

const FIRST = "installed. Beating is off here: /cachebeat on keeps this session's cache warm while you're away. The cold guard is on: it asks before a message goes to a cache that has gone cold. /cachebeat help lists the commands."

test('the first session after install says once that cachebeat is there, off, with its cold guard on', async ($: Engine, on: On) => {
  const { logs, store, start } = await setup($, on, { isFirstRun: true })
  expect(logs).toEqual([FIRST])
  expect(store.get('introduced')).toBe(true)
  await start() // a reload, or the next session
  expect(logs).toEqual([FIRST])
})

test('someone updating from an earlier version (another conversation on record) gets no first-run line', async ($: Engine, on: On) => {
  const { logs, store } = await setup($, on, { isFirstRun: true, stored: { 'session:old': { v: 1, at: 0, enabled: false } } })
  expect(logs).toEqual([])
  expect(store.get('introduced')).toBe(true)
})

/** A beating-off session whose 184k-token conversation was read at 0: its hour's cache goes cold at 60m. */
const offAndWarm = async ($: Engine, on: On, settings = {}) => {
  const kit = await setup($, on, { contextTokens: 184_000, settings })
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine']) // nothing to say yet
  return kit
}

test('with beating off, the turn line hints once, five minutes before the cache goes cold, and counts down', async ($: Engine, on: On) => {
  const { clock } = await offAndWarm($, on)
  await clock.advance(54 * M)
  expect(await draw($, row('r1'))).toEqual(['engine'])
  await clock.advance(M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ cache goes cold in 5m · /cachebeat on keeps it warm'])
  await clock.advance(M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ cache goes cold in 4m · /cachebeat on keeps it warm'])
  await clock.advance(4 * M)
  expect(await draw($, row('r1'))).toEqual(['engine']) // cold: nothing left to keep
  // once a session: the next turn's cache goes cold without a word
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  await draw($, row('r2'))
  await clock.advance(56 * M)
  expect(await draw($, row('r2'))).toEqual(['engine'])
})

test('the hint goes as the person acts: a message, or /cachebeat on', async ($: Engine, on: On) => {
  const { clock } = await offAndWarm($, on)
  await clock.advance(56 * M)
  expect((await draw($, row('r1')))[1]).toStartWith('♡ cache goes cold in 4m')
  await cmd($, 'on')
  expect((await draw($, row('r1')))[1]).toBe('♡ next beat due now')
})

test('no hint with Cooling hint off, on a chat under the cold guard\'s size, or with beating on', async ($: Engine, on: On) => {
  const off = await offAndWarm($, on, { coolHint: false })
  await off.clock.advance(56 * M)
  expect(await draw($, row('r1'))).toEqual(['engine'])
})

test('no hint on a chat under the cold guard\'s size', async ($: Engine, on: On) => {
  const { clock } = await offAndWarm($, on, { coldGuardTokens: 200_000 })
  await clock.advance(56 * M)
  expect(await draw($, row('r1'))).toEqual(['engine'])
})

test('with the turn line off, the hint is told as Notices says, once', async ($: Engine, on: On) => {
  const { clock, logs } = await offAndWarm($, on, { statusLine: 'off' })
  await clock.advance(57 * M)
  expect(logs).toEqual(['cache goes cold in 5m · /cachebeat on keeps it warm'])
})

test('back from a stretch in which beats ran, the first message hears what they kept warm, once', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(6 * M)
  const away = () => logs.filter(l => l.startsWith('while'))
  await submit($)
  expect(away()).toEqual(['while you were away, 2 beats kept 90k tokens warm'])
  await submit($) // the same message again, before any request: said once
  expect(away().length).toBe(1)
})

test('the away line after /clear is the new conversation\'s: a count the last one already said is said again', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { settings: { interval: 3 } })
  const away = () => logs.filter(l => l.startsWith('while'))
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(6 * M)
  await submit($)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await $.turn.complete(turn)
  await clock.advance(6 * M) // two beats again, in the new conversation
  await submit($)
  expect(away()).toEqual(['while you were away, 2 beats kept 90k tokens warm', 'while you were away, 2 beats kept 90k tokens warm'])
})

test('Reduce motion: the heart is a still glyph for its state, the count beside it from the first beat', async ($: Engine, on: On) => {
  const { clock, tails, switchTo } = await setup($, on, { settings: { interval: 3, reduceMotion: true } })
  await cmd($, 'on')
  await draw($, HINT)
  expect(tails.at(-1)).toBe('♡') // waiting for the first message
  await $.turn.complete(turn)
  await draw($, HINT)
  expect(tails.at(-1)).toBe('♥') // armed
  await clock.advance(3 * M + 3 * TICK)
  await draw($, HINT)
  expect(tails.at(-1)).toBe('♥ ×1') // no blast
  switchTo(SWITCH.to_model)
  await $.classic.PostModelSwitch(SWITCH)
  await draw($, HINT)
  expect(tails.at(-1)).toBe('◌ ×1') // paused for the new model
  await cmd($, 'off')
  await draw($, HINT)
  expect(tails.at(-1)).toBe('× ×1') // stopped
})

test('on a terminal too narrow for the animation, the hint line plays one heart in one cell', async ($: Engine, on: On) => {
  const { tails } = await setup($, on, { settings: { variant: 'ecg' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  const at = narrowAt(variant('ecg'))
  expect(at).toBeLessThanOrEqual(100)
  await draw($, { ...HINT, viewport: { columns: at - 1, rows: 40 } } as never)
  expect(['♥', '♡']).toContain(tails.at(-1))
  await draw($, { ...HINT, viewport: { columns: at, rows: 40 } } as never)
  expect(variant('ecg').loop).toContain(tails.at(-1))
  void BEAT
})

test('on a narrow terminal with Animate off, the one-cell heart is a glyph for its state, as under Reduce motion', async ($: Engine, on: On) => {
  const { switchTo, tails } = await setup($, on, { settings: { interval: 3, heartAnimate: false } })
  const narrow = { ...HINT, viewport: { columns: narrowAt(variant('classic')) - 1, rows: 40 } } as never
  await cmd($, 'on')
  await draw($, narrow)
  expect(tails.at(-1)).toBe('♡') // waiting for the first message
  await $.turn.complete(turn)
  await draw($, narrow)
  expect(tails.at(-1)).toBe('♥') // armed
  switchTo(SWITCH.to_model)
  await $.classic.PostModelSwitch(SWITCH)
  await draw($, narrow)
  expect(tails.at(-1)).toBe('◌') // paused for the new model
})
