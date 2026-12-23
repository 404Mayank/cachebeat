// The cache as one view and the wall clock: sleeps, a cache gone cold, and one chain of steps.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { TTL_MS, viewOf } from '../hooks/cache'
import { IDLE, STEP } from '../hooks/scheduler'
import { call, cmd, draw, FRESH_CACHE, HINT, M, ok, row, set, SETTINGS_PANE, setup, sleepThrough, stateNow, stored, turn, usage } from './harness'
import type { World } from './harness'

// ---- the cache as one view, and the wall clock as the authority on when a beat is due ----

test('viewOf: unknown before anything is cached, warm to the last millisecond, then cold for as long as it has been', () => {
  const f = { lastWarm: 1000, ttl: '1h', contextTokens: 90_000 } as const
  expect(viewOf({ ...f, lastWarm: null }, 5)).toMatchObject({ state: 'unknown', lastWarm: null, expiresAt: null, coldFor: null })
  expect(viewOf(f, 1000 + TTL_MS['1h'] - 1)).toMatchObject({ state: 'warm', expiresAt: 1000 + TTL_MS['1h'], coldFor: null })
  expect(viewOf(f, 1000 + TTL_MS['1h'])).toMatchObject({ state: 'cold', coldFor: 0 })
  expect(viewOf(f, 1000 + TTL_MS['1h'] + 7)).toMatchObject({ state: 'cold', coldFor: 7 })
  expect(viewOf({ ...f, ttl: '5m' }, 1000 + 5 * M - 1).state).toBe('warm')
  expect(viewOf({ ...f, ttl: '5m' }, 1000 + 5 * M)).toMatchObject({ state: 'cold', ttl: '5m', coldFor: 0 })
})

test('state says whether the cache is warm, with beating off too: unknown, warm, then cold', async ($: Engine, on: On) => {
  const { clock, sleep } = await setup($, on, { contextTokens: 120_000 })
  expect((await stateNow($)).cache).toEqual({ ...FRESH_CACHE, contextTokens: 120_000, recacheInputTokens: 240_000 })
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect((await stateNow($)).cache).toEqual({ state: 'warm', ttl: '1h', lastReadMinutesAgo: 10, minutesLeft: 50, coldForMinutes: null, coldBecause: null, contextTokens: 120_000, recacheInputTokens: 240_000 })
  sleep(80 * M) // 90m since the last read
  expect((await stateNow($)).cache).toEqual({ state: 'cold', ttl: '1h', lastReadMinutesAgo: 90, minutesLeft: null, coldForMinutes: 30, coldBecause: 'time', contextTokens: 120_000, recacheInputTokens: 240_000 })
})

test('state judges a cache found short by its five minutes', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.turn.complete(turn)
  await clock.advance(6 * M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'cold', ttl: '5m', lastReadMinutesAgo: 6, coldForMinutes: 1 })
})

test('after a sleep past the hour, the cache has gone cold: no beat, the line and the log say so, it stays on', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, {}, 10, 120)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next message: the cache went cold (2h 11m since it was last read)'])
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ cache went cold · beats start again on your next message'])
  const state = await stateNow($)
  expect(state.session).toMatchObject({ enabled: true, paused: 'the cache went cold' })
  expect(state.cache).toMatchObject({ state: 'cold', lastReadMinutesAgo: 131, coldForMinutes: 71 })
})

test('with Cache gone cold set to stop, a sleep past the hour switches it off', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, { settings: { onCold: 'stop' } }, 10, 120)
  expect(forks).toEqual([])
  expect(logs).toEqual(['stopped: the cache went cold (2h 11m since it was last read)'])
  expect((await stateNow($)).session).toMatchObject({ enabled: false, paused: null })
})

test('a five-minute cache that a sleep let lapse is cold, not written afresh by a beat', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } }, 1, 10)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next message: the cache went cold (12m since it was last read)'])
})

test('an interval past a known lifetime stops at its first beat, without sending one to the cache gone cold', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 10 }, env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [{ ...ok, usage: usage(0, 90_000) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(forks).toEqual([])
  expect(logs.at(-1)).toBe('stopped: beating every 10m outlasts this session\'s 5m cache; set Beat after idle under 5m, or to auto')
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a sleep that leaves the cache warm still beats, within a step of waking', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, {}, 45, 10) // the beat was due at 50m; it is 56m since the turn
  expect(forks.length).toBe(1)
  expect(logs.some(l => l.includes('cold'))).toBe(false)
})

test('after the cache went cold, the next turn starts beating again at the usual interval', async ($: Engine, on: On) => {
  const { clock, forks } = await sleepThrough($, on, {}, 10, 120)
  const at = clock.now()
  await $.turn.start({ text: 'back', turnId: 't2' })
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: null })
  await clock.advance(IDLE)
  expect(forks).toEqual([at + IDLE])
})

test('/cachebeat now on a cache that went cold waits for the next turn and stays on', async ($: Engine, on: On) => {
  const waits = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  waits.sleep(2 * 60 * M)
  expect(await cmd($, 'now')).toBe('beats wait for your next message: the cache went cold (2h since it was last read)')
  expect(waits.forks).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('/cachebeat now on a cache that went cold, with the setting on stop, switches it off', async ($: Engine, on: On) => {
  const { forks, sleep } = await setup($, on, { settings: { onCold: 'stop' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  sleep(2 * 60 * M)
  expect(await cmd($, 'now')).toBe('stopped: the cache went cold (2h since it was last read)')
  expect(forks).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(false)
})

for (const onCold of ['wait', 'stop'] as const) {
  test(`a sleep past the idle deadline stops it with Cache gone cold on ${onCold}`, async ($: Engine, on: On) => {
    const { forks, logs } = await sleepThrough($, on, { settings: { stopAfterHours: 1, onCold } }, 10, 120)
    expect(forks).toEqual([])
    expect(logs).toEqual(['stopped: 1h since your last message'])
  })
}

test('a deadline that has passed reads "due now" on the line, in state and in /cachebeat', async ($: Engine, on: On) => {
  const { clock, sleep } = await setup($, on, { settings: { statusHeart: 'off', showTokens: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(49 * M)
  sleep(90_000) // 30s past the beat's time, with the step that would beat it still a minute off
  await draw($, HINT) // the heart starts its clock, which redraws the line each second
  await clock.advance(2000)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat due now'])
  expect((await stateNow($)).session.nextBeat).toBe('due now')
  expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · next beat due now · cache warm, 9m left')
})

test('with both animations off, the countdown still moves, a step at a time', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { heartAnimate: false, lineAnimate: false, statusHeart: 'off', showTokens: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 50m'])
  await clock.advance(STEP)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 49m'])
  await clock.advance(10 * STEP)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 39m'])
})

test('Cache gone cold: a bad stored value falls back, the tool takes both, and the menu flips it', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await set($, { settings: { onCold: 'stop' } })).toMatchObject({ changed: ['settings.onCold'] })
  expect(stored(store).onCold).toBe('stop')
  expect((await call($, 'set', { settings: { onCold: 'never' } })).deny).toBe('nothing changed: settings.onCold takes wait, stop, or null, not "never"')
  await set($, { settings: { onCold: null } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:onCold' }))?.text).toMatch(/^If cache goes cold +wait for your next message$/)
  await ui.press({ key: 'row:onCold' })
  expect(stored(store).onCold).toBe('stop')
  expect((await ui.find({ key: 'row:onCold' }))?.text).toContain('stop')
  await ui.unmount()
})

test('a new schedule while a step is being checked leaves one chain of steps, not two', async ($: Engine, on: On) => {
  const { clock, forks, holdNow, afters } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  let release!: () => void
  holdNow(new Promise<void>(r => (release = r)))
  await clock.advance(STEP) // the step's check starts, and waits on the time
  await cmd($, 'global 5') // a new interval arms its own chain meanwhile
  release()
  await clock.settle()
  const before = afters()
  await clock.advance(3 * STEP)
  expect(afters() - before).toBe(3) // a second chain would ask two a minute, and beat twice at once on a real clock
  await clock.advance(5 * M)
  expect(forks.length).toBe(1)
})

const OVERLOADED = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }

test('a retry comes before the cache would lapse: on a five-minute cache, 15s before it, not a minute on', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [OVERLOADED, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(9 * M)
  expect(forks).toEqual([4 * M, 4 * M + 45_000, 8 * M + 45_000]) // the retry at 4m 45s kept it warm; the next counts from it
  expect(logs.some(l => l.includes('cold'))).toBe(false)
})

test('a cache that lapses while the API keeps failing says the failure, not a cold cache', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [OVERLOADED] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(forks).toEqual([4 * M, 4 * M + 45_000]) // no try is left before 5m
  expect(logs).toEqual(['beats wait for your next message: overloaded, and the cache lapses before another try'])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'beats kept failing' })
})

test('a sleep while a failed beat waits for its retry says the failure as the cause of the cold cache', async ($: Engine, on: On) => {
  const t = await setup($, on, { fork: [OVERLOADED] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(IDLE) // the beat fails; its retry is set for a minute on
  t.sleep(30 * M)
  await t.clock.advance(STEP)
  expect(t.forks).toEqual([IDLE])
  expect(t.logs.at(-1)).toBe('beats wait for your next message: beats kept failing (overloaded) until the cache went cold (1h 21m since it was last read)')
})

test('a failed beat\'s retry is drawn and saved as any beat is: the line counts down to it', async ($: Engine, on: On) => {
  let saved: { nextAt: number | null } | undefined
  on('state.set', async (_$, e, next) => {
    if ((e as { key: string }).key === 'saved') saved = (e as { value: typeof saved }).value
    return next(e)
  })
  const { clock } = await setup($, on, { settings: { interval: 3, statusHeart: 'off' }, fork: [OVERLOADED] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(saved?.nextAt).toBe(4 * M) // saved, as schedule() saves: a reload keeps it
  expect((await stateNow($)).session.nextBeat).toBe('in 1m')
  expect((await draw($, row('r1'))).join(' ')).toContain('1m')
})

test('a schedule that throws before it arms a timer tries again a minute later, rather than leaving none', async ($: Engine, on: On) => {
  const { clock, forks, breakUsage, fixUsage } = await setup($, on)
  await cmd($, 'on')
  breakUsage() // reading the lifetime fails as the turn ends
  await $.turn.complete(turn)
  fixUsage()
  await clock.advance(IDLE + STEP)
  expect(forks).toEqual([IDLE])
})

test('a five-minute cache a short sleep let lapse, short of the late mark, is cold too', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } }, 3, 1.5) // 5m30s since the turn; late only from 6m
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next message: the cache went cold (5m since it was last read)'])
})

test('a custom interval on a five-minute cache: a sleep leaves it cold, with the age said', async ($: Engine, on: On) => {
  const t = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { interval: 10 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(9 * M)
  t.sleep(10 * M)
  await t.clock.advance(STEP)
  expect(t.forks).toEqual([])
  expect(t.logs).toEqual(['beats wait for your next message: the cache went cold (20m since it was last read)'])
})

test('/cachebeat now with beating off on a cache that went cold says so, and pauses nothing', async ($: Engine, on: On) => {
  const { forks, logs, sleep } = await setup($, on)
  await $.turn.complete(turn)
  sleep(2 * 60 * M)
  expect(await cmd($, 'now')).toBe('the cache went cold (2h since it was last read); no beat sent')
  expect(forks).toEqual([])
  expect(logs).toEqual([])
  expect((await stateNow($)).session).toMatchObject({ enabled: false, paused: null })
})

test('a retry while a step is being checked leaves one chain of steps, not two', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  let t!: Awaited<ReturnType<typeof setup>>
  let release!: () => void
  const world: World = {
    fork: [err, ok],
    settings: { interval: 5 },
    during: async n => { // beat 1 is on its way: a new interval arms a chain, whose first check waits on the time
      if (n !== 1) return
      await call($, 'set', { settings: { interval: 3 } }) // the tool reschedules at once, a beat on its way or not
      t.holdNow(new Promise<void>(r => (release = r)))
      await t.clock.settle()
    },
  }
  t = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(5 * M) // beat 1 fails; its retry arms the chain the parked check must not run beside
  const before = t.afters()
  release()
  await t.clock.settle()
  expect(t.afters() - before).toBe(0) // the parked check ends; running on, it would arm a second chain beside the retry's
  await t.clock.advance(STEP)
  expect(t.forks.length).toBe(2) // the retry's beat, one minute on
})

test('usage crossing into credits before an on-time beat holds it for the limit, not as a cold cache', async ($: Engine, on: On) => {
  const world: World = { percentUsed: 10, settings: { stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(49 * M)
  world.percentUsed = 100 // usage credits from here: a five-minute cache for new requests, the one-hour cache written is still warm
  await clock.advance(2 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next message: five-hour usage limit reached'])
  expect((await stateNow($)).session.enabled).toBe(true)
})
