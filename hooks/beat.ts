// One beat: the checks before it, the fork that re-reads the cache, and what its answer means for the beats after it.
import type { EngineInterface, SessionRateLimit } from 'claude-code'
import type { Ttl } from '../types'
import { missCauseText, TTL_MS, viewOf } from './cache'
import { AUTO, floored, fmt, tokens } from './settings'
import { sameModel } from './prices'
import { COLD, FAILING, FIRST_TURN, LIMITED, MIN, MISSED, MODEL_CHANGED, OUT_OF_REACH, REFUSED, REWOUND, rt, UNREACHED } from './runtime'
import { usageName } from './status'
import { beatAdd } from './stats'
import { announce, logs, tell, toasts } from './alerts'
import { standsDown } from './moved'
import { countDay, save } from './records'
import { MAX_TTL, pause, schedule, scheduleRetry, STEP, stop } from './scheduler'
import { clockText, firstOrNext } from './text'
import { idle, lastsText, lifetime, readTtl } from './ttl'
import { cacheFacts, smallContext, warmFrom } from './warmth'

const MAX_RETRIES = 3 // a failed beat's retries, a minute apart
/** What a failure back after more than a minute says: Claude Code had most likely tried it again itself meanwhile. */
const BY_HOST = 'after more than a minute of tries'
/** A failure back after longer than this was tried again by Claude Code: an error comes back in seconds. */
const HOST_RETRIED = MIN

/**
 * The conversation's messages; null where they can't be read: in the process ← left behind (the agents view's host),
 * whose session went with the conversation, `$.session.messages` rejects ("no session is bound in this process").
 */
async function listed($: EngineInterface) {
  try {
    return await $.session.messages()
  } catch {
    return null
  }
}

/**
 * How the conversation ends, in short: its length and a hash of its last messages. A beat re-sends the
 * request the last turn sent, so an ending other than the one that turn left means /rewind took the
 * conversation back, and the beat would keep warm what the next turn no longer sends.
 */
export async function tailOf($: EngineInterface) {
  const messages = await listed($)
  if (messages === null) return null
  return `${TAIL}:${messages.length}:${hashOf(messages.slice(-3))}`
}

/** The tail's form: one saved before it (another hash) can't be compared, so it reads as no rewind. */
const TAIL = 't2'

type Said = { role: string; text: string; toolUses: readonly unknown[] }

const hashOf = (messages: readonly Said[]) => {
  // as JSON, so no two endings run together: each message's parts stay apart without separator characters
  const said = JSON.stringify(messages.map(m => [m.role, m.text, m.toolUses.length]))
  let hash = 0x811c9dc5 // FNV-1a
  for (let i = 0; i < said.length; i++) hash = Math.imul(hash ^ said.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(36)
}

/** The newest messages `$.session.messages()` lists: past them, an ending can't be found by its place. */
const LISTED = 4096

/**
 * Whether the conversation no longer holds the ending `tail` recorded: shorter now, or its messages there changed.
 * Messages added since (a `! command`'s output, a notice) leave that ending where it was.
 */
export async function isRewound($: EngineInterface, tail: string) {
  const [form, count, hash] = tail.split(':')
  const n = Number(count)
  // another form, or one that doesn't read (a hand-edited or damaged state): nothing to compare, so no rewind
  if (form !== TAIL || !Number.isInteger(n) || n < 0 || !hash) return false
  if (n >= LISTED) return false
  const messages = await listed($)
  if (messages === null) return false // nothing to compare: no rewind
  if (messages.length >= LISTED) return false // past n, the list starts later: the ending isn't at its place
  return messages.length < n || hashOf(messages.slice(Math.max(0, n - 3), n)) !== hash
}

// the reply is thrown away, but its tokens are paid for, a model's thinking among them: told its whole reply is ".", it
// thought in fewer beats. Past the cache mark, the words change nothing read
export const ASK = '[cachebeat] Automated prompt cache keep-alive, not a message from the user. Your whole reply is "." (one period), at once: no task, no tool, no reasoning.'
// mid-turn, the request a beat re-sends ends with the user's message, the tool call made for it left out: told
// only not to continue, the model took the task up again and tried the tool, which a fork denies, then asked again
export const ASK_MID_TURN = '[cachebeat] Automated prompt cache keep-alive, not a message from the user. The request above is already being carried out elsewhere: do not start or continue it, and do not use any tool. Reply with a single period and nothing else.'

/** One beat: checks it is worth it, forks, and resolves what happened, in words. */
async function beat($: EngineInterface): Promise<string> {
  if (rt.stepping) return 'a request is on its way; the beat waits for it'
  // one on its way sets the next when it's answered: a turn ending meanwhile, or /cachebeat now, would send a second.
  // Claimed here, before any await: a timer's beat and /cachebeat now that both entered while the first's checks were
  // parked would otherwise both pass, as `beating` is set only when the fork starts
  if (rt.beatClaimed) return 'a beat is on its way; the next counts from it'
  rt.beatClaimed = true
  const call = rt.scheduling // a schedule() begun after this one owns the timer
  let isHeld = true
  // the claim ends when the fork is answered, before the answered branches schedule the next beat (a request sent
  // meanwhile whose timer came due must not be dropped by it), or at any earlier exit, a throw included. Once
  // released, a newer beat may hold it: this one's end must not release that
  const release = () => {
    if (!isHeld) return
    isHeld = false
    rt.beatClaimed = false
  }
  try {
    // ← or /background moved the conversation on, and this process, left behind, gets no event to say so: its transcript does
    if (await standsDown($)) return 'this conversation moved to another session, which beats it; no beat sent here'
    return await beatChecked($, release)
  } catch (err) {
    // a beat that throws arms nothing, and a timer's beat dropped for its claim ended that chain: unless a newer
    // schedule() began meanwhile, the next try is armed here, a minute on (a timer's step check sees the newer call, and
    // arms no second)
    if (call === rt.scheduling && rt.s.enabled) await retryAfterThrow($)
    throw err
  } finally {
    release()
  }
}

/** Arms the next try after a beat that threw; never throws itself (a schedule() that throws arms its own retry). */
async function retryAfterThrow($: EngineInterface) {
  try {
    if (await scheduleRetry($) === 'lapses') await schedule($)
  } catch { /* schedule() armed a retry of its own */ }
}

/** When a window resets; Infinity when not reported. */
const resetOf = (l: SessionRateLimit) => (l.resetsAt === undefined ? Infinity : Date.parse(l.resetsAt))

/**
 * The usage window at `percent` or more, the last to reset when several are. The figures are the session's last
 * response's, however long ago: a window past its reset has begun again, its use unknown until the next answer.
 */
export function fullWindow(limits: readonly SessionRateLimit[], percent: number, now: number) {
  return limits.filter(l => l.percentUsed >= percent && resetOf(l) > now)
    .reduce<SessionRateLimit | undefined>((last, l) => (last === undefined || resetOf(l) > resetOf(last) ? l : last), undefined)
}

const usedUpText = (l: SessionRateLimit, now: number) =>
  `${usageName(l.kind)} usage limit reached${l.resetsAt === undefined ? '' : `, resets ${clockText(resetOf(l), now)}`}`

/** A used-up limit as told: its kind and when it resets (Infinity when not reported). */
export type LimitSaid = { kind: string; resetsAt: number }

/**
 * Which limit is used up, by its kind and reset: the text names the reset by the clock, and gains a weekday once the
 * reset is on another day than now, so after midnight the same limit would read as another.
 */
export const limitOf = (l: SessionRateLimit): LimitSaid => ({ kind: l.kind, resetsAt: resetOf(l) })

/**
 * Whether two used-up limits are the same: the same kind, resetting within a minute of each other. A reset reported a
 * few seconds apart from one response to the next is the same limit, also across a minute's turn on the clock.
 */
export const isSameLimit = (a: LimitSaid, b: LimitSaid) =>
  a.kind === b.kind && (a.resetsAt === b.resetsAt || Math.abs(a.resetsAt - b.resetsAt) < MIN)

/** What the API says of a beat it rate-limited with no usage window used up. */
const RATE_LIMITED = 'the API rate-limited the beat'

/**
 * A limit is used up: beats wait for the next message the API answers. On usage credits every message is answered, and
 * the next beat finds the limit still used up: said once, until a beat is answered, `limit` telling the same limit from
 * another. With no limit (the API rate-limited beats with none used up) it's said each time: only a run of refused
 * tries brings it, not each message. A pause for another reason outlasts the limit's.
 */
async function holdForLimit($: EngineInterface, said: string, limit: LimitSaid | null) {
  if (rt.s.paused === null && limit !== null && rt.limitSaid !== null && isSameLimit(rt.limitSaid, limit)) rt.s.paused = LIMITED
  rt.limitSaid = limit
  if (rt.s.paused === null || rt.s.paused === LIMITED) await pause($, LIMITED, said)
  return `beats wait for your next message: ${said}`
}

/** A beat that holds the claim: `release` ends it. */
async function beatChecked($: EngineInterface, release: () => void): Promise<string> {
  const now = await $.clock.now()
  const since = now - (rt.s.lastWarm ?? now)
  const warmedAt = rt.s.lastWarm
  // from the user's last message: a turn's start, or its end for one begun before cachebeat saw it
  const lastWord = Math.max(rt.s.lastReal ?? now, rt.s.asked ?? -Infinity)
  // a beat asked for by hand while off (/cachebeat now) stops nothing: it says why none was sent
  const end = (why: string) => (rt.s.enabled ? stop($, why) : Promise.resolve(`${why}; no beat sent`))
  // a keep-alive time is what the user asked for, up to 48 hours: Stop after idle doesn't apply while one is set
  if (rt.s.enabled && rt.s.keepUntil === null && now - lastWord >= rt.cfg.stopAfterHours * 60 * MIN) return end(`${rt.cfg.stopAfterHours}h since your last message`)
  // A cache past its lifetime is cold when this beat is late (a sleeping or stalled process, or retries), or when the
  // interval is shorter than the lifetime, so an on-time beat came before it lapsed. Only an on-time beat on an interval
  // as long as the lifetime or longer finds it gone by design: that is "not served" below.
  // schedule() reads it under auto, near when the cache was written, and that lifetime is the one that counts: usage crossing into
  // credits since would read a warm one-hour cache as five minutes. A custom interval never reads it there unless a keep-alive time is set
  if (rt.cfg.interval !== 'auto') await readTtl($)
  const isLate = since > idle() + 2 * STEP
  const outlives = idle() >= TTL_MS[lifetime()] // an on-time beat comes after the cache would lapse
  // a lifetime that was chosen, or that beats found, is known: an interval outliving it would write the whole conversation
  // for nothing. One guessed from usage crossing into credits may be wrong, and the beat is what tells
  const mayBeCold = isLate || !outlives || rt.isTtlSet
  if (since >= MAX_TTL || (mayBeCold && viewOf(cacheFacts(null), now).state === 'cold')) {
    // failed beats since the last read: the API's failure is why it went cold, not a late or missing beat
    const isFailing = rt.retries > 0 && rt.lastFailure !== null
    const said = isFailing ? `beats kept failing (${rt.lastFailure}) until the cache went cold (${floored(since)} since it was last read)`
      : `the cache went cold (${floored(since)} since it was last read)`
    // asked for by hand with beating off (/cachebeat now): nothing to pause or stop
    if (!rt.s.enabled) return `${said}; no beat sent`
    // every on-time beat would find it so: no beat is sent, and waiting for the next turn would only meet it again
    if (outlives && !isLate && since < MAX_TTL && !isFailing) {
      return end(outlivesText())
    }
    if (rt.cfg.onCold === 'stop') return end(said)
    await pause($, isFailing ? FAILING : COLD, said)
    return `beats wait for your next message: ${said}`
  }
  const { rateLimits } = await $.session.usage()
  // a limit used up comes back at its reset, whatever the cutoff: beats wait. Short of that, the cutoff the user chose stops them
  const used = fullWindow(rateLimits, 100, now)
  if (used) return rt.s.enabled ? holdForLimit($, usedUpText(used, now), limitOf(used)) : `${usedUpText(used, now)}; no beat sent`
  const past = fullWindow(rateLimits, rt.cfg.stopAtUsage, now)
  if (past) return end(`${usageName(past.kind)} usage at ${past.percentUsed}%, past ${rt.cfg.stopAtUsage}%`)
  if (await smallContext($)) {
    await schedule($) // says so, and waits for a turn to grow it
    return `beats skip: ${rt.s.small}`
  }
  // no event marks /rewind, which runs between turns: the conversation's ending tells it. Mid-turn the ending
  // grows by itself, as each tool's result lands
  // beating on for the session ← moved the conversation to: this process's REPL is gone (the agents view hosts it), and
  // with it the conversation's messages; nothing can rewind it here
  if (!rt.busy && rt.s.tail !== null && rt.handedTo === null && await isRewound($, rt.s.tail)) {
    await pause($, REWOUND, REWOUND)
    return `beats wait for your next message: ${REWOUND}`
  }
  // a beat goes to the current model, whose cache is not the one warmed if the model changed since
  const model = await $.session.model()
  const isNewModel = rt.s.warmModel !== null && !sameModel(model, rt.s.warmModel)
  if (isNewModel && rt.cfg.onModelSwitch === 'wait') {
    await pause($, MODEL_CHANGED, 'the new model has no cache yet')
    return `beats wait for your next message: ${MODEL_CHANGED}`
  }

  // as the beat starts: a turn may end, and its last request cache more, while the beat is on its way
  const wasIdle = !rt.busy
  const wasCached = rt.cached
  const wasFirst = rt.s.turns === 1
  const era = rt.convs
  const sentAt = await $.clock.now() // the cache it reads lives from here, however long the answer takes
  const ttlBefore = lifetime() // the lifetime this beat was timed by
  const ccBefore = rt.promptCache?.expiresAt // Claude Code's own expiry before it: one that moves after was moved by the beat
  rt.beating = true
  // tagged, so a request log or a proxy tells a beat from the user's own messages, and the model too
  const forking = $.model.fork({ prompt: rt.busy ? ASK_MID_TURN : ASK })
  let answeredAt = sentAt
  // read before the claim is released: a beat entering after it must find this one's warmth stamped
  const r = await forking.then(async got => ((answeredAt = await $.clock.now()), got)).finally(() => {
    rt.beating = false
    release()
  })
  // Claude Code tries a failed request again itself: on an API key it waits out a 429's retry-after (found live: four
  // tries in 3m 34s), and it tries a 529 up to ten times (found live: 11 requests in 3 minutes). Back after more than a
  // minute, a failure has had those tries, and ours would only multiply them
  const isRetriedByHost = answeredAt - sentAt > HOST_RETRIED
  const rest = 'usage' in r ? { input: r.usage.input_tokens, output: r.usage.output_tokens } : { input: 0, output: 0 } // its own line and its reply, paid for too
  const action = classifyBeat(r, {
    isStale: era !== rt.convs, isEnabled: rt.s.enabled, retries: rt.retries, wasIdle, wasFirst, wasCached, isNewModel, since,
  })
  // answered (a paused session's by /cachebeat now): no limit holds beats back
  if (action.kind !== 'stale' && (r.isAnswered || r.reason === 'empty-reply')) {
    rt.limitSaid = null
    if (rt.s.paused === LIMITED) rt.s.paused = null
  }
  switch (action.kind) {
    case 'stale':
      // paid for all the same: counted as no beat, in the record this session now keeps (the Stats page adds every record)
      if (action.got + action.wrote > 0) {
        await countDay($, beatAdd(model, lifetime(), action.got, action.wrote, false, rest))
        await save($)
      }
      return 'the conversation changed while the beat was on its way; its answer is set aside'
    case 'stop': return end(action.why)
    case 'limited': {
      const at = await $.clock.now()
      const usedNow = fullWindow((await $.session.usage()).rateLimits, 100, at) // the refusal brought the figures up to date
      const said = usedNow ? usedUpText(usedNow, at) : RATE_LIMITED
      if (!rt.s.enabled) return said
      // a request sent meanwhile was answered: the next beat counts from it
      if (rt.s.lastWarm !== warmedAt) {
        await schedule($)
        return `${said}; a request since keeps it warm`
      }
      if (usedNow) return holdForLimit($, said, limitOf(usedNow))
      // a beat asked for by hand while beats wait (/cachebeat now): no retry would come, so the pause stays as it was
      if (rt.s.paused !== null) return holdForLimit($, said, null)
      // no window used up: an account without usage windows (an API key), or a 429 that clears by itself, as when many
      // sessions beat at once. Tried again as an overloaded API is, a minute apart; past the tries, or with no try left
      // before the cache lapses, beats wait, as for a limit: the account isn't at fault, so this never stops beating.
      // The tries count every failure in a row, so the line says the retries failed, not that each was a 429
      if (rt.retries + 1 > MAX_RETRIES) return holdForLimit($, `${said}, after ${MAX_RETRIES} retries`, null)
      return retryBeat($, 'rate-limited', warmedAt, end, () => holdForLimit($, `${said}, and the cache lapses before another try`, null),
        isRetriedByHost ? () => holdForLimit($, `${said}, ${BY_HOST}`, null) : null)
    }
    case 'read-then-failed':
      warmedBy(sentAt, answeredAt)
      await countDay($, beatAdd(model, lifetime(), action.read, action.wrote, false, rest))
      await schedule($)
      return `${action.label} after the cache was read; it counts as kept warm`
    case 'refused':
    case 'failing':
      if (action.kind === 'failing') rt.retries++
      await pause($, action.kind === 'refused' ? REFUSED : FAILING, action.said)
      return `beats wait for your next message: ${action.said}`
    case 'retry': {
      // an overloaded or failing server answers at once, so one that took this long was tried again by Claude Code. A
      // request with no answer (cut off, timed out, no status) may have been one long wait: tried again as before
      const isSpent = isRetriedByHost && 'status' in r && r.reason === 'api-error' && (r.error === 'overloaded' || r.error === 'server_error'
        || (r.error === 'unknown' && r.status !== null && r.status >= 500))
      return retryBeat($, action.label, warmedAt, end, null, isSpent ? async () => {
        const said = `${r.reason === 'api-error' && r.error === 'unknown' ? `error ${r.status}` : action.label}, ${BY_HOST}`
        // a pause for another reason (a beat asked for by hand while beats wait) outlasts this one
        if (rt.s.paused === null || rt.s.paused === FAILING) await pause($, FAILING, said)
        return `beats wait for your next message: ${said}`
      } : null)
    }
    case 'out-of-reach':
      await countDay($, beatAdd(model, lifetime(), action.got, action.wrote, false, rest)) // paid for, though no beat of the count
      await pause($, OUT_OF_REACH, OUT_OF_REACH)
      // asked for by hand while off (/cachebeat now), nothing waits: no beat comes after the next message either
      return rt.s.enabled ? `${OUT_OF_REACH}; beats start after your next message` : OUT_OF_REACH
    case 'new-model': {
      // the first beat on a new model writes its cache, as the next turn would have: kept warm from here
      rt.s.warmModel = model
      warmedBy(sentAt, answeredAt)
      await countDay($, beatAdd(model, lifetime(), action.got, action.wrote, false, rest)) // it paid for the write, though it is no beat of the count
      const warmed = `♥ warmed the new model's cache · ${tokens(action.wrote)} written`
      tell($, warmed)
      await schedule($)
      return warmed
    }
    case 'not-served': {
      const { got, wrote } = action
      // stamped before any await: the claim is released, and a beat entering meanwhile must count from this one
      warmedBy(sentAt, answeredAt)
      await countDay($, beatAdd(model, ttlBefore, got, wrote, false, rest)) // what it cost, though no beat of the count
      // the evidence read again: the lifetime may have moved since the beat was timed (credits, a setting, Claude Code's
      // report), and Claude Code may have examined this miss
      const { after } = await readTtl($, true)
      const cause = freshCause(sentAt, ccBefore)
      const why = `the cache was not served (${got.toLocaleString()} read, ${wrote.toLocaleString()} written${cause ? `; ${cause}` : ''})`
      const outlives = rt.cfg.interval !== 'auto' && idle() >= TTL_MS[after]
      // read after the count: the settings and the misses as they are now
      const miss = missOutcome({ onCold: rt.cfg.onCold, missed: rt.s.missed + 1, before: ttlBefore, after, outlives })
      if (miss === 'stop') return end(why)
      if (miss === 'outlives') return end(outlivesText())
      if (miss === 'retimed') {
        // the lifetime changed, which explains the miss: beats follow it, and the misses count from here
        rt.s.missed = 0
        const then = rt.cfg.interval === 'auto' ? `beats come every ${AUTO[after]}m` : `beats go on every ${fmt(idle())}`
        // a new interval is told as a stop is (On stop); a set interval going on, as the rest (Notices)
        const said = `${why}: ${lastsText(after)}, so ${then}`
        if (rt.cfg.interval === 'auto' && AUTO[after] !== AUTO[ttlBefore]) announce($, said)
        else tell($, said)
        await schedule($)
        return `${why}; ${then}`
      }
      rt.s.missed++
      if (miss === 'go-on') {
        tell($, `${why}: it was written afresh, and beats go on`)
        await schedule($)
        return `${why}; beats go on`
      }
      await pause($, UNREACHED, `${why}, twice in a row`)
      return `beats wait for your next message: ${why}, twice in a row`
    }
    case 'renewed': {
      const { got, wrote } = action
      rt.s.missed = 0
      rt.isFaultSaid = false
      warmedBy(sentAt, answeredAt)
      // what the conversation's cache holds: a fork that tried a tool asks twice, and its usage counts both reads
      rt.s.lastRead = rt.cached > 0 ? Math.min(got, rt.cached) : got
      rt.s.lastWrote = wrote
      rt.s.beats++
      rt.beatsSince++
      await countDay($, beatAdd(model, lifetime(), got, wrote, true, rest))
      if (rt.cfg.heartAnimate) rt.blast = 0
      // one line for the log, the toast and the reply, in the turn line's words
      const kept = `♥ kept warm · ${tokens(rt.s.lastRead)} read, ${tokens(wrote)} written`
      if (logs(rt.cfg.onBeat) || (rt.s.row === null && !rt.isStatusOnBand)) $.ui.log(kept) // else no line at all says it
      if (toasts(rt.cfg.onBeat)) $.ui.toast(kept)
      await schedule($)
      return kept
    }
  }
}

/**
 * A beat failed in a way that may clear by itself: tried again a minute on, or sooner if the cache would lapse first.
 * `warmedAt` is when the cache was last read as the beat began; `end` stops beating, or says why no beat was sent;
 * `lapses`, when given, is what happens instead when no try is left before the cache lapses; `spent`, when given, what
 * happens in place of a try of ours that would have come in time: Claude Code already tried the request again itself.
 */
async function retryBeat($: EngineInterface, label: string, warmedAt: number | null, end: (why: string) => Promise<string>,
  lapses: (() => Promise<string>) | null, spent: (() => Promise<string>) | null = null) {
  if (rt.s.enabled) rt.retries++
  rt.lastFailure = label
  // a request sent meanwhile warmed the cache: no retry, the next beat counts from it. That request's own schedule() may
  // have come due while this beat was on its way, and the beat's guard dropped the beat it brought: set it again here
  const isWarmedSince = rt.s.lastWarm !== warmedAt
  if (rt.s.enabled && !rt.stepping) {
    if (isWarmedSince) await schedule($)
    else if (await scheduleRetry($) === 'lapses') {
      if (lapses) return lapses()
      // no try is left before the cache lapses: the API's failure is why, said as such
      const said = `${label}, and the cache lapses before another try`
      if (rt.cfg.onCold === 'stop') return end(said)
      await pause($, FAILING, said)
      return `beats wait for your next message: ${said}`
    } else if (spent) {
      rt.retryAt = null // armed just now: Claude Code's own tries stand in for it
      return spent()
    }
  }
  const then = !rt.s.enabled ? 'not retried while off' : isWarmedSince ? 'a request since keeps it warm' : 'retrying in a minute'
  return `${label}; ${then}`
}

/**
 * A beat sent at `sentAt` read or wrote the cache, answered at `answeredAt`. The cache is kept warm from when it was
 * sent, the only time known to be no later than the read. Answered after the next beat came due by that count (Claude
 * Code tried the request again itself for minutes), the next would go at once, though the read was likely much later:
 * it waits an interval from the answer instead (`lateAnswerAt`), but no later than leaves a retry before the cache's end
 * as counted from the send.
 */
function warmedBy(sentAt: number, answeredAt: number) {
  warmFrom(sentAt)
  if (rt.s.lastWarm === sentAt && answeredAt >= sentAt + idle()) rt.lateAnswerAt = answeredAt
}

/** What a beat's fork answered. */
export type Fork = Awaited<ReturnType<EngineInterface['model']['fork']>>

/** What was so as the beat's fork was answered, and as it was sent. */
export type BeatContext = {
  isStale: boolean // /clear or /resume while it was on its way
  isEnabled: boolean // this session beats (a beat asked for by hand while off retries nothing)
  retries: number // failed beats in a row before this one
  wasIdle: boolean // no turn was running as it was sent
  wasFirst: boolean // the conversation had had one turn as it was sent
  wasCached: number // tokens the main conversation's last request read or wrote, as it was sent
  isNewModel: boolean // the model is not the one the cache was warmed on
  since: number // ms since the cache was last read, as the beat began
}

/** What to do about a beat's answer: what `classifyBeat` makes of it. */
export type BeatAction =
  | { kind: 'stale'; got: number; wrote: number } // the conversation changed while it was on its way: its answer is set aside
  | { kind: 'stop'; why: string } // nothing to fork, or an error the same request would meet again: beating stops
  | { kind: 'limited' } // a usage or rate limit: beats wait for the next turn the API answers, or, with no limit used up, are retried
  | { kind: 'read-then-failed'; label: string; read: number; wrote: number } // it failed after the cache was read: kept warm
  | { kind: 'refused'; said: string } // the request as sent is at fault: beats wait for the next turn, which sends another
  | { kind: 'failing'; said: string } // a transient failure past the retries: beats wait for the next turn
  | { kind: 'retry'; label: string } // a transient failure: tried again a minute later
  | { kind: 'out-of-reach'; got: number; wrote: number } // Claude Code cached the conversation anew, where a beat can't reach
  | { kind: 'new-model'; got: number; wrote: number } // the first beat on a new model wrote its cache
  | { kind: 'not-served'; got: number; wrote: number } // idle, it wrote more than it read: the cache had lapsed
  | { kind: 'renewed'; got: number; wrote: number } // it read the cache: kept warm

/**
 * What a beat's answer comes to, with nothing done about it: pure, so each outcome can be tested alone. The order of
 * the checks is the order they win in.
 */
export function classifyBeat(r: Fork, c: BeatContext): BeatAction {
  // /clear or /resume while it was on its way: what it read was the conversation left behind's, none of this one's
  if (c.isStale) return { kind: 'stale', got: 'usage' in r ? r.usage.cache_read_input_tokens : 0, wrote: 'usage' in r ? r.usage.cache_creation_input_tokens : 0 }
  if (!r.isAnswered && r.reason !== 'empty-reply') {
    if (r.reason === 'nothing-to-fork') return { kind: 'stop', why: 'nothing to keep warm' }
    const kind = r.reason === 'api-error' ? r.error : r.reason
    // a fork whose first request was served read the cache before the failure: warm from it, and a retry would pay again
    const read = r.usage.cache_read_input_tokens
    if (read > MISSED) return { kind: 'read-then-failed', label: kind, read, wrote: r.usage.cache_creation_input_tokens }
    // retried as Claude Code retries a request: no response, a timeout or conflict (408, 409), a server error or overload.
    // Never a refusal (auth, billing, a bad request), which the same request would meet again
    const isTransient = r.reason === 'aborted' || r.error === 'overloaded' || r.error === 'server_error'
      || (r.error === 'unknown' && (r.status === null || r.status === 408 || r.status === 409 || r.status >= 500))
    if (!isTransient) {
      // the request as last sent is at fault, not the account: the next turn sends another, and beats go on from it
      if (r.error === 'invalid_request' || r.error === 'model_not_found') {
        return { kind: 'refused', said: `the API refused the beat (${r.status ?? 'no status'} ${r.error})` }
      }
      if (r.error === 'rate_limit') return { kind: 'limited' }
      return { kind: 'stop', why: `API error (${r.error})` }
    }
    // a few tries, as Claude Code makes: past them the API isn't coming back soon, and the next turn starts beats again
    if (c.isEnabled && c.retries + 1 > MAX_RETRIES) return { kind: 'failing', said: `${kind} ${MAX_RETRIES + 1} times in a row` }
    return { kind: 'retry', label: kind }
  }
  const { cache_read_input_tokens: got, cache_creation_input_tokens: wrote } = r.usage
  // after a conversation's first turn, a beat reading well short of what that turn cached, and writing the rest:
  // Claude Code sent the conversation anew and cached it where a beat can't reach, so each beat would write it
  // again. Within five minutes of that request the cache can't have lapsed, so even a beat writing more than it
  // read is this. Mid-turn, or after later turns, a beat writes the message before its cache mark, which a long
  // answer or tool call makes big: no sign of this
  const isOutOfReach = c.wasIdle && c.wasFirst && !c.isNewModel && c.wasCached > 0 && got + MISSED < c.wasCached && wrote > MISSED
    && (got >= wrote || c.since < 5 * MIN)
  if (isOutOfReach) return { kind: 'out-of-reach', got, wrote }
  if (c.isNewModel) return { kind: 'new-model', got, wrote }
  // mid-turn, a beat writes the message before its cache mark, which a big tool result makes bigger than what it
  // read: no sign the cache lapsed
  if (got < wrote && c.wasIdle) return { kind: 'not-served', got, wrote }
  return { kind: 'renewed', got, wrote }
}

/**
 * After a beat the cache didn't serve, idle: `missed` is the misses in a row, this one included; `before` the lifetime the
 * beat was timed by, `after` the one the evidence says now. Cache gone cold set to stop stops. A set interval that
 * outlives the lifetime stops: every beat would write the whole conversation. A lifetime that changed explains the miss,
 * and beats follow it. Otherwise the cache was evicted or its prefix changed: one miss goes on (the beat wrote it afresh),
 * a second in a row waits for the next turn. Beats never come more often for it: that would only pay for more writes.
 */
export function missOutcome(c: { onCold: 'wait' | 'stop'; missed: number; before: Ttl; after: Ttl; outlives: boolean }): 'stop' | 'outlives' | 'retimed' | 'go-on' | 'pause' {
  if (c.onCold === 'stop') return 'stop'
  if (c.outlives) return 'outlives'
  if (c.after !== c.before) return 'retimed'
  return c.missed <= 1 ? 'go-on' : 'pause'
}

/** The stop for a set interval as long as the cache's lifetime or longer. */
const outlivesText = () =>
  `beating every ${fmt(idle())} outlasts this session's ${fmt(TTL_MS[lifetime()])} cache; set Beat after idle under ${fmt(TTL_MS[lifetime()])}, or to auto`

/**
 * The likely cause of the beat's miss, as Claude Code examined it: only once its figures moved after the beat was sent
 * (`expiresAt` later than before it, and past the send), so a cause left from an earlier miss of a turn isn't taken for it.
 */
function freshCause(sentAt: number, before: number | undefined) {
  const pc = rt.promptCache
  if (pc?.expiresAt === undefined || pc.expiresAt <= (before ?? -Infinity) || pc.expiresAt <= sentAt) return null
  return missCauseText(pc.lastMissCauses)
}

/** A beat its timer brought: none once beating was turned off, whatever timer was still set. */
export function scheduledBeat($: EngineInterface) {
  return rt.s.enabled ? beat($) : Promise.resolve('off')
}

/** A beat asked for by hand: never one that would switch cachebeat off for having nothing to fork. */
export function beatNow($: EngineInterface) {
  if (rt.busy) return Promise.resolve('a turn is running; the beat waits for it to end')
  // nothing cached yet (a new conversation, or a first message stopped before its request): a beat would write it all
  if (rt.s.lastWarm === null) return Promise.resolve(`nothing to keep warm yet: beats start after your ${firstOrNext()} message`)
  // a first turn's single request: the next message caches the conversation anew, and a beat now would write it for nothing
  if (rt.s.paused === FIRST_TURN) return Promise.resolve(`no beat sent: ${FIRST_TURN}${rt.s.enabled ? '; beats start after your next message' : ''}`)
  return beat($)
}
