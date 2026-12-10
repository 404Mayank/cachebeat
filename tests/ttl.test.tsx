// The cache's lifetime and auto: how it is read, and what beats find of it.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { IDLE } from '../hooks/scheduler'
import { cmd, H, M, ok, setup, stateNow, step, TTL_CASES, turn, usage } from './harness'
import type { World } from './harness'

for (const [name, world, ttl, minutes] of TTL_CASES) {
  test(`auto reads the cache's lifetime: ${name}`, async ($: Engine, on: On) => {
    await setup($, on, world)
    const { session, cache } = await stateNow($)
    expect([cache.ttl, session.intervalMinutes]).toEqual([ttl, minutes])
  })
}

test('auto beats at 4m on a five-minute cache', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { isSubscription: false, promptCache: { ttl: '5m' } })
  expect(await cmd($, 'on')).toBe('this session: on, every 4m idle · starts after your first message')
  await $.turn.complete(turn)
  expect(await cmd($, '')).toBe('on, every 4m idle · 0 beats · next beat in 4m · cache warm, 5m left')
  await clock.advance(8 * M)
  expect(forks).toEqual([4 * M, 8 * M])
})

test('under auto, one beat the cache did not serve goes on at the hour: it was an eviction, not the lifetime', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, forks, logs } = await setup($, on, { fork: [miss, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
  expect(logs).toContain('the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on')
  expect((await stateNow($)).cache.ttl).toBe('1h')
})

test('two beats in a row the cache did not serve, its lifetime unchanged, wait for the next turn: never every 4m on an hour\'s cache', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, forks, logs } = await setup($, on, { fork: [miss, miss, miss, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
  expect(logs.at(-1)).toBe('beats wait for your next message: the cache was not served (0 read, 90,000 written), twice in a row')
  const { session, cache } = await stateNow($)
  expect([session.enabled, session.paused, session.intervalMinutes, cache.ttl]).toEqual([true, "beats aren't reaching the cache", 50, '1h'])
  await clock.advance(2 * IDLE)
  expect(forks).toHaveLength(2) // paused: nothing more is paid for
  // a turn that reads the cache starts the count again: the next miss goes on
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on')
})

test('an interval the lifetime moved is told as On stop says, as a stop is, not as Notices says', async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' }, settings: { notices: 'none', onStop: 'toast' } }
  const { logs, toasts } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  world.promptCache = { ttl: '5m' }
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '5m' }, changed: ['promptCache'] } as never)
  expect(toasts).toContain('cachebeat the cache now lasts 5 minutes: beats come every 4m')
  expect(logs.some(l => l.includes('the cache now lasts'))).toBe(false)
})

test('a miss the lifetime explains moves auto\'s interval, told as On stop says even with Notices off', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const world: World = { promptCache: { ttl: '1h' }, fork: [miss, ok], settings: { notices: 'none' } }
  const { clock, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  world.promptCache = { ttl: '5m' }
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('the cache was not served (0 read, 90,000 written): the cache now lasts 5 minutes, so beats come every 4m')
})

test('a miss the lifetime explains follows it: Claude Code now reports five minutes, so beats come every 4m, and it is said', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const world: World = { promptCache: { ttl: '1h' }, fork: [miss, miss, ok] }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  world.promptCache = { ttl: '5m' } // usage credits began paying, say
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('the cache was not served (0 read, 90,000 written): the cache now lasts 5 minutes, so beats come every 4m')
  await clock.advance(8 * M)
  expect(forks).toEqual([IDLE, IDLE + 4 * M, IDLE + 8 * M])
  expect(logs).toContain('the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on') // the miss at 54m is a first again
})

test("a miss Claude Code examined says its cause, once Claude Code's figures moved after the beat", async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const world: World = {
    promptCache: { ttl: '1h', expiresAt: H, lastMissCauses: ['ttl_expired_1h'] }, fork: [miss, miss],
    during: async n => { world.promptCache = { ttl: '1h', expiresAt: n * IDLE + H, lastMissCauses: n === 1 ? ['likely_server_side'] : ['tools_changed', 'effort_changed'] } },
  }
  const { clock, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('the cache was not served (0 read, 90,000 written; evicted by the server): it was written afresh, and beats go on')
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('beats wait for your next message: the cache was not served (0 read, 90,000 written; the prompt changed: the tools, the effort level), twice in a row')
})

test("a miss whose cause Claude Code's figures don't show as this beat's says none", async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, logs } = await setup($, on, { promptCache: { ttl: '1h', expiresAt: H, lastMissCauses: ['likely_server_side'] }, fork: [miss] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on')
})

test("a turn's write split tells the lifetime: five-minute writes alone beat every 4m, a one-hour write goes back to 50m and says so", async ($: Engine, on: On) => {
  const { clock, forks, logs, reads } = await setup($, on, { isSubscription: false })
  await cmd($, 'on')
  reads.push({ ...usage(0, 90_000), ephemeral_5m_input_tokens: 90_000, ephemeral_1h_input_tokens: 0 } as ReturnType<typeof usage>)
  await $.turn.start({ text: 'hi', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  expect((await stateNow($)).session.intervalMinutes).toBe(4)
  await clock.advance(4 * M)
  expect(forks).toEqual([4 * M])
  reads.push({ ...usage(80_000, 10_000), ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 } as ReturnType<typeof usage>)
  await $.turn.start({ text: 'and now?', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect(logs).toContain('the cache now lasts an hour: beats come every 50m')
  expect((await stateNow($)).cache.ttl).toBe('1h')
})

test('a state saved by a version that kept the five-minute finding is read without it', async ($: Engine, on: On) => {
  let isOld = false
  on('state.get', async (_$, e, next) => {
    const r = (await next(e)) as { value: { version: number; value?: Record<string, unknown> } }
    const saved = r.value.value
    return (isOld && e.key === 'saved' && saved ? { ...r, value: { ...r.value, value: { ...saved, isCacheShort: true, missed: 2 } } } : r) as never
  })
  const { clock, forks } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  isOld = true
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true }) // the update's reload
  const { session, cache } = await stateNow($)
  expect([session.intervalMinutes, cache.ttl]).toEqual([50, '1h'])
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE])
})

test('under auto with Cache gone cold set to stop, a cache gone before the hour stops beating there', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [{ ...ok, usage: usage(0, 90_000) }, ok], settings: { onCold: 'stop' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 8 * M)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('stopped: the cache was not served (0 read, 90,000 written)')
  expect((await stateNow($)).session.enabled).toBe(false)
})

test("a lifetime Claude Code reports otherwise after a turn re-arms beats at once, and says so", async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  world.promptCache = { ttl: '5m' }
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '5m' }, changed: ['promptCache'] } as never)
  expect(logs.at(-1)).toBe('the cache now lasts 5 minutes: beats come every 4m')
  await clock.advance(4 * M)
  expect(forks).toEqual([4 * M])
})
