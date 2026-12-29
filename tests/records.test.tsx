// Each conversation's record: resume, /clear, hand-overs, pruning and reloads.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { IDLE } from '../hooks/scheduler'
import { clockText } from '../hooks/text'
import { dayKey } from '../hooks/stats'
import { ASK_MID, BEAT_DAY, CHAT, cmd, DAY, hintOf, HOME, M, ok, on2, said, setup, stateNow, step, turn, usage } from './harness'

/** What a record tells other sessions of an idle conversation's cache, in the harness's folder. */
const PEER = { ttl: '1h', expiresAt: null, isModelNew: false, tokens: null, busy: false, root: HOME }

test('a resumed conversation comes back with its keep-alive time and beats, waits for the next message, then beats', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, {
    settings: { interval: 3 }, chat: CHAT, stored: { 'session:s1': { v: 1, at: 0, enabled: true, keepUntil: 120 * M, beats: 3 } },
  })
  const { session } = await stateNow($)
  expect([session.enabled, session.keepAliveMinutesLeft, session.beats, session.paused]).toEqual([true, 120, 3, 'this conversation was resumed'])
  await clock.advance(10 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats resume after your next message'])
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([13 * M])
  expect((await stateNow($)).session.beats).toBe(4)
})

test('a resumed conversation with no record starts as New sessions start says: off, and says nothing', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, chat: CHAT })
  expect((await stateNow($)).session.enabled).toBe(false)
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect([forks, logs]).toEqual([[], []])
})

test('a resumed conversation whose keep-alive time has passed comes back off, keeping its beat count, and says so', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, {
    settings: { interval: 3, defaultOn: true }, chat: CHAT, stored: { 'session:s1': { v: 1, at: -3 * M, enabled: true, keepUntil: -M, beats: 2 } },
  })
  const { session } = await stateNow($)
  expect([session.enabled, session.keepAliveUntil, session.beats]).toEqual([false, null, 2])
  await clock.advance(1000)
  expect(logs).toEqual([`beats are off: the keep-alive time ended at ${clockText(-M, 0)}`])
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect([forks, logs.length]).toEqual([[], 1])
})

test('/resume to a conversation that was off, from one that was on: off, with no line', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, stored: { 'session:s2': { v: 1, at: 0, enabled: false, keepUntil: null, beats: 2 } } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  await clock.advance(10 * M)
  expect(logs.some(l => l.includes('resume'))).toBe(false)
  expect(forks).toEqual([])
  const { session } = await stateNow($)
  expect([session.enabled, session.beats]).toEqual([false, 2])
})

test('/resume to a conversation with no record starts as New sessions start says, not as the one left behind', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, '2h')
  await $.turn.complete(turn)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  const { session } = await stateNow($)
  expect([session.enabled, session.keepAliveUntil]).toEqual([false, null])
  await clock.advance(1000)
  expect(logs.at(-1)).toBe('beats are off in this conversation') // the one left behind was on: going off says why
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(forks).toEqual([])
})

test('the resume hint says the cache is likely warm, and for how long', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 } })
  await $.classic.SessionStart(hintOf(42 * 60))
  const { cache } = await stateNow($)
  expect([cache.state, cache.lastReadMinutesAgo, cache.minutesLeft]).toEqual(['warm', 42, 18])
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 17m more'])
})

test('the resume line reads the cache by its lifetime: five minutes, where that is what it lasts', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.classic.SessionStart(hintOf(3 * 60))
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 1m more'])
})

test('the resume hint says the cache is cold, and for how long', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 } })
  await $.classic.SessionStart(hintOf(3 * 3600))
  const { cache } = await stateNow($)
  expect([cache.state, cache.coldForMinutes]).toEqual(['cold', 120])
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache cold for 2h']) // a second on: an age rounds down
})

test('the resume hint applies when it comes before session.start', async ($: Engine, on: On) => {
  const { start, clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, isStartLeft: true })
  await $.classic.SessionStart(hintOf(10 * 60))
  await start()
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(10)
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 49m more'])
})

test('the resume hint applies when it comes while session.start is restoring', async ($: Engine, on: On) => {
  const { start, holdGet, clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, isStartLeft: true })
  let release = () => {}
  const parked = holdGet('session:s1', new Promise<void>(r => (release = r))) // the restore's read: pruning comes after
  const starting = start()
  await parked // session.start is reading the record, its state not yet in place
  await $.classic.SessionStart(hintOf(10 * 60))
  release()
  await starting
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(10)
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 49m more'])
})

test('a hint naming another conversation is a hand-over: from then on, changes go to that one\'s record', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 } })
  await $.classic.SessionStart(hintOf(10 * 60, 's9', 'fork'))
  expect(store.get('session:s9')).toMatchObject({ enabled: true, beats: 0 })
  await cmd($, 'off')
  expect(store.get('session:s9')).toMatchObject({ enabled: false })
  expect(store.get('session:s1')).toEqual(on2) // the conversation it came from is left as it was
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(10)
})

test('a hint naming another conversation, come before session.start, hands over once the state is in place', async ($: Engine, on: On) => {
  const { start, store } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, isStartLeft: true })
  await $.classic.SessionStart(hintOf(10 * 60, 's9', 'fork'))
  await start()
  await cmd($, 'off')
  expect([store.get('session:s1'), store.get('session:s9')]).toEqual([on2, expect.objectContaining({ enabled: false })])
})

test('a forked conversation takes the hint as a resumed one does', async ($: Engine, on: On) => {
  await setup($, on, { chat: CHAT, settings: { defaultOn: true } })
  await $.classic.SessionStart(hintOf(5 * 60, 's1', 'fork'))
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(5)
})

test('a conversation\'s record is written when its on/off, keep-alive time or beat count changes, or what other sessions judge its cache by, and only then', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3 } })
  expect(store.has('session:s1')).toBe(false) // a new session as its settings start it: nothing to keep
  await cmd($, '2h')
  expect(store.get('session:s1')).toEqual({ v: 1, at: 0, enabled: true, keepUntil: 120 * M, beats: 0, warm: null, guard: null, stats: {} })
  await clock.advance(1 * M)
  await $.turn.complete(turn) // its cache written: other sessions read when it goes cold
  expect(store.get('session:s1')).toEqual({ v: 1, at: 1 * M, enabled: true, keepUntil: 120 * M, beats: 0, warm: 1 * M, guard: null, stats: {}, peer: PEER })
  await clock.advance(1 * M)
  await cmd($, 'guard')
  await $.turn.complete({ ...turn, agentId: 'sub' }) // a subagent's: none of them changed
  expect(store.get('session:s1')).toMatchObject({ at: 1 * M })
  await clock.advance(2 * M)
  expect(store.get('session:s1')).toEqual({ peer: PEER, v: 1, at: 4 * M, enabled: true, keepUntil: 120 * M, beats: 1, warm: 4 * M, guard: null, stats: { [dayKey(0)]: BEAT_DAY } }) // the beat's read
  await cmd($, 'off')
  expect(store.get('session:s1')).toMatchObject({ enabled: false, keepUntil: null, beats: 1 })
})

/** Answers Claude Code's list of sessions, with the refs given in turn (null: a list without one), the last again after; counts the calls. */
const lists = (on: On, ...refs: (string | null)[]) => {
  const asked: number[] = []
  on('tool.call', { tool: 'ListAgents' }, () => {
    const ref = refs[Math.min(asked.push(1), refs.length) - 1]!
    return { result: { listing: ref === null ? 'No other sessions.' : `This session is api [${ref}] — the name other sessions use to message it.\n\nPeer sessions (1):\n  api [ffffff]` } } as never
  })
  return asked
}
const REF = 'ref:2d6352'

test("the store says which conversation a session's ref means, once its cache is worth guarding, and follows it through /clear and /resume", async ($: Engine, on: On) => {
  const asked = lists(on, '2d6352')
  const { store } = await setup($, on, { stored: { 'session:s2': { ...on2, warm: 0 } } })
  await cmd($, 'on')
  expect(asked).toEqual([])
  await $.turn.complete(turn)
  expect(store.get(REF)).toEqual({ v: 1, at: 0, id: 's1' })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  expect(store.get(REF)).toEqual({ v: 1, at: 0, id: 's3' }) // before a turn there: a message to it is not one to the conversation left behind
  await $.session.end({ reason: 'resume', sessionId: 's3', resume: { id: 's3' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  expect(store.get(REF)).toEqual({ v: 1, at: 0, id: 's2' })
  expect(asked).toHaveLength(1)
})

test('a ref listed only after the turn has ended is kept all the same, and asked for once meanwhile', async ($: Engine, on: On) => {
  let answer!: () => void
  const listing = new Promise<void>(r => (answer = r))
  let asked = 0
  on('tool.call', { tool: 'ListAgents' }, async () => {
    asked++
    await listing
    return { result: { listing: 'This session is api [2d6352] — the name other sessions use to message it.' } } as never
  })
  const { store, clock } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, 'on')
  await cmd($, 'off')
  expect([store.has(REF), asked]).toEqual([false, 1])
  answer()
  await clock.advance(1)
  expect([store.get(REF), asked]).toEqual([{ v: 1, at: 0, id: 's1' }, 1])
})

test('a ref is written when what it means changes, and once a day besides, so that a pruning brings no lasting end to it', async ($: Engine, on: On) => {
  lists(on, '2d6352')
  const { store, clock } = await setup($, on)
  await $.turn.complete(turn)
  store.delete(REF)
  await $.turn.complete(turn)
  expect(store.has(REF)).toBe(false) // not at every save
  await clock.advance(DAY)
  await $.turn.complete(turn)
  expect(store.get(REF)).toEqual({ v: 1, at: DAY, id: 's1' })
})

test("a resume hint that names another conversation than the one restored takes this session's ref to it", async ($: Engine, on: On) => {
  lists(on, '2d6352')
  const { store, clock } = await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, warm: 0 } } })
  await clock.advance(1)
  expect(store.get(REF)).toMatchObject({ id: 's1' })
  await $.classic.SessionStart(hintOf(60, 's2', 'fork'))
  expect(store.get(REF)).toMatchObject({ id: 's2' })
})

test('a session whose ref a list does not say asks again by itself, 30 seconds and two minutes on, then says it goes without', async ($: Engine, on: On) => {
  const asked = lists(on, null, null, null, '2d6352')
  const { store, clock, refLogs } = await setup($, on)
  for (let i = 0; i < 5; i++) await $.turn.complete(turn)
  expect(asked).toHaveLength(1)
  await clock.advance(30_000 - 1)
  expect(asked).toHaveLength(1)
  await clock.advance(1)
  expect(asked).toHaveLength(2)
  await clock.advance(2 * M - 1)
  expect([asked.length, refLogs]).toEqual([2, []])
  await clock.advance(1)
  expect(refLogs).toEqual(["no ref of this session's own after 3 tries, so others can't tell it from one of its name: the list doesn't say it"])
  await clock.advance(10 * M)
  await $.turn.complete(turn)
  expect([asked.length, store.has(REF), refLogs.length]).toEqual([3, false, 1])
})

test('a ref learned at a second try is kept, and asked for no more', async ($: Engine, on: On) => {
  const asked = lists(on, null, '2d6352')
  const { store, clock, refLogs } = await setup($, on)
  await $.turn.complete(turn)
  await clock.advance(30_000)
  expect(store.get(REF)).toMatchObject({ id: 's1' })
  await clock.advance(10 * M)
  await $.turn.complete(turn)
  expect([asked.length, refLogs]).toEqual([2, []])
})

for (const [name, answer, why] of [
  ['refused by a hook', () => ({ deny: 'not here' }), 'not here'],
  ['failing', () => { throw new Error('no list') }, 'no implementation for tool.call'], // how the kit says a call threw
] as const) {
  test(`going without its ref, a session says why: the list ${name}`, async ($: Engine, on: On) => {
    on('tool.call', { tool: 'ListAgents' }, answer as never)
    const { clock, refLogs } = await setup($, on)
    await $.turn.complete(turn)
    await clock.advance(3 * M)
    expect(refLogs).toHaveLength(1)
    expect(refLogs[0]).toContain(why)
  })
}

test('a ref the store refused is written at the next save', async ($: Engine, on: On) => {
  lists(on, '2d6352')
  const { store, refuseKey } = await setup($, on)
  refuseKey(REF)
  await $.turn.complete(turn)
  expect(store.has(REF)).toBe(false)
  refuseKey(REF, false)
  await $.turn.complete(turn)
  expect(store.get(REF)).toEqual({ v: 1, at: 0, id: 's1' })
})

test("a /clear whose end runs past Claude Code's bound still keeps the new conversation's record, from zero", async ($: Engine, on: On) => {
  // a hook further down the end runs long: Claude Code cuts it at its bound and starts the new conversation meanwhile
  let open!: () => void
  const { clock, store } = await setup($, on, { settings: { interval: 3 }, endGate: new Promise<void>(r => (open = r)) })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M) // a beat: this conversation's count is 1
  const ending = $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  expect(store.get('session:s3')).toMatchObject({ enabled: true, beats: 0, stats: {} }) // not the count left behind
  open()
  await ending
  await cmd($, 'off')
  expect(store.get('session:s3')).toMatchObject({ enabled: false }) // its id kept: the change is saved
  expect(store.get('session:s1')).toMatchObject({ enabled: true, beats: 1 })
})

test('/clear and /resume leave the record of the conversation left behind as it was', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3 }, stored: { 'session:s2': { ...on2, beats: 5 } } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  const left = { v: 1, at: 3 * M, enabled: true, keepUntil: null, beats: 1, warm: 3 * M, guard: null, stats: { [dayKey(0)]: BEAT_DAY }, peer: PEER }
  expect(store.get('session:s1')).toEqual(left)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } }) // its count back to zero
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  expect(store.get('session:s3')).toEqual({ v: 1, at: 3 * M, enabled: true, keepUntil: null, beats: 0, warm: null, guard: null, stats: {} })
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(store.get('session:s3')).toMatchObject({ beats: 1 })
  await $.session.end({ reason: 'resume', sessionId: 's3', resume: { id: 's3' } }) // its count back to zero too
  await $.classic.SessionStart(hintOf(60, 's2'))
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(store.get('session:s2')).toMatchObject({ enabled: true, beats: 6 })
  expect(store.get('session:s1')).toEqual(left)
  expect(store.get('session:s3')).toMatchObject({ beats: 1 })
})

test('/resume carries nothing beats found of the cache: its lifetime is read afresh, its misses counted from none', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, logs } = await setup($, on, { fork: [miss, miss, miss], stored: { 'session:s2': on2 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  const { session, cache } = await stateNow($)
  expect([cache.ttl, session.intervalMinutes]).toEqual(['1h', 50])
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on') // a first miss, not a second
})

test("a resume counts from the recorded request, not Claude Code's hint, which counts from the answer's end", async ($: Engine, on: On) => {
  // the last request was sent 10m ago, and its answer ended 9m ago: the cache lives from the request
  await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, ttl: '1h', turnAt: -10 * M, warm: -10 * M } } })
  await $.classic.SessionStart(hintOf(9 * 60))
  const { cache } = await stateNow($)
  expect([cache.lastReadMinutesAgo, cache.minutesLeft]).toEqual([10, 50])
})

test("a resume whose record has no request time still takes the hint", async ($: Engine, on: On) => {
  await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, ttl: '1h' } } })
  await $.classic.SessionStart(hintOf(9 * 60))
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(9)
})

test('a resume reads the cache as the beats left it: the hint counts from the last response, which a beat doesn\'t move', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, beats: 2, warm: -20 * M } } })
  await $.classic.SessionStart(hintOf(70 * 60)) // the last turn: cold by itself
  const { cache } = await stateNow($)
  expect([cache.state, cache.lastReadMinutesAgo, cache.minutesLeft]).toEqual(['warm', 20, 40])
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 39m more'])
})

test('a beat on its way across /resume is set aside: the resumed conversation keeps its count and its cache', async ($: Engine, on: On) => {
  const { clock, forks, store, logs } = await setup($, on, {
    settings: { interval: 3 }, stored: { 'session:s2': { ...on2, beats: 5 } },
    during: async n => {
      if (n !== 1) return
      await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
      await $.classic.SessionStart(hintOf(3 * 3600, 's2'))
    },
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M + 1000)
  expect(store.get('session:s2')).toMatchObject({ beats: 5 })
  expect((await stateNow($)).cache.state).toBe('cold')
  expect(logs.some(l => l.includes('♥ kept warm ·'))).toBe(false)
  await $.turn.complete(turn) // and beats go on in it: the flag of a beat on its way was cleared
  await clock.advance(3 * M)
  expect(forks.length).toBe(2)
  expect(store.get('session:s2')).toMatchObject({ beats: 6 })
})

test('records not written for 30 days are dropped as a session starts', async ($: Engine, on: On) => {
  const { store } = await setup($, on, {
    settings: { interval: 3 },
    stored: { 'session:old': { ...on2, at: -31 * DAY }, 'session:recent': { ...on2, at: -29 * DAY }, 'session:junk': 'x', customs: { interval: 7 }, 'ref:a1': { v: 1, at: -31 * DAY, id: 'recent' }, 'ref:b2': { v: 1, at: -29 * DAY, id: 'recent' }, 'ref:c3': 'x' },
  })
  expect([...store.keys()].filter(k => k !== 'settings' && k !== 'introduced').sort()).toEqual(['customs', 'prunedAt', 'ref:b2', 'session:recent'])
})

test('a store too full for any write still has its old records pruned, and the session starts', async ($: Engine, on: On) => {
  const { start, store, logs, specs, fillStore } = await setup($, on, { isStartLeft: true, stored: { 'session:old': { ...on2, at: -31 * DAY }, 'session:recent': { ...on2, at: -29 * DAY } } })
  fillStore('all') // every write is refused; a delete goes through
  await start()
  expect(specs.length).toBe(2)
  expect(store.has('session:old')).toBe(false)
  expect(store.has('session:recent')).toBe(true)
  expect(store.has('prunedAt')).toBe(false) // written last, so a refusal costs only another pass at the next start
  expect(logs.filter(l => l.includes('pruning'))).toHaveLength(1) // to the debug log
})

test("a conversation's record refused once is written after pruning the old records", async ($: Engine, on: On) => {
  const { store, logs, refuseOnce } = await setup($, on, { stored: { prunedAt: 0, 'session:old': { ...on2, at: -31 * DAY } } })
  refuseOnce('session:s1')
  await cmd($, 'on')
  expect(store.get('session:s1')).toMatchObject({ enabled: true })
  expect(store.has('session:old')).toBe(false) // pruned to make room, though the day's pruning had run
  expect(logs.some(l => l.includes("can't be written"))).toBe(false)
})

test('records are pruned at most once a day', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { stored: { prunedAt: -12 * 60 * M, 'session:old': { ...on2, at: -31 * DAY } } })
  expect(store.has('session:old')).toBe(true) // kept until the next day's start
})

test('a record past 30 days, not yet pruned, is not restored', async ($: Engine, on: On) => {
  await setup($, on, { chat: CHAT, stored: { prunedAt: 0, 'session:s1': { ...on2, at: -31 * DAY } } })
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('pruning comes after the command and the tools are registered', async ($: Engine, on: On) => {
  const { start, holdGet, specs } = await setup($, on, { isStartLeft: true })
  let release = () => {}
  const parked = holdGet('prunedAt', new Promise<void>(r => (release = r)))
  const starting = start()
  await parked
  expect(specs.length).toBe(2)
  release()
  await starting
})

test('a hot reload mid-conversation is not a resume', async ($: Engine, on: On) => {
  const { clock, forks, logs, talk } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  talk('q')
  await $.turn.complete(turn)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true }) // a reload
  await clock.advance(3 * M)
  expect(logs.some(l => l.includes('resumed'))).toBe(false)
  expect(forks).toEqual([3 * M])
})

test('an ending saved by a version before 0.11.2 (another hash) is not read as a rewind after the update', async ($: Engine, on: On) => {
  let isOld = false
  // the reload reads the state the version before saved: its tail in the old form, `length:hash`
  on('state.get', async (_$, e, next) => {
    const r = (await next(e)) as { value: { version: number; value?: { tail?: string | null } } }
    const saved = r.value.value
    return (isOld && e.key === 'saved' && saved?.tail ? { ...r, value: { ...r.value, value: { ...saved, tail: '2:1x2y3z' } } } : r) as never
  })
  const { clock, forks, logs, talk } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  talk('q')
  await $.turn.complete(turn)
  isOld = true
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true }) // the update's reload
  await clock.advance(3 * M)
  expect(logs.some(l => l.includes('rewound'))).toBe(false)
  expect(forks).toEqual([3 * M])
})

test('a turn interrupted before any request: the count goes on from the last warm request', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(1 * M)
  await $.turn.start({ text: 'oops', turnId: 't2' })
  await $.turn.complete({ ...turn, turnId: 't2', isAborted: true, usage: undefined } as never)
  await clock.advance(2 * M)
  expect(forks).toEqual([3 * M])
})

test('a message sent while an idle beat is on its way starts a turn', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) await $.turn.start({ text: 'hi', turnId: 't2' }) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(await cmd($, 'now')).toBe('a turn is running; the beat waits for it to end')
})

test('the running turn ending while its mid-turn beat is on its way ends it', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) await $.turn.complete({ ...turn, turnId: 't2' }) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(await cmd($, 'now')).not.toBe('a turn is running; the beat waits for it to end') // the turn is over
})

test('a failed beat is not retried when a request warmed the cache meanwhile', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, fork: [err, ok], during: async n => {
    if (n === 1) { await $.turn.start({ text: 'build', turnId: 't2' }); await step($, 't2', 0) }
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M) // the beat fails; the turn's request warmed the cache at 3m
  await clock.advance(2 * M + 59_000)
  expect(forks).toEqual([3 * M]) // no retry at 4m
  await clock.advance(1000)
  expect(forks).toEqual([3 * M, 6 * M]) // 3m after the request
})

test('a retry cancels the timer it replaces', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, fork: [err, ok], during: async n => {
    if (n === 1) { await $.turn.start({ text: 'oops', turnId: 't2' }); await $.turn.complete({ ...turn, turnId: 't2', usage: undefined } as never) }
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M) // fails; a turn interrupted before any request re-armed meanwhile
  await clock.advance(1 * M)
  expect(forks).toEqual([3 * M, 4 * M]) // the retry alone
})

test('out of reach is judged on the cache as it was when the beat started', async ($: Engine, on: On) => {
  const { clock, logs, reads } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(32_000, 12_000) }], during: async n => {
    if (n === 1) { await $.turn.start({ text: 'more', turnId: 't2' }); reads.push(usage(32_000, 12_000)); await step($, 't2', 0) }
  } })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(3 * M)
  expect(logs).toContain("beats wait for your next message: this chat's cache was just rewritten by Claude Code, so a beat can't reach it yet")
})

test('/resume starts another conversation: its count and its first-turn hold from zero', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your next message')
  await $.turn.start({ text: 'build', turnId: 't2' }) // the resumed conversation's first turn here
  await step($, 't2', 0)
  await clock.advance(9 * M)
  expect(forks).toEqual([3 * M]) // no mid-turn beat in it
})

test('an idle beat after the first turn reading a few tokens short, writing a long answer, renews', async ($: Engine, on: On) => {
  const { clock, forks, logs, reads } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(44_964, 1_200) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  reads.push(usage(44_923, 66)) // 44,989 cached
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(6 * M)
  expect(logs.filter(l => l.includes("can't reach it yet"))).toEqual([])
  expect(forks).toEqual([3 * M, 6 * M])
})
test('a mid-turn fork raising its own turn events neither starts nor ends a turn', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => {
    if (n === 1) { await $.turn.start({ text: ASK_MID, turnId: 'f1' }); await $.turn.complete({ ...turn, turnId: 'f1' }) }
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(await cmd($, 'now')).toBe('a turn is running; the beat waits for it to end') // t2 still runs
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M, 6 * M]) // and its quiet stretch still beats
})

test('after a compaction, the conversation\'s next turn counts as its first: no mid-turn beat in it', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.complete(turn) // two turns in
  await $.session.compact({ messages: [said('user', 'summary')] } as never)
  await $.turn.start({ text: 'build', turnId: 't3' })
  await step($, 't3', 0)
  await clock.advance(9 * M)
  expect(forks).toEqual([])
})

test('state says what the last beat read and wrote', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(44_783, 12) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect((await stateNow($)).session).toMatchObject({ lastBeatReadTokens: 44_783, lastBeatWrittenTokens: 12 })
})
