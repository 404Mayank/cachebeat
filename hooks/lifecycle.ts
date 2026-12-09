// The session's and the main conversation's lifecycle: start and reload, /clear, /resume, /model, compaction, and the
// main turn's start, requests and end, each of which moves the cache's count.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'
import type { Saved } from '../types'
import { TTL_MS } from './cache'
import { fmt, secondsText } from './settings'
import { sameModel } from './prices'
import { fresh, MISSED, MODEL_CHANGED, ON_NEW_CONVERSATION, ON_START, reset, restored, RESUMED, rt } from './runtime'
import { SET, STATE } from './tools'
import { fireAndForget, tell } from './alerts'
import { ASK, ASK_MID_TURN, isRewound, tailOf } from './beat'
import { load, publish, syncSettings } from './config'
import { LEFT_BEHIND } from './guard'
import { countKept, keepAs, keepRecord, pruneRecords, restoreConversation, save, sayResumed, seedFromResume, takeHint } from './records'
import { pause, resumeIfWarmed, schedule, STEP } from './scheduler'
import { autoContinueMs, idle, isCutShort } from './ttl'
import { stopPaneTicker } from './view'
import { markWarm } from './warmth'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const saved = atom({ plugin: 'cachebeat', key: 'saved' } as const, null as Saved | null)

const SETTLE = 1000 // ms: a /model switch is applied once the hooks on it have settled

/** After /clear or /resume: another conversation, its count from zero, this session's switch and keep-alive time kept. */
async function anotherConversation($: EngineInterface) {
  rt.convs++
  rt.asking?.close?.(LEFT_BEHIND) // a question about the conversation left behind: its message is dropped
  rt.asking = null
  rt.s = { ...fresh, enabled: rt.s.enabled, keepUntil: rt.s.keepUntil, isCacheShort: rt.s.isCacheShort, guard: rt.s.guard, seenTtl: rt.s.seenTtl }
  reset(ON_NEW_CONVERSATION) // Claude's copy of the state went with the conversation, and nothing of it is cached yet
  await syncSettings($)
}

/** The session's and the conversation's lifecycle: start, /clear, /resume, /model, compaction, and the main turn's start, requests and end. */
export function lifecycleHooks(on: On) {
  // also runs after every reload: pick up where the last load left off
  on('session.start', async ($, e, next) => {
    stopPaneTicker() // a pane left up by the module before a reload has no ticker of this load's
    // the band until it is drawn on a desktop, the pane's surface until it draws, the other sessions' days read afresh
    reset(ON_START)
    // documented as true on Claude Code's cloud machine, and never set locally
    rt.isCloud = (await $.env.get('CLAUDE_CODE_REMOTE')) === 'true'
    await load($)
    await publish($)
    const prev = await read($, saved)
    const id = await $.session.id()
    const messages = prev ? [] : await $.session.messages()
    if (messages.length) {
      // a new process with a conversation already in it: --resume, --continue. Claude Code's hint on it may come before
      // this or after, and is applied once both are in. The line waits for it, and is said once the conversation is drawn
      await restoreConversation($, id)
      $.clock.after(SETTLE, () => fireAndForget($, sayResumed($), 'resume line', 'transcript'))
    } else {
      // a reload keeps this session's choice; a new session starts as its folder's settings say
      rt.s = prev ? restored(prev) : { ...fresh, enabled: rt.cfg.defaultOn }
      keepAs(id)
    }
    await schedule($)
    // a new process, not a reload: said once, where Claude Code's auto-continue runs
    if (!prev && e.isInteractive && e.surface === 'terminal' && rt.cfg.autoContinueWarning && (rt.s.guard ?? rt.cfg.coldGuard)) {
      const afk = await autoContinueMs($)
      const wait = rt.cfg.coldGuardUnanswered
      if (isCutShort(wait, afk)) {
        const after = secondsText(afk!)
        tell($, `Claude Code's ${after} auto-continue closes the cold guard's question before its ${wait}m wait: unanswered, a cold message is sent once you've been away from the terminal ${after}, unless Remote Control is on. To stop this notice: /cachebeat settings › Alerts › Auto-continue warning`)
      }
    }
    await $.command.register({
      name: 'cachebeat',
      description: 'Keep the prompt cache warm while idle',
      argumentHint: '[on|off|<time, like 2h>|now|guard on|off|stats|global …|local …|settings]',
      immediate: true,
    })
    await $.tool.register(STATE)
    await $.tool.register(SET)
    await pruneRecords($)
    return next(e)
  })

  // a /clear goes on under a new session, with no session.start and its state empty: a new
  // conversation, so it starts its count afresh, keeping whether this session beats and how often
  // The hand-over comes before next(e): Claude Code bounds a session's end (1.5s by default) and goes on to the new
  // conversation's SessionStart once that runs out, so a hand-over after a slow or cut next(e) would land after it, and
  // wipe the new conversation's id (no record written again) or never run (the new record holding the old counts)
  on('session.end', { reason: 'clear' }, async ($, e, next) => {
    keepAs(null) // the record left behind keeps what it had: the new conversation's id comes with its start
    await anotherConversation($)
    const r = await next(e)
    await schedule($)
    return r
  })

  // /resume within a session: another conversation takes this one's place, with no session.start. A line logged here
  // would land in the conversation left behind: the resumed one's start says it
  on('session.end', { reason: 'resume' }, async ($, e, next) => {
    keepAs(null) // the record left behind keeps what it had: the resumed conversation's own is read at its start
    await anotherConversation($)
    rt.s.paused = RESUMED
    rt.isResumeUnsaid = true
    const r = await next(e)
    await schedule($)
    return r
  })

  // a conversation's start. Its id comes from the event: in this hook after /resume, $.session.id() is still the one left behind
  on('classic.SessionStart', async ($, e, next) => {
    const id = e.session_id ?? null
    if (e.source === 'clear') {
      // the new conversation has this session's on/off and keep-alive time: its record says so from the start
      keepAs(id)
      rt.lastKept = ''
      await keepRecord($)
    }
    if (e.source === 'resume' || e.source === 'fork') {
      const hint = { id: e.session_id, secondsSince: e.seconds_since_last_response, at: await $.clock.now() }
      if (rt.isResumeUnsaid) {
        // /resume within this session: no session.start comes, so its state is put in place here
        rt.isResumeUnsaid = false
        await restoreConversation($, id)
        seedFromResume(hint)
        await schedule($)
        // the resumed conversation is drawn once this hook settles: a line logged before that is drawn over
        $.clock.after(SETTLE, () => fireAndForget($, sayResumed($), 'resume line', 'transcript'))
      } else if (rt.isRestored) await takeHint($, hint)
      else rt.resumeHint = hint // --resume, --continue, a fork: session.start is still restoring, and applies it
    }
    return next(e)
  })

  // each model has its own cache, and a beat goes to the current one: after a switch the old cache is
  // out of reach and the new model has none, so beats wait for the next turn, or the next writes it
  on('classic.PostModelSwitch', async ($, e, next) => {
    const r = await next(e)
    if (!rt.busy && rt.s.lastWarm !== null) {
      if (rt.cfg.onModelSwitch === 'wait') {
        await pause($, MODEL_CHANGED, 'the new model has no cache yet')
        // the switch takes effect once this hook settles: a switch back finds the warmed model then
        $.clock.after(SETTLE, () => fireAndForget($, resumeIfWarmed($), 'model switch', 'transcript'))
      } else if (rt.s.enabled) tell($, "the next beat writes the new model's cache")
    }
    return r
  })

  // a compaction replaces the conversation, so the prefix a beat would warm is gone; the next turn
  // caches the new one. One within a turn needs nothing: the turn's next request starts the count from when it's sent
  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    const stands = e.trigger !== 'precompute' && r.skip === undefined
    const isDone = e.agentId === undefined && stands
    if (stands && e.agentId !== undefined) rt.fullReads.delete(e.agentId) // the subagent's own conversation is replaced: what it read of the state is gone
    if (isDone) {
      rt.s.turns = 0 // a conversation anew: its next turn sends it as a first one
      rt.s.compactions++
      rt.s.lastCompactAt = await $.clock.now()
      rt.fullReads.clear() // the conversation Claude read cachebeat's state in is gone
      await save($)
    }
    if (isDone && !rt.busy && rt.s.lastWarm !== null) await pause($, 'compaction replaced the conversation', 'compaction replaced the conversation')
    return r
  })

  on('turn.start', async ($, e, next) => {
    // a fork's own turn, on an engine that raises one, carries the beat's line: a user's message sent while a beat
    // is on its way is a turn all the same
    if (!(rt.beating && (e.text === ASK || e.text === ASK_MID_TURN))) {
      rt.busy = true
      rt.turnId = e.turnId
      rt.stepping = true // its first request goes out next
      rt.isFirstStep = true
      rt.isTurnWarmed = false // a turn.complete skipped (one ending while a beat runs, after a reload) left it set
      // /rewind runs between turns: a read of cachebeat's state made in the turns it took back went with them
      if (rt.s.tail !== null && await isRewound($, rt.s.tail)) rt.fullReads.clear()
      rt.s.asked = await $.clock.now()
      rt.s.row = null // the line moves to this turn's row once it ends
      await schedule($)
    }
    return next(e)
  })

  // each request of the main conversation's turn reads the cache, so the count starts again from when it was sent,
  // once its answer shows it read or wrote the cache; a turn that then goes quiet for the whole interval (a long tool
  // run, a permission prompt left waiting) gets a beat
  on('turn.step', async function* ($, e, next) {
    const isMain = rt.busy && e.agentId === undefined && e.turnId === rt.turnId
    let sentAt = 0
    if (isMain) {
      rt.stepping = true
      await schedule($)
      sentAt = await $.clock.now() // the cache's lifetime runs from the request's start, not the end of its answer
    }
    const r = yield* next(e)
    if (isMain) {
      rt.stepping = false
      if (r.usage) {
        const { cache_read_input_tokens: got, cache_creation_input_tokens: wrote } = r.usage
        // reading well short of what the last request cached (a few tokens short is usual: 44,964 of 44,989), it
        // sent the conversation anew (as a session's second turn can) and cached it through this turn's message. A
        // beat re-sends it short of that message, so it would write it all again: beats wait for the turn's next
        // request, or its end
        rt.resent = got + MISSED < rt.cached
        const wasCached = rt.cached
        // a request reading the whole cache more than five minutes after it was last read: it lasts longer than five
        // minutes, whatever the beats that missed it found
        if (rt.s.isCacheShort && rt.s.lastWarm !== null && sentAt - rt.s.lastWarm > TTL_MS['5m'] + STEP && wasCached > 0 && !rt.resent && got > MISSED
          && rt.s.warmModel !== null && sameModel(e.model, rt.s.warmModel)) {
          rt.s.isCacheShort = false
          rt.s.missed = 0
          tell($, `the cache outlasted 5 minutes: beats go back to every ${fmt(idle())}`)
        }
        rt.cached = got + wrote
        markWarm(sentAt, e.model)
        rt.s.turnAt = sentAt
        // the lifetime it was cached for, kept in the record for a new process to read before its own first response
        rt.s.seenTtl = (await $.session.usage()).promptCache?.ttl ?? rt.s.seenTtl
        rt.isTurnWarmed = true
        if (rt.isFirstStep) await countKept($, e.model, got, wasCached, sentAt)
        rt.isFirstStep = false
      }
      await schedule($)
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    // the turn's own end, by its id, even while a beat runs within it; a fork's end, if one is raised, is not it
    if (e.agentId === undefined && (!rt.beating || (rt.busy && e.turnId === rt.turnId))) {
      rt.busy = false
      rt.stepping = false
      rt.resent = false // after the turn, a beat reaches what its last request cached
      rt.rowPending = true
      const now = await $.clock.now()
      rt.s.lastReal = now
      // a turn that sent no request (interrupted before one, refused by the API) warmed nothing. Its requests stamped
      // the cache when each was sent, and its end moves nothing later; one whose requests cachebeat didn't see (begun
      // before it loaded) counts from the turn's start, the earliest its last request can have been sent
      if (e.usage) {
        if (!rt.isTurnWarmed) markWarm(now - e.durationMs, e.usage.model)
        rt.s.tail = await tailOf($)
        rt.s.turns++
      }
      rt.isTurnWarmed = false
      await syncSettings($)
      await schedule($)
    }
    return next(e)
  })
}
