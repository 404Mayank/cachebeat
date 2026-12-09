// How long the main conversation's cache lives, and how long Claude Code's questions wait before they auto-continue, as
// Claude Code's settings, variables and reports tell them; and the beat interval that follows from the lifetime.
import type { EngineInterface } from 'claude-code'
import type { BeatSettings, Ttl } from '../types'
import { AUTO } from './settings'
import { MIN, rt } from './runtime'

/** The interval between beats: the setting's, `auto` read off the cache's lifetime. */
export const idle = () => (rt.cfg.interval === 'auto' ? AUTO[rt.s.isCacheShort ? '5m' : rt.ttl] : rt.cfg.interval) * MIN

/** The lifetime of this session's cache: five minutes once a beat found it so, else what Claude Code picked. */
export const lifetime = (): Ttl => (rt.s.isCacheShort ? '5m' : rt.ttl)

const isSet = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v)

export const chosen = (v: unknown) => (v === '5m' || v === '1h' ? v : undefined)

/**
 * The main conversation's cache lifetime, as Claude Code picks it: the first of the variables and the setting that
 * choose one (code.claude.com/docs/en/prompt-caching), else the lifetime Claude Code reports, else the usage windows of a
 * subscription, else the lifetime this conversation's responses last showed. Unknown when none of these tells it: the
 * usage windows are empty off a subscription and before the first response alike, so empty says nothing. A new process
 * (a cloud machine woken from its pause, a --continue) reads them empty until its first response.
 */
export async function ttlOf($: EngineInterface): Promise<{ ttl: Ttl | 'unknown'; isSet: boolean }> {
  if (isSet(await $.env.get('FORCE_PROMPT_CACHING_5M'))) return { ttl: '5m', isSet: true }
  const fromEnv = chosen(await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL'))
  if (fromEnv) return { ttl: fromEnv, isSet: true }
  const merged = await $.settings.read()
  const fromSettings = chosen(merged.promptCacheTtl)
  if (fromSettings) return { ttl: fromSettings, isSet: true }
  if (isSet(await $.env.get('ENABLE_PROMPT_CACHING_1H'))) return { ttl: '1h', isSet: true }
  const usage = await $.session.usage()
  if (usage.promptCache) return { ttl: usage.promptCache.ttl, isSet: true } // Claude Code's own: absent before the first response
  // rate-limit windows are reported on a subscription alone; one used up means usage credits are paying.
  // Credits are a guess from a window at 100%, so a beat is what tells
  const { rateLimits } = usage
  if (rateLimits.length) return { ttl: rateLimits.every(l => l.percentUsed < 100) ? '1h' : '5m', isSet: false }
  if (rt.s.seenTtl) return { ttl: rt.s.seenTtl, isSet: true }
  return { ttl: 'unknown', isSet: false }
}

/** Reads the cache's lifetime again. Unknown, beats keep the last one read (an hour, before any), and the cache reads `unknown`. */
export async function readTtl($: EngineInterface) {
  // set while the read is on its way, as it always was: a beat checking meanwhile takes the lifetime for a chosen one
  rt.isTtlSet = true
  const found = await ttlOf($)
  rt.isTtlSet = found.isSet
  rt.isTtlKnown = found.ttl !== 'unknown'
  if (found.ttl !== 'unknown') rt.ttl = found.ttl
}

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
