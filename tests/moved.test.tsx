// A conversation that goes on under another session id: ← and /background move it (the session left behind is marked
// `continued-in`), /fork and --fork-session copy it. The moved session picks up as it was left, a copy starts fresh, and
// the process a move left behind stops beating.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { marksIn, TAIL_BYTES } from '../hooks/moved'
import { clockText } from '../hooks/text'
import {
  carriedBy, CHAT, cmd, continuedIn, costRow, jsonl, M, on2, PROJECT, setup, stateNow, step, transcriptOf, turn, userRow,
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

const MOVED_LINE = `beats moved here with the conversation: on until ${clockText(2 * H, 0)} (2h left) · they resume after your next message · cache likely warm for 59m more` // said a second in: the time left rounds up, as a deadline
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

test('a moved conversation whose keep-alive time ran out comes back off, and says so', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { ...MOVED, stored: { 'session:a': { ...RECORD_A, keepUntil: -M } } })
  expect((await stateNow($)).session.enabled).toBe(false)
  await clock.advance(5 * M)
  expect(logs).toEqual([`beats are off: the keep-alive time ended at ${clockText(-M, 0)}`])
  expect(forks).toEqual([])
})

test('a moved conversation with no record left takes what the conversation carries, a pause included', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { ...MOVED, stored: {}, carried: carriedBy('a', { paused: 'the cache went cold' }) })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, beats: 2, paused: 'the cache went cold' })
  await clock.advance(5 * M)
  expect(logs).toEqual(['beats moved here with the conversation: on · they resume after your next message · cache likely warm for 59m more'])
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

// the process ← leaves behind: alive, as the agent view's host, with no event to say the conversation moved

/** The left-behind session: on, beating every 3 minutes, its transcript in place. */
const LEFT: World = { settings: { interval: 3 }, files: { [transcriptOf('s1')]: jsonl(userRow('s1')) } }

test('the session ← left behind stops beating once its transcript says the conversation moved, and says nothing', async ($: Engine, on: On) => {
  const { clock, forks, logs, appendTo, fsReads, afters } = await setup($, on, LEFT)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  appendTo('s1', continuedIn('s1', 'b', 4 * M))
  appendTo('s1', costRow('s1'))
  const before = logs.length
  await clock.advance(30 * M)
  expect(forks).toEqual([3 * M])
  expect(logs.slice(before)).toEqual(['this conversation moved to session b, which beats it now: no beats here']) // to the debug log
  const waits = afters()
  await clock.advance(60 * M)
  expect(afters()).toBe(waits) // no timer left
  // read only before each beat, and only its own transcript
  expect(fsReads.map(r => r.path)).toEqual([transcriptOf('s1'), transcriptOf('s1')])
})

test('the session left behind reads only its transcript\'s end', async ($: Engine, on: On) => {
  const pad = jsonl(...Array.from({ length: 2000 }, () => userRow('s1', 'x'.repeat(100))))
  const { clock, forks, fsReads, appendTo } = await setup($, on, { ...LEFT, files: { [transcriptOf('s1')]: pad } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  appendTo('s1', continuedIn('s1', 'b', M))
  await clock.advance(3 * M)
  expect(forks).toEqual([])
  const size = pad.length + JSON.stringify(continuedIn('s1', 'b', M)).length + 1
  expect(fsReads).toEqual([{ path: transcriptOf('s1'), offset: size - TAIL_BYTES, length: TAIL_BYTES }])
})

test('the session left behind lets its keep-alive time pass without a word', async ($: Engine, on: On) => {
  const { clock, logs, appendTo } = await setup($, on, LEFT)
  await $.turn.complete(turn)
  await cmd($, '10m') // the cache outlives it: no beat is armed, only its end
  appendTo('s1', continuedIn('s1', 'b', M))
  const before = logs.length
  await clock.advance(15 * M)
  expect(logs.slice(before).filter(l => l.includes('kept warm') || l.includes('keep-alive'))).toEqual([])
})

test('a mark older than this process is another\'s: a conversation resumed after it moved beats here', async ($: Engine, on: On) => {
  const files = { [transcriptOf('s1')]: jsonl(userRow('s1'), continuedIn('s1', 'b', -10 * M), costRow('s1')) }
  const { clock, forks } = await setup($, on, { ...LEFT, files, chat: CHAT, stored: { 'session:s1': on2 } })
  await $.turn.start({ text: 'back', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
})

test('a message in the session left behind makes it beat again: only a later move stops it', async ($: Engine, on: On) => {
  const { clock, forks, appendTo } = await setup($, on, LEFT)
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
  appendTo('s1', continuedIn('s1', 'c', 7 * M))
  await clock.advance(3 * M)
  expect(forks).toEqual([6 * M])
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
