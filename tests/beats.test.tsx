// Beating: the commands, the interval, when beats come, and when they stop, retry or wait.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { fullWindow, isSameLimit, limitOf } from '../hooks/beat'
import { FAILING, LIMITED, ON_NEW_CONVERSATION, reset, rt } from '../hooks/runtime'
import { DEADLINE, IDLE, RETRY, RETRY_MARGIN } from '../hooks/scheduler'
import { DEFAULTS } from '../hooks/settings'
import { clockText } from '../hooks/text'
import { cmd, draw, HINT, M, ok, OPUS, row, said, setup, stateNow, step, stored, SWITCH, turn, usage } from './harness'
import type { World } from './harness'

test('off by default: no beats', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await $.turn.complete(turn)
  await clock.advance(IDLE * 3)
  expect(forks.length).toBe(0)
})

test('commands answer for the state they find', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await cmd($, 'off')).toBe('this session: already off')
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · starts after your first message')
  expect(await cmd($, 'on')).toBe('this session: already on, every 50m idle · starts after your first message')
  expect(await cmd($, 'off')).toBe('this session: off')
  expect(await cmd($, 'bogus')).toBe('didn\'t understand "bogus" · /cachebeat help lists the commands')
})

test('a global default on starts a new session beating', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { defaultOn: true, interval: 5 } })
  await $.turn.complete(turn)
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
})

test('global on sets the default and turns this session on; global off the reverse', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await cmd($, 'global')).toBe('all folders: New sessions start off, Beat after idle auto · usage: /cachebeat global on|off|<minutes>|auto')
  expect(await cmd($, 'global on')).toBe('all folders: new sessions start on · this session: now on, every 50m idle')
  expect(stored(store).defaultOn).toBe(true)
  expect(await cmd($, 'global off')).toBe('all folders: new sessions start off · this session: now off')
  expect(stored(store).defaultOn).toBe(false)
})

test('global and local minutes keep to the menu\'s range, take a unit, and auto, and an out-of-range number changes nothing', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await cmd($, 'global 90')).toBe('nothing changed: Beat after idle takes 1–55 minutes, or auto, not "90"')
  expect(await cmd($, 'local 0')).toBe('nothing changed: Beat after idle takes 1–55 minutes, or auto, not "0"')
  expect(store.get('folders')).toBeUndefined()
  expect(stored(store).interval).toBe('auto')
  expect(await cmd($, 'local 30m')).toContain('): every 30m idle')
  expect(await cmd($, 'global 20')).toStartWith('all folders: every 20m idle')
  expect(stored(store).interval).toBe(20)
  expect(await cmd($, 'global auto')).toStartWith('all folders: auto, every 50m idle')
  expect(stored(store).interval).toBe('auto')
})

test('global minutes set the interval for all folders, which this session follows', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { intervalScope: 'global' } as never }) // 0.7's "the default" is gone
  await cmd($, 'on')
  expect(stored(store).interval).toBe('auto')
  await $.turn.complete(turn)
  expect(await cmd($, 'global 9')).toBe('all folders: every 9m idle · this session: on')
  expect(stored(store).interval).toBe(9)
  expect(await cmd($, '')).toBe('on, every 9m idle · 0 beats · next beat in 9m · cache warm, 1h left')
  expect(store.get('settings')).toEqual({ interval: 9 })
})

test('on mid-idle beats at lastTurn + IDLE, then every IDLE', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · next beat in 40m')
  await clock.advance(40 * M)
  expect(forks).toEqual([IDLE])
  await clock.advance(IDLE)
  expect(forks.length).toBe(2)
  expect(await cmd($, '')).toBe('on, every 50m idle · 2 beats · next beat in 50m · cache warm, 1h left')
})

test('now sends nothing when no request has cached anything yet: a first turn stopped before it sent one', async ($: Engine, on: On) => {
  const { forks, logs } = await setup($, on)
  await cmd($, 'on')
  const { usage: _, ...unsent } = turn
  await $.turn.complete(unsent) // interrupted before its first request: nothing cached
  expect(await cmd($, 'now')).toBe('nothing to keep warm yet: beats start after your next message')
  expect(forks).toEqual([])
  expect(logs.filter(l => l.startsWith('stopped'))).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('now on a session that is off never announces a stop: it was never on', async ($: Engine, on: On) => {
  const { clock, logs, toasts } = await setup($, on, { settings: { onStop: 'both' } })
  await $.turn.complete(turn)
  await clock.advance(9 * 60 * M) // past Stop after idle, and past the cache's hour
  expect(await cmd($, 'now')).toBe('the cache went cold (9h since it was last read); no beat sent')
  expect([...logs, ...toasts].filter(l => l.includes('stopped'))).toEqual([])
})

test('a new conversation never beats before its first message, on from the start or turned on', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { defaultOn: true } })
  expect(await cmd($, 'on')).toBe('this session: already on, every 50m idle · starts after your first message')
  expect(await cmd($, 'now')).toBe('nothing to keep warm yet: beats start after your first message')
  await clock.advance(3 * 60 * M)
  expect(forks).toEqual([])
  expect((await stateNow($)).session.nextBeat).toBe('after the first message')
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } }) // and a /clear's new one
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await clock.advance(3 * 60 * M)
  expect(forks).toEqual([])
  expect((await stateNow($)).session.nextBeat).toBe('after the first message')
})

test('now beats at once and reschedules from it', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 5 } })
  await cmd($, 'on')
  expect(await cmd($, 'now')).toBe('nothing to keep warm yet: beats start after your first message')
  expect(await cmd($, '')).toContain('on, every 5m idle')
  await $.turn.complete(turn)
  await clock.advance(2 * M)
  expect(await cmd($, 'now')).toBe('♥ kept warm · 90k read, 0 written')
  await clock.advance(5 * M)
  expect(forks).toEqual([2 * M, 7 * M])
})

test('a new interval reschedules from the last cache read', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await $.turn.complete(turn)
  await cmd($, 'on')
  await clock.advance(3 * M) // beat 1 at 3
  await cmd($, 'global 4')
  expect(await cmd($, '')).toBe('on, every 4m idle · 1 beat · next beat in 4m · cache warm, 1h left')
  await clock.advance(4 * M)
  expect(forks).toEqual([3 * M, 7 * M])
})

test('turned on within the hour after a turn but past the interval, it beats at once', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(await cmd($, 'on')).toBe('this session: on, every 3m idle · next beat due now')
  await clock.settle()
  expect(forks).toEqual([10 * M])
})

test('off, a new turn and a subagent turn each keep it from beating', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await cmd($, 'off')
  await clock.advance(IDLE * 2)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await clock.advance(IDLE * 2)
  await $.turn.complete({ ...turn, agentId: 'sub' })
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
})

test('one status line, under the latest turn: counts the session\'s beats and down to the next', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { settings: { interval: 3, statusHeart: 'off', showTokens: false } }) // a still heart, no tokens: the countdown is what's checked
  await cmd($, 'on')
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 3m']) // no beat yet
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · next in 3m'])
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×2 · next in 3m'])
  expect(logs).toEqual([]) // the row carries it, no log lines

  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  expect(await draw($, row('r2'))).toEqual(['engine', '♥ cache kept warm ×2 · next in 3m']) // moved, still counting
  expect(await draw($, row('r1'))).toEqual(['engine'])
})

test('the beat line goes after a blank line, or nowhere; with the tokens kept', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3, statusLine: 'spaced', showTokens: true } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, row('r1'))
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · 90k cached · next in 3m'])
  const ui = await $.ui.mount(row('r1'))
  expect((await ui.findAll({ type: 'Box' })).some(b => b.props?.marginTop === 1 && b.text?.includes('kept warm'))).toBe(true)
  await ui.unmount()

  store.set('settings', { ...DEFAULTS, statusLine: 'off' })
  await $.turn.start({ text: 'hi', turnId: 't3' })
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine'])
})

test('a /clear starts the count afresh, still on at the same interval', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(await cmd($, '')).toBe('on, every 3m idle · 1 beat · next beat in 3m · cache warm, 1h left')
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your first message')
  await clock.advance(10 * M)
  expect(forks).toHaveLength(1) // nothing to fork until the new conversation has a turn
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toHaveLength(2)
})

test('after /clear the prompt heart waits for the first message, as on a fresh session, though the drawn state went with the old id', async ($: Engine, on: On) => {
  // Claude Code keeps the drawn state by session id, and /clear moves to a new one: what the hand-over drew is the conversation
  // left behind's, and the new id's starts empty. Here the pulse it drew is lost the same way
  let isHandingOver = false
  on('state.set', { plugin: 'cachebeat', key: 'pulse' }, (_$, e, next) => next(isHandingOver ? { ...e, value: 'hidden' } : e))
  const { tails } = await setup($, on, { settings: { heartAnimate: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  isHandingOver = true
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  isHandingOver = false
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await draw($, HINT)
  expect(tails.at(-1)).toBeDefined() // the heart, still: beats wait for the first message
  expect((await stateNow($)).session).toMatchObject({ enabled: true, nextBeat: 'after the first message' })
})

test('with no closing row seen, a beat logs a line instead', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(logs).toEqual(['♥ kept warm · 90k read, 0 written'])
})

test('a beat can log and toast both, closing row or not', async ($: Engine, on: On) => {
  const { clock, logs, toasts } = await setup($, on, { settings: { interval: 3, onBeat: 'both' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, row('r1'))
  await clock.advance(3 * M)
  expect(logs).toEqual(['♥ kept warm · 90k read, 0 written'])
  expect(toasts).toEqual(['♥ kept warm · 90k read, 0 written'])
})

test('a usage limit past Stop at usage stops beating without forking, and a stop can log and toast both', async ($: Engine, on: On) => {
  const { clock, forks, logs, toasts } = await setup($, on, { percentUsed: 99, settings: { onStop: 'both', stopAtUsage: 95 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([])
  expect(logs).toEqual(['stopped: five-hour usage at 99%, past 95%'])
  expect(toasts).toEqual(['cachebeat stopped: five-hour usage at 99%, past 95%'])
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('Notices on toast: a small chat\'s skip is a toast, not a line', async ($: Engine, on: On) => {
  const { logs, toasts } = await setup($, on, { contextTokens: 8_000, settings: { skipSmall: true, interval: 3, notices: 'toast' } })
  await $.turn.complete(turn)
  await cmd($, 'on')
  expect(toasts).toEqual(['cachebeat beats will skip: this chat is 8k tokens, under your 20k minimum'])
  expect(logs).toEqual([])
})

test('Notices on both: the new model\'s cache is told as a line and a toast, before and after the beat writes it', async ($: Engine, on: On) => {
  const { clock, logs, toasts, switchTo } = await setup($, on, {
    settings: { onModelSwitch: 'warm', notices: 'both' }, fork: [{ ...ok, usage: usage(0, 90_000) }],
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(IDLE)
  const said = ["the next beat writes the new model's cache", "♥ warmed the new model's cache · 90k written"]
  expect(logs).toEqual(said)
  expect(toasts).toEqual([`cachebeat ${said[0]}`, said[1]]) // the heart's line reads as a beat's toast
})

test('Notices on none: beats wait for a new model and go on after a switch back, and nothing says so', async ($: Engine, on: On) => {
  const { clock, logs, toasts, switchTo } = await setup($, on, { settings: { notices: 'none' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(2000)
  expect((await stateNow($)).session.paused).toBe('the model changed')
  switchTo(OPUS)
  await $.classic.PostModelSwitch({ ...SWITCH, from_model: 'claude-sonnet-5-5', to_model: OPUS })
  await clock.advance(2000)
  expect((await stateNow($)).session.paused).toBe(null)
  expect([...logs, ...toasts]).toEqual([])
})

test('Notices, not On stop, tells of a missed beat and of beats waiting after a second', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, logs, toasts } = await setup($, on, { fork: [miss, miss, ok], settings: { onStop: 'none', notices: 'toast' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(logs).toEqual([])
  expect(toasts).toEqual([
    'cachebeat the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on',
    'cachebeat beats wait for your next message: the cache was not served (0 read, 90,000 written), twice in a row',
  ])
})

test('Notices on none: a resumed conversation comes back without its line', async ($: Engine, on: On) => {
  const { clock, logs, toasts } = await setup($, on, { settings: { defaultOn: true, notices: 'none' }, chat: [said('user', 'hi'), said('assistant', 'ok')] })
  await clock.advance(1000)
  expect((await stateNow($)).session.paused).toBe('this conversation was resumed')
  expect([...logs, ...toasts]).toEqual([])
})

test('at a fixed interval under the cache\'s lifetime, a miss goes on as under auto, and a second waits for the next turn', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, forks, logs } = await setup($, on, { fork: [miss, miss, ok], settings: { interval: 30 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(30 * M)
  expect(logs.at(-1)).toBe('the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on')
  await clock.advance(30 * M)
  expect(forks).toEqual([30 * M, 60 * M])
  expect(logs.at(-1)).toBe('beats wait for your next message: the cache was not served (0 read, 90,000 written), twice in a row')
  await clock.advance(2 * IDLE)
  expect(forks).toHaveLength(2)
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('a fixed interval that outlives the cache still stops at a miss: every beat would write it all', async ($: Engine, on: On) => {
  // Claude Code reports five minutes from the beat's own request on: the miss is read by it
  const world: World = { promptCache: { ttl: '1h' }, fork: [{ ...ok, usage: usage(0, 90_000) }], settings: { interval: 10 }, during: async () => { world.promptCache = { ttl: '5m' } } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([10 * M])
  expect(logs.at(-1)).toBe("stopped: beating every 10m outlasts this session's 5m cache; set Beat after idle under 5m, or to auto")
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('stops at the deadline after the last real turn', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(DEADLINE + IDLE * 2)
  expect(forks.length).toBe(Math.ceil(DEADLINE / IDLE) - 1)
  expect(logs.at(-1)).toBe('stopped: 8h since your last message')
})

test('the deadline is a setting, and a stop can toast', async ($: Engine, on: On) => {
  const { clock, forks, logs, toasts } = await setup($, on, { settings: { interval: 20, stopAfterHours: 1, onStop: 'toast' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * 60 * M)
  expect(forks).toEqual([20 * M, 40 * M])
  expect(logs.filter(l => l.startsWith('stopped'))).toEqual([])
  expect(toasts).toEqual(['cachebeat stopped: 1h since your last message'])
})

test('stops at the usage threshold set', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { percentUsed: 92, settings: { stopAtUsage: 90 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks.length).toBe(0)
  expect(logs.at(-1)).toBe('stopped: five-hour usage at 92%, past 90%')
})

test('under the minimum context it says beats will skip, once, and arms when a turn grows it', async ($: Engine, on: On) => {
  const world = { contextTokens: 8_000, settings: { skipSmall: true, interval: 3 } }
  const { clock, forks, logs } = await setup($, on, world)
  await $.turn.complete(turn)
  expect(await cmd($, 'on')).toBe('this session: on, every 3m idle · beats skip: this chat is 8k tokens, under your 20k minimum')
  expect(logs).toEqual(['beats will skip: this chat is 8k tokens, under your 20k minimum'])
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ beats skip · this chat is 8k tokens, under your 20k minimum'])
  expect(logs).toHaveLength(1) // said once, not every turn
  await clock.advance(10 * M)
  expect(forks).toEqual([])

  world.contextTokens = 30_000
  await $.turn.start({ text: 'more', turnId: 't3' })
  await $.turn.complete(turn)
  expect(await draw($, row('r2'))).toEqual(['engine', '♡ next beat in 3m'])
  expect(await draw($, row('r1'))).toEqual(['engine'])
  await clock.advance(3 * M)
  expect(forks).toHaveLength(1)
})

test('the chat\'s size counts the last reply, which a beat reads too', async ($: Engine, on: On) => {
  // the window counts the last prompt: 45k; with its 6k answer the chat is 51k, over a 50k minimum
  const reply = (output: number) => ({ input_tokens: 1_000, output_tokens: output, cache_read_input_tokens: 44_000, cache_creation_input_tokens: 0 })
  const world = { contextTokens: 45_000, lastUsage: reply(6_000), settings: { skipSmall: true, skipSmallTokens: 50_000 } }
  const { logs } = await setup($, on, world)
  await $.turn.complete(turn)
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · next beat in 50m')
  world.lastUsage = reply(4_000) // 49k
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  expect(logs).toEqual(['beats will skip: this chat is 49k tokens, under your 50k minimum'])
})

const LIMIT = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: usage(0, 0) }
const at = (ms: number) => new Date(ms).toISOString()
const refusedTurn = { ...turn, usage: undefined } // the API refused its request: nothing read, nothing cached

// a 429 with no usage window used up: an API key's rate limit (no windows at all), or one that clears by itself
for (const [what, world] of [['on a subscription', {}], ['on an API key', { isSubscription: false, promptCache: { ttl: '1h' } }]] as const) {
  test(`a rate-limited beat with no limit used up is retried a minute apart, ${what}, then waits for the next turn the API answers`, async ($: Engine, on: On) => {
    const { clock, forks, logs } = await setup($, on, { ...world, fork: [LIMIT, LIMIT, LIMIT, LIMIT, ok] })
    await cmd($, 'on')
    await $.turn.complete(turn)
    await clock.advance(2 * IDLE)
    expect(forks).toEqual([IDLE, IDLE + RETRY, IDLE + 2 * RETRY, IDLE + 3 * RETRY])
    expect(logs).toEqual(['beats wait for your next message: the API rate-limited the beat, after 3 retries'])
    expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: LIMITED })
    // a message the limit refuses too starts nothing
    await $.turn.start({ text: 'hi', turnId: 't' })
    await $.turn.complete(refusedTurn)
    await clock.advance(IDLE)
    expect(forks).toHaveLength(4)
    expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: LIMITED })
    await $.turn.start({ text: 'hi', turnId: 't' })
    await $.turn.complete(turn)
    await clock.advance(IDLE)
    expect(forks.at(-1)).toBe(4 * IDLE)
    expect((await stateNow($)).session.paused).toBe(null)
    expect(logs.filter(l => l.startsWith('beats wait'))).toHaveLength(1) // said once
  })
}

test('on a five-minute cache a rate-limited beat is tried while the cache lasts, then waits, even with If cache goes cold at stop', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { isSubscription: false, env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [LIMIT, LIMIT, ok], settings: { onCold: 'stop' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(forks).toEqual([4 * M, 4 * M + 45_000]) // no try is left before 5m
  expect(logs).toEqual(['beats wait for your next message: the API rate-limited the beat, and the cache lapses before another try'])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: LIMITED })
})

/** A world whose first beat is held on its way until `release()`, as Claude Code holds a fork while it tries again. */
function held(world: World) {
  const h = { release: () => {} }
  world.during = n => (n === 1 ? new Promise<void>(r => (h.release = r)) : Promise.resolve())
  return h
}
const OVERLOADED = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }

test('a beat answered after the next came due holds the next to an interval from its answer: no second beat at once (found live at 1m)', async ($: Engine, on: On) => {
  // found live on an API key: Claude Code tried a 429 four times in 3m 34s, and once answered, a second beat went 21 ms later
  const world: World = { isSubscription: false, promptCache: { ttl: '1h' }, settings: { interval: 1 } }
  const h = held(world)
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(M + 213_000)
  h.release()
  await clock.settle()
  await clock.advance(M - 1_000)
  expect(forks).toEqual([M]) // not a second at 4m 33s
  await clock.advance(1_000)
  expect(forks).toEqual([M, M + 213_000 + M])
  expect(logs).toEqual(['♥ kept warm · 90k read, 0 written', '♥ kept warm · 90k read, 0 written'])
  await clock.advance(M)
  expect(forks.at(-1)).toBe(M + 213_000 + 2 * M) // and every interval from the next, answered at once
})

test('a beat answered late on a five-minute cache leaves room for a retry: the next goes at once, as it did, and a quick failure is still retried in time', async ($: Engine, on: On) => {
  // found in review: holding the next to the cache's end left no time for a retry, and a quick failure then stopped beating
  const world: World = { env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [ok, OVERLOADED, ok], settings: { onCold: 'stop' } }
  const h = held(world)
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(8 * M + 10_000) // sent at 4m, answered at 8m 10s
  h.release()
  await clock.settle()
  await clock.advance(2 * M)
  expect(forks.slice(0, 3)).toEqual([4 * M, 8 * M + 10_000, 9 * M - RETRY_MARGIN]) // the retry before the read at 4m could lapse
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('a beat answered late holds the next no later than leaves a retry before the cache\'s end', async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' }, settings: { interval: 50 } }
  const h = held(world)
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(50 * M + 55 * M) // sent at 50m, answered at 1h 45m: the cache read at 50m could last to 1h 50m
  h.release()
  await clock.settle()
  await clock.advance(10 * M)
  expect(forks.slice(0, 2)).toEqual([50 * M, 110 * M - RETRY_MARGIN - RETRY])
})

test('a beat answered late holds the next to the interval as it stands, changed since', async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' }, settings: { interval: 3 } }
  const h = held(world)
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(7 * M) // sent at 3m, answered at 7m, after the next came due at 6m
  h.release()
  await clock.settle()
  await cmd($, 'global 1')
  await clock.advance(2 * M)
  expect(forks.slice(0, 2)).toEqual([3 * M, 8 * M]) // a minute from the answer, not three
})

test('a beat answered late after a turn warmed the cache since leaves the next to that turn', async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' }, settings: { interval: 3 } }
  const h = held(world)
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(4 * M) // the beat sent at 3m is held
  await $.turn.start({ text: 'hi', turnId: 't' })
  await $.turn.complete(turn) // its request at 4m
  await clock.advance(3 * M)
  h.release()
  await clock.settle()
  await clock.advance(M)
  expect(forks.slice(0, 2)).toEqual([3 * M, 7 * M]) // from the turn at 4m, not held to the beat's answer at 7m
})

test('a rate-limited beat Claude Code tried again itself for over a minute waits at once: no tries of ours on top', async ($: Engine, on: On) => {
  const world: World = { isSubscription: false, promptCache: { ttl: '1h' }, fork: [LIMIT, LIMIT, LIMIT, ok] }
  const h = held(world)
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 3.5 * M) // found live: four tries, 70 s apart
  h.release()
  await clock.settle()
  await clock.advance(5 * RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs).toEqual(["beats wait for your next message: the API rate-limited the beat, after more than a minute of tries"])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: LIMITED })
  // after the next message a 429 answered at once is ours to retry
  await $.turn.complete(turn)
  const sent = clock.now()
  await clock.advance(IDLE + RETRY)
  expect(forks).toEqual([IDLE, sent + IDLE, sent + IDLE + RETRY])
})

test('an overloaded beat Claude Code tried again itself for over a minute waits at once', async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' }, fork: [OVERLOADED, ok] }
  const h = held(world)
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 2 * M)
  h.release()
  await clock.settle()
  await clock.advance(2 * RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs).toEqual(["beats wait for your next message: overloaded, after more than a minute of tries"])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: FAILING })
})

for (const [what, reply, isSpent] of [
  ['a server error', { ...OVERLOADED, status: 500, error: 'server_error' }, true],
  ['an unknown 503', { ...OVERLOADED, status: 503, error: 'unknown' }, true],
  ['an aborted request', { ...OVERLOADED, reason: 'aborted', status: undefined, error: undefined }, false],
  ['an error with no status', { ...OVERLOADED, status: null, error: 'unknown' }, false],
] as const) {
  test(`${what} back after over a minute ${isSpent ? 'waits at once' : 'is tried again as before'}`, async ($: Engine, on: On) => {
    const world: World = { promptCache: { ttl: '1h' }, fork: [reply, ok] }
    const h = held(world)
    const { clock, forks, logs } = await setup($, on, world)
    await cmd($, 'on')
    await $.turn.complete(turn)
    await clock.advance(IDLE + 2 * M)
    h.release()
    await clock.settle()
    await clock.advance(2 * RETRY)
    expect(forks.length).toBe(isSpent ? 1 : 2)
    expect(logs.some(l => l.includes("after more than a minute of tries"))).toBe(isSpent)
  })
}

test('on a five-minute cache an overloaded beat Claude Code retried past the lapse stops under If cache goes cold = stop, as a late failure did', async ($: Engine, on: On) => {
  const world: World = { env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [OVERLOADED, ok], settings: { onCold: 'stop' } }
  const h = held(world)
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(4 * M + 2 * M)
  h.release()
  await clock.settle()
  expect(forks).toEqual([4 * M])
  expect((await stateNow($)).session.enabled).toBe(false)
  expect(logs.some(l => l.includes('the cache lapses before another try'))).toBe(true)
})

test('a slow overloaded failure while a request since warmed the cache leaves the next beat to that request', async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' }, fork: [OVERLOADED, ok], settings: { interval: 20 } }
  const h = held(world)
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(21 * M) // the beat is held from 20m
  await $.turn.start({ text: 'hi', turnId: 't' })
  await $.turn.complete(turn) // answered at 21m: warm from it
  await clock.advance(2 * M)
  h.release()
  await clock.settle()
  expect(logs.filter(l => l.startsWith('beats wait'))).toEqual([])
  await clock.advance(20 * M)
  expect(forks).toEqual([20 * M, 41 * M])
})

test('failed tries of another kind count toward the rate-limited beat\'s retries, and the line says retries, not 429s', async ($: Engine, on: On) => {
  const OVERLOADED = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [OVERLOADED, OVERLOADED, OVERLOADED, LIMIT, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 5 * RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY, IDLE + 2 * RETRY, IDLE + 3 * RETRY])
  expect(logs).toEqual(['beats wait for your next message: the API rate-limited the beat, after 3 retries'])
})

test('a second run of rate-limited beats after an answered message is said again', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { isSubscription: false, promptCache: { ttl: '1h' }, fork: Array(8).fill(LIMIT) })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 4 * RETRY)
  await $.turn.complete(turn)
  await clock.advance(IDLE + 4 * RETRY)
  expect(forks).toHaveLength(8)
  expect(logs.filter(l => l.startsWith('beats wait'))).toHaveLength(2)
  expect((await stateNow($)).session.paused).toBe(LIMITED)
})

test('/cachebeat now while beats wait, rate-limited with no limit used up, leaves them waiting and says so: no retry is promised', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT, LIMIT, ok], during: async n => { if (n === 1) world.percentUsed = 100 }, settings: { interval: 20 } }
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(20 * M)
  expect((await stateNow($)).session.paused).toBe(LIMITED)
  world.percentUsed = 10
  expect(await cmd($, 'now')).toContain('beats wait for your next message: the API rate-limited the beat')
  await clock.advance(5 * RETRY)
  expect(forks).toEqual([20 * M, 20 * M])
  expect((await stateNow($)).session.paused).toBe(LIMITED)
})

test('another conversation counts its failed tries afresh', () => {
  rt.retries = 2
  rt.lastFailure = 'overloaded'
  reset(ON_NEW_CONVERSATION)
  expect([rt.retries, rt.lastFailure]).toEqual([0, null])
})

test('a rate-limited beat that the retry gets through keeps beats going, said nowhere', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [LIMIT, ok, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY])
  expect(logs.at(-1)).toContain('♥ kept warm ·')
  expect(logs.some(l => l.startsWith('beats wait'))).toBe(false)
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: null })
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, IDLE + RETRY, 2 * IDLE + RETRY]) // the next counts from the retry
})

test('a rate-limited beat waits at once, not retried, when the refusal shows a limit used up', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT, ok], during: async () => { world.percentUsed = 100 }, settings: { stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 2 * RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs).toEqual(['beats wait for your next message: five-hour usage limit reached'])
})

test('a rate-limited beat names the limit and its reset, once the figures show it used up', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT], percentUsed: 97, resetsAt: at(2 * IDLE), settings: { stopAtUsage: 100 }, during: async () => { world.percentUsed = 100 } }
  const { clock, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs).toEqual([`beats wait for your next message: five-hour usage limit reached, resets ${clockText(2 * IDLE, IDLE)}`])
})

test('a used-up limit keeps the keep-alive time, which still ends at its time', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT, ok], during: async n => { if (n === 1) world.percentUsed = 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await $.turn.complete(turn)
  await cmd($, '4h')
  await clock.advance(IDLE)
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: LIMITED, keepAliveMinutesLeft: 190 })
  world.percentUsed = 10 // the limit reset
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
  await clock.advance(4 * 60 * M)
  expect(logs.at(-1)).toMatch(/^stopped: .*as asked$/)
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('with Stop at usage at 100%, a used-up limit makes beats wait without forking, and the next turn after its reset starts them', async ($: Engine, on: On) => {
  const world: World = { percentUsed: 100, resetsAt: at(2 * IDLE), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 100, onStop: 'both' } }
  const { clock, forks, logs, toasts } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([])
  expect(logs).toEqual([`beats wait for your next message: five-hour usage limit reached, resets ${clockText(2 * IDLE, IDLE)}`])
  expect(toasts).toEqual([]) // told as Notices says: nothing stopped
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: LIMITED })
  await clock.advance(2 * IDLE)
  world.percentUsed = 3
  world.resetsAt = at(10 * IDLE)
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([4 * IDLE])
})

test('a used-up limit makes beats wait whatever Stop at usage says, and keeps the keep-alive time; past the cutoff but short of it, they stop', async ($: Engine, on: On) => {
  // figures at 88%, then the user's own message is refused, which brings them to 100%
  const world: World = { percentUsed: 88, resetsAt: at(5 * IDLE), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 90 } }
  const { clock, forks, logs } = await setup($, on, world)
  await $.turn.complete(turn)
  await cmd($, '4h')
  world.percentUsed = 100
  await $.turn.start({ text: 'hi', turnId: 't' })
  await $.turn.complete(refusedTurn)
  await clock.advance(IDLE)
  expect(logs).toEqual([`beats wait for your next message: five-hour usage limit reached, resets ${clockText(5 * IDLE, IDLE)}`])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: LIMITED, keepAliveMinutesLeft: 190 })
  expect(await cmd($, 'now')).toContain('beats wait for your next message: five-hour usage limit reached') // asked for before the reset: still on
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 190 })
  expect(forks).toEqual([])
  world.percentUsed = 95
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('stopped: five-hour usage at 95%, past 90%')
})

test('a rate-limited beat names no limit that is short of used up', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT, LIMIT, LIMIT, LIMIT], percentUsed: 80, during: async () => { world.percentUsed = 95 }, settings: { stopAtUsage: 100 } }
  const { clock, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 3 * RETRY)
  expect(logs).toEqual(['beats wait for your next message: the API rate-limited the beat, after 3 retries'])
})

test('a rate-limited beat whose refusal brings usage past Stop at usage stops at the retry, as the cutoff says', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT, ok], percentUsed: 80, during: async () => { world.percentUsed = 95 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('stopped: five-hour usage at 95%, past 90%')
})

test('a turn answered while a rate-limited beat was on its way keeps beats going', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, {
    fork: [LIMIT, ok], settings: { interval: 20 },
    during: async n => {
      if (n > 1) return
      await clock.advance(1 * M)
      await $.turn.start({ text: 'hi', turnId: 't2' })
      await step($, 't2', 0)
      await $.turn.complete({ ...turn, turnId: 't2' })
    },
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(20 * M)
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: null })
  await clock.advance(20 * M)
  expect(forks).toEqual([20 * M, 41 * M])
  expect(logs.some(l => l.startsWith('beats wait'))).toBe(false)
})

test('on usage credits a used-up limit is said once though the reset it names loses its weekday at midnight', async ($: Engine, on: On) => {
  const midnight = new Date(1970, 0, 2).getTime() // Jan 2's local midnight, 10 to 36 hours on: the reset after it loses its weekday there
  const reset = midnight + 3 * 60 * M
  const world: World = { percentUsed: 100, resetsAt: at(reset), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  while (clock.now() < midnight + IDLE) {
    await $.turn.complete(turn)
    await clock.advance(IDLE)
    expect((await stateNow($)).session.paused).toBe(LIMITED)
  }
  expect(clockText(reset, IDLE)).not.toBe(clockText(reset, clock.now())) // the text did change at midnight
  expect(forks).toEqual([])
  expect(logs).toEqual([`beats wait for your next message: five-hour usage limit reached, resets ${clockText(reset, IDLE)}`])
})

test('a used-up limit is told by its kind and reset, not by the words that name it', () => {
  const five = { kind: 'five_hour', percentUsed: 100, resetsAt: at(60 * M) }
  const same = (a: typeof five, b: typeof five) => isSameLimit(limitOf(a), limitOf(b))
  expect(same(five, { ...five, resetsAt: new Date(60 * M).toISOString().replace('.000Z', 'Z') })).toBe(true)
  expect(same(five, { ...five, kind: 'seven_day' })).toBe(false)
  expect(same(five, { ...five, resetsAt: at(60 * M + 2_000) })).toBe(true) // a few seconds apart: the same limit
  expect(same({ ...five, resetsAt: at(60 * M - 5_000) }, { ...five, resetsAt: at(60 * M + 10_000) })).toBe(true) // across a minute's turn too
  expect(same(five, { ...five, resetsAt: at(61 * M) })).toBe(false)
  expect(same(five, { ...five, resetsAt: at(59 * M) })).toBe(false)
  const { resetsAt: _, ...unreported } = five
  expect(same(unreported as typeof five, unreported as typeof five)).toBe(true)
  expect(same(unreported as typeof five, five)).toBe(false)
})

test('on usage credits a used-up limit whose reset moves a few seconds, across a minute, is not said again', async ($: Engine, on: On) => {
  // found live: a reset 15 seconds later, crossing a minute, read as another limit and was said again, a minute later
  const world: World = { percentUsed: 100, resetsAt: at(20 * IDLE - 5_000), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  world.resetsAt = at(20 * IDLE + 10_000)
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect((await stateNow($)).session.paused).toBe(LIMITED)
  expect(forks).toEqual([])
  expect(logs).toEqual([`beats wait for your next message: five-hour usage limit reached, resets ${clockText(20 * IDLE - 5_000, IDLE)}`])
  world.resetsAt = at(21 * IDLE) // another limit: said
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs).toHaveLength(2)
})

test('on usage credits a used-up limit whose reset drifts a few seconds at every answer is said once', async ($: Engine, on: On) => {
  const reset = 20 * IDLE
  const world: World = { percentUsed: 100, resetsAt: at(reset), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  for (let i = 1; i <= 4; i++) { // 20 s later each time: 80 s from the first in all, never 60 s from the one before
    await $.turn.complete(turn)
    await clock.advance(IDLE)
    world.resetsAt = at(reset + i * 20_000)
  }
  expect(forks).toEqual([])
  expect(logs).toHaveLength(1)
})

test('after /clear a used-up limit is said again in the new conversation', async ($: Engine, on: On) => {
  const world: World = { percentUsed: 100, resetsAt: at(20 * IDLE), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 100 } }
  const { clock, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs.filter(l => l.includes('usage limit reached'))).toHaveLength(2)
})

test('on usage credits a used-up limit is said once, not after every message, and again once beats have gone through', async ($: Engine, on: On) => {
  const world: World = { percentUsed: 100, resetsAt: at(20 * IDLE), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  for (let i = 0; i < 3; i++) {
    await $.turn.complete(turn)
    await clock.advance(IDLE)
    expect((await stateNow($)).session.paused).toBe(LIMITED)
  }
  expect(forks).toEqual([])
  expect(logs).toHaveLength(1)
  world.percentUsed = 10
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toHaveLength(1)
  world.percentUsed = 100
  await clock.advance(IDLE)
  expect(logs.filter(l => l.startsWith('beats wait'))).toHaveLength(2)
})

test('a limit whose reset has passed since the last answer holds no beat back', async ($: Engine, on: On) => {
  for (const stopAtUsage of [90, 100]) {
    expect(fullWindow([{ kind: 'five_hour', percentUsed: 100, resetsAt: at(10 * M) }], stopAtUsage, 10 * M)).toBe(undefined)
  }
  const { clock, forks, logs } = await setup($, on, { percentUsed: 100, resetsAt: at(IDLE - M), promptCache: { ttl: '1h' }, settings: { stopAtUsage: 100 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE])
  expect(logs).toEqual(['♥ kept warm · 90k read, 0 written'])
})

test('of several limits used up, the last to reset is named', () => {
  const five = { kind: 'five_hour', percentUsed: 100, resetsAt: at(60 * M) }
  const seven = { kind: 'seven_day', percentUsed: 100, resetsAt: at(600 * M) }
  expect(fullWindow([five, seven], 100, 0)).toBe(seven)
  expect(fullWindow([seven, five], 100, 0)).toBe(seven)
  expect(fullWindow([five, { ...seven, percentUsed: 91 }], 100, 0)).toBe(five)
  expect(fullWindow([{ kind: 'five_hour', percentUsed: 100 }], 100, 0)?.kind).toBe('five_hour') // no reset reported
})

test('/cachebeat now after a limit starts beats again when it finds the cache gone too', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT, { ...ok, usage: usage(0, 90_000) }, ok], during: async n => { if (n === 1) world.percentUsed = 100 }, settings: { interval: 20, stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.complete(turn)
  await clock.advance(30 * M)
  expect((await stateNow($)).session.paused).toBe(LIMITED)
  world.percentUsed = 10 // the limit reset
  await cmd($, 'now')
  expect(logs.at(-1)).toContain('beats go on')
  expect((await stateNow($)).session.paused).toBe(null)
  await clock.advance(20 * M)
  expect(forks).toEqual([20 * M, 30 * M, 50 * M])
})

test('a used-up limit leaves a pause for another reason in place', async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h' }, settings: { interval: 20 } }
  const { clock, talk, rewind } = await setup($, on, world)
  await cmd($, 'on')
  talk('one')
  await $.turn.complete(turn)
  rewind(2)
  await clock.advance(20 * M)
  const { paused } = (await stateNow($)).session
  expect(paused).toBe('the conversation was rewound')
  world.percentUsed = 100 // met before the rewind is looked for
  expect(await cmd($, 'now')).toContain('five-hour usage limit reached')
  expect((await stateNow($)).session.paused).toBe(paused)
})

test('/cachebeat now that the API answers after a limit starts beats again; while off, a used-up limit pauses nothing', async ($: Engine, on: On) => {
  const world: World = { fork: [LIMIT, ok], during: async n => { if (n === 1) world.percentUsed = 100 }, settings: { interval: 20, stopAtUsage: 100 } }
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(30 * M)
  expect((await stateNow($)).session.paused).toBe(LIMITED)
  world.percentUsed = 10 // the limit reset
  expect(await cmd($, 'now')).toContain('♥ kept warm')
  expect((await stateNow($)).session.paused).toBe(null)
  await clock.advance(20 * M)
  expect(forks).toEqual([20 * M, 30 * M, 50 * M])
  await cmd($, 'off')
  world.percentUsed = 100
  expect(await cmd($, 'now')).toContain('five-hour usage limit reached; no beat sent')
  expect((await stateNow($)).session).toMatchObject({ enabled: false, paused: null })
})

test('a beat asked for while off that the API rate-limits says so, and pauses nothing', async ($: Engine, on: On) => {
  await setup($, on, { fork: [LIMIT] })
  await $.turn.complete(turn)
  expect(await cmd($, 'now')).toBe('the API rate-limited the beat')
  expect((await stateNow($)).session).toMatchObject({ enabled: false, paused: null })
})

test('a beat with nothing to fork stops beating', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [{ isAnswered: false, reason: 'nothing-to-fork' }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('stopped: nothing to keep warm')
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('any usage window past Stop at usage stops beating, the seven-day one too', async ($: Engine, on: On) => {
  const rateLimits = [{ kind: 'five_hour', percentUsed: 40 }, { kind: 'seven_day', percentUsed: 92 }, { kind: 'seven_day_opus', percentUsed: 95 }]
  const { clock, forks, logs } = await setup($, on, { rateLimits })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([])
  expect(logs.at(-1)).toBe('stopped: seven-day usage at 92%, past 90%') // the first window past it
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('retries a transient error a minute later', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { fork: [err, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY])
})

test('retries a failing beat three times, a minute apart, then waits for the next turn', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [err, err, err, err, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE, IDLE + RETRY, IDLE + 2 * RETRY, IDLE + 3 * RETRY])
  expect(logs.at(-1)).toBe('beats wait for your next message: overloaded 4 times in a row')
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'beats kept failing' })
  // the next turn starts beats again, the retries counted afresh
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks.at(-1)).toBe(2 * IDLE + IDLE)
  expect((await stateNow($)).session.paused).toBe(null)
})

test('a beat that goes through counts the retries afresh', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { fork: [err, err, ok, err, err, err, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 2 * RETRY)
  await clock.advance(IDLE + 2 * RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY, IDLE + 2 * RETRY, 2 * IDLE + 2 * RETRY, 2 * IDLE + 3 * RETRY, 2 * IDLE + 4 * RETRY])
})

for (const [what, status, error] of [
  ['a dropped connection', null, 'unknown'], ['a timeout', 408, 'unknown'], ['a conflict', 409, 'unknown'], ['a server error', 500, 'server_error'],
] as const) {
  test(`${what} is retried a minute later`, async ($: Engine, on: On) => {
    const err = { isAnswered: false, reason: 'api-error', status, error, usage: usage(0, 0) }
    const { clock, forks, logs } = await setup($, on, { fork: [err, ok] })
    await cmd($, 'on')
    await $.turn.complete(turn)
    await clock.advance(IDLE + RETRY)
    expect(forks).toEqual([IDLE, IDLE + RETRY])
    expect(logs.at(-1)).toContain('♥ kept warm ·')
  })
}

test('an aborted beat is retried a minute later', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { fork: [{ isAnswered: false, reason: 'aborted', usage: usage(0, 0) }, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY])
})

for (const [status, error] of [[401, 'authentication_failed'], [null, 'cloud_credential_error'], [402, 'billing_error']] as const) {
  test(`${error} stops beating, and no beat follows`, async ($: Engine, on: On) => {
    const { clock, forks, logs } = await setup($, on, { fork: [{ isAnswered: false, reason: 'api-error', status, error, usage: usage(0, 0) }] })
    await cmd($, 'on')
    await $.turn.complete(turn)
    await clock.advance(IDLE + 5 * RETRY)
    expect(forks).toEqual([IDLE])
    expect(logs.at(-1)).toBe(`stopped: API error (${error})`)
    expect((await stateNow($)).session.enabled).toBe(false)
  })
}

test('a refused request waits for the next turn, which sends another, and beats go on from it', async ($: Engine, on: On) => {
  const bad = { isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage: usage(0, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [bad, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 5 * RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('beats wait for your next message: the API refused the beat (400 invalid_request)')
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'the API refused the beat' })
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, IDLE + 5 * RETRY + IDLE])
})

test('a beat that failed after the cache was read counts as kept warm, and is not retried', async ($: Engine, on: On) => {
  const late = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(90_000, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [late, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 5 * RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs.some(l => l.includes('retry'))).toBe(false)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
})

test('an empty reply is a beat: the request read the cache', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [{ isAnswered: false, reason: 'empty-reply', usage: usage(90_000, 10) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('♥ kept warm · 90k read, 10 written')
  expect((await stateNow($)).session.beats).toBe(1)
})
