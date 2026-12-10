// A cloud session, and a new process before its first response reading the lifetime from the record.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { CLOUD_POINTER } from '../hooks/commands'
import type { On } from 'claude-code'
import { CHAT, CLOUD, cmd, hintOf, M, on2, RESTORED, SETTINGS_PANE, setup, stateNow, statusOf, step, submit, turn } from './harness'
import type { World } from './harness'

for (const life of ['1h', '5m'] as const) {
  test(`a request keeps the lifetime Claude Code reports for it (${life}), and when it was sent, in the conversation's record`, async ($: Engine, on: On) => {
    const world: World = { isSubscription: false }
    const { clock, store } = await setup($, on, world)
    expect((await stateNow($)).cache.ttl).toBe('unknown') // no usage windows, no report, no record: nothing says
    await $.turn.start({ text: 'hi', turnId: 't' })
    await clock.advance(2 * M)
    world.promptCache = { ttl: life } // reported once the response is in
    await step($, 't', 0)
    await $.turn.complete(turn)
    expect(store.get('session:s1')).toMatchObject({ ttl: life, turnAt: 2 * M })
    world.promptCache = undefined // a new process before its first response: the record is what tells
    expect((await stateNow($)).cache).toMatchObject({ state: 'warm', ttl: life })
  })
}

test('a new process before its first response reads the lifetime from the record: 6 minutes on, the cache is warm and the guard lets the message through', async ($: Engine, on: On) => {
  const { clock, questions, sent } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT, stored: { 'session:s1': RESTORED } })
  await clock.advance(6 * M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', ttl: '1h', lastReadMinutesAgo: 6, minutesLeft: 54 })
  expect(await cmd($, '')).toBe('off · cache warm, 54m left')
  await submit($)
  expect(questions).toEqual([])
  expect(sent).toEqual(['go on'])
})

test('a record from before 0.11.3, with no lifetime or send time, still reads', async ($: Engine, on: On) => {
  await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, beats: 4 } } })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, beats: 4 })
})

test('a record with a lifetime Claude Code has no such thing as is not read', async ($: Engine, on: On) => {
  await setup($, on, { isSubscription: false, chat: CHAT, stored: { 'session:s1': { ...RESTORED, enabled: true, beats: 4, ttl: '2h' } } })
  expect((await stateNow($)).session).toMatchObject({ enabled: false, beats: 0 })
})

test('with no record and nothing read yet the lifetime is unknown: never "has been cold"; past 5 minutes the guard asks what sending may cost', async ($: Engine, on: On) => {
  const { clock, questions, answers, sent } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT })
  await $.classic.SessionStart(hintOf(60)) // its last response a minute ago: the store it was in is gone
  expect((await stateNow($)).cache).toMatchObject({ state: 'unknown', ttl: 'unknown', lastReadMinutesAgo: 1, coldForMinutes: null })
  expect(await cmd($, '')).toBe('off · cache last read 1m ago, its lifetime not known yet')
  await submit($) // within five minutes it is warm, whatever its lifetime
  expect(questions).toEqual([])
  await clock.advance(5 * M)
  answers.push("Don't send")
  const r = await submit($)
  expect(questions).toEqual(["The cache was last read 6m ago, and its lifetime isn't known yet, so this message may cache 315k tokens again if the cache has lapsed. Send it?"])
  expect(r.drop).toContain('may cache 315k tokens again if the cache has lapsed')
  answers.push('Send')
  await submit($)
  expect(sent).toEqual(['go on', 'go on'])
  expect((await stateNow($)).session.coldSends).toBe(0) // not known to be cold: not counted as a cold send
})

test('past the hour a cache whose lifetime is unknown has lapsed whatever it was: the guard says so', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT })
  await $.classic.SessionStart(hintOf(60))
  await clock.advance(60 * M)
  answers.push("Don't send")
  await submit($)
  expect(questions).toEqual(['The cache has been cold for 1m, so this message caches 315k tokens again. Send it?'])
})

test('restored after more than an hour, the guard asks honestly: the cache really has lapsed', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT, stored: { 'session:s1': RESTORED } })
  await clock.advance(61 * M)
  answers.push("Don't send")
  const r = await submit($)
  expect(questions).toEqual(['The cache has been cold for 1m, so this message caches 315k tokens again. Send it?'])
  expect(r.drop).toBeDefined()
})

test('the record keeps the lifetime across /clear: it is the account\'s, not the conversation\'s', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { isSubscription: false, chat: CHAT, stored: { 'session:s1': RESTORED } })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await clock.advance(M)
  expect((await stateNow($)).cache.ttl).toBe('1h')
  expect(store.get('session:s3')).toMatchObject({ ttl: '1h' })
  expect(store.get('session:s3')).not.toHaveProperty('turnAt') // nothing of the new conversation was sent yet
})

test('in a cloud session, /cachebeat says what beats can\'t do there, and a restored session reads paused with the session', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { env: CLOUD, isSubscription: false, chat: CHAT, stored: { 'session:s1': { ...RESTORED, enabled: true } } })
  await clock.advance(6 * M)
  expect(logs).toEqual(['beats paused with the session, and resume after your next message · cache likely warm for 59m more' /* said a second after the start: 59m 59s, rounded down */])
  const line = (await cmd($, '')) ?? ''
  expect(line.split('\n')).toEqual([
    'on, every 50m idle · 0 beats · paused with the session · starts after your next message · cache warm, 54m left',
    'cloud session: the cache already lasts 1 hour after each turn, so a break under an hour stays warm without beats.',
    'Beats only run while the session is awake: the cloud machine pauses a few minutes after your last message, and beats stop with it.',
    'For keep-alive over longer breaks, use Remote Control: the session runs on your own machine, where beats work as usual.',
    "Settings saved with /cachebeat (like global on) stay on this cloud machine and don't carry to a new cloud session.",
  ])
  expect(line).not.toContain('cold')
  expect((await stateNow($)).session.paused).toBe('paused with the session')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await statusOf(ui)).Beating).toBe('on · every 50m idle (auto) · beats wait for your next message · paused with the session')
  await ui.unmount()
})

test('in a cloud session, turning beats on or setting a keep-alive time says it too: in full once, then in a line', async ($: Engine, on: On) => {
  await setup($, on, { env: CLOUD })
  expect(await cmd($, 'on')).toContain('\nFor keep-alive over longer breaks, use Remote Control')
  expect(await cmd($, '2h')).toEndWith(`\n${CLOUD_POINTER}`)
  expect(await cmd($, '')).toEndWith(`\n${CLOUD_POINTER}`)
  expect(await cmd($, 'off')).not.toContain('cloud') // turning off needs no notice
})

test('in a cloud session on a five-minute cache the notice says five minutes', async ($: Engine, on: On) => {
  await setup($, on, { env: { ...CLOUD, FORCE_PROMPT_CACHING_5M: '1' } })
  expect(((await cmd($, '')) ?? '').split('\n')[1]).toBe('cloud session: the cache here lasts 5 minutes after each turn.')
})

for (const [what, env] of [['unset', {}], ['anything but true', { CLAUDE_CODE_REMOTE: 'false' }]] as const) {
  test(`in a local session (CLAUDE_CODE_REMOTE ${what}) nothing changes: no cloud notice, and a resumed conversation reads as before`, async ($: Engine, on: On) => {
    const { clock, logs } = await setup($, on, { env, isSubscription: false, chat: CHAT, stored: { 'session:s1': { ...RESTORED, enabled: true } } })
    await clock.advance(6 * M)
    expect(logs).toEqual(['beats resume after your next message · cache likely warm for 59m more' /* said a second after the start: 59m 59s, rounded down */])
    expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · starts after your next message · cache warm, 54m left')
    expect((await stateNow($)).session.paused).toBe('this conversation was resumed')
    expect(await cmd($, 'on')).not.toContain('cloud')
  })
}
