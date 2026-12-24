// What this session knows of its prompt cache: when it was last read, how big the chat is, and whether a message sent
// now would find it warm. `viewOf` (cache.ts) judges it; this module gathers the facts it judges.
import type { EngineInterface } from 'claude-code'
import { viewOf } from './cache'
import type { CacheFacts, CacheView } from './cache'
import { floored, tokens } from './settings'
import { sameModel } from './prices'
import { rt } from './runtime'

/** With Skip small contexts on, why this context is under the minimum; null when it is not. */
export async function smallContext($: EngineInterface) {
  if (!rt.cfg.skipSmall) return null
  const size = await chatSize($)
  if (size === undefined || size >= rt.cfg.skipSmallTokens) return null
  return `this chat is ${tokens(size)} tokens, under your ${tokens(rt.cfg.skipSmallTokens)} minimum`
}

/**
 * What a beat would read: the last response's whole prompt and its reply, which the next request
 * carries too. The window's own figure counts the prompt alone, short by a long last answer.
 */
async function chatSize($: EngineInterface) {
  return (await usageNow($)).size
}

/** The chat's size (see `chatSize`) and Claude Code's figures for its cache, from one reading of the usage. */
export async function usageNow($: EngineInterface) {
  const usage = await $.session.usage({ breakdown: 'summary' }) // estimated here, no request sent
  rt.promptCache = usage.promptCache ?? null
  const u = usage.context.breakdown?.apiUsage
  const size = !u ? usage.context.tokens : u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
  return { size, promptCache: rt.promptCache }
}

/**
 * What `viewOf` works the cache out from, as this session has it: its own count, and Claude Code's figures as last read
 * (`rt.promptCache`), once this conversation has been cached here (before, they may be the conversation left behind's).
 */
export const cacheFacts = (contextTokens: number | null, isModelNew = false): CacheFacts => ({
  lastWarm: rt.s.lastWarm, ttl: rt.isTtlKnown ? rt.ttl : 'unknown', contextTokens, isModelNew,
  claudeCode: rt.s.lastWarm === null ? null : rt.promptCache,
})

/**
 * Whether the cache is warm, cold or not yet cached, and what re-caching it would send: the one place this is read. What
 * it would send is Claude Code's own count (`recacheTokens`) when it has one, else the last response's size.
 */
export async function cacheNow($: EngineInterface): Promise<CacheView> {
  const now = await $.clock.now()
  const { size, promptCache } = await usageNow($)
  // after /model, a message goes to the new model, which has none of this chat cached until a request on it writes it
  const isModelNew = rt.s.warmModel !== null && !sameModel(await $.session.model(), rt.s.warmModel)
  return viewOf(cacheFacts(promptCache?.recacheTokens ?? size ?? null, isModelNew), now)
}

/** Why a cold cache is cold, as a message says it: for how long, or the model changed. */
export const coldText = (view: CacheView) => (view.coldBecause === 'model' ? 'cold since the model changed' : `cold for ${floored(view.coldFor!)}`)

/**
 * A request sent at `at` read or wrote the cache. Its lifetime runs from a request's start, not the end of its answer,
 * so that is the time kept: the latest of them, as a beat can be answered after a request sent later than it.
 */
export const warmFrom = (at: number) => {
  rt.retries = 0
  rt.retryAt = null
  if (at > (rt.s.lastWarm ?? -Infinity)) rt.lateAnswerAt = null // a later read times the next beat; an older one changes nothing
  rt.s.lastWarm = Math.max(rt.s.lastWarm ?? at, at)
}

/**
 * A request of the main conversation, sent at `sentAt` on `model`, read the cache: the count starts again from it. The
 * request's own model, not the session's once it is answered: a /model landing while it was on its way names another.
 */
export function markWarm(sentAt: number, model: string) {
  rt.isFaultSaid = false
  warmFrom(sentAt)
  rt.s.warmModel = model
  rt.s.paused = null
}
