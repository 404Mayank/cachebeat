// How long the main conversation's cache lives, and how long Claude Code's questions wait before they auto-continue, as
// Claude Code's settings, variables and reports tell them; and the beat interval that follows from the lifetime.
import type { EngineInterface, SessionPromptCache } from 'claude-code'
import type { BeatSettings, Ttl } from '../types'
import { AUTO } from './settings'
import { MIN, rt } from './runtime'
import { announce } from './alerts'

/** The interval between beats: the setting's, `auto` read off the cache's lifetime. */
export const idle = () => (rt.cfg.interval === 'auto' ? AUTO[rt.ttl] : rt.cfg.interval) * MIN

/** The lifetime of this session's cache, as the evidence last read says it (`readTtl`): nothing a beat found sticks to it. */
export const lifetime = (): Ttl => rt.ttl

/** Claude Code's own figures for the main conversation's cache, as last read. */
export type PromptCache = SessionPromptCache

const isSet = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v)

export const chosen = (v: unknown) => (v === '5m' || v === '1h' ? v : undefined)

/**
 * The lifetime a main-conversation request wrote its cache for, by its write split: any one-hour write says an hour,
 * five-minute writes alone say five minutes. Undefined with no split (nothing written, or a provider that names none).
 * A fork's usage carries no split, so only a main turn's request tells this.
 */
export function splitTtl(u: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null | undefined): Ttl | undefined {
  if (!u || u.ephemeral_1h_input_tokens === undefined || u.ephemeral_5m_input_tokens === undefined) return undefined
  if (u.ephemeral_1h_input_tokens > 0) return '1h'
  return u.ephemeral_5m_input_tokens > 0 ? '5m' : undefined
}

/**
 * The main conversation's cache lifetime, by the evidence, strongest first: the variables and the setting that choose
 * one (code.claude.com/docs/en/prompt-caching), else the lifetime Claude Code reports, else the lifetime the main
 * conversation's last request wrote its cache for (its write split, kept as `seenTtl`), else the usage windows of a
 * subscription (one used up: credits pay, at five minutes), a guess. Unknown when none of these tells it: the usage
 * windows are empty off a subscription and before the first response alike, so empty says nothing. A new process
 * (a cloud machine woken from its pause, a --continue) reads them empty until its first response.
 */
export async function ttlOf($: EngineInterface): Promise<{ ttl: Ttl | 'unknown'; isSet: boolean; promptCache: PromptCache | null }> {
  const usage = await $.session.usage()
  const promptCache = usage.promptCache ?? null // Claude Code's own: absent before the first response
  const chosenBy = await chosenTtl($)
  if (chosenBy) return { ttl: chosenBy, isSet: true, promptCache }
  if (promptCache) return { ttl: promptCache.ttl, isSet: true, promptCache }
  if (rt.s.seenTtl) return { ttl: rt.s.seenTtl, isSet: true, promptCache }
  // rate-limit windows are reported on a subscription alone; one used up means usage credits are paying.
  // Credits are a guess from a window at 100%, so a beat is what tells
  const { rateLimits } = usage
  if (rateLimits.length) return { ttl: rateLimits.every(l => l.percentUsed < 100) ? '1h' : '5m', isSet: false, promptCache }
  return { ttl: 'unknown', isSet: false, promptCache }
}

/** The lifetime the variables or the setting choose, in Claude Code's order; undefined when none does. */
async function chosenTtl($: EngineInterface): Promise<Ttl | undefined> {
  if (isSet(await $.env.get('FORCE_PROMPT_CACHING_5M'))) return '5m'
  const fromEnv = chosen(await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL'))
  if (fromEnv) return fromEnv
  const merged = await $.settings.read()
  const fromSettings = chosen(merged.promptCacheTtl)
  if (fromSettings) return fromSettings
  if (isSet(await $.env.get('ENABLE_PROMPT_CACHING_1H'))) return '1h'
  return undefined
}

/**
 * Reads the cache's lifetime again. Unknown, beats keep the last one read (an hour, before any), and the cache reads `unknown`.
 * A known lifetime that changes moves auto's interval, which is said as a stop is (On stop) unless `isQuiet`: a caller that
 * says it in its own words. Resolves the lifetime before and after.
 */
export async function readTtl($: EngineInterface, isQuiet = false): Promise<{ before: Ttl; after: Ttl }> {
  const before = rt.ttl
  const wasKnown = rt.isTtlKnown
  const was = idle()
  // set while the read is on its way, as it always was: a beat checking meanwhile takes the lifetime for a chosen one
  rt.isTtlSet = true
  const found = await ttlOf($)
  rt.isTtlSet = found.isSet
  rt.isTtlKnown = found.ttl !== 'unknown'
  rt.promptCache = found.promptCache
  if (found.ttl !== 'unknown') rt.ttl = found.ttl
  if (!isQuiet && wasKnown && rt.ttl !== before && idle() !== was && rt.s.enabled) announce($, `${lastsText(rt.ttl)}: beats come every ${AUTO[rt.ttl]}m`)
  return { before, after: rt.ttl }
}

/** How long the cache now lasts, as a notice says it. */
export const lastsText = (ttl: Ttl) => `the cache now lasts ${ttl === '5m' ? '5 minutes' : 'an hour'}`

/**
 * How long Claude Code's questions in the terminal wait before they auto-continue, in ms; null when they don't. As it reads it:
 * CLAUDE_AFK_TIMEOUT_MS, any whole number, turns it on over the setting, `never` included; else `askUserQuestionTimeout`,
 * from managed settings, `--settings` or the user's file, the first that has it (a project's files are ignored).
 */
export async function autoContinueMs($: EngineInterface): Promise<number | null> {
  const fromEnv = await $.env.get('CLAUDE_AFK_TIMEOUT_MS')
  if (fromEnv !== undefined) {
    // Claude Code also takes `1e4` and `30,000`
    const ms = Math.trunc(Number(fromEnv.trim().replaceAll(',', '')))
    if (ms > 0) return ms
  }
  const policy = await $.settings.read({ source: 'policy' })
  const flag = await $.settings.read({ source: 'flag' })
  const user = await $.settings.read({ source: 'user' })
  const set = [policy, flag, user].map(s => s.askUserQuestionTimeout).find(v => v === '60s' || v === '5m' || v === '10m' || v === 'never')
  return set === '60s' ? MIN : set === '5m' ? 5 * MIN : set === '10m' ? 10 * MIN : null
}

/** Claude Code's auto-continue closes the cold guard's question before `wait`, a send-after wait, runs out. */
export const isCutShort = (wait: BeatSettings['coldGuardUnanswered'], afk: number | null) => wait !== 'drop' && afk !== null && afk < wait * MIN
