// /model, turns that send nothing, and compaction.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { IDLE } from '../hooks/scheduler'
import { call, cmd, M, ok, onSonnet, said, setup, stateNow, SWITCH, turn, usage } from './harness'

test('after /model, beats wait for the next turn', async ($: Engine, on: On) => {
  const { clock, forks, logs, switchTo } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  expect(logs.at(-1)).toBe('beats wait for your next message: the new model has no cache yet')
  expect((await stateNow($)).session).toMatchObject({ nextBeat: 'after the next message', paused: 'the model changed' })
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
  await $.turn.complete(onSonnet)
  expect((await stateNow($)).session.paused).toBe(null)
  await clock.advance(IDLE)
  expect(forks.length).toBe(1)
})

test('after /model set to warm, the next beat writes the new model\'s cache and keeps it from there', async ($: Engine, on: On) => {
  const { clock, forks, logs, switchTo } = await setup($, on, {
    settings: { onModelSwitch: 'warm' }, fork: [{ ...ok, usage: usage(0, 90_000) }, ok],
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  expect(logs.at(-1)).toBe("the next beat writes the new model's cache")
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe("♥ warmed the new model's cache · 90k written")
  expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · next beat in 50m · cache warm, 1h left')
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
  expect(await cmd($, '')).toBe('on, every 50m idle · 1 beat · next beat in 50m · cache warm, 1h left')
})

test('a model changed with no event in between is caught when the beat comes: it waits, never forks', async ($: Engine, on: On) => {
  const { clock, forks, switchTo } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
  expect((await stateNow($)).session).toMatchObject({ paused: 'the model changed', nextBeat: 'after the next message' })
})

test('a turn that sent no request warms nothing', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await cmd($, 'on')
  const { usage: _, ...noRequest } = turn
  await $.turn.complete(noRequest)
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
})

test('commands and turns arriving together leave one beat armed', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await Promise.all([cmd($, 'global 5'), $.turn.complete(turn), cmd($, 'global 5'), call($, 'state')])
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M, 10 * M])
})

test('after a compaction between turns, beats wait for the next turn', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.session.compact({ messages: [said('user', 'hi'), said('assistant', 'ok')] } as never) // the transcript, which a session supplies
  expect(logs.at(-1)).toBe('beats wait for your next message: compaction replaced the conversation')
  expect((await stateNow($)).session.paused).toBe('compaction replaced the conversation')
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
})
