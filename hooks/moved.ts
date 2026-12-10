// A conversation that went on in another session. ← and /background continue it in a new process under a new id, as
// /fork and --fork-session copy it, and the new session can't tell which from its start alone. A move marks the session
// it left: Claude Code appends a `continued-in` row, naming the new id, to that session's transcript. So the new session
// reads the transcript of the session it came from (named by what the conversation carries, records.ts): marked with its
// own id, it was moved here and picks up as the conversation was left; unmarked, it is a copy and starts as new sessions
// do. The session left behind stays alive with no event, and reads its own transcript before a beat: marked, it stops.
// Only transcripts are read, and only their ends: this conversation's own, and those of the sessions it came from.
import type { EngineInterface } from 'claude-code'
import type { Carried, Ttl } from '../types'
import { isObject } from './settings'
import { rt } from './runtime'
import { setPulse } from './view'

// kept with the conversation, in its transcript: written by records.ts, read here (see runtime.ts on atoms)
const carried = { plugin: 'cachebeat', key: 'carried' } as const

/** How much of a transcript's end is read: the mark comes near it, a few short rows after it at most. */
export const TAIL_BYTES = 64 * 1024
/**
 * How far back the sessions are followed: ← twice with no message between leaves the conversation carrying the first
 * session's id (what it carries joins its transcript with a turn), so the first's mark leads to the second's.
 */
const CHAIN = 4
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

/** This session's transcript file, and the folder its siblings share; null in a session that keeps none here. */
async function transcriptOf($: EngineInterface) {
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
  if (!(x.guard === null || typeof x.guard === 'boolean')) return null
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
 * Whether this conversation moved on to another session (← or /background) since this process took it: its transcript
 * ends with a mark naming another id, written after `heldSince`. An older mark is another process's: this conversation
 * was resumed after it moved, and is this session's again.
 */
async function movedOn($: EngineInterface): Promise<string | null> {
  const own = await transcriptOf($)
  if (own === null) return null
  const id = await $.session.id()
  const since = rt.s.heldSince ?? 0
  return marksIn(await transcriptEnd($, own.path)).find(m => m.to !== id && m.at >= since)?.to ?? null
}

/**
 * Before a beat, or the keep-alive time's end: true when the conversation moved to another session, which beats it from
 * there. This process, left behind with no event, then stops for good: no beat, no timer, nothing said but a debug line.
 * The new session has the conversation's record; this one keeps its own as it was.
 */
export async function standsDown($: EngineInterface) {
  if (rt.parked !== null) return true
  const to = await movedOn($)
  if (to === null) return false
  rt.parked = to
  rt.timer?.cancel()
  rt.timer = undefined
  rt.s.nextAt = null
  setPulse($, 'hidden')
  $.ui.log(`this conversation moved to session ${to}, which beats it now: no beats here`, { to: 'debug' })
  return true
}

/** A turn in the session left behind: its conversation is this session's again, and only a newer move counts. */
export function unpark(now: number) {
  if (rt.parked === null) return
  rt.parked = null
  rt.s.heldSince = now
}
