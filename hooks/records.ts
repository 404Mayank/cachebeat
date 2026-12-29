// Each conversation's record in the store, by its id: on or off, the keep-alive time, the beat count, the cache's last
// read and the Stats days, so a resume picks up as it was left and the Stats page adds up every session.
import { atom, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { Carried, Days, Mine, Saved, Ttl } from '../types'
import { TTL_MS, viewOf } from './cache'
import { floored, isObject, mineOf } from './settings'
import { fresh, MIN, MISSED, MOVED, RESUMED, rt } from './runtime'
import type { PeerFacts, ResumeHint } from './runtime'
import { addTo, daysOf, factsFrom, keptAdd } from './stats'
import type { Split, StatsFacts } from './stats'
import { fireAndForget, tell } from './alerts'
import { clockText, keepLeft, PAUSED_WITH } from './text'
import { chosen, lifetime, readTtl } from './ttl'
import { cacheFacts, warmFrom } from './warmth'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const saved = atom({ plugin: 'cachebeat', key: 'saved' } as const, null as Saved | null)
// what the conversation carries in its transcript: written here, read by moved.ts
const carried = { plugin: 'cachebeat', key: 'carried' } as const

export async function save($: EngineInterface) {
  if (!rt.isStarted) return // see Runtime.isStarted
  const copy = { ...rt.s }
  fireAndForget($, update($, saved, () => copy), 'save')
  fireAndForget($, carry($), 'carry')
  await keepRecord($)
  if (rt.conv !== null) await keepRef($, rt.conv)
}

/**
 * What the conversation carries in its transcript, kept with it: this session's id, and its state. The session ← or
 * /background continues it in starts with it, finds the session it came from by the id, and picks up as it was left
 * (moved.ts). Written only when it changes; Claude Code adds it to the transcript once a turn, as a row with no text.
 */
async function carry($: EngineInterface) {
  if (rt.conv === null) return
  const value: Carried = {
    v: 1, id: rt.conv, enabled: rt.s.enabled, keepUntil: rt.s.keepUntil, beats: rt.s.beats, guard: rt.s.guard, ...(Object.keys(rt.s.mine).length ? { mine: rt.s.mine } : {}), warm: rt.s.lastWarm,
    turnAt: rt.s.turnAt, ttl: rt.s.seenTtl, turns: rt.s.turns, real: rt.s.lastReal, asked: rt.s.asked, paused: rt.s.paused, model: rt.s.warmModel,
  }
  const key = JSON.stringify(value)
  if (key === rt.lastCarried) return
  rt.lastCarried = key
  await $.state.set(carried, value, { lasts: 'transcript' })
}

/**
 * A conversation's own on/off, keep-alive time and beat count, in the store by its id, for a resume to pick up, and
 * when its cache was last read: a beat moves that, and Claude Code's resume hint, counting from the last response, doesn't.
 */
export type Kept = {
  v: 1; at: number; enabled: boolean; keepUntil: number | null; beats: number; warm?: number | null; guard?: boolean | null; stats?: unknown
  ttl?: Ttl | null; turnAt?: number | null // the lifetime its last response showed, and when its last request was sent: a new process reads both
  // until its first turn, the sessions a move brought the conversation here from, whose beats keep its cache warm: a
  // resume of it, or a later move on, reads them too (A → B, B resumed, → C: A beats for C)
  leftFrom?: string[]
  mine?: Mine // what the person set for this session alone about messages between sessions
  peer?: Peer // what a session about to message this one judges its cache by (peers.ts); absent before 0.13.0
}

/** `PeerFacts` as last worked out, whether a turn of the main conversation runs, and the session's folder; the record's `warm` says when the cache was last read. */
type Peer = PeerFacts & { busy: boolean; root: string }

/** What this session's record tells the others now; undefined until it is first worked out, between turns. */
const peerNow = (): Peer | undefined => (rt.peer ? { ...rt.peer, busy: rt.busy, root: rt.root } : undefined)

const isTime = (x: unknown) => x === null || (typeof x === 'number' && Number.isFinite(x))
/** A record's `peer`, if it reads as this version writes it. */
const peerOf = (x: unknown): Peer | undefined =>
  isObject(x) && typeof x.busy === 'boolean' && isTime(x.expiresAt) && isTime(x.tokens) && typeof x.isModelNew === 'boolean'
    && typeof x.root === 'string' && (x.ttl === 'unknown' || chosen(x.ttl) !== undefined) ? x as Peer : undefined

const DAY = 24 * 60 * MIN
const OTHERS_EVERY = 10 * MIN // how long the Stats page keeps what it read of the other sessions' records
const KEEP_DAYS = 30 // a record not written for this long is dropped
const keyOf = () => JSON.stringify([rt.conv, rt.s.enabled, rt.s.keepUntil, rt.s.beats, rt.s.guard, rt.s.stats, rt.s.seenTtl, rt.s.turnAt, rt.s.leftFrom, rt.s.mine, peerNow(), rt.peer && rt.s.lastWarm])
/** The most sessions a conversation is followed back through: each move adds one. */
const LEFT_FROM = 8
/** A record's `leftFrom`, if it reads as session ids. */
export const leftOf = (x: unknown) => (Array.isArray(x) ? x.filter((id): id is string => typeof id === 'string' && /^[\w-]{1,64}$/.test(id)).slice(0, LEFT_FROM) : [])

/** The record stored under a key, if it is one this version reads. */
const keptOf = (x: unknown): Kept | null =>
  isObject(x) && x.v === 1 && typeof x.at === 'number' && typeof x.enabled === 'boolean' && typeof x.beats === 'number'
    && (x.keepUntil === null || typeof x.keepUntil === 'number') && (x.warm == null || typeof x.warm === 'number')
    && (x.guard == null || typeof x.guard === 'boolean') && (x.ttl == null || chosen(x.ttl) !== undefined)
    && (x.turnAt == null || typeof x.turnAt === 'number') ? x as Kept : null

/** From here, this session's record is `id`'s; it is written at the next change, not now. */
export function keepAs(id: string | null) {
  rt.conv = id
  rt.others = null // the other sessions' days exclude this conversation's own record
  rt.lastKept = keyOf()
}

/** Writes this conversation's record when its on/off, keep-alive time or beat count changed since it was last written. */
export async function keepRecord($: EngineInterface) {
  if (rt.conv === null) return
  const kept = keyOf()
  if (kept === rt.lastKept) return
  rt.lastKept = kept
  const key = `session:${rt.conv}`
  // a beat changes the count, so the record has the read it made; a turn's read is the resume hint's
  const record = {
    enabled: rt.s.enabled, keepUntil: rt.s.keepUntil, beats: rt.s.beats, warm: rt.s.lastWarm, guard: rt.s.guard, stats: rt.s.stats,
    ...(rt.s.seenTtl ? { ttl: rt.s.seenTtl } : {}), ...(rt.s.turnAt !== null ? { turnAt: rt.s.turnAt } : {}), // once a request was seen
    ...(rt.s.leftFrom.length ? { leftFrom: rt.s.leftFrom } : {}), ...(Object.keys(rt.s.mine).length ? { mine: rt.s.mine } : {}),
    ...(rt.peer ? { peer: peerNow() } : {}),
  }
  // in order: two saves close together would otherwise race, and the earlier could land last
  const writing = rt.keeping.then(async () => storeSet($, key, { v: 1, at: await $.clock.now(), ...record }))
  rt.keeping = writing.catch(() => undefined)
  // a store that can't take the record (it is over its size limit) costs the record and Stats, and no more: beating goes on
  try {
    await writing
  } catch {
    if (!rt.isStoreFull) $.ui.log("its store can't be written (it may be full), so records and Stats aren't kept")
    rt.isStoreFull = true
  }
}

/**
 * Says in the store which conversation this session's ref now means, for a sender that has the ref alone (`idOf`). Kept
 * by the ref and not in the conversation's record, which two terminals can share and a session leaves behind on /clear.
 */
async function keepRef($: EngineInterface, id: string) {
  const at = await $.clock.now()
  const { ref } = rt
  const now = `${ref} ${id} ${Math.floor(at / DAY)}` // once a day at least: it is dropped 30 days on, as a record is
  if (ref === null || rt.conv !== id || now === rt.lastRef) return
  rt.lastRef = now
  const writing = rt.keeping.then(async () => storeSet($, `ref:${ref}`, { v: 1, at, id }))
  rt.keeping = writing.catch(() => undefined)
  await writing.catch(() => (rt.lastRef = '')) // tried again at the next save: until then a sender reads the ref as unknown, or as before
}

/** The conversation the session a ref means holds, as that session last said; null when it never did. */
export async function idOf($: EngineInterface, ref: string) {
  const kept = await $.store.get(`ref:${ref}`)
  return isObject(kept) && typeof kept.id === 'string' ? kept.id : null
}

/**
 * Writes `key`, and once more after dropping the records past 30 days if the store refused it: a store over its size
 * limit, or a lock not got in time. A second refusal rejects.
 */
export async function storeSet($: EngineInterface, key: string, value: unknown) {
  try {
    await $.store.set(key, value)
  } catch {
    await pruneRecords($, true)
    await $.store.set(key, value)
  }
}

/**
 * Drops the records of conversations, and the refs of sessions, not written for 30 days, at most once a day (each read goes through the store's
 * whole file), or now when `isForced` (a write was refused). Deletes first and stamps `prunedAt` last: a full store
 * refuses the stamp, never the deletes that make room. It never throws: it runs at the end of a session's start.
 */
export async function pruneRecords($: EngineInterface, isForced = false) {
  try {
    const now = await $.clock.now()
    if (!isForced) {
      const last = await $.store.get('prunedAt')
      if (typeof last === 'number' && now - last < DAY) return
    }
    for (const key of await $.store.keys()) {
      if (!key.startsWith('session:') && !key.startsWith('ref:')) continue
      const value = await $.store.get(key)
      if (!isObject(value) || typeof value.at !== 'number' || now - value.at > KEEP_DAYS * DAY) await $.store.delete(key)
    }
    await $.store.set('prunedAt', now)
  } catch (err) {
    $.ui.log(`pruning old records: ${err instanceof Error ? err.message : String(err)}`, { to: 'debug' })
  }
}

/**
 * A resumed conversation's own state, from the record of the session that last held it: on or off, the keep-alive
 * time (off once it has passed) and the beat count. With no record, it starts as New sessions start says. Beats wait
 * for the next message either way: nothing of it is cached in this process yet.
 */
export async function restoreConversation($: EngineInterface, id: string | null, record?: Kept | null) {
  const kept = record !== undefined ? record : id === null ? null : await recordOf($, id)
  const now = await $.clock.now()
  const isOver = kept?.keepUntil != null && kept.keepUntil <= now
  const wasOn = rt.s.enabled // the conversation left behind, on /resume
  rt.s = {
    ...fresh, paused: RESUMED, seenTtl: kept?.ttl ?? rt.s.seenTtl, heldSince: rt.s.heldSince,
    ...(kept ? { enabled: kept.enabled && !isOver, keepUntil: isOver ? null : kept.keepUntil, beats: kept.beats, guard: kept.guard ?? null, mine: kept.mine ?? {}, stats: daysOf(kept.stats) } : { enabled: rt.cfg.defaultOn }),
  }
  rt.peer = kept?.peer ?? null
  if (kept?.warm != null) warmFrom(kept.warm)
  // its last request, as the process before saw it: the resume hint counts from its answer, later than the cache does
  if (kept?.turnAt != null) {
    warmFrom(kept.turnAt)
    rt.s.turnAt = kept.turnAt
  }
  rt.s.leftFrom = leftOf(kept?.leftFrom) // a resume before the conversation's first turn here: the beats behind it still count
  rt.offNote = kept?.enabled && isOver ? `beats are off: the keep-alive time ended at ${clockText(kept.keepUntil!, now)}`
    : !kept && wasOn && !rt.s.enabled ? 'beats are off in this conversation' : null
  keepAs(id)
  if (id === null) return
  rt.isRestored = true
  if (rt.resumeHint) await takeHint($, rt.resumeHint)
}

/** The record kept under `id`, if this version reads it and it is under 30 days old: one not yet pruned is as good as gone. */
export async function recordOf($: EngineInterface, id: string): Promise<Kept | null> {
  const stored = keptOf(await $.store.get(`session:${id}`))
  return stored && await $.clock.now() - stored.at <= KEEP_DAYS * DAY ? { ...stored, mine: mineOf(stored.mine), peer: peerOf(stored.peer) } : null
}

/**
 * A conversation ← or /background moved to this session, from the session `prior` (moved.ts): it picks up as it was
 * left there, not as a resume does. On or off, the keep-alive time (off once it has passed), the cold guard, the beat
 * count and when the cache was last read come from `prior`'s record, the freshest, else from what the conversation
 * carries; the rest (its turns, its last message, a pause) from what it carries. Beats wait for the next message, as
 * after a resume: Claude Code forks nothing in a process before a turn has run in it. The cache's last read carries, so
 * the cold guard and the line judge the cache the session before kept warm. The Stats days stay in `prior`'s record,
 * and this session keeps its own record from here.
 */
export async function takeOver($: EngineInterface, id: string, from: Carried, prior: string) {
  const priorRecord = await recordOf($, prior)
  const fromRecord = prior === from.id ? priorRecord : await recordOf($, from.id)
  const record = priorRecord ?? fromRecord
  const was = record
    ? { enabled: record.enabled, keepUntil: record.keepUntil, beats: record.beats, guard: record.guard ?? null, mine: record.mine, warm: record.warm ?? null, turnAt: record.turnAt ?? null, ttl: record.ttl ?? null }
    : from
  const now = await $.clock.now()
  const isOver = was.keepUntil !== null && was.keepUntil <= now
  // a turn already running here (a ← made mid-turn: Claude Code finishes the answer here at once) holds the snapshot a
  // beat forks once it ends, and its requests read the cache: no pause, and no beats of the session left behind to read
  const isTurn = rt.busy
  rt.s = {
    ...fresh, heldSince: rt.s.heldSince, enabled: was.enabled && !isOver, keepUntil: isOver ? null : was.keepUntil, beats: was.beats,
    guard: was.guard, mine: mineOf(was.mine), seenTtl: was.ttl ?? rt.s.seenTtl, turns: from.turns, lastReal: from.real, asked: from.asked,
    paused: isTurn ? null : from.paused ?? MOVED, warmModel: from.model,
  }
  if (was.warm !== null) warmFrom(was.warm)
  if (was.turnAt !== null) {
    warmFrom(was.turnAt)
    rt.s.turnAt = was.turnAt
  }
  rt.offNote = was.enabled && isOver ? `beats are off: the keep-alive time ended at ${clockText(was.keepUntil!, now)}` : null
  // the process ← left behind beats on until this session's first turn, in its own record (moved.ts, `warmedBehind`)
  // and the sessions those came from, by their records: one beating on for the conversation may be further back
  rt.s.leftFrom = isTurn ? [] : [...new Set([prior, from.id, ...leftOf(priorRecord?.leftFrom), ...leftOf(fromRecord?.leftFrom)])].filter(at => at !== id).slice(0, LEFT_FROM)
  keepAs(id)
  rt.lastKept = ''
  rt.lastCarried = ''
  await keepRecord($)
  rt.isRestored = true
  if (rt.resumeHint) await takeHint($, rt.resumeHint)
}

/** The line a moved conversation starts with: beating goes on here, and for how long. Off, it says only why it came back off. */
export async function sayMoved($: EngineInterface, isLeftGone = false) {
  const note = rt.offNote
  rt.offNote = null
  if (!rt.s.enabled) {
    if (note) tell($, note)
    return
  }
  const now = await $.clock.now()
  const until = rt.s.keepUntil === null ? '' : ` until ${clockText(rt.s.keepUntil, now)} (${keepLeft(rt.s.keepUntil, now)})`
  // the session ← left stays open and beats on; after /background it has ended, and nothing keeps the cache warm
  const when = rt.busy ? 'they go on after this turn'
    : isLeftGone ? 'they resume after your next message, and nothing keeps the cache warm until then'
    : 'they resume after your next message, and until then the session it left beats it if still open'
  tell($, `beats moved here with the conversation: on${until} · ${when}${await cacheSaid($, !rt.busy && isLeftGone)}`)
}

/** Whether the cache is likely still warm, as the resume and move lines say it: ` · cache likely warm for 3m more`, or ''. */
async function cacheSaid($: EngineInterface, isUnkept = false) {
  await readTtl($)
  const view = viewOf(cacheFacts(null), await $.clock.now())
  // with nothing beating, the clock time a message must come by: the cache's end
  return view.state === 'warm' ? ` · cache likely warm for ${floored(view.expiresAt! - view.at)} more${isUnkept ? ` · send a message by ${clockText(view.expiresAt!, view.at)} to keep the cache warm` : ''}`
    : view.state === 'cold' ? ` · cache cold for ${floored(view.coldFor!)}`
    : view.lastWarm !== null ? ` · cache last read ${floored(view.at - view.lastWarm)} ago, its lifetime not known yet` : ''
}

/**
 * Claude Code's hint on a resumed or forked conversation, once this session's state is in place. One naming another
 * conversation than the one kept is a hand-over, as /clear is: from here, changes go to that conversation's record.
 */
export async function takeHint($: EngineInterface, hint: ResumeHint) {
  seedFromResume(hint)
  if (hint.id === undefined || hint.id === rt.conv) return
  keepAs(hint.id)
  rt.lastKept = ''
  await keepRecord($)
  await keepRef($, hint.id)
}

/**
 * The cache as Claude Code found it on resuming: last read when its last response came. Its first request's answer
 * then counts from when it was sent, as any request's does.
 */
export function seedFromResume(hint: ResumeHint) {
  rt.resumeHint = null
  if (hint.secondsSince === undefined) return
  const answered = hint.at - hint.secondsSince * 1000
  // the record's own request time is when that response's request was sent, earlier than its answer's end: the cache
  // lives from it, so the later hint would keep it warm too long. The record's beats (`warm`) were applied already
  if (rt.s.turnAt !== null && answered > rt.s.turnAt) return
  warmFrom(answered)
}

/** The resume line: when beats start, and whether the cache is likely still warm, as far as the resume hint said. */
export async function sayResumed($: EngineInterface) {
  const note = rt.offNote
  rt.offNote = null
  if (!rt.s.enabled) {
    if (note) tell($, note)
    return
  }
  tell($, `${rt.isCloud ? `beats ${PAUSED_WITH}, and ` : 'beats '}resume after your next message${await cacheSaid($)}`)
}

/**
 * What the Stats tab draws: the other sessions' recorded days, read when the pane or the command opens and then every ten
 * minutes (each read of the store goes through its whole file), and this conversation's own, live.
 */
export async function statsFacts($: EngineInterface): Promise<StatsFacts> {
  const now = await $.clock.now()
  if (!rt.others || now - rt.others.at >= OTHERS_EVERY) {
    const days: Days[] = []
    for (const key of await $.store.keys()) {
      if (!key.startsWith('session:') || key === `session:${rt.conv}`) continue
      const kept = keptOf(await $.store.get(key))
      if (kept) days.push(daysOf(kept.stats))
    }
    rt.others = { at: now, days }
  }
  return factsFrom(rt.others.days, rt.s.stats, now)
}

/**
 * A turn's first request, answered: if it came back to a cache that beats alone kept warm, it is counted, and the
 * re-cache it avoided. That is so when beats ran since the last request, it read what that one cached, and it came later
 * than the cache would have lasted from the turn before: counted from that turn's end, which can only miss a kept turn.
 */
export async function countKept($: EngineInterface, model: string, got: number, wasCached: number, sentAt: number, split?: Split | null) {
  const since = rt.beatsSince
  rt.beatsSince = 0
  if (since === 0 || rt.s.lastReal === null || wasCached === 0 || got + MISSED < wasCached) return
  if (sentAt - rt.s.lastReal <= TTL_MS[lifetime()]) return
  await countDay($, keptAdd(model, lifetime(), got, split))
}

/** Adds to today's counts in this conversation's record, which the next save writes. */
export async function countDay($: EngineInterface, add: Parameters<typeof addTo>[2]) {
  rt.s.stats = addTo(rt.s.stats, await $.clock.now(), add)
}
