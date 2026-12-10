// The keep-alive time: /cachebeat 2h keeps the cache warm that long, then turns this session off.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Saved } from '../types'
import { restored } from '../hooks/runtime'
import { STEP } from '../hooks/scheduler'
import { clockText } from '../hooks/text'
import { minutesText, parseDuration } from '../hooks/settings'
import { BAND, cmd, draw, H, M, row, set, setup, stateNow, step, SWITCH, turn } from './harness'
import type { World } from './harness'

test('a keep-alive time reads a unit, in hours and minutes, within 5 minutes to 48 hours', () => {
  expect(['30m', '2h', '1h30m', '1h 30m', '1.5h', '90min', '0.5h', '5m', '48h', ' 2H ', '2 hours', '45 minutes'].map(parseDuration))
    .toEqual([30, 120, 90, 90, 90, 90, 30, 5, 2880, 120, 120, 45])
  // no unit (the old meaning of a bare number), nothing, a stray unit, out of range
  expect(['30', '1.5', '', 'h', '2x', '1h30', '4m', '49h', '2881m', '1m'].map(parseDuration)).toEqual(Array(10).fill(undefined))
  expect([5, 59, 60, 90, 125, 2880].map(minutesText)).toEqual(['5m', '59m', '1h', '1h 30m', '2h 5m', '48h'])
})

test('/cachebeat 2h turns this session on until then, from the command', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  const until = clockText(clock.now() + 2 * H, clock.now())
  expect(await cmd($, '2h')).toBe(`this session: on until ${until} (2h), every 50m idle · starts after your first message`)
  expect(await cmd($, '')).toBe('on, every 50m idle · 2h left · 0 beats · starts after your first message')
  await $.turn.complete(turn)
  await clock.advance(30 * M)
  expect(await cmd($, '')).toBe('on, every 50m idle · 1h 30m left · 0 beats · next beat in 20m · cache warm, 30m left') // counted from the command, not the turn
  // the UTC time an agent could misread by the zone's offset, and the same time on the user's clock
  expect((await stateNow($)).session).toMatchObject({
    enabled: true, keepAliveMinutesLeft: 90, keepAliveUntil: new Date(2 * H).toISOString(), keepAliveUntilLocal: clockText(2 * H, 2 * H),
  })
})

test('a keep-alive time can be typed with a space, or after on', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await cmd($, '1h 30m')).toStartWith('this session: on until ')
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(90)
  expect(await cmd($, 'on 45m')).toStartWith('this session: on until ') // replaces the time
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(45)
})

test('a bare number changes nothing and says what it means now', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  const said = 'nothing changed: "30" needs a unit, like 30m · for the interval: /cachebeat global 30'
  expect(await cmd($, '30')).toBe(said)
  expect(await cmd($, '')).toBe('off')
  await cmd($, '2h')
  expect(await cmd($, '30')).toBe(said)
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(120) // the time stays
  expect(store.has('settings')).toBe(false)
})

test('a time out of range, or without sense, is refused with what it takes', async ($: Engine, on: On) => {
  await setup($, on)
  const takes = (said: string) => `nothing changed: didn't understand "${said}" · /cachebeat takes a time from 5m to 48h with its unit, like 30m, 2h or 1h30m`
  expect(await cmd($, '1m')).toBe(takes('1m'))
  expect(await cmd($, '72h')).toBe(takes('72h'))
  expect(await cmd($, '2x')).toBe(takes('2x'))
  expect(await cmd($, '1.5')).toBe(takes('1.5'))
  expect(await cmd($, '')).toBe('off')
})

test('beats keep the cache warm until the time is up, then this session turns off, as asked', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '2h')
  await clock.advance(2 * H - 1)
  expect(forks).toEqual([50 * M, 100 * M]) // the cache at 100m lasts to 160m: the beat that would follow is not needed
  expect((await stateNow($)).session).toMatchObject({ enabled: true, nextBeat: 'none needed' })
  expect(await cmd($, '')).toBe('on, every 50m idle · 1m left · 2 beats · no beat needed · cache warm, 40m left')
  await clock.advance(1)
  expect(logs.filter(l => l.startsWith('stopped'))).toEqual([`stopped: kept warm until ${clockText(2 * H, 2 * H)}, as asked`])
  expect(await cmd($, '')).toBe('off · cache warm, 40m left')
  const state = await stateNow($)
  expect([state.session.enabled, state.session.keepAliveUntil, state.session.nextBeat]).toEqual([false, null, null])
  await clock.advance(3 * H)
  expect(forks.length).toBe(2)
})

test('no beat is armed when the cache outlives the time without one', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await $.turn.complete(turn)
  expect(await cmd($, '55m')).toEndWith('every 50m idle · no beat needed') // the hour's cache read now lasts past 55m
  await clock.advance(54 * M)
  expect(forks).toEqual([])
  await clock.advance(1 * M)
  expect(forks).toEqual([])
  expect(logs).toHaveLength(1)
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a keep-alive time past what the cache lasts gets the beats it needs, a five-minute cache every four minutes', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.turn.complete(turn)
  await cmd($, '12m')
  await clock.advance(12 * M)
  expect(forks).toEqual([4 * M, 8 * M]) // 8m's beat keeps it to 13m, past the 12m asked for
})

test('Stop after idle does not apply while a keep-alive time is set, and does again after on', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { stopAfterHours: 1 } })
  await $.turn.complete(turn)
  await cmd($, '5h')
  await clock.advance(2 * H)
  expect(forks.length).toBe(2) // 2h since the last message, past the hour it stops at
  expect((await stateNow($)).session.enabled).toBe(true)
  expect(await cmd($, 'on')).toStartWith('this session: on with no time limit, every 50m idle · next beat in ')
  expect((await stateNow($)).session.keepAliveUntil).toBeNull()
  await clock.advance(1 * H)
  expect(logs.at(-1)).toBe('stopped: 1h since your last message')
})

test('on and off drop the keep-alive time', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '2h')
  expect(await cmd($, 'on')).toBe('this session: on with no time limit, every 50m idle · starts after your first message')
  expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · starts after your first message')
  await cmd($, '2h')
  expect(await cmd($, 'off')).toBe('this session: off')
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · starts after your first message') // no time left from before
})

test('the same time typed again moves the deadline from now', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, '2h')
  await clock.advance(30 * M)
  await cmd($, '2h')
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(120)
})

test('the time is up even while beats wait for a turn', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on)
  await cmd($, '30m') // no turn yet: nothing cached, so beats wait for one
  await clock.advance(29 * M)
  expect((await stateNow($)).session.enabled).toBe(true)
  await clock.advance(1 * M)
  expect(logs).toEqual([`stopped: keep-alive time up (${clockText(30 * M, 30 * M)})`]) // it never kept anything warm
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a turn running when the time is up ends it at its own end', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '10m')
  await clock.advance(8 * M)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(5 * M) // 13m: the 10m is past, the turn goes on
  expect((await stateNow($)).session.enabled).toBe(true)
  expect(logs).toEqual([])
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect((await stateNow($)).session.enabled).toBe(false)
  expect(logs).toEqual([`stopped: kept warm until ${clockText(10 * M, 13 * M)}, as asked`])
})

test('a sleep past the time ends it at the first step after waking', async ($: Engine, on: On) => {
  const { clock, sleep, logs, forks } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '2h')
  await clock.advance(10 * M)
  sleep(4 * H)
  await clock.advance(STEP)
  expect(forks).toEqual([])
  expect(logs).toHaveLength(1)
  expect(logs[0]).toStartWith('stopped: keep-alive time up (') // the cache lapsed in the sleep
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a cache gone cold before the time is up is not called kept warm', async ($: Engine, on: On) => {
  const { clock, logs, sleep } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '3h')
  await clock.advance(10 * M)
  sleep(120 * M)
  await clock.advance(STEP) // the step after waking finds the cache cold: beats wait for a turn
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'the cache went cold' })
  await clock.advance(50 * M) // past the 3h
  expect(logs.at(-1)).toBe(`stopped: keep-alive time up (${clockText(3 * H, 3 * H)})`)
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('beats waiting after /model did not keep the new model warm to the time, whatever the old cache holds', async ($: Engine, on: On) => {
  const { clock, logs, switchTo } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '30m') // the hour's cache outlives it
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(30 * M)
  expect(logs.at(-1)).toBe(`stopped: keep-alive time up (${clockText(30 * M, 30 * M)})`)
})

test('a time just set reads as asked everywhere, a moment later too, then counts down rounded up', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { heartAnimate: false, lineAnimate: false } })
  const band = async () => (await draw($, BAND('desktop'))).filter(t => t !== 'engine').join('').replace('\u00a0', ' ')
  await $.turn.complete(turn)
  expect(await cmd($, '10m')).toContain(' (10m), ')
  await clock.advance(5_000)
  expect(await band()).toBe('♡ 10m left') // not 9m, as the echo said 10m
  expect(await cmd($, '')).toContain(' · 10m left · ')
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(10) // the tool says what the line says
  await clock.advance(55_000)
  expect(await band()).toBe('♡ 9m left') // 9m, 0s: counts down to the end
  await clock.advance(8 * M + 30_000)
  expect(await band()).toBe('♡ 1m left') // the last minute and a half's, rounded up: it ends within it
})

test('past the time with a turn still running, the line and the status say it is up, not 1m left', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { heartAnimate: false, lineAnimate: false } })
  // the line as the desktop's band above the prompt draws it: in the kit with a turn running, which the real band skips while the engine works
  const band = async () => (await draw($, BAND('desktop'))).filter(t => t !== 'engine').join('').replace('\u00a0', ' ')
  await $.turn.complete(turn)
  await cmd($, '10m')
  expect(await band()).toBe('♡ 10m left')
  await clock.advance(8 * M)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(1 * M)
  expect(await band()).toBe('♡ 1m left')
  await clock.advance(6 * M) // 15m: the 10m is past, the turn goes on
  expect(await band()).toBe("♡ time's up · ends after this turn")
  expect(await cmd($, '')).toBe("on, every 50m idle · time's up · ends after this turn · 0 beats · cache warm, 53m left")
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect(await cmd($, '')).toBe('off · cache warm, 53m left')
})

test('a keep-alive time under a set interval judges the cache by its lifetime now, not as last read', async ($: Engine, on: On) => {
  const world: World = { settings: { interval: 30 } }
  const { clock, forks } = await setup($, on, world)
  await $.turn.complete(turn)
  world.isSubscription = false // credits pay from here, and no plan window is reported: the cache is written for five minutes
  world.promptCache = { ttl: '5m' } // as Claude Code reports it
  // through the tool: the command reads the lifetime itself. The hour it was would reach past 55m, the five minutes does not
  expect((await set($, { session: { keepAliveMinutes: 55 } })).session.nextBeat).toBe('in 30m')
  await clock.advance(30 * M)
  // the beat comes due and finds the five-minute cache long gone: nothing is sent
  expect(forks).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('the turn line and the status show the time left, moving with the countdown', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { interval: 3, statusHeart: 'off' } })
  await cmd($, '2h')
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 3m · 2h left'])
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · 90k cached · next in 3m · 1h 57m left'])
  await set($, { settings: { showCountdown: false } }) // the countdown row hides both
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · 90k cached'])
})

test('an interval saved or a /clear leaves the keep-alive time as it was', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, '2h')
  await clock.advance(10 * M)
  await cmd($, 'global 9')
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(110)
  await set($, { settings: { interval: 20 }, folder: { interval: 25 } })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 110, intervalMinutes: 25 })
})

test('a reload keeps the keep-alive time', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '2h')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120 })
})

// the kit's test hooks cannot write $.state, so this tests the reading of a saved state itself
test('a saved state from before the interval became a setting loses its per-session interval and keeps the rest', () => {
  const old = { enabled: true, idle: 7 * M, lastReal: null, lastWarm: 0, beats: 2 } as unknown as Saved // 0.9's: a session with its own 7-minute interval
  const now = restored(old)
  expect('idle' in now).toBe(false)
  expect(now).toMatchObject({ enabled: true, keepUntil: null, lastWarm: 0, beats: 2, paused: null }) // a key it lacks takes its fresh value
  expect(restored({ ...now, keepUntil: 5 * H }).keepUntil).toBe(5 * H)
})

test('a saved state from before the dollars left loses its last beat\'s cost and keeps the rest', () => {
  const old = { enabled: true, lastUsd: 0.0005, lastRead: 47_738, lastWrote: 37, beats: 3 } as unknown as Saved // step 2's: a beat's cost was saved
  const now = restored(old)
  expect('lastUsd' in now).toBe(false)
  expect(now).toMatchObject({ enabled: true, lastRead: 47_738, lastWrote: 37, beats: 3 })
})
