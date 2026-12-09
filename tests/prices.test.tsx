// Cache prices by model, as ratios to an input token.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { ratiosOf } from '../hooks/prices'
import { cmd, M, OPUS, setup, stateNow, turn } from './harness'

// ---- how dear a cached token is next to an input token, per model: tokens are weighed by it, never priced ----

test('ratiosOf: each model has its own read ratio, and near-identical ids do not collide', () => {
  const read = (m: string) => ratiosOf(m).read
  expect([read('claude-fable-5-1'), read('claude-fable-5'), read('claude-mythos-5-1')]).toEqual([0.025, 0.1, 0.025])
  expect([read('claude-opus-5-5'), read('claude-opus-5'), read('claude-opus-4-8')]).toEqual([0.05, 0.1, 0.1])
  expect([read('claude-sonnet-5-5'), read('claude-sonnet-5'), read('claude-sonnet-4-6')]).toEqual([0.05, 0.1, 0.1])
  expect([read('claude-haiku-5-5'), read('claude-haiku-4-5')]).toEqual([0.1, 0.1])
})

test('ratiosOf: Fable 5.2 and Mythos 5.2 are listed, from the published rates: a cache read is 0.2 of an $8 input', () => {
  for (const m of ['claude-fable-5-2', 'claude-mythos-5-2']) expect(ratiosOf(m)).toEqual({ read: 0.025, write5m: 1.25, write1h: 2, output: 5, isListed: true })
})

test('ratiosOf: writes are 1.25× input for five minutes and 2× for an hour, on every listed model', () => {
  for (const m of ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-haiku-4-5']) {
    expect(ratiosOf(m)).toMatchObject({ write5m: 1.25, write1h: 2, isListed: true })
  }
})

test('ratiosOf: a model id is matched as Claude Code writes it; any other gets the common ratios, flagged', () => {
  const common = { read: 0.1, write5m: 1.25, write1h: 2, output: 5, isListed: false }
  expect(ratiosOf('claude-opus-5-5[1m]')).toEqual(ratiosOf('claude-opus-5-5')) // the 1M-context suffix
  expect(ratiosOf('claude-opus-5-5[1m]').isListed).toBe(true)
  expect(ratiosOf('claude-fable-5-1-20261001')).toEqual(ratiosOf('claude-fable-5-1')) // a snapshot date
  expect(ratiosOf('claude-fable-5-1-20261001').read).toBe(0.025)
  expect(ratiosOf('anthropic.claude-opus-5-5')).toEqual(common) // a provider's id: its pricing is its own
  expect(ratiosOf('claude-future-9')).toEqual(common)
  expect(ratiosOf('constructor')).toEqual(common)
  expect(ratiosOf('toString')).toEqual(common)
})

test('ratiosOf: a newer model the table lacks takes its family\'s newest listed one at or below it, still flagged', () => {
  expect(ratiosOf('claude-opus-5-6')).toEqual({ ...ratiosOf('claude-opus-5-5'), isListed: false }) // 0.05, not the common 0.1
  expect(ratiosOf('claude-fable-5-3-20270101[1m]')).toEqual({ ...ratiosOf('claude-fable-5-2'), isListed: false })
  expect(ratiosOf('claude-sonnet-6')).toEqual({ ...ratiosOf('claude-sonnet-5-5'), isListed: false })
  expect(ratiosOf('claude-opus-4-10')).toEqual({ ...ratiosOf('claude-opus-4-8'), isListed: false }) // 10 after 8, not before
  expect(ratiosOf('claude-haiku-3')).toEqual({ read: 0.1, write5m: 1.25, write1h: 2, output: 5, isListed: false }) // nothing at or below it
})

test('nothing a user or Claude reads carries a dollar figure', async ($: Engine, on: On) => {
  const { clock, logs, specs } = await setup($, on, { settings: { interval: 3 }, contextTokens: 120_000 })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(logs.at(-1)).toBe('♥ cache renewed (90,000 read, 0 written)')
  const state = await stateNow($)
  expect(Object.keys(state.session)).not.toContain('lastBeatUsd')
  expect(Object.keys(state.cache)).not.toContain('recacheUsd')
  expect(JSON.stringify(specs)).not.toMatch(/usd|dollar|≈/i)
})

test('ratiosOf: output is weighed by the model\'s own output price over its input price', () => {
  expect([ratiosOf(OPUS).output, ratiosOf('unlisted').output]).toEqual([5, 5]) // the test model's own, and the common one
})
