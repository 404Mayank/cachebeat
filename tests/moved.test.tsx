// A conversation that goes on under another session id: ← and /background move it (the session left behind is marked
// `continued-in`), /fork and --fork-session copy it. The moved session picks up as it was left, a copy starts fresh, and
// the process a move left behind stops beating.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { answeredSince, marksIn, TAIL_BYTES } from '../hooks/moved'
import { clockText } from '../hooks/text'
import {
  answerRow, carriedBy, CHAT, cmd, CONFIG, continuedIn, costRow, jobOf, jsonl, liveAs, M, on2, PROJECT, setup, stateNow, step, submit, transcriptOf, turn, userRow,
} from './harness'
import type { World } from './harness'

const H = 60 * M
/** A's record as the session ← left behind wrote it: on until 2h, its cache last read at 0, a day of Stats. */
const RECORD_A = { v: 1, at: 0, enabled: true, keepUntil: 2 * H, beats: 2, warm: 0, turnAt: 0, ttl: '1h', stats: { '1970-01-01': { beats: 2 } } }
/** B, the session ← moved the conversation from A to: A's transcript ends with the mark naming B, then a row more. */
const MOVED: World = {
  id: 'b', chat: CHAT, settings: { interval: 3 }, carried: carriedBy('a', { keepUntil: 2 * H }), stored: { 'session:a': RECORD_A },
  files: { [transcriptOf('a')]: jsonl(userRow('a'), continuedIn('a', 'b'), costRow('a')) },
}
/** F, the session /fork copied A's conversation to: A's transcript has no mark naming it. */
const COPIED: World = { ...MOVED, id: 'f', files: { [transcriptOf('a')]: jsonl(userRow('a'), costRow('a')) } }

const MOVED_LINE = `beats moved here with the conversation: on until ${clockText(2 * H, 0)} (2h left) · they resume after your next message, and until then the session it left beats it if still open · cache likely warm for 59m more` // said a second in: the time left rounds up, as a deadline
const WAITS = 'this conversation moved here from another session'

test('a continued-in row is read for the session it names and when, and nothing else is', () => {
  const text = jsonl(userRow('a', 'continued-in'), continuedIn('a', 'b', 5 * M), { type: 'continued-in', continuedInSessionId: '../daemon/roster' }) + '{"type":"continued-in", cut'
  expect(marksIn(text)).toEqual([{ to: 'b', at: 5 * M }])
})

test('a session ← moved here picks up as the conversation was left: on, the keep-alive time left; beats after its first turn', async ($: Engine, on: On) => {
  const { clock, forks, logs, store } = await setup($, on, MOVED)
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120, beats: 2, paused: WAITS })
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', lastReadMinutesAgo: 0 }) // the session before's last read
  await clock.advance(1000)
  expect(logs).toEqual([MOVED_LINE])
  // Claude Code forks nothing in a process before a turn has run in it: beats wait for the next message
  await clock.advance(10 * M)
  expect(forks).toEqual([])
  await $.turn.start({ text: 'back', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([13 * M + 1000])
  // its own record from here, the Stats days left in A's
  expect(store.get('session:b')).toMatchObject({ enabled: true, keepUntil: 2 * H, beats: 3 })
  expect(Object.values((store.get('session:b') as { stats: Record<string, { beats: number }> }).stats).map(d => d.beats)).toEqual([1])
  expect(store.get('session:a')).toEqual(RECORD_A)
})

test('/background, which ended the session before, is a move too: its record and mark are all it needs', async ($: Engine, on: On) => {
  await setup($, on, { ...MOVED, carried: carriedBy('a', { enabled: false, keepUntil: null }) })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120 }) // the record is fresher than what the transcript carries
})

// /background ended the session it left: no process holds it, so nothing keeps the cache warm but a message
const GONE_LINE = `beats moved here with the conversation: on until ${clockText(2 * H, 0)} (2h left) · they resume after your next message, and nothing keeps the cache warm until then · cache likely warm for 59m more · send a message by ${clockText(H, 0)} to keep the cache warm`

test('a move that left no process behind (/background) says nothing keeps the cache warm, and by when to send a message', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { ...MOVED, files: { ...MOVED.files, ...liveAs(5, 'b'), ...liveAs(6, 's1') } })
  await clock.advance(1000)
  expect(logs).toEqual([GONE_LINE])
})

test('a move whose left-behind session is still running (←) keeps its line: that session beats until a turn runs here', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { ...MOVED, files: { ...MOVED.files, ...liveAs(5, 'b'), ...liveAs(7, 'a') } })
  await clock.advance(1000)
  expect(logs).toEqual([MOVED_LINE])
})

test('a moved conversation whose keep-alive time ran out comes back off, and says so', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { ...MOVED, stored: { 'session:a': { ...RECORD_A, keepUntil: -M } } })
  expect((await stateNow($)).session.enabled).toBe(false)
  await clock.advance(5 * M)
  expect(logs).toEqual([`beats are off: the keep-alive time ended at ${clockText(-M, 0)}`])
  expect(forks).toEqual([])
})

test('what the person set for the conversation alone about cold sessions moves with it, from its record or, with none left, from what it carries', async ($: Engine, on: On) => {
  await setup($, on, { ...MOVED, stored: { 'session:a': { ...RECORD_A, mine: { coldSend: 'never' } } } })
  expect(await cmd($, 'sending')).toStartWith('Sending to a cold session: never send (this session)')
})

test('and with no record left, from what it carries', async ($: Engine, on: On) => {
  await setup($, on, { ...MOVED, stored: {}, carried: carriedBy('a', { mine: { coldSend: 'never', coldGuardTokens: 5 } }) })
  expect(await cmd($, 'sending')).toStartWith('Sending to a cold session: never send (this session)')
})

test('a moved conversation with no record left takes what the conversation carries, a pause included', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { ...MOVED, stored: {}, carried: carriedBy('a', { paused: 'the cache went cold' }) })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, beats: 2, paused: 'the cache went cold' })
  await clock.advance(5 * M)
  expect(logs).toEqual(['beats moved here with the conversation: on · they resume after your next message, and until then the session it left beats it if still open · cache likely warm for 59m more'])
  expect(forks).toEqual([])
})

test('/fork and --fork-session copy the conversation: it starts as New sessions start says, and nothing of the record carries', async ($: Engine, on: On) => {
  const { clock, forks, logs, store, fsReads } = await setup($, on, COPIED)
  expect((await stateNow($)).session).toMatchObject({ enabled: false, keepAliveMinutesLeft: null, beats: 0 })
  await clock.advance(10 * M)
  expect([forks, logs]).toEqual([[], []])
  expect(store.get('session:a')).toEqual(RECORD_A)
  // the mark looked for at the start, then four times over two seconds, and no more
  expect(fsReads.map(r => r.path)).toEqual(Array(5).fill(transcriptOf('a')))
})

test('a copy with New sessions start on says the resume line once the move is ruled out, not before', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { ...COPIED, settings: { interval: 3, defaultOn: true } })
  await clock.advance(1500)
  expect(logs).toEqual([])
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message'])
})

test('a move whose mark is written just after the new session starts is still taken over', async ($: Engine, on: On) => {
  const { clock, logs, appendTo } = await setup($, on, { ...MOVED, files: COPIED.files })
  expect((await stateNow($)).session.enabled).toBe(false)
  await clock.advance(700)
  appendTo('a', continuedIn('a', 'b', 700))
  await clock.advance(1300)
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120, paused: WAITS })
  expect(logs).toEqual([MOVED_LINE])
})

// A ← made while Claude answers: Claude Code continues the conversation in a pre-warmed spare process, whose own turn
// (`--reply-on-resume`, the answer cut short) starts before session.start has run there
test('a ← made mid-turn: the turn the new process runs at once, before its start, does not hide the move', async ($: Engine, on: On) => {
  const { start, clock, forks, logs, fsReads } = await setup($, on, { ...MOVED, isStartLeft: true })
  await $.turn.start({ text: '', turnId: 'r' }) // Claude Code's reply on resume, raised ahead of session.start
  await start()
  expect(fsReads.map(r => r.path)).toContain(transcriptOf('a'))
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120, beats: 2, paused: null })
  await clock.advance(1000)
  expect(logs).toEqual([`beats moved here with the conversation: on until ${clockText(2 * H, 0)} (2h left) · they go on after this turn · cache likely warm for 59m more`])
  // the turn running here holds the conversation's snapshot once it ends: beats follow it, as after any turn
  await step($, 'r', 0)
  await $.turn.complete({ ...turn, turnId: 'r' })
  await clock.advance(60 * M)
  expect(forks.length).toBeGreaterThan(0)
  expect((await stateNow($)).session.leftFrom).toBe(undefined)
})

test('a ← made mid-turn whose mark comes late is still taken over, the turn running', async ($: Engine, on: On) => {
  const { clock, appendTo } = await setup($, on, { ...MOVED, files: COPIED.files })
  await $.turn.start({ text: '', turnId: 'r' })
  await clock.advance(700)
  appendTo('a', continuedIn('a', 'b', 700))
  await clock.advance(1300)
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120, paused: null })
})

test('← twice with no message between: the conversation still names the first session, whose mark leads to the second', async ($: Engine, on: On) => {
  const files = {
    [transcriptOf('a')]: jsonl(userRow('a'), continuedIn('a', 'b'), costRow('a')),
    [transcriptOf('b')]: jsonl(userRow('b'), continuedIn('b', 'c', M)),
  }
  const record = { ...RECORD_A, keepUntil: 3 * H }
  await setup($, on, { ...MOVED, id: 'c', files, stored: { 'session:a': RECORD_A, 'session:b': record } })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 180 }) // B's record: the latest
})

test('what the conversation carries is not a path: one naming anything but a session is read as nothing', async ($: Engine, on: On) => {
  const { fsReads, stats } = await setup($, on, { ...MOVED, carried: carriedBy('../../daemon/roster') })
  expect((await stateNow($)).session.enabled).toBe(false)
  expect([fsReads, stats]).toEqual([[], []])
})

test('--resume keeps its own record, and reads no transcript', async ($: Engine, on: On) => {
  const { fsReads, stats } = await setup($, on, { ...MOVED, id: 'a', carried: carriedBy('a') })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120, paused: 'this conversation was resumed' })
  expect([fsReads, stats]).toEqual([[], []])
})

test('the conversation carries its session id and state in its transcript, written only when it changes', async ($: Engine, on: On) => {
  const { clock, carriedWrites } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  const written = carriedWrites.length
  expect(carriedWrites.at(-1)).toEqual({ value: expect.objectContaining({ v: 1, id: 's1', enabled: true, turns: 1 }), lasts: 'transcript' })
  await clock.advance(2 * M) // steps redraw the line, and change nothing carried
  expect(carriedWrites.length).toBe(written)
  // a turn saves at each request's start, its end and in between: a write only where something carried changed
  await $.turn.start({ text: 'more', turnId: 't2' })
  await step($, 't2', 0)
  await step($, 't2', 1)
  await $.turn.complete({ ...turn, turnId: 't2' })
  const values = carriedWrites.map(w => JSON.stringify((w as { value: unknown }).value))
  expect(values.filter((v, i) => v === values[i - 1])).toEqual([])
})

// the process ← leaves behind: alive, as the agent view's host, with no event to say the conversation moved. The session
// the conversation went to forks nothing before a turn has run there, so this one beats on for it until then

/** The left-behind session: on, beating every 3 minutes, its transcript in place; B's, as the move copied it, beside it. */
const LEFT: World = {
  settings: { interval: 3 },
  files: { [transcriptOf('s1')]: jsonl(userRow('s1')), [transcriptOf('b')]: jsonl(userRow('b'), answerRow('b', 0)) },
}
const GOES_ON = 'this conversation moved to session b: beats go on here until a turn runs there'
const STANDS_DOWN = 'this conversation moved to session b, which beats it now: no beats here'

/** The left-behind session, on and beating, its transcript marking the move to B at 4m. */
const leftAndMoved = async ($: Engine, on: On, world: World = LEFT) => {
  const kit = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await kit.clock.advance(3 * M)
  kit.appendTo('s1', continuedIn('s1', 'b', 4 * M))
  kit.appendTo('s1', costRow('s1'))
  return kit
}

test('an answer after the move is a turn there; a copied, synthetic or subagent\'s answer is not', () => {
  const synthetic = answerRow('b', 5 * M, { message: { role: 'assistant', model: '<synthetic>', content: [] } })
  expect(answeredSince(jsonl(userRow('b'), answerRow('b', 4 * M), synthetic, answerRow('b', 5 * M, { isSidechain: true })), 4 * M)).toBe(false)
  expect(answeredSince(jsonl(answerRow('b', 4 * M + 1)) + '{"type":"assistant", cut', 4 * M)).toBe(true)
})

test('the session ← left behind beats on for the session the conversation went to until a turn runs there, then stops without a word', async ($: Engine, on: On) => {
  const { clock, forks, logs, appendTo, fsReads, afters } = await leftAndMoved($, on)
  const before = logs.length
  await clock.advance(6 * M)
  expect(forks).toEqual([3 * M, 6 * M, 9 * M])
  appendTo('b', userRow('b', 'back'))
  appendTo('b', answerRow('b', 10 * M))
  await clock.advance(30 * M)
  expect(forks).toEqual([3 * M, 6 * M, 9 * M])
  expect(logs.slice(before)).toEqual([GOES_ON, '♥ kept warm · 90k read, 0 written', '♥ kept warm · 90k read, 0 written', STANDS_DOWN]) // the two lines to the debug log
  const waits = afters()
  await clock.advance(60 * M)
  expect(afters()).toBe(waits) // no timer left
  // before each beat: its own transcript, then once the move shows, the end of B's too
  expect(fsReads.map(r => r.path)).toEqual([transcriptOf('s1'), transcriptOf('s1'), transcriptOf('b'), transcriptOf('s1'), transcriptOf('b'), transcriptOf('s1'), transcriptOf('b')])
})

test('the conversation resumed under this id in another process after the move (--resume): that one beats it, and this one stops', async ($: Engine, on: On) => {
  const { clock, forks, logs, appendTo } = await leftAndMoved($, on)
  appendTo('s1', userRow('s1', 'back'))
  appendTo('s1', answerRow('s1', 5 * M)) // answered there: its own beats follow its turn
  await clock.advance(10 * M)
  expect(forks).toEqual([3 * M])
  expect(logs.at(-1)).toBe('this conversation went on under this session\'s id in another process (a resume), which beats it now: no beats here')
})

test('the session the conversation went to closed before any turn there: the one left behind stops at its next beat', async ($: Engine, on: On) => {
  const files = { ...LEFT.files, ...liveAs(7, 'b'), ...liveAs(8, 's1'), ...jobOf('b', 'working') }
  const { clock, forks, logs, writeFile, removeFile, fsReads, lists } = await leftAndMoved($, on, { ...LEFT, files })
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M, 6 * M])
  // removed from the agents view (ctrl+x): its job stopped, and its process gone
  writeFile(`${CONFIG}/jobs/b/state.json`, jobOf('b', 'stopped')[`${CONFIG}/jobs/b/state.json`]!)
  removeFile(`${CONFIG}/sessions/7.json`)
  await clock.advance(9 * M)
  expect(forks).toEqual([3 * M, 6 * M])
  expect(logs.at(-1)).toBe('this conversation moved to session b, which was closed: no beats here')
  // only transcripts, the running sessions' files and the job's are read: never anything else of Claude Code's folder
  const allowed = new RegExp(`^(${PROJECT}/[\\w-]+\\.jsonl|${CONFIG}/sessions/\\d+\\.json|${CONFIG}/jobs/[\\w-]{1,8}/state\\.json)$`)
  expect(fsReads.map(r => r.path).filter(p => !allowed.test(p))).toEqual([])
  expect(lists.every(p => p === `${CONFIG}/sessions`)).toBe(true)
})

test('a stopped job whose session a process holds again (claude --resume of it) is not closed: beats go on for it', async ($: Engine, on: On) => {
  const files = { ...LEFT.files, ...liveAs(9, 'b'), ...jobOf('b', 'stopped') }
  const { clock, forks } = await leftAndMoved($, on, { ...LEFT, files })
  await clock.advance(6 * M)
  expect(forks).toEqual([3 * M, 6 * M, 9 * M])
})

test('no turn where the conversation went, for two hours since the move: the session left behind stops beating for it', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await leftAndMoved($, on, { ...LEFT, files: { ...LEFT.files, ...liveAs(7, 'b'), ...jobOf('b', 'working') } })
  await cmd($, '8h')
  await clock.advance(4 * 60 * M)
  expect(forks.at(-1)).toBe(123 * M) // the last beat inside two hours from the move at 4m
  expect(logs.at(-1)).toBe('this conversation moved to session b two hours ago, as long as the session left behind beats for it: no beats here')
})

test('the session left behind reads only the ends of the transcripts', async ($: Engine, on: On) => {
  const pad = jsonl(...Array.from({ length: 2000 }, () => userRow('s1', 'x'.repeat(100))))
  const { clock, forks, fsReads, appendTo } = await setup($, on, { ...LEFT, files: { ...LEFT.files, [transcriptOf('s1')]: pad, [transcriptOf('b')]: pad } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  appendTo('s1', continuedIn('s1', 'b', M))
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  const size = pad.length + JSON.stringify(continuedIn('s1', 'b', M)).length + 1
  expect(fsReads).toEqual([
    { path: transcriptOf('s1'), offset: size - TAIL_BYTES, length: TAIL_BYTES },
    { path: transcriptOf('b'), offset: pad.length - TAIL_BYTES, length: TAIL_BYTES },
  ])
})

test('beats turned off in the session the conversation went to: the one left behind stops', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await leftAndMoved($, on, { ...LEFT, stored: { 'session:b': { ...on2, enabled: false } } })
  await clock.advance(10 * M)
  expect(forks).toEqual([3 * M])
  expect(logs.at(-1)).toBe('this conversation moved to session b, which has beats off: no beats here')
})

test('the keep-alive time set in the session the conversation went to is the one the session left behind keeps', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await leftAndMoved($, on, { ...LEFT, stored: { 'session:b': { ...on2, keepUntil: 100 * M } } })
  await cmd($, '30m') // this session's own: B's record has 1h 40m, inside the two hours a hand-off lasts
  await clock.advance(4 * H)
  expect(forks.at(-1)).toBeGreaterThan(33 * M) // past this session's own time; the cache, kept to its last hour, outlives B's time from there
  expect(logs.filter(l => l.startsWith('stopped'))).toHaveLength(1)
  expect(logs.at(-1)).toBe(`stopped: kept warm until ${clockText(100 * M, 100 * M)}, as asked`)
})

test('a keep-alive time cut short in the session the conversation went to ends the beats left behind then', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await leftAndMoved($, on, { ...LEFT, stored: { 'session:b': { ...on2, keepUntil: 70 * M } } })
  await cmd($, '2h')
  await clock.advance(3 * H)
  expect(forks.at(-1)).toBeLessThan(70 * M) // the cache outlives it from the last: no beat after
  expect(logs.at(-1)).toBe(`stopped: kept warm until ${clockText(70 * M, 70 * M)}, as asked`)
})

test('the session left behind ends its own keep-alive time as asked while no turn has run where the conversation went', async ($: Engine, on: On) => {
  const { clock, logs, appendTo } = await setup($, on, LEFT)
  await $.turn.complete(turn)
  await cmd($, '10m') // the cache outlives it: no beat is armed, only its end
  appendTo('s1', continuedIn('s1', 'b', M))
  await clock.advance(15 * M)
  expect(logs.at(-1)).toBe(`stopped: kept warm until ${clockText(10 * M, 10 * M)}, as asked`)
})

test('a keep-alive time that ends here goes on to the later one set where the conversation went', async ($: Engine, on: On) => {
  const { clock, logs, appendTo } = await setup($, on, { ...LEFT, stored: { 'session:b': { ...on2, keepUntil: 20 * M } } })
  await $.turn.complete(turn)
  await cmd($, '10m') // the cache outlives both: no beat is armed, only the time's end
  appendTo('s1', continuedIn('s1', 'b', M))
  await clock.advance(15 * M)
  expect(logs.filter(l => l.startsWith('stopped'))).toEqual([])
  await clock.advance(10 * M)
  expect(logs.at(-1)).toBe(`stopped: kept warm until ${clockText(20 * M, 20 * M)}, as asked`)
})

test('the session left behind lets its keep-alive time pass without a word once a turn ran where the conversation went', async ($: Engine, on: On) => {
  const { clock, logs, appendTo } = await setup($, on, LEFT)
  await $.turn.complete(turn)
  await cmd($, '10m')
  appendTo('s1', continuedIn('s1', 'b', M))
  appendTo('b', answerRow('b', 2 * M))
  const before = logs.length
  await clock.advance(15 * M)
  expect(logs.slice(before).filter(l => l.includes('kept warm') || l.includes('keep-alive'))).toEqual([])
})

test('← twice with no message between: the session left first follows the marks, and stops once the last has a turn', async ($: Engine, on: On) => {
  const files = { ...LEFT.files, [transcriptOf('b')]: jsonl(userRow('b'), continuedIn('b', 'c', 5 * M)), [transcriptOf('c')]: jsonl(userRow('c')) }
  const { clock, forks, logs, appendTo } = await leftAndMoved($, on, { ...LEFT, files })
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M, 6 * M])
  appendTo('c', answerRow('c', 7 * M))
  await clock.advance(6 * M)
  expect(forks).toEqual([3 * M, 6 * M])
  expect(logs.at(-1)).toBe('this conversation moved to session c, which beats it now: no beats here')
})

test('the session the conversation went to keeps no transcript: the one left behind stops', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await leftAndMoved($, on, { ...LEFT, files: { [transcriptOf('s1')]: jsonl(userRow('s1')) } })
  await clock.advance(10 * M)
  expect(forks).toEqual([3 * M])
  expect(logs.at(-1)).toBe('this conversation moved to session b, which keeps no transcript: no beats here')
})

test('a mark older than this process is another\'s: a conversation resumed after it moved beats here', async ($: Engine, on: On) => {
  const files = { [transcriptOf('s1')]: jsonl(userRow('s1'), continuedIn('s1', 'b', -10 * M), answerRow('b', -5 * M), costRow('s1')) }
  const { clock, forks } = await setup($, on, { ...LEFT, files, chat: CHAT, stored: { 'session:s1': on2 } })
  await $.turn.start({ text: 'back', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
})

test('a message in the session left behind makes it beat again: only a later move counts', async ($: Engine, on: On) => {
  const files = { ...LEFT.files, [transcriptOf('b')]: jsonl(userRow('b'), answerRow('b', 2 * M)), [transcriptOf('c')]: jsonl(userRow('c')) }
  const { clock, forks, appendTo } = await setup($, on, { ...LEFT, files })
  await cmd($, 'on')
  await $.turn.complete(turn)
  appendTo('s1', continuedIn('s1', 'b', M))
  await clock.advance(3 * M)
  expect(forks).toEqual([])
  await $.turn.start({ text: 'still here', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(3 * M)
  expect(forks).toEqual([6 * M])
  // moved again, to C, where no turn has run: beats go on for it, as for the first move
  appendTo('s1', continuedIn('s1', 'c', 7 * M))
  await clock.advance(3 * M)
  expect(forks).toEqual([6 * M, 9 * M])
  appendTo('c', answerRow('c', 10 * M))
  await clock.advance(3 * M)
  expect(forks).toEqual([6 * M, 9 * M])
})

test('a turn cut short by a ← in the session left behind ends with no session bound: its hooks still run, and beats go on for the moved one', async ($: Engine, on: On) => {
  const { clock, forks, appendTo, unbind, start, carriedWrites, store } = await setup($, on, { ...LEFT, chat: CHAT, stored: { 'session:s1': on2 } })
  await cmd($, 'on')
  await $.turn.start({ text: 'write a lot', turnId: 't2' })
  await step($, 't2', 0)
  unbind() // the REPL went with the conversation: the messages and commands reject here from now
  appendTo('s1', continuedIn('s1', 'b', 0))
  await $.turn.complete({ ...turn, turnId: 't2', isAborted: true, reason: 'aborted' })
  expect((carriedWrites.at(-1) as { value: { turns: number } }).value.turns).toBe(1) // the turn's end ran to its close
  store.delete('prunedAt')
  await start() // a reload of the module there: its commands can't be listed, and the rest of its start runs
  expect(store.has('prunedAt')).toBe(true)
  await clock.advance(6 * M)
  expect(forks).toEqual([3 * M, 6 * M])
})

test('beating for the session moved to, the one left behind checks no rewind: its REPL, and the messages, are gone', async ($: Engine, on: On) => {
  const { clock, forks, rewind } = await leftAndMoved($, on, { ...LEFT, chat: CHAT, stored: { 'session:s1': on2 } })
  rewind(1) // the messages as the parked process lists them (live, it can't: no session is bound there)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M, 6 * M])
})

test('a message in the session left behind while it beats for the one moved to: the move is past, and beats go on here', async ($: Engine, on: On) => {
  const { clock, forks, appendTo } = await leftAndMoved($, on)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M, 6 * M])
  await $.turn.start({ text: 'still here', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  appendTo('b', answerRow('b', 8 * M)) // a turn there too, after the move: no longer this session's to watch
  await clock.advance(6 * M)
  expect(forks).toEqual([3 * M, 6 * M, 9 * M, 12 * M])
})

// the session the conversation went to, before its first turn: the one left behind may be beating for it

test('the session moved to judges the cache by the beats of the session left behind, until its own first turn', async ($: Engine, on: On) => {
  const { clock, questions, sent, store, gets } = await setup($, on, { ...MOVED, contextTokens: 184_000 })
  await clock.advance(70 * M) // A's last beat at 65m, in its record: the cache warm for 55m more
  store.set('session:a', { ...RECORD_A, at: 65 * M, beats: 23, warm: 65 * M })
  expect((await submit($)).drop).toBe(undefined)
  expect([questions, sent]).toEqual([[], ['go on']])
  // its own turn from here: A's record is read no more
  await $.turn.start({ text: 'go on', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  const reads = gets.filter(k => k === 'session:a').length
  await submit($)
  expect(gets.filter(k => k === 'session:a').length).toBe(reads)
})

test('← again from a session ← brought the conversation to, closed and resumed between: the guard reads the first session\'s beats too', async ($: Engine, on: On) => {
  // A → B (B's record names A), B closed and resumed, then ← to C: A beat on all along, for B, then for C
  const files = { [transcriptOf('b')]: jsonl(userRow('b'), continuedIn('b', 'c'), costRow('b')) }
  const recordB = { ...RECORD_A, beats: 2, warm: 0, leftFrom: ['a'] }
  const { clock, questions, store, answers } = await setup($, on, { ...MOVED, id: 'c', carried: carriedBy('b', { keepUntil: 2 * H }), files, stored: { 'session:b': recordB }, contextTokens: 184_000 })
  answers.push("Don't send") // were it asked
  await clock.advance(70 * M)
  store.set('session:a', { ...RECORD_A, at: 65 * M, beats: 23, warm: 65 * M })
  expect((await submit($)).drop).toBe(undefined)
  expect(questions).toEqual([])
})

test('a session ← brought the conversation to keeps in its record where it came from, for a resume or a later ← to read', async ($: Engine, on: On) => {
  const { store, clock } = await setup($, on, MOVED)
  await clock.advance(1000)
  expect(store.get('session:b')).toMatchObject({ leftFrom: ['a'] })
  // its first turn: its own beats from here, and nothing behind it to read
  await $.turn.start({ text: 'back', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  expect((store.get('session:b') as { leftFrom?: unknown }).leftFrom).toBe(undefined)
})

test('a reload in the session moved to still reads the beats of the session left behind', async ($: Engine, on: On) => {
  const { clock, questions, store, start } = await setup($, on, { ...MOVED, contextTokens: 184_000 })
  await start() // the hooks module reloaded: what it read at the move comes back from the saved state
  await clock.advance(70 * M)
  store.set('session:a', { ...RECORD_A, at: 65 * M, beats: 23, warm: 65 * M })
  expect((await submit($)).drop).toBe(undefined)
  expect(questions).toEqual([])
})

test('with no beat left behind since the move, the session moved to asks before sending to the cold cache', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await setup($, on, { ...MOVED, contextTokens: 184_000 })
  await clock.advance(70 * M)
  answers.push("Don't send")
  await submit($)
  expect(questions).toEqual(['The cache has been cold for 10m, so this message caches 184k tokens again. Send it?'])
})

test('no transcript to read (a session that keeps none here): beats go on as before', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(6 * M)
  expect(forks).toEqual([3 * M, 6 * M])
})

test('every file read is a transcript in the project\'s folder', async ($: Engine, on: On) => {
  const { clock, fsReads, stats } = await setup($, on, COPIED)
  await clock.advance(5 * M)
  expect([...fsReads.map(r => r.path), ...stats].every(p => p.startsWith(`${PROJECT}/`) && p.endsWith('.jsonl'))).toBe(true)
})
