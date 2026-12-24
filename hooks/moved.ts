// A conversation that went on in another session. ← and /background continue it in a new process under a new id, as
// /fork and --fork-session copy it, and the new session can't tell which from its start alone. A move marks the session
// it left: Claude Code appends a `continued-in` row, naming the new id, to that session's transcript. So the new session
// reads the transcript of the session it came from (named by what the conversation carries, records.ts): marked with its
// own id, it was moved here and picks up as the conversation was left; unmarked, it is a copy and starts as new sessions
// do. The session ← left behind stays alive with no event, and reads its own transcript before a beat: marked, it beats
// on for the new session until a turn has run there (before one, Claude Code forks nothing there), then stops; also
// once the conversation is answered under its own id in another process (a resume), once the new session is closed,
// and two hours after the move. So one process at most beats a conversation.
// Only transcripts are read, and only their ends: this conversation's own, those of the sessions it came from, and
// those of the sessions it went to; and, beating for a session it went to, Claude Code's running sessions' files and
// that session's job file, to tell whether it was closed.
import type { EngineInterface } from 'claude-code'
import type { Carried, Ttl } from '../types'
import { isObject } from './settings'
import { rt } from './runtime'
import { recordOf } from './records'
import { setPulse } from './view'
import { warmFrom } from './warmth'

// kept with the conversation, in its transcript: written by records.ts, read here (see runtime.ts on atoms)
const carried = { plugin: 'cachebeat', key: 'carried' } as const

/** How much of a transcript's end is read: the mark comes near it, a few short rows after it at most. */
export const TAIL_BYTES = 64 * 1024
/**
 * How far back the sessions are followed: ← twice with no message between leaves the conversation carrying the first
 * session's id (what it carries joins its transcript with a turn), so the first's mark leads to the second's.
 */
const CHAIN = 4
/**
 * The longest this process beats for the session a move took the conversation to, from the move: a session never taken
 * up there (closed in a way no file shows, or left open and forgotten) would have it beat to its own stop rules, eight
 * hours by default. The keep-alive time there (or here) ends it sooner.
 */
export const HANDOFF_MS = 2 * 60 * 60_000
/** A session id as a transcript file's name: never a path, whatever the transcript says. */
const ID = /^[\w-]{1,64}$/

/** A `continued-in` row: the session it names, and when it was written (NaN when it says no time). */
export type Mark = { to: string; at: number }

/** The `continued-in` rows in a transcript's text. */
export function marksIn(text: string): Mark[] {
  const marks: Mark[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"continued-in"')) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue // not a row
    }
    if (!isObject(row) || row.type !== 'continued-in' || typeof row.continuedInSessionId !== 'string' || !ID.test(row.continuedInSessionId)) continue
    marks.push({ to: row.continuedInSessionId, at: typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN })
  }
  return marks
}

/** A transcript's last 64 KiB, less a first row the read cut; '' when there is none to read. */
export async function transcriptEnd($: EngineInterface, path: string) {
  try {
    const { size } = await $.fs.stat(path)
    if (size <= 0) return ''
    const offset = Math.max(0, size - TAIL_BYTES)
    const text = await $.fs.read(path, { offset, length: size - offset })
    return offset === 0 ? text : text.slice(text.indexOf('\n') + 1)
  } catch {
    return '' // gone, or not to be read: no mark
  }
}

/**
 * Claude Code's files of its running sessions (`sessions/<pid>.json`), parsed; null for one that can't be read. Only
 * these: the `.key` files beside them are no plugin's to read. `config` is Claude Code's folder. Rejects with no such folder.
 */
export async function sessionFiles($: EngineInterface, config: string): Promise<unknown[]> {
  const files: unknown[] = []
  for (const entry of await $.fs.list(`${config}sessions`)) {
    if (entry.kind !== 'file' || !/^\d{1,10}\.json$/.test(entry.name)) continue
    try {
      files.push(JSON.parse(await $.fs.read(`${config}sessions${config.at(-1)}${entry.name}`)))
    } catch {
      files.push(null)
    }
  }
  return files
}

/**
 * Whether the session `id` was closed: its job removed from the agents view (`jobs/<its first 8>/state.json` says
 * `stopped`) and no running process holds it (none of `sessions/<pid>.json` names it: `claude --resume` of it holds it
 * again). `config` is Claude Code's folder, which holds `projects`. Read only when beating for it, and only these files:
 * the same folder holds what no plugin may read (`daemon/roster.json`, the `sessions/*.key` files). Anything unread or
 * laid out otherwise is no sign: false.
 */
async function isClosed($: EngineInterface, config: string, id: string) {
  const sep = config.at(-1)
  try {
    const running = await sessionFiles($, config)
    if (running.some(live => live === null || (isObject(live) && live.sessionId === id))) return false
    const job: unknown = JSON.parse(await $.fs.read(`${config}jobs${sep}${id.slice(0, 8)}${sep}state.json`))
    return isObject(job) && job.sessionId === id && job.state === 'stopped'
  } catch {
    return false
  }
}

/**
 * Whether the sessions the conversation came from are already gone: no running process holds any of them, as
 * `sessions/<pid>.json` shows, while this session's own is there to show the folder reads right (`/background` ended the
 * process; `←` leaves it as the agents view's host, whose file stays). Said in the moved session, before its first turn,
 * of `rt.s.leftFrom`. Anything unread, or laid out otherwise, is no sign: false.
 */
export async function leftBehindGone($: EngineInterface) {
  if (rt.s.leftFrom.length === 0) return false
  try {
    const own = await transcriptOf($)
    const config = own && configOf(own.dir)
    if (!config) return false
    const files = await sessionFiles($, config)
    if (files.includes(null)) return false
    const live = new Set(files.map(file => (isObject(file) ? file.sessionId : undefined)))
    return live.has(await $.session.id()) && !rt.s.leftFrom.some(id => live.has(id))
  } catch {
    return false
  }
}

/** Claude Code's folder from a transcript's (`<config>/projects/<project>/`), with its separator; null if laid out otherwise. */
export const configOf = (dir: string) => /^(.+[\\/])projects[\\/][^\\/]+[\\/]$/.exec(dir)?.[1] ?? null

/** This session's transcript file, and the folder its siblings share; null in a session that keeps none here. */
export async function transcriptOf($: EngineInterface) {
  try {
    const { transcriptPath } = await $.session.info()
    const cut = Math.max(transcriptPath.lastIndexOf('/'), transcriptPath.lastIndexOf('\\'))
    return cut < 0 ? null : { path: transcriptPath, dir: transcriptPath.slice(0, cut + 1) }
  } catch {
    return null
  }
}

const isTime = (x: unknown) => x === null || (typeof x === 'number' && Number.isFinite(x))
const isTtl = (x: unknown): x is Ttl | null => x === null || x === '5m' || x === '1h'

/** What the conversation carries, if it reads as this version writes it: the transcript can be edited by hand. */
export function carriedOf(x: unknown): Carried | null {
  if (!isObject(x) || x.v !== 1 || typeof x.id !== 'string' || !ID.test(x.id)) return null
  if (typeof x.enabled !== 'boolean' || typeof x.beats !== 'number' || typeof x.turns !== 'number') return null
  if (!isTime(x.keepUntil) || !isTime(x.warm) || !isTime(x.turnAt) || !isTime(x.real) || !isTime(x.asked) || !isTtl(x.ttl)) return null
  if (!(x.guard === null || typeof x.guard === 'boolean') || !(x.mine === undefined || isObject(x.mine))) return null
  if (!(x.paused === null || (typeof x.paused === 'string' && x.paused.length <= 200))) return null
  if (!(x.model === null || (typeof x.model === 'string' && x.model.length <= 200))) return null
  return x as Carried
}

/**
 * What the conversation carries from another session than `id`: the one it was in before, moved or copied. Null when it
 * carries nothing, or carries this session's own (a resume).
 */
export async function carriedFrom($: EngineInterface, id: string): Promise<Carried | null> {
  try {
    const c = carriedOf((await $.state.get(carried)).value)
    return c && c.id !== id ? c : null
  } catch {
    return null
  }
}

/**
 * The session that moved the conversation to `id` (← or /background), from `from` on: `from` itself when its transcript
 * names `id`, else a session it continued in that does, followed a few steps. Null for a copy (/fork, --fork-session),
 * and for a move whose mark isn't written yet.
 */
export async function movedFrom($: EngineInterface, from: string, id: string): Promise<string | null> {
  const own = await transcriptOf($)
  if (own === null) return null
  const seen = new Set([id])
  let ids = [from]
  for (let step = 0; step < CHAIN && ids.length > 0; step++) {
    const next: string[] = []
    for (const at of ids) {
      if (seen.has(at)) continue
      seen.add(at)
      const marks = marksIn(await transcriptEnd($, `${own.dir}${at}.jsonl`))
      if (marks.some(m => m.to === id)) return at
      next.push(...marks.map(m => m.to))
    }
    ids = next
  }
  return null
}

/**
 * The move this conversation made to another session (← or /background) since this process took it: the last mark in
 * its transcript's end (`text`) naming another id, written after `heldSince`. An older mark is another process's: this
 * conversation was resumed after it moved, and is this session's again.
 */
async function movedOn($: EngineInterface, text: string): Promise<Mark | null> {
  const id = await $.session.id()
  const since = rt.s.heldSince ?? 0
  return marksIn(text).filter(m => m.to !== id && m.at >= since).at(-1) ?? null
}

/**
 * Whether a transcript's text holds an answer the model gave after `since`: a turn has run in that session since the
 * move, so it holds the conversation's snapshot and beats it itself. Claude Code's own rows in the model's place (an API
 * error, "No response requested.") are no answer, and a subagent's are no turn of the conversation.
 */
export function answeredSince(text: string, since: number) {
  for (const line of text.split('\n')) {
    if (!line.includes('"assistant"')) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue // not a row
    }
    if (!isObject(row) || row.type !== 'assistant' || row.isSidechain === true || typeof row.timestamp !== 'string') continue
    if (!(Date.parse(row.timestamp) > since)) continue // a row of the conversation as it was copied over
    if (isObject(row.message) && row.message.model === '<synthetic>') continue
    return true
  }
  return false
}

/**
 * Where the conversation is now, from the move `mark` on: the session the marks lead to (← again before any turn adds
 * a step), and `why` this process stops beating for it, null while it waits for a turn there. It stops once a turn has
 * run there, or in a session on the way, since the conversation got there; when that session's transcript is gone (no
 * one can take the conversation up there); and past a few steps.
 */
export async function whereNow($: EngineInterface, dir: string, mark: Mark): Promise<{ id: string; why: string | null }> {
  let at = mark
  for (let step = 0; step < CHAIN; step++) {
    const text = await transcriptEnd($, `${dir}${at.to}.jsonl`)
    if (text === '') return { id: at.to, why: 'keeps no transcript' }
    if (answeredSince(text, at.at)) return { id: at.to, why: 'beats it now' }
    const next = marksIn(text).filter(m => m.to !== at.to && m.at >= at.at).at(-1)
    if (!next) return { id: at.to, why: null }
    at = next
  }
  return { id: at.to, why: 'is too many moves on' }
}

/**
 * Before a beat, or the keep-alive time's end: true when this process stands down for good. Left behind by ← with no
 * event, it reads its transcript for the move. The session the conversation went to forks nothing before a turn has run
 * there (`nothing-to-fork`), and its cache is this one's: so this process beats on for it until then, as that session's
 * record says (on, until its keep-alive time), for two hours at most. Once a turn has run there, or here under this id
 * in another process, or beats are off there, or that session was closed, it stops: no beat, no timer, nothing said but
 * a debug line. Its own record is left as it was.
 */
export async function standsDown($: EngineInterface) {
  if (rt.parked !== null) return true
  const own = await transcriptOf($)
  if (own === null) return false
  const text = await transcriptEnd($, own.path)
  // the move is the first mark found: no second move comes without a turn here first (`unpark`)
  const mark = rt.handedTo ?? await movedOn($, text)
  if (mark === null) return false
  const at = await $.clock.now()
  if (rt.handedTo === null) {
    $.ui.log(`this conversation moved to session ${mark.to}: beats go on here until a turn runs there`, { to: 'debug' })
    if (!Number.isFinite(mark.at)) mark.at = at // a mark with no time: the move counts from when it was found
  }
  rt.handedTo = mark
  // an answer in this session's own transcript since the move: no turn runs in this process (its session went with the
  // conversation), so another one took the conversation up under this id (`claude --resume`) and beats it from its turn
  if (answeredSince(text, mark.at)) return park($, `this conversation went on under this session's id in another process (a resume), which beats it now`)
  const now = await whereNow($, own.dir, mark)
  if (now.why !== null) return park($, `this conversation moved to session ${now.id}, which ${now.why}`)
  if (at >= mark.at + HANDOFF_MS) return park($, `this conversation moved to session ${now.id} two hours ago, as long as the session left behind beats for it`)
  const config = configOf(own.dir)
  if (config !== null && await isClosed($, config, now.id)) return park($, `this conversation moved to session ${now.id}, which was closed`)
  const kept = await recordOf($, now.id)
  if (kept && !kept.enabled) return park($, `this conversation moved to session ${now.id}, which has beats off`)
  if (kept) rt.s.keepUntil = kept.keepUntil // set there since the move, as a command would here
  return false
}

/** Stands down for good: the conversation is another process's, as `why` says (a debug line). */
function park($: EngineInterface, why: string) {
  rt.parked = why
  rt.handedTo = null
  rt.timer?.cancel()
  rt.timer = undefined
  rt.s.nextAt = null
  setPulse($, 'hidden')
  $.ui.log(`${why}: no beats here`, { to: 'debug' })
  return true
}

/** A turn in the session left behind: its conversation is this session's again, and only a newer move counts. */
export function unpark(now: number) {
  if (rt.parked === null && rt.handedTo === null) return
  rt.parked = null
  rt.handedTo = null
  rt.s.heldSince = now
}

/**
 * In a session a move brought the conversation to, before its first turn: the session it left may beat on for it
 * (`standsDown`), each beat written to its record. The cache's last read is the latest of theirs and this session's.
 */
export async function warmedBehind($: EngineInterface) {
  for (const id of rt.s.leftFrom) {
    const kept = await recordOf($, id)
    if (kept?.warm != null) warmFrom(kept.warm)
  }
}
