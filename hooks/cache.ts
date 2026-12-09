// The prompt cache as everything that says "warm" or "cold" reads it: one pure place that
// works it out from the facts, so nothing else does. No `$`, no imports but types.
import type { Ttl } from '../types'

export const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }

export type CacheFacts = {
  lastWarm: number | null // wall ms: the main conversation's last request or beat that read or wrote the cache
  // effective: '5m' when this session's cache was found short, else the lifetime Claude Code's settings or responses
  // tell; unknown when nothing has told it yet (a new process before its first response, with no record of an earlier one)
  ttl: Ttl | 'unknown'
  contextTokens: number | null // what the next request re-sends
  isModelNew?: boolean // the current model isn't the one the cache was last read on: it has none of this chat
}

export type CacheView = {
  at: number // the time this view was taken, so what's derived from it (minutes ago, minutes left) agrees with it
  // unknown: nothing cached yet in this conversation (lastWarm null), or its lifetime isn't known and it may have lapsed
  state: 'warm' | 'cold' | 'unknown'
  lastWarm: number | null
  expiresAt: number | null // lastWarm + the lifetime; with the lifetime unknown, + the longest (past it, it has lapsed whatever it was)
  coldFor: number | null // ms since expiresAt, once now is at or past it; else null
  coldBecause: 'time' | 'model' | null // while cold: its lifetime ran out, or the model changed since it was read
  ttl: Ttl | 'unknown'
  contextTokens: number | null
}

/**
 * Warm while `now` is before the last read plus the lifetime, as Claude Code judges it; cold from then on, and cold too
 * on a model other than the one it was read on, whose cache is empty. With the lifetime unknown, nothing says warm or
 * cold until the longest lifetime has passed: then it has lapsed, whichever it was.
 */
export function viewOf(f: CacheFacts, now: number): CacheView {
  const expiresAt = f.lastWarm === null ? null : f.lastWarm + TTL_MS[f.ttl === 'unknown' ? '1h' : f.ttl]
  const isLapsed = expiresAt !== null && now >= expiresAt
  const state = expiresAt === null ? 'unknown' : isLapsed || f.isModelNew ? 'cold' : f.ttl === 'unknown' ? 'unknown' : 'warm'
  return {
    at: now, state, lastWarm: f.lastWarm, expiresAt,
    coldFor: isLapsed ? now - expiresAt! : null,
    coldBecause: state !== 'cold' ? null : isLapsed ? 'time' : 'model',
    ttl: f.ttl, contextTokens: f.contextTokens,
  }
}
