// When the next beat comes: the timer, walked a step at a time against the wall clock, the keep-alive time's end,
// and the pauses and stops that hold beats back.
import type { EngineInterface } from 'claude-code'
import type { Pulse } from '../types'
import { viewOf } from './cache'
import { AUTO, DEFAULTS } from './settings'
import { sameModel } from './prices'
import { MIN, MODEL_CHANGED, rt } from './runtime'
import { announce, fireAndForget, tell } from './alerts'
import { scheduledBeat } from './beat'
import { standsDown } from './moved'
import { notePeer } from './peers'
import { save } from './records'
import { clockText } from './text'
import { idle, readTtl } from './ttl'
import { refreshLine, setPulse } from './view'
import { cacheFacts, smallContext } from './warmth'

export const IDLE = AUTO['1h'] * MIN // the default silence before a beat on a subscription's one-hour cache
export const DEADLINE = DEFAULTS.stopAfterHours * 60 * MIN // default stop this long after the last real turn
export const RETRY = MIN // after a transient API error
export const STEP = MIN // the longest one timer waits: the deadline is the wall clock's, checked at each step (a sleep costs one)
export const MAX_TTL = 60 * MIN // past this since the last cache read, the cache is gone whatever the TTL
export const RETRY_MARGIN = 15_000 // a retry goes this long before the cache would lapse, at the latest

/** Notes whether this chat is under the minimum, saying so in the log as it goes under. */
async function checkSmall($: EngineInterface) {
  const small = await smallContext($)
  if (small && !rt.s.small) tell($, `beats will skip: ${small}`)
  rt.s.small = small
  return small !== null
}

/**
 * Waits for the next beat or the end of the keep-alive time, whichever comes first, at most a step: the deadline is the
 * wall clock's, and a timer stops while the machine sleeps, so one long wait would run on for what was left of it.
 * `call` is the `schedule()` call this chain belongs to.
 */
export function armStep($: EngineInterface, call: number, now: number) {
  const at = Math.min(rt.s.nextAt ?? Infinity, rt.s.keepUntil ?? Infinity)
  if (at === Infinity) return
  const wait = Math.min(STEP, Math.max(0, at - now))
  rt.timer = $.clock.after(wait, () => fireAndForget($, checkSafely($, call), 'step'))
}

/**
 * A step check whose error would otherwise end the chain, with no timer left and the line still counting: said once,
 * and checked again a minute later. The cold and Stop after idle checks still bound how long that goes on.
 */
async function checkSafely($: EngineInterface, call: number) {
  try {
    await wallCheck($, call)
  } catch (err) {
    if (!rt.isFaultSaid) $.ui.log(`a beat check failed (${err instanceof Error ? err.message : String(err)}); trying again in a minute`)
    rt.isFaultSaid = true
    if (call !== rt.scheduling || !rt.s.enabled) return
    rt.timer?.cancel()
    rt.timer = $.clock.after(RETRY, () => fireAndForget($, checkSafely($, call), 'step'))
  }
}

/**
 * The keep-alive time is up: this session turns off. It says "kept warm" only when the cache did last to the time;
 * a session that never had a turn, a cache gone cold on the way, beats waiting for a turn, or a sleep past the time
 * kept nothing warm, and the words don't claim it.
 */
function endKeep($: EngineInterface, now: number) {
  const until = clockText(rt.s.keepUntil!, now)
  const lasts = viewOf(cacheFacts(null), now).expiresAt
  const isKept = !rt.s.paused && lasts !== null && lasts >= rt.s.keepUntil!
  return stop($, isKept ? `kept warm until ${until}, as asked` : `keep-alive time up (${until})`)
}

/**
 * A step's end: the keep-alive time over when it has come by the wall clock (a turn running ends it at its own end),
 * else the beat when its deadline has, else the line redrawn and another step.
 */
async function wallCheck($: EngineInterface, call: number) {
  const now = await $.clock.now()
  // a newer schedule() armed its own chain meanwhile: two would each beat
  if (call !== rt.scheduling || (rt.s.nextAt === null && rt.s.keepUntil === null)) return
  if (rt.s.keepUntil !== null && now >= rt.s.keepUntil) {
    if (rt.busy) await refreshLine($) // the line says the time is up, not the minute it last counted
    else if (await standsDown($)) return // moved to another session, whose time it is now
    // beating on for the session the conversation moved to, whose keep-alive time this is: one set later there goes on
    else if (rt.s.keepUntil !== null && now >= rt.s.keepUntil) await endKeep($, now)
    else await schedule($)
    return
  }
  if (rt.s.nextAt !== null && now >= rt.s.nextAt) return scheduledBeat($)
  await refreshLine($)
  if (call !== rt.scheduling) return
  armStep($, call, now)
}

/**
 * Sets the next beat from the last cache read (or a failed beat's retry time); resolves its delay, or undefined when none
 * is set. It cancels the timer before its first await, so one that throws would leave none: a minute later it runs
 * again, unless a newer call has armed its own.
 */
export async function schedule($: EngineInterface): Promise<number | undefined> {
  const call = ++rt.scheduling
  try {
    return await scheduleAs($, call)
  } catch (err) {
    if (call === rt.scheduling && rt.s.enabled && !rt.timer) rt.timer = $.clock.after(RETRY, () => fireAndForget($, schedule($), 'schedule'))
    throw err
  }
}

async function scheduleAs($: EngineInterface, call: number): Promise<number | undefined> {
  rt.timer?.cancel()
  rt.timer = undefined
  rt.s.nextAt = null
  if (rt.parked !== null) return undefined // the conversation moved to another session, which beats it: nothing here
  rt.isCovered = false
  let ms: number | undefined
  let p: Pulse = 'armed'
  if (!rt.s.enabled) {
    rt.s.small = null
    rt.s.keepUntil = null // a keep-alive time is for a session that beats: off ends it
  }
  if (!rt.s.enabled) p = 'hidden'
  else if (rt.stepping) p = 'waiting' // a request on its way keeps the cache warm; once answered, the count runs from when it was sent
  else if (rt.resent) p = 'waiting' // a beat would write the conversation again: the turn's next request or its end counts
  // a conversation's first turn: its next request may send it anew, and a beat would write what that won't read
  else if (rt.busy && rt.s.turns === 0) p = 'waiting'
  else if (await checkSmall($)) p = 'waiting' // nothing to beat for until a turn grows it
  else {
    const now = await $.clock.now()
    const since = rt.s.lastWarm === null ? Infinity : now - rt.s.lastWarm
    if (since >= MAX_TTL || rt.s.paused) p = 'waiting' // nothing warm to keep, or none of use: the next turn starts it
    else {
      // usage can cross into credits; the keep-alive time's check below judges the cache by the lifetime too
      if (rt.cfg.interval === 'auto' || rt.s.keepUntil !== null) await readTtl($)
      if (call !== rt.scheduling) return undefined
      // the cache outlives the keep-alive time without a beat: none is armed, and the time's end is waited for
      rt.isCovered = rt.s.keepUntil !== null && (viewOf(cacheFacts(null), now).ownExpiresAt ?? 0) >= rt.s.keepUntil
      if (!rt.isCovered) {
        ms = Math.max(0, rt.retryAt !== null ? rt.retryAt - now : idle() - since)
        // a beat answered late: the next waits an interval from its answer, but no later than leaves room for a retry
        // before the cache's own end, counted from when that beat was sent. Never sooner than it would have gone
        if (rt.retryAt === null && rt.lateAnswerAt !== null) {
          const lasts = viewOf(cacheFacts(null), now).ownExpiresAt ?? now
          ms = Math.max(ms, Math.min(rt.lateAnswerAt + idle(), lasts - RETRY_MARGIN - RETRY) - now)
        }
        rt.s.nextAt = now + ms
      }
      armStep($, call, now)
    }
  }
  // a newer call, begun while this one awaited, sets the timer and the heart: two would each arm one
  if (call !== rt.scheduling) return undefined
  // the keep-alive time's end is watched whatever the beats are doing (waiting, skipping, a request on its way)
  if (rt.s.enabled && rt.s.keepUntil !== null) {
    const now = await $.clock.now()
    if (call !== rt.scheduling) return undefined
    if (now >= rt.s.keepUntil && !rt.busy) {
      await endKeep($, now)
      return undefined
    }
    if (!rt.timer) armStep($, call, now)
  }
  setPulse($, p)
  if (!rt.busy) await notePeer($) // for the record: what a message from another session would find
  await save($)
  await refreshLine($)
  return ms
}

/**
 * A failed beat tried again: a minute on, but before the cache would lapse (less a margin), so a retry never comes too
 * late to keep it. `lapses` when no try is left in time: the caller says the API's failure, not a cold cache, was why.
 */
export async function scheduleRetry($: EngineInterface): Promise<'armed' | 'lapses'> {
  const now = await $.clock.now()
  const lasts = viewOf(cacheFacts(null), now).ownExpiresAt
  const latest = lasts === null ? Infinity : lasts - RETRY_MARGIN
  if (latest <= now) return 'lapses'
  rt.retryAt = Math.min(now + RETRY, latest)
  await schedule($)
  return 'armed'
}

/** Beats wait for the next message, whose turn caches what a beat would have to write, or shows the API answers again: says why, once. */
export async function pause($: EngineInterface, why: string, said: string) {
  if (rt.s.enabled && rt.s.paused !== why) tell($, `beats wait for your next message: ${said}`)
  rt.s.paused = why
  await schedule($)
}

/** Beats paused for a model switch go on once the model is back to the one the cache was warmed on. */
export async function resumeIfWarmed($: EngineInterface) {
  if (rt.s.paused !== MODEL_CHANGED || rt.busy) return
  const model = await $.session.model()
  if (rt.s.warmModel === null || !sameModel(model, rt.s.warmModel)) return
  rt.s.paused = null
  if (rt.s.enabled) tell($, 'beats go on: back on the model the cache was warmed on')
  await schedule($)
}

export async function stop($: EngineInterface, why?: string) {
  rt.s.enabled = false
  await schedule($) // and the conversation's record says it's off
  if (!why) return 'off'
  announce($, `stopped: ${why}`)
  return `stopped: ${why}`
}
