// The cold guard: asks before a message goes to a cache that has gone cold, and sends or drops it by the answer.
import type { EngineInterface, On } from 'claude-code'
import { TTL_MS } from './cache'
import { fmt, secondsText, tokens } from './settings'
import { MIN, rt } from './runtime'
import type { Asking } from './runtime'
import { tell } from './alerts'
import { syncSettings } from './config'
import { countDay, save } from './records'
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
export const LEFT_BEHIND = 'the conversation changed: cachebeat dropped the message'

/**
 * How long a question under `don't send` stays open. Claude Code runs incoming messages through `prompt.submit` one at a
 * time, so while it is open every queued message, other sessions' among them, waits behind it.
 */
const DROP_AFTER = 5 * MIN

/**
 * How the question closed unanswered: the guard's own timer (the wait under `send after`, the ceiling under `don't send`),
 * a change of conversation, or Claude Code's auto-continue (`afk`); null, dismissed.
 */
export type Closed = 'wait' | 'ceiling' | 'left' | 'afk' | null

/**
 * What the cold guard does with its question's outcome: any answer decides (Send sends, anything else drops). With none,
 * the timer of `send after` sends; the ceiling of `don't send` drops, saying so; a dismissal drops. Claude Code's
 * auto-continue counts as the wait running out: it sends under `send after` and drops, unanswered, under `don't send`.
 */
export const coldOutcome = (answer: string | null, closed: Closed, wait: 'drop' | number): 'send' | 'send-unanswered' | 'drop' | 'drop-unanswered' | 'drop-left' =>
  answer === 'Send' ? 'send' : answer !== null ? 'drop'
    : closed === 'wait' || (closed === 'afk' && wait !== 'drop') ? 'send-unanswered'
    : closed === 'ceiling' || closed === 'afk' ? 'drop-unanswered' : closed === 'left' ? 'drop-left' : 'drop'

/** Why the guard dropped a message, and the way to send it. */
const dropped = (why: string) => `cachebeat: not sent. ${why} Send it again to be asked, or /cachebeat guard off.`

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
async function askCold($: EngineInterface, text: string, wait: 'drop' | number) {
  const open: Asking = { text, close: null, afkMs: null }
  rt.asking = open
  let timer: { cancel: () => void } | undefined
  try {
    await countDay($, { held: 1 })
    await save($)
    // past the wait, the AskUserQuestion hook closes the dialog, and the ask rejects with the timer's own reason
    // under don't send, a ceiling: the question closes and the message is dropped, so the messages queued behind it go on
    timer = $.clock.after(wait === 'drop' ? DROP_AFTER : wait * MIN, () => open.close?.(wait === 'drop' ? LEFT_OPEN : TIMED_OUT))
    let answer: string | null = null
    let closed: Closed = null
    let afkAfter: number | null = null
    const askedAt = await $.clock.now()
    try {
      answer = await $.ui.ask(text, ['Send', "Don't send"])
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
    // mid-turn, the turn's own requests read the cache anyway
    if (e.turnId !== undefined || rt.busy) return next(e)
    await syncSettings($)
    await readTtl($) // the lifetime the cache is judged by, as it is now
    const view = await cacheNow($)
    // its lifetime not known yet (a new process before its first response): no "has been cold", as it may not be. Past
    // five minutes it may have lapsed, so the guard asks what sending may cost; within them it is warm whatever the lifetime
    const gap = view.lastWarm === null ? null : view.at - view.lastWarm
    const isUnsure = view.state === 'unknown' && view.ttl === 'unknown' && gap !== null && gap > TTL_MS['5m']
    if ((view.state !== 'cold' && !isUnsure) || view.contextTokens === null) return next(e)
    // a cold send the guard doesn't ask about still re-caches the chat, and Stats counts it: quietly, as it isn't the guard's to say
    const isModelNew = view.coldBecause === 'model'
    if (!(rt.s.guard ?? rt.cfg.coldGuard) || view.contextTokens < rt.cfg.coldGuardTokens || (isModelNew && !rt.cfg.coldGuardModel)) {
      await noteColdSend($, '', false)
      return next(e)
    }
    const why = isModelNew ? 'The model changed'
      : isUnsure ? `The cache was last read ${fmt(gap!)} ago, and its lifetime isn't known yet` : `The cache has been cold for ${fmt(view.coldFor!)}`
    const cost = (size: number) => `${isUnsure ? 'may cache' : 'caches'} ${tokens(size)} tokens again${isUnsure ? ' if the cache has lapsed' : ''}`
    const size = view.contextTokens
    if (!ASKED_ORIGINS.includes(e.origin.kind)) {
      await noteColdSend($, '')
      return next(e)
    }
    // a second message can't wait on the open question: a hook waiting with no question of its own is cut at 10s and sent
    if (rt.asking) return { drop: dropped('A question about the cold cache is open: answer it first.') }
    const wait = rt.cfg.coldGuardUnanswered
    const said = `${isModelNew ? `${why}, and this chat has no cache on it yet` : why}, so this message ${cost(size)}. Send it?`
    const { answer, closed, afkAfter } = await askCold($, said, wait)
    const then = coldOutcome(answer, closed, wait)
    // closed by Claude Code's auto-continue: after the time it was open, not the guard's wait
    const afk = afkAfter === null ? null : secondsText(afkAfter)
    if (then === 'drop-unanswered') {
      return { drop: dropped(afk ? `The question went unanswered for ${afk}, when Claude Code's auto-continue closed it.` : `The question went unanswered for ${fmt(DROP_AFTER)}.`) }
    }
    if (then === 'drop-left') return { drop: 'cachebeat: not sent. The conversation changed: send it again.' }
    if (then === 'drop') return { drop: dropped(`${why}, and sending ${cost(size)}.`) }
    await noteColdSend($, then === 'send' ? '' : afk ? ` after ${afk} unanswered, at Claude Code's auto-continue` : ` after ${wait}m unanswered`)
    return next(e)
  })

  // the cold guard's own question: closed unanswered when its wait is up. Every other question, the model's own among them, passes.
  // Claude Code's auto-continue closes it with no answers and its time set; the ask then rejects, and askCold reads the time here
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const open = rt.asking
    if (!open || e.questions[0]?.question !== open.text) return next(e)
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
}
