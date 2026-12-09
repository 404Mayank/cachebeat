// The cache's lifetime and auto: how it is read, and what beats find of it.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { IDLE } from '../hooks/scheduler'
import { cmd, M, ok, setup, stateNow, step, TTL_CASES, turn, usage } from './harness'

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

test('under auto, two beats in a row the cache did not serve beat every 4m from there, and two more misses wait for the next turn', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, forks, logs } = await setup($, on, { fork: [miss, miss, ok, miss, miss] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(logs.at(-1)).toBe("the cache was not served (0 read, 90,000 written) again: this session's cache lasts 5 minutes, so beats come every 4m")
  expect(await cmd($, '')).toBe('on, every 4m idle · 0 beats · next beat in 4m · cache warm, 5m left')
  expect((await stateNow($)).cache.ttl).toBe('5m')
  await clock.advance(12 * M)
  expect(forks).toEqual([IDLE, 2 * IDLE, 2 * IDLE + 4 * M, 2 * IDLE + 8 * M, 2 * IDLE + 12 * M])
  expect(logs.at(-1)).toBe('beats wait for your next turn: the cache was not served (0 read, 90,000 written)')
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('a request reading the whole cache past five minutes undoes the five-minute finding', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, logs } = await setup($, on, { fork: [miss, miss] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect((await stateNow($)).cache.ttl).toBe('5m')
  await cmd($, 'off')
  await clock.advance(20 * M) // no beats, and the whole cache read 20m on
  await $.turn.start({ text: 'and now?', turnId: 't2' })
  await step($, 't2', 0)
  expect(logs.at(-1)).toBe('the cache outlasted 5 minutes: beats go back to every 50m')
  expect((await stateNow($)).cache.ttl).toBe('1h')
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
