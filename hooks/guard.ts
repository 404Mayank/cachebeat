// The cold guard: asks before a message goes to a cache that has gone cold, and sends or drops it by the answer.
import type { EngineInterface, On } from 'claude-code'
import { TTL_MS } from './cache'
import { floored, fmt, parseDuration, plural, secondsText, tokens } from './settings'
import { sameModel } from './prices'
import { LEFT_BEHIND, MIN, rt } from './runtime'
import type { Asking } from './runtime'
import { fireAndForget, tell } from './alerts'
import { syncSettings } from './config'
import { heardFromPerson } from './coldsend'
import { warmedBehind } from './moved'
import { plain, senderOf } from './peers'
import { countDay, save } from './records'
import { clockText, nextClock, parseClock } from './text'
import { readTtl } from './ttl'
import { cacheNow, coldText } from './warmth'

/**
 * Origins the cold guard asks about: a person at this terminal (`composer`) or at a Remote Control client (`bridge`), where the
 * question shows as a card. Every other is sent, logged and counted. A Remote Control client never shows the `not sent` line,
 * so a message dropped there stays in its chat as if sent.
 */
const ASKED_ORIGINS: readonly string[] = ['composer', 'bridge']

// why the guard closed its own question: the ask's rejection carries it, so none is taken for the user's Esc
const TIMED_OUT = 'unanswered: cachebeat sent the message'
const LEFT_OPEN = 'unanswered too long: cachebeat dropped the message'

/**
 * How long a question under `don't send` stays open. Claude Code runs incoming messages through `prompt.submit` one at a
 * time, so while it is open every queued message, other sessions' among them, waits behind it.
 */
const DROP_AFTER = 5 * MIN

/** The question's answers. `KEEP` sends and turns beating on for this session; it is offered only while beating is off. */
export const SEND = 'Send'
export const KEEP = 'Send and keep warm'
export const DONT = "Don't send"

/**
 * How the question closed unanswered: the guard's own timer (the wait under `send after`, the ceiling under `don't send`),
 * a change of conversation, or Claude Code's auto-continue (`afk`); null, dismissed.
 */
export type Closed = 'wait' | 'ceiling' | 'left' | 'afk' | null

/**
 * What the cold guard does with its question's outcome: any answer decides (Send or Send and keep warm sends, anything
 * else drops). With none, the timer of `send after` sends; the ceiling of `don't send` drops, saying so; a dismissal
 * drops. Claude Code's auto-continue counts as the wait running out: it sends under `send after` and drops, unanswered,
 * under `don't send`.
 */
export const coldOutcome = (answer: string | null, closed: Closed, wait: 'drop' | number): 'send' | 'send-unanswered' | 'drop' | 'drop-unanswered' | 'drop-left' =>
  answer === SEND || answer === KEEP ? 'send' : answer !== null ? 'drop'
    : closed === 'wait' || (closed === 'afk' && wait !== 'drop') ? 'send-unanswered'
    : closed === 'ceiling' || closed === 'afk' ? 'drop-unanswered' : closed === 'left' ? 'drop-left' : 'drop'

/**
 * Why the guard dropped a message, and what now. Claude Code puts the message back in the prompt and draws this after
 * its own `Prompt dropped by a hook:`, which no hook can change.
 */
/**
 * The cause Claude Code gave its latest miss, where it says more than "cold for": a server's eviction, a changed prompt.
 * An expiry is what "cold for" already says.
 */
const missed = (cause: string | null) => (cause && !cause.startsWith('expired') ? ` (last miss: ${cause})` : '')

const dropped = (why: string) => `cachebeat: not sent. ${why} Your message is back in the prompt: Enter asks again, or /cachebeat guard off stops asking.`

/**
 * The model a `/model` switch went to while Claude Code itself asked about it: it asks at the switch when the cache is
 * warm and the switch is the person's (`/model`, the picker), saying the new model has no cache of the chat. The cold
 * guard then doesn't ask again on the next message, once that runs on this model (the switch went through). Null after
 * a switch it didn't ask about (Remote Control, the SDK, a cold cache). Module state: a reload forgets it, and the guard
 * asks as before. Claude Code's own fallbacks and resumes raise no PreModelSwitch, and leave it as it was.
 */
let askedAtSwitch: string | null = null

/**
 * The conversation and beat count the away line was last said at: a message sent again (dropped, then sent) says it
 * once. The conversation too, as /clear starts the count again from zero.
 */
let awaySaidAt = ''

/**
 * A message about to go to the cache the guard asked about, read again: a turn or a beat may have warmed it while the
 * question was open, and then it goes as any message does. Still cold, it is counted and said before it goes: said
 * unless `isSaid` is off, for a send the guard never asked about (it is off, or the chat is under its size), which Stats counts all the same.
 */
async function noteColdSend($: EngineInterface, how: string, isSaid = true) {
  const view = await cacheNow($)
  if (view.state !== 'cold' || view.contextTokens === null) return
  await countDay($, { cold: 1, coldTokens: view.contextTokens })
  await save($)
  if (isSaid) tell($, `sent on a cold cache${how}: ${coldText(view)}, ${tokens(view.contextTokens)} tokens cached again`)
}

/** Asks the cold guard's question; resolves the answer, or null when it was dismissed, closed unanswered, or couldn't be asked. */
async function askCold($: EngineInterface, text: string, options: string[], wait: 'drop' | number) {
  // past the wait, the AskUserQuestion hook closes the dialog, and the ask rejects with the timer's own reason
  // under don't send, a ceiling: the question closes and the message is dropped, so the messages queued behind it go on
  let timer: { cancel: () => void } | undefined
  const arm = () => (timer ??= $.clock.after(wait === 'drop' ? DROP_AFTER : wait * MIN, () => open.close?.(wait === 'drop' ? LEFT_OPEN : TIMED_OUT)))
  const open: Asking = { text, close: null, afkMs: null, arm }
  rt.asking = open
  try {
    await countDay($, { held: 1 })
    await save($)
    if (!rt.coldAsks.length) arm() // else behind a question about an agent's message: from when it's drawn, or that one closes
    let answer: string | null = null
    let closed: Closed = null
    let afkAfter: number | null = null
    const askedAt = await $.clock.now()
    try {
      answer = await $.ui.ask(text, { options, header: 'Cold cache' })
    } catch (err) {
      // dismissed (Esc), closed by the timer, Claude Code's auto-continue or a change of conversation, or nowhere to ask
      const why = String(err)
      closed = open.afkMs !== null ? 'afk' : why.includes(TIMED_OUT) ? 'wait' : why.includes(LEFT_OPEN) ? 'ceiling' : why.includes(LEFT_BEHIND) ? 'left' : null
      // its timeout counts only while nobody is at the terminal, so the question may have been open longer: how long it was
      if (closed === 'afk') afkAfter = (await $.clock.now()) - askedAt
    }
    return { answer, closed, afkAfter }
  } finally {
    timer?.cancel()
    if (rt.asking === open) rt.asking = null
  }
}

/** The cold guard: asks before a message goes to a cache gone cold, and closes its own question when its wait is up. */
export function guardHooks(on: On) {
  // the cold guard: a message to a session whose cache has gone cold re-caches the whole conversation, so the user is asked
  // first. It fails open (a hook that fails lets the prompt through), except at the question: one not answered Send drops it
  on('prompt.submit', async ($, e, next) => {
    if (ASKED_ORIGINS.includes(e.origin.kind) || e.origin.kind === 'sdk') heardFromPerson() // `sdk`: the next prompt of a host of Claude Code's SDK, the nearest it has to the person's own
    // a message from another session, read by the turn it joins or starts: until that turn ends, one back is a reply
    const isPeer = e.origin.kind === 'peer' || e.origin.kind === 'peer-send-message'
    const sender = isPeer ? senderOf(e.text) : null
    if (sender?.address) rt.heardFrom.add(plain(sender.address))
    // mid-turn, the turn's own requests read the cache anyway
    if (e.turnId !== undefined || rt.busy) return next(e)
    // back from a stretch in which beats ran, the person's first message hears what they did, in tokens
    const awayAt = `${rt.conv}:${rt.s.beats}`
    if (ASKED_ORIGINS.includes(e.origin.kind) && rt.beatsSince > 0 && rt.s.lastRead && awaySaidAt !== awayAt) {
      awaySaidAt = awayAt
      tell($, `while you were away, ${plural(rt.beatsSince, 'beat')} kept ${tokens(rt.s.lastRead)} tokens warm`)
    }
    await syncSettings($)
    await readTtl($) // the lifetime the cache is judged by, as it is now
    await warmedBehind($) // moved here, and no turn yet: the session left behind may have kept it warm since
    const view = await cacheNow($)
    // its lifetime not known yet (a new process before its first response): no "has been cold", as it may not be. Past
    // five minutes it may have lapsed, so the guard asks what sending may cost; within them it is warm whatever the lifetime
    const gap = view.lastWarm === null ? null : view.at - view.lastWarm
    const isUnsure = view.state === 'unknown' && view.ttl === 'unknown' && gap !== null && gap > TTL_MS['5m']
    if ((view.state !== 'cold' && !isUnsure) || view.contextTokens === null) return next(e)
    // a cold send the guard doesn't ask about still re-caches the chat, and Stats counts it: quietly, as it isn't the guard's to say.
    // After /model, Claude Code itself asked at the switch when the cache was warm: a second question would only repeat it
    const isModelNew = view.coldBecause === 'model'
    const wasAsked = isModelNew && askedAtSwitch !== null && sameModel(await $.session.model(), askedAtSwitch)
    if (!(rt.s.guard ?? rt.cfg.coldGuard) || view.contextTokens < rt.cfg.coldGuardTokens || (isModelNew && (!rt.cfg.coldGuardModel || wasAsked))) {
      await noteColdSend($, '', false)
      return next(e)
    }
    const why = isModelNew ? 'The model changed'
      : isUnsure ? `The cache was last read ${floored(gap!)} ago, and its lifetime isn't known yet` : `The cache has been cold for ${floored(view.coldFor!)}${missed(view.missCause)}`
    const cost = (size: number) => `${isUnsure ? 'may cache' : 'caches'} ${tokens(size)} tokens again${isUnsure ? ' if the cache has lapsed' : ''}`
    if (!ASKED_ORIGINS.includes(e.origin.kind)) {
      // another session's message is that session's to ask about, before it leaves (coldsend.ts); said here unless the
      // person has it that such messages just go
      const isLet = isPeer && !{ ...rt.cfg, ...rt.s.mine }.coldGuardAgents
      await noteColdSend($, sender?.name ? ` by "${sender.name}"` : '', !isLet)
      return next(e)
    }
    // a second message can't wait on the open question: a hook waiting with no question of its own is cut at 10s and sent
    if (rt.asking) return { drop: dropped('A question about the cold cache is open: answer it first.') }
    const size = view.contextTokens // Claude Code's own figure where it reports one (recacheTokens), else the last request's size
    const wait = rt.cfg.coldGuardUnanswered
    // the question can't count down as it waits, so it says when it acts by itself, on the clock
    const now = await $.clock.now()
    const at = clockText(now + (wait === 'drop' ? DROP_AFTER : wait * MIN), now)
    // behind a question about an agent's message, its wait begins later: no clock time then
    const when = rt.coldAsks.length ? `after ${wait === 'drop' ? DROP_AFTER / MIN : wait}m` : `at ${at}`
    const unanswered = wait === 'drop' ? `Unanswered, it isn't sent, and this closes ${when}.` : `Unanswered, it's sent ${when}.`
    const said = `cachebeat: ${isModelNew ? `${why}, and this chat has no cache on it yet` : why}, so this message ${cost(size)}. ${unanswered} Send it?`
    // with beating off, one answer sends and keeps this session's cache warm from here
    const options = rt.s.enabled ? [SEND, DONT] : [SEND, KEEP, DONT]
    const { answer, closed, afkAfter } = await askCold($, said, options, wait)
    const then = coldOutcome(answer, closed, wait)
    // closed by Claude Code's auto-continue: after the time it was open, not the guard's wait
    const afk = afkAfter === null ? null : secondsText(afkAfter)
    if (then === 'drop-unanswered') {
      return { drop: dropped(afk ? `The question went unanswered for ${afk}, when Claude Code's auto-continue closed it.` : `The question went unanswered for ${fmt(DROP_AFTER)}.`) }
    }
    if (then === 'drop-left') return { drop: 'cachebeat: not sent. The conversation changed: send it again.' }
    if (then === 'drop' && answer !== null && answer !== DONT) {
      // typed under the dialog's own "Type something else": no hook can take that row away, so the words go into the
      // prompt beside the message, once Claude Code has put the message back, rather than being lost
      const typed = answer.trim()
      if (typed && e.origin.kind === 'composer') {
        $.clock.after(250, () => fireAndForget($, $.prompt.fill({ text: `${e.text}\n${typed}` }), 'typed answer'))
        return { drop: `cachebeat: not sent. Your message is back in the prompt with what you typed under it: edit it, and Enter asks again.` }
      }
    }
    if (then === 'drop') return { drop: dropped(`${why}, and sending ${cost(size)}.`) }
    if (answer === KEEP && !rt.s.enabled) {
      // the turn this message starts schedules the beats
      rt.s.enabled = true
      rt.s.keepUntil = null
      await save($)
    }
    await noteColdSend($, then === 'send' ? '' : afk ? ` after ${afk} unanswered, at Claude Code's auto-continue` : ` after ${wait}m unanswered`)
    return next(e)
  })

  // the cold guard's own questions, about a message typed here or one an agent sends: closed unanswered when its wait is up. Every other question, the model's own among them, passes.
  // Claude Code's auto-continue closes it with no answers and its time set; the ask then rejects, and whoever asked reads the time here
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const text = e.questions[0]?.question
    const open = [rt.asking, ...rt.coldAsks].find(ask => ask && ask.text === text && ask.close === null)
    if (!open) return next(e)
    const closed = new Promise<{ deny: string }>(resolve => {
      open.close = reason => resolve({ deny: reason })
    })
    const shown = next(e).then(r => {
      const afk = (r.result as { afkTimeoutMs?: unknown } | undefined)?.afkTimeoutMs
      if (typeof afk === 'number') open.afkMs = afk
      return r
    })
    return Promise.race([shown, closed])
  })

  // a question's wait runs from when it is drawn: it can stand behind another of Claude Code's dialogs, one at a time, unseen
  on('ui.render', { component: 'AskUserQuestion' }, (_$, e, next) => {
    const text = (e.props.questions[0] as { question?: unknown } | undefined)?.question
    for (const ask of [rt.asking, ...rt.coldAsks]) if (ask?.text === text) ask?.arm()
    return next(e)
  })

  // Claude Code asks at a /model switch of its own when the cache is warm and the switch is the person's: observed only,
  // never decided here. Whether the switch went through is read at the next message, by the model it runs on
  on('classic.PreModelSwitch', async ($, e, next) => {
    askedAtSwitch = e.prompt_cache_warm && e.source !== 'sdk' ? e.to_model : null
    return next(e)
  })

  // `set`'s `session.keepAliveUntil`, a time of day, as the minutes from now its handler takes: here, as this hook sits
  // above the tool's own and has the clock, which `parseSet` (pure) has not. Rounded up, so the deadline reads as asked
  on('tool.call', { tool: 'mcp__cachebeat__set' }, async ($, e, next) => {
    const session = e.session as Record<string, unknown> | undefined
    const until = session?.keepAliveUntil
    if (typeof until !== 'string' || session?.keepAliveMinutes !== undefined) return next(e)
    const at = parseClock(until)
    if (!at) return next(e) // the handler refuses it by name
    const now = await $.clock.now()
    const minutes = Math.ceil((nextClock(at, now) - now) / MIN)
    if (minutes < parseDuration.min) return { deny: `nothing changed: session.keepAliveUntil ${until} is under ${parseDuration.min} minutes away` }
    const { keepAliveUntil: _, ...rest } = session!
    return next({ ...e, session: { ...rest, keepAliveMinutes: minutes } })
  })
}
