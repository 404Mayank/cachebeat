// What this session knows of its prompt cache: when it was last read, how big the chat is, and whether a message sent
// now would find it warm. `viewOf` (cache.ts) judges it; this module gathers the facts it judges.
import type { EngineInterface } from 'claude-code'
import { viewOf } from './cache'
import type { CacheFacts, CacheView } from './cache'
import { fmt, tokens } from './settings'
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
  const { context } = await $.session.usage({ breakdown: 'summary' }) // estimated here, no request sent
  const u = context.breakdown?.apiUsage
  if (!u) return context.tokens
  return u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
}

/** What `viewOf` works the cache out from, as this session has it. */
export const cacheFacts = (contextTokens: number | null, isModelNew = false): CacheFacts => ({
  lastWarm: rt.s.lastWarm, ttl: rt.s.isCacheShort ? '5m' : rt.isTtlKnown ? rt.ttl : 'unknown', contextTokens, isModelNew,
})

/** Whether the cache is warm, cold or not yet cached, and what re-caching it would send: the one place this is read. */
export async function cacheNow($: EngineInterface): Promise<CacheView> {
  const now = await $.clock.now()
  const size = await chatSize($)
  // after /model, a message goes to the new model, which has none of this chat cached until a request on it writes it
  const isModelNew = rt.s.warmModel !== null && !sameModel(await $.session.model(), rt.s.warmModel)
  return viewOf(cacheFacts(size ?? null, isModelNew), now)
}

/** Why a cold cache is cold, as a message says it: for how long, or the model changed. */
export const coldText = (view: CacheView) => (view.coldBecause === 'model' ? 'cold since the model changed' : `cold for ${fmt(view.coldFor!)}`)

/**
 * A request sent at `at` read or wrote the cache. Its lifetime runs from a request's start, not the end of its answer,
 * so that is the time kept: the latest of them, as a beat can be answered after a request sent later than it.
 */
export const warmFrom = (at: number) => {
  rt.retries = 0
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
