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
  // Claude Code's own figures for the cache (`promptCache`), as last read. It doesn't see what beats renew, so its expiry
  // is combined with cachebeat's own, the later winning; it is read only once this conversation has been cached here
  claudeCode?: { isWarm: boolean; expiresAt?: number; recacheTokens?: number; lastMissCauses?: readonly string[] } | null
}

export type CacheView = {
  at: number // the time this view was taken, so what's derived from it (minutes ago, minutes left) agrees with it
  // unknown: nothing cached yet in this conversation (lastWarm null), or its lifetime isn't known and it may have lapsed
  state: 'warm' | 'cold' | 'unknown'
  lastWarm: number | null
  // lastWarm + the lifetime (with the lifetime unknown, + the longest: past it, it has lapsed whatever it was), or Claude
  // Code's own expiry when that is later
  expiresAt: number | null
  ownExpiresAt: number | null // cachebeat's own count alone: what beats are timed by, never later than the cache can last
  coldFor: number | null // ms since expiresAt, once now is at or past it; else null
  coldBecause: 'time' | 'model' | null // while cold: its lifetime ran out, or the model changed since it was read
  ttl: Ttl | 'unknown'
  contextTokens: number | null
  claudeCodeWarm: boolean | null // whether Claude Code calls it warm (it doesn't see beats); null before it reports
  missCause: string | null // the latest miss's likely cause, as Claude Code examined it, in a few words (`missCauseText`)
}

/**
 * Warm while `now` is before the last read plus the lifetime, as Claude Code judges it; cold from then on, and cold too
 * on a model other than the one it was read on, whose cache is empty. With the lifetime unknown, nothing says warm or
 * cold until the longest lifetime has passed: then it has lapsed, whichever it was.
 */
export function viewOf(f: CacheFacts, now: number): CacheView {
  const ownExpiresAt = f.lastWarm === null ? null : f.lastWarm + TTL_MS[f.ttl === 'unknown' ? '1h' : f.ttl]
  const theirs = f.claudeCode?.expiresAt
  const expiresAt = ownExpiresAt === null ? null : Math.max(ownExpiresAt, theirs ?? -Infinity)
  const isLapsed = expiresAt !== null && now >= expiresAt
  const state = expiresAt === null ? 'unknown' : isLapsed || f.isModelNew ? 'cold' : f.ttl === 'unknown' ? 'unknown' : 'warm'
  return {
    at: now, state, lastWarm: f.lastWarm, expiresAt, ownExpiresAt,
    coldFor: isLapsed ? now - expiresAt! : null,
    coldBecause: state !== 'cold' ? null : isLapsed ? 'time' : 'model',
    ttl: f.ttl, contextTokens: f.contextTokens,
    claudeCodeWarm: f.claudeCode ? f.claudeCode.isWarm : null, missCause: missCauseText(f.claudeCode?.lastMissCauses),
  }
}

/** What the client changed in the cached prefix, in a few words: Claude Code's `PromptCacheChange` names. */
const CHANGES: Record<string, string> = {
  system_prompt_changed: 'the system prompt', tools_changed: 'the tools', model_changed: 'the model', fast_mode_changed: 'fast mode',
  cache_scope_or_ttl_changed: "the cache's scope or lifetime", betas_changed: 'the API betas', effort_changed: 'the effort level',
  thinking_mode_changed: 'thinking', thinking_display_changed: "thinking's display", auto_mode_changed: 'auto mode',
  overage_changed: 'usage credits', extra_body_changed: 'extra request fields', defer_loading_changed: 'deferred tools',
  messages_rewritten: 'earlier messages rewritten',
}

/**
 * The likely cause of the latest miss, as Claude Code examined it (`promptCache.lastMissCauses`), as a short phrase:
 * "the prompt changed: the tools", "expired (5m)", "evicted by the server". Null when there is none or it's unknown.
 * A change the client made wins: it is why the cache couldn't be read, whatever else held.
 */
export function missCauseText(causes: readonly string[] | null | undefined): string | null {
  if (!causes?.length) return null
  const changes = causes.filter(c => Object.hasOwn(CHANGES, c)).map(c => CHANGES[c]!)
  if (changes.length) return `the prompt changed: ${changes.join(', ')}`
  if (causes.includes('ttl_expired_5m')) return 'expired (5m)'
  if (causes.includes('ttl_expired_1h')) return 'expired (1h)'
  if (causes.includes('likely_server_side')) return 'evicted by the server'
  return null
}
