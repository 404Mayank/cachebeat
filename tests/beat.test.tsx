// One beat: when its count starts, its claim against a second beat, and what its answer comes to.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { classifyBeat, missOutcome } from '../hooks/beat'
import type { BeatContext, Fork } from '../hooks/beat'
import { IDLE, RETRY } from '../hooks/scheduler'
import { cmd, draw, M, ok, row, secondTurn, setup, stateNow, step, SWITCH, turn, usage } from './harness'
import type { World } from './harness'

test('a beat counts from when the last request was sent, not when its answer ended', async ($: Engine, on: On) => {
  const { clock, forks, lengths } = await setup($, on, { settings: { interval: 3 } })
  await secondTurn($)
  lengths.push(2 * M) // sent at 0, answered at 2m
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect((await stateNow($)).session.nextBeat).toBe('in 1m')
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M]) // not 5m
})

test('of several requests in a turn, the last one sent counts', async ($: Engine, on: On) => {
  const { clock, forks, lengths } = await setup($, on, { settings: { interval: 3 } })
  await secondTurn($)
  lengths.push(1 * M, 2 * M)
  await step($, 't2', 0) // 0 to 1m
  await clock.advance(30_000) // a tool runs
  await step($, 't2', 1) // sent at 1m 30s, answered at 3m 30s
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(2 * M)
  expect(forks).toEqual([4 * M + 30_000]) // not 6m 30s
})

test('a turn gone quiet beats an interval after its last request was sent', async ($: Engine, on: On) => {
  const { clock, forks, prompts, lengths } = await setup($, on, { settings: { interval: 3 } })
  await secondTurn($)
  lengths.push(2 * M)
  await step($, 't2', 0) // sent at 0, answered at 2m; then a long tool run
  await clock.advance(1 * M)
  expect(forks).toEqual([3 * M]) // not 5m
  expect(prompts[0]).toStartWith('[cachebeat] Automated prompt cache keep-alive, not a message from the user. The request above')
})

test('an answer longer than the interval but within the cache\'s lifetime gets its beat at once, in time', async ($: Engine, on: On) => {
  const { clock, forks, logs, lengths } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await secondTurn($)
  lengths.push(4.5 * M) // the five-minute cache's 4m interval passes while the answer streams
  await step($, 't2', 0)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', minutesLeft: 0 }) // 30s left
  await clock.settle()
  expect(forks).toEqual([4.5 * M]) // the moment it ends, before the cache lapses at 5m
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(4 * M)
  expect(forks).toEqual([4.5 * M, 8.5 * M])
  expect(logs.some(l => l.includes('cold') || l.includes('not served'))).toBe(false)
})

test('an answer longer than the cache\'s lifetime leaves it cold: said once, and beats wait for the next message', async ($: Engine, on: On) => {
  const { clock, forks, logs, lengths } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { statusHeart: 'off', showTokens: false } })
  await secondTurn($)
  lengths.push(6 * M) // the cache read at its start lapsed at 5m, while the answer still streamed
  await step($, 't2', 0)
  await clock.settle()
  await $.turn.complete({ ...turn, turnId: 't2' }) // its end doesn't make the cache warm again
  await clock.advance(20 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next message: the cache went cold (6m since it was last read)'])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'the cache went cold' })
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ cache went cold · beats start again on your next message'])
})

test('an answer longer than the cache\'s lifetime, with Cache gone cold set to stop, switches it off', async ($: Engine, on: On) => {
  const { clock, forks, logs, lengths } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { onCold: 'stop' } })
  await secondTurn($)
  lengths.push(6 * M)
  await step($, 't2', 0)
  await clock.settle()
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(20 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['stopped: the cache went cold (6m since it was last read)'])
  expect((await stateNow($)).session.enabled).toBe(false)
})

// a fork's answer taking time: the wall clock jumps (`sleep`), and the kit's timers, which can't be moved from inside
// a beat's own timer, keep their time, as `forks` records it
test('a beat counts from when it was sent, however long it takes to answer', async ($: Engine, on: On) => {
  const t = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) t.sleep(1 * M) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(5 * M)
  expect(t.forks).toEqual([3 * M, 5 * M]) // sent at 3m, answered at 4m; the next at 6m on the wall, not 7m
})

test('a beat warming a new model counts from when it was sent, however long it takes to answer', async ($: Engine, on: On) => {
  const t = await setup($, on, {
    settings: { onModelSwitch: 'warm', interval: 3 }, fork: [{ ...ok, usage: usage(0, 90_000) }, ok],
    during: async n => { if (n === 1) t.sleep(1 * M) },
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  t.switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await t.clock.advance(5 * M)
  expect(t.logs).toContain("♥ warmed the new model's cache · 90k written")
  expect(t.forks).toEqual([3 * M, 5 * M]) // sent at 3m, answered at 4m; the next at 6m on the wall, not 7m
})

test('a beat finding the cache gone counts from when it was sent, however long it takes to answer', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const t = await setup($, on, { promptCache: { ttl: '5m' }, fork: [miss, ok], during: async n => { if (n === 1) t.sleep(1 * M) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(8 * M)
  expect(t.forks).toEqual([4 * M, 7 * M]) // sent at 4m, answered at 5m on the wall; the next at 8m on the wall (7m less the sleep), not 9m
})

test('a beat answered after a request sent later than it keeps the later one', async ($: Engine, on: On) => {
  const t = await setup($, on, { settings: { interval: 3 }, during: async n => {
    if (n !== 1) return
    await $.turn.start({ text: 'hi', turnId: 't2' })
    t.sleep(30_000)
    await step($, 't2', 0) // sent at 3m 30s, while the beat sent at 3m is on its way
    await $.turn.complete({ ...turn, turnId: 't2' })
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(5.5 * M)
  expect(t.forks).toEqual([3 * M]) // not 6m on the wall: the request at 3m 30s read the cache later
  await t.clock.advance(30_000)
  expect(t.forks).toEqual([3 * M, 6 * M]) // 6m 30s on the wall
})

test('a turn whose requests cachebeat didn\'t see counts from the turn\'s start', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await clock.advance(10 * M)
  await $.turn.complete({ ...turn, durationMs: 2 * M }) // begun at 8m, before cachebeat saw it
  await clock.advance(3 * M)
  expect(forks).toEqual([11 * M]) // not 13m
})

test('a turn ending while the beat its long last answer brought is on its way sends no second beat', async ($: Engine, on: On) => {
  let release!: () => void
  const t = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, during: async n => { if (n === 1) await new Promise<void>(r => (release = r)) } })
  await secondTurn($)
  t.lengths.push(4.5 * M) // sent at 0, answered at 4m 30s: a beat is due at once
  await step($, 't2', 0)
  await t.clock.settle() // it forks mid-turn, and is held on its way
  await $.turn.complete({ ...turn, turnId: 't2' }) // the stamp stays at 0: a beat is due at once again
  await t.clock.settle()
  expect(t.forks).toEqual([4.5 * M])
  release()
  await t.clock.settle()
  expect(t.forks).toEqual([4.5 * M])
  expect(t.logs.filter(l => l.startsWith('♥ kept warm ·'))).toHaveLength(1)
  expect((await stateNow($)).session.beats).toBe(1)
})

test('a beat that fails while later requests came due, and were dropped as it ran, leaves the next beat to the one that warmed', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  let release!: () => void
  const t = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [err, ok], during: async n => { if (n === 1) await new Promise<void>(r => (release = r)) } })
  await secondTurn($)
  t.lengths.push(4.5 * M, 4.5 * M)
  await step($, 't2', 0) // sent at 0, answered at 4m 30s: a beat is due at once
  await t.clock.settle() // it forks mid-turn, and is held on its way (the API overloaded, retrying)
  await step($, 't2', 1) // sent at 4m 30s, answered at 9m: its beat is due at once, and the guard drops it
  await $.turn.complete({ ...turn, turnId: 't2' }) // due at once again, dropped again
  await t.clock.settle()
  release() // the held beat fails, overloaded; a request since warmed the cache
  await t.clock.settle()
  expect(t.forks).toEqual([4.5 * M, 9 * M]) // the beat it left is sent from that request, at once
  await t.clock.advance(8 * M)
  expect(t.forks).toEqual([4.5 * M, 9 * M, 13 * M, 17 * M]) // and every 4m after
})

test('/cachebeat now while a beat is on its way sends no second one', async ($: Engine, on: On) => {
  let said = ''
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) said = (await cmd($, 'now'))! } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(said).toBe('a beat is on its way; the next counts from it')
})

test('a timer beat and /cachebeat now that both enter while the first is parked in its checks send one fork', async ($: Engine, on: On) => {
  const { clock, forks, holdNow } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * M)
  let release!: () => void
  holdNow(new Promise<void>(r => (release = r)))
  const manual = cmd($, 'now') // enters beat() and waits on the time: no fork yet, and `beating` not yet set
  await clock.settle()
  await clock.advance(M) // the timer's beat comes due and enters beat() beside it
  expect(forks).toEqual([])
  release()
  expect(await manual).toBe('♥ kept warm · 90k read, 0 written')
  await clock.settle()
  expect(forks.length).toBe(1) // both passing the guard would have forked twice
  await clock.advance(3 * M)
  expect(forks.length).toBe(2) // and the next beat counts from the one that went
})

test('a timer beat dropped for /cachebeat now\'s claim is not lost when that beat throws: the next try comes a minute on', async ($: Engine, on: On) => {
  const world: World = { settings: { interval: 3 } }
  const { clock, forks, holdNow } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * M)
  let release!: () => void
  holdNow(new Promise<void>(r => (release = r)))
  const manual = cmd($, 'now') // holds the claim, parked on the time
  await clock.settle()
  await clock.advance(M) // the timer's beat comes due, finds the claim, and its chain ends
  world.modelError = 'no model'
  release()
  await expect(manual).rejects.toThrow() // the manual beat throws before its fork
  world.modelError = undefined
  expect((await stateNow($)).session.nextBeat).toBe('in 1m') // not "due now" forever
  await clock.advance(RETRY)
  expect(forks).toEqual([4 * M])
})

test('a beat that fails before its fork leaves the next one free to go', async ($: Engine, on: On) => {
  const world: World = { settings: { interval: 3 } }
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(M)
  world.modelError = 'no model'
  await expect(cmd($, 'now')).rejects.toThrow() // the command's hook is skipped for it
  world.modelError = undefined
  expect(await cmd($, 'now')).toBe('♥ kept warm · 90k read, 0 written') // a claim left behind would answer "a beat is on its way"
  expect(forks.length).toBe(1)
})

test('a beat check that throws is said once and tried again a minute later, not left with no timer', async ($: Engine, on: On) => {
  const world: World = { settings: { interval: 3 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  world.modelError = 'no model'
  await clock.advance(3 * M + 2 * RETRY)
  expect(forks).toEqual([])
  const said = logs.filter(l => l.includes('failed'))
  expect(said).toHaveLength(1) // once, though it failed at every try
  expect(said[0]).toMatch(/^a beat check failed \(.+\); trying again in a minute$/)
  world.modelError = undefined
  await clock.advance(RETRY)
  expect(forks).toEqual([3 * M + 3 * RETRY])
})

test("a beat finishing after a newer one has entered leaves that one's claim alone", async ($: Engine, on: On) => {
  let t!: Awaited<ReturnType<typeof setup>>
  let release!: () => void
  let parked!: () => void
  const isParked = new Promise<void>(r => (parked = r))
  const world: World = {
    settings: { interval: 3 },
    during: async n => {
      if (n === 1) t.holdNow(new Promise<void>(r => (release = r)), 1) // beat 1's second read of the time once answered (the first, when it was answered, is before the claim ends) waits
      if (n === 2) { parked(); await new Promise<void>(() => {}) } // beat 2 is on its way, and stays so
    },
  }
  t = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(2 * M)
  const first = cmd($, 'now') // answered; its schedule() waits on the time, the claim already let go
  await t.clock.settle()
  void cmd($, 'now').catch(() => {}) // a newer beat holds the claim, on its way; the engine's end rejects its parked promise
  await isParked
  release() // beat 1 ends while beat 2 holds the claim
  await first
  expect(await cmd($, 'now')).toBe('a beat is on its way; the next counts from it') // letting go of beat 2's claim would send a third
  expect(t.forks.length).toBe(2)
})

test('a beat stamps its warmth before its claim ends: /cachebeat now meanwhile finds it on its way, not a cold cache', async ($: Engine, on: On) => {
  // found in review of a draft that read the answer's time after letting go of the claim
  let t!: Awaited<ReturnType<typeof setup>>
  let open!: () => void
  const world: World = {
    env: { FORCE_PROMPT_CACHING_5M: '1' },
    during: async n => { if (n === 1) t.holdNow(new Promise<void>(r => (open = r))) }, // the time read once it is answered waits
  }
  t = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(4 * M - 1_000)
  void t.clock.advance(1_000)
  // the beat is answered, and its read of the time waits: a moment of real time lets the engine's hops run
  await new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 100))
  expect(t.forks).toEqual([4 * M])
  expect(await cmd($, 'now')).toBe('a beat is on its way; the next counts from it')
  open()
  await t.clock.settle()
  expect((await stateNow($)).session.paused).toBe(null)
})

test('a turn whose end was skipped leaves the next turn its own start, if none of its requests are seen', async ($: Engine, on: On) => {
  // an end that isn't the running turn's, arriving while a beat is on its way, is passed by (as after a reload)
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) await $.turn.complete({ ...turn, turnId: 'x' }) } })
  await secondTurn($)
  await step($, 't2', 0) // sent and answered at 0; t2's own end never comes
  await clock.advance(10 * M) // its quiet stretch beats at 3m, 6m and 9m
  await $.turn.start({ text: 'next', turnId: 't3' })
  await clock.advance(2 * M)
  await $.turn.complete({ ...turn, turnId: 't3', durationMs: 2 * M }) // begun at 10m, none of its requests seen
  await clock.advance(1 * M)
  expect(forks).toEqual([3 * M, 6 * M, 9 * M, 13 * M]) // not at 12m: t3 counts from its start
})

// ---- classifyBeat: what a beat's answer comes to, with nothing done about it ----

/** An idle beat on the model the cache was warmed on, after a later turn, the cache read 50m ago. */
const IDLE_BEAT: BeatContext = { isStale: false, isEnabled: true, retries: 0, wasIdle: true, wasFirst: false, wasCached: 90_000, isNewModel: false, since: 50 * M }
const failed = (more: Record<string, unknown>) => ({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0), ...more }) as unknown as Fork
const answered = (read: number, wrote: number) => ({ ...ok, usage: usage(read, wrote) }) as unknown as Fork

test('classifyBeat: an answer read from the cache renews it; one after /clear or /resume is set aside, whatever it says', () => {
  expect(classifyBeat(answered(90_000, 10), IDLE_BEAT)).toEqual({ kind: 'renewed', got: 90_000, wrote: 10 })
  expect(classifyBeat(answered(90_000, 10), { ...IDLE_BEAT, isStale: true })).toMatchObject({ kind: 'stale' })
  expect(classifyBeat(failed({ reason: 'nothing-to-fork' }), { ...IDLE_BEAT, isStale: true })).toMatchObject({ kind: 'stale' })
  // an empty reply read the cache all the same
  expect(classifyBeat({ isAnswered: false, reason: 'empty-reply', usage: usage(90_000, 0) } as unknown as Fork, IDLE_BEAT).kind).toBe('renewed')
})

test('classifyBeat: failures stop, wait for the next turn, or retry, as the error says', () => {
  expect(classifyBeat(failed({ reason: 'nothing-to-fork' }), IDLE_BEAT)).toEqual({ kind: 'stop', why: 'nothing to keep warm' })
  expect(classifyBeat(failed({ status: 429, error: 'rate_limit' }), IDLE_BEAT)).toEqual({ kind: 'limited' })
  expect(classifyBeat(failed({ status: 401, error: 'authentication_failed' }), IDLE_BEAT)).toEqual({ kind: 'stop', why: 'API error (authentication_failed)' })
  expect(classifyBeat(failed({ status: 400, error: 'invalid_request' }), IDLE_BEAT)).toEqual({ kind: 'refused', said: 'the API refused the beat (400 invalid_request)' })
  // read before it failed: kept warm, and not retried
  expect(classifyBeat(failed({ usage: usage(90_000, 0) }), IDLE_BEAT)).toEqual({ kind: 'read-then-failed', label: 'overloaded', read: 90_000, wrote: 0 })
  expect(classifyBeat(failed({}), IDLE_BEAT)).toEqual({ kind: 'retry', label: 'overloaded' })
  expect(classifyBeat(failed({ error: 'unknown', status: 408 }), IDLE_BEAT)).toEqual({ kind: 'retry', label: 'unknown' })
  expect(classifyBeat(failed({ reason: 'aborted', error: undefined, status: undefined }), IDLE_BEAT).kind).toBe('retry')
  // the fourth failure in a row waits for the next turn; while off, nothing counts the retries
  expect(classifyBeat(failed({}), { ...IDLE_BEAT, retries: 2 }).kind).toBe('retry')
  expect(classifyBeat(failed({}), { ...IDLE_BEAT, retries: 3 })).toEqual({ kind: 'failing', said: 'overloaded 4 times in a row' })
  expect(classifyBeat(failed({}), { ...IDLE_BEAT, retries: 3, isEnabled: false }).kind).toBe('retry')
})

test('classifyBeat: out of reach after the first turn, a new model\'s cache written, a lapsed cache not served', () => {
  // within five minutes of the first turn's request the cache can't have lapsed: what it wrote, it couldn't reach
  const first = { ...IDLE_BEAT, wasFirst: true, since: 2 * M }
  expect(classifyBeat(answered(5_000, 85_000), first)).toEqual({ kind: 'out-of-reach', got: 5_000, wrote: 85_000 })
  expect(classifyBeat(answered(5_000, 85_000), { ...first, since: 50 * M }).kind).toBe('not-served')
  // on a new model the write is that model's cache, not a cache out of reach
  expect(classifyBeat(answered(5_000, 85_000), { ...first, isNewModel: true })).toEqual({ kind: 'new-model', got: 5_000, wrote: 85_000 })
  expect(classifyBeat(answered(5_000, 85_000), IDLE_BEAT)).toEqual({ kind: 'not-served', got: 5_000, wrote: 85_000 })
  // mid-turn, writing more than it read is the turn's own growth
  expect(classifyBeat(answered(5_000, 85_000), { ...IDLE_BEAT, wasIdle: false }).kind).toBe('renewed')
})

test('missOutcome: stop on cold stops; a set interval outliving the cache stops; a changed lifetime retimes; else one miss goes on and a second pauses', () => {
  const miss = { onCold: 'wait', missed: 1, before: '1h', after: '1h', outlives: false } as const
  expect(missOutcome({ ...miss, onCold: 'stop' })).toBe('stop')
  expect(missOutcome({ ...miss, outlives: true })).toBe('outlives')
  expect(missOutcome({ ...miss, after: '5m' })).toBe('retimed')
  expect(missOutcome({ ...miss, missed: 2, after: '5m' })).toBe('retimed') // explained: not a second miss
  expect(missOutcome(miss)).toBe('go-on')
  expect(missOutcome({ ...miss, missed: 2 })).toBe('pause') // never every 4m on an hour's cache
  expect(missOutcome({ ...miss, missed: 2, before: '5m', after: '5m' })).toBe('pause')
})
