// The cold guard for messages between sessions: an agent here messages another session whose cache has gone cold, and
// this session, the sender's, decides before the message leaves, as the person set it: ask them (the message held while
// the question is open), leave it to the agent, never send, or send. Nothing is asked at the receiver, where an open
// question would hold every message queued behind it. A message that isn't delivered is answered with why, which the
// agent reads as its SendMessage result.
import type { EngineInterface, On } from 'claude-code'
import { floored, fmt, tokens } from './settings'
import { LEFT_BEHIND, MIN, rt } from './runtime'
import type { ColdAsk } from './runtime'
import { tell } from './alerts'
import { syncSettings } from './config'
import { coldReceiver } from './peers'
import type { Receiver } from './peers'
import { countDay, save } from './records'
import { coldText } from './warmth'

/** What starts a message the agent sends to a cold session on its own decision, where that is the agent's. */
export const MARK = '[send cold]'

/** The question's answers. */
export const SEND = 'Send'
export const SEND_ALL = 'Send all this turn'
export const DONT = "Don't send"
export const DONT_ALL = "Don't send any this turn"

// why this module closed its own question: the ask's rejection carries it, so none is taken for the person's Esc
const TIMED_OUT = 'unanswered: cachebeat closed the question'
const SETTLED = 'answered by an earlier question: cachebeat closed this one'

/** The longest a message is held on a five-minute cache: the agent's own cache ages while it waits for the answer. */
const HELD_5M = 4 * MIN

/** How much of a message the question shows. */
const SHOWN = 80

/** `text` on one line, cut to `max` characters. */
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`
}

/** The message without the agent's mark, or as it is when it has none, or nothing besides. */
export const unmarked = (text: string) => {
  const rest = text.trimStart().startsWith(MARK) ? text.trimStart().slice(MARK.length).trimStart() : ''
  return rest || text
}

// ---- what the sending agent reads. Statements: what happened, why, what to do next. A session's name is in double
// quotes, as the agent spelled it

/** Why a message to a cold session wasn't delivered: the person's answer, their settings, or no answer. */
export type Why =
  | { is: 'refused'; note: string } // the person chose not to, with what they typed on the question
  | { is: 'never' }
  | { is: 'decide' } // it is the agent's to decide
  | { is: 'unanswered'; how: keyof typeof NO_ANSWER; isAgents: boolean } // no answer, and whether it is the agent's to decide then

/** The answer to a SendMessage whose message wasn't delivered to `to`. `isSub`: a subagent sent it, which has only its result to tell the person by. */
export function notSent(to: string, r: Pick<Receiver, 'view' | 'tokens'>, why: Why, isSub: boolean) {
  const name = `"${to.trim()}"`
  const cold = r.view.coldBecause === 'model' ? "that session's model changed, so none of its chat is cached," : "that session's prompt cache went cold"
  const opening = `[cachebeat] This message to ${name} was blocked and not delivered, because ${cold} and sending would re-cache about ${tokens(r.tokens)} tokens.`
  const stop = `Don't resend it or reach ${name} another way.`
  const carryOn = `ontinue without it, and ${isSub ? 'say in your result that' : 'tell the user'} it wasn't delivered and what it said.`
  const decide = `Send it anyway only if the user asked you to send it, something will break if ${name} doesn't know yet, or your work can't continue without its answer. To do that, resend the full message starting with ${MARK}. Otherwise, c${carryOn}`
  if (why.is === 'refused') return `${opening} The user was asked and chose not to send it${why.note ? `, and wrote: "${oneLine(why.note, 500)}"` : ''}. ${stop} Continue without it.`
  if (why.is === 'never') return `${opening} The user's settings block all messages to cold sessions. ${stop} C${carryOn}`
  if (why.is === 'decide') return `${opening} ${decide}`
  return `${opening} ${NO_ANSWER[why.how]} ${why.isAgents ? decide : `Don't resend it${isSub ? '' : ' unless the user asks'}. C${carryOn}`}`
}

/** How a message came to have no answer: its question ran out, an earlier one did, or there was nobody to ask (`claude -p`). */
const NO_ANSWER = {
  asked: "The user was asked whether to send it and didn't answer.",
  earlier: "The user didn't answer when asked about an earlier message, so wasn't asked about this one.",
  nobody: 'There was no one to ask in this session.',
}

/** What the person is asked: who the message is for, how cold it is there, what sending costs, how it starts, and what no answer does. */
export function question(from: string, text: string, r: Receiver, wait: number, unanswered: 'drop' | 'decide' | 'send') {
  const cold = r.view.coldBecause === 'model' ? "whose model changed, so none of its chat is cached" : `whose prompt cache went cold ${floored(r.view.coldFor!)} ago`
  const then = { drop: "it isn't sent", decide: 'the agent decides', send: "it's sent" }[unanswered]
  return `cachebeat: ${from} wants to send a message to "${r.name}", ${cold}. Sending it re-caches about ${tokens(r.tokens)} tokens. It starts: "${oneLine(text, SHOWN)}". If you don't answer within ${fmt(wait)}, ${then}. Send it?`
}

/** The settings of these messages here: what the person set for this session, over the settings'. */
export const sending = () => {
  const { coldSend, coldSendWait, coldSendUnanswered } = { ...rt.cfg, ...rt.s.mine }
  return { coldSend, coldSendWait, coldSendUnanswered }
}

/** The person wrote here: what they answered about cold sessions, or didn't, holds no longer. */
export function heardFromPerson() {
  rt.coldNo.clear()
  rt.isColdUnanswered = false
}

/** What the person has already settled about the session `id`, this turn or since they last wrote; undefined when nothing. */
const settled = (id: string): Decision | undefined => {
  const note = rt.coldNo.get(id)
  if (note !== undefined) return { why: { is: 'refused', note } }
  return rt.coldTurn === 'drop' ? { why: { is: 'refused', note: '' } } : rt.coldTurn === 'send' ? { how: null } : undefined
}

/** A subagent's send names it, as the question is drawn in the main conversation's terminal. */
async function nameOf($: EngineInterface, agentId: string | undefined) {
  if (agentId === undefined) return 'Claude'
  const agent = (await $.agent.list().catch(() => [])).find(a => a.id === agentId)
  const name = agent?.name ?? agent?.description
  return name ? `Claude's subagent "${oneLine(name, 60)}"` : 'A subagent of Claude'
}

/**
 * Asks the person about a message, held meanwhile. Resolves `once` for this message alone, `settled` where their answer
 * holds for more (kept, and read through `settled`), `unanswered`, `nobody` where no one could be asked, or `again` when
 * an earlier question's answer closed this one, or `left` when the turn or the conversation was left with it open.
 */
async function askPerson($: EngineInterface, text: string, r: Receiver, agentId: string | undefined, signal: AbortSignal): Promise<'once' | 'settled' | 'unanswered' | 'nobody' | 'again' | 'left'> {
  const { coldSendWait, coldSendUnanswered } = sending()
  // a subagent's cache lives five minutes, whatever the main conversation's does
  const isShort = agentId !== undefined || (rt.isTtlKnown && rt.ttl === '5m')
  const wait = isShort ? Math.min(coldSendWait * MIN, HELD_5M) : coldSendWait * MIN
  let timer: { cancel: () => void } | undefined
  const open: ColdAsk = {
    text: question(await nameOf($, agentId), text, r, wait, coldSendUnanswered), close: null, afkMs: null, to: r.id,
    arm: () => (timer ??= $.clock.after(wait, () => open.close?.(TIMED_OUT))),
  }
  await countDay($, { held: 1 })
  await save($)
  try {
    rt.coldAsks.push(open)
    if (rt.coldAsks[0] === open) open.arm()
    const answer = await $.ui.ask(open.text, { options: [SEND, SEND_ALL, DONT, DONT_ALL], header: 'Cold send' })
    if (signal.aborted) return 'left'
    if (answer === SEND) return 'once'
    if (answer === SEND_ALL) rt.coldTurn = 'send'
    else if (answer === DONT_ALL) rt.coldTurn = 'drop'
    else rt.coldNo.set(r.id, answer === DONT ? '' : answer.trim()) // or words typed under the dialog's own last row
    return 'settled'
  } catch (err) {
    const why = String(err)
    if (why.includes(SETTLED)) return 'again'
    if (why.includes(LEFT_BEHIND) || signal.aborted) return 'left'
    if (why.includes(TIMED_OUT) || open.afkMs !== null) {
      rt.isColdUnanswered = true
      return 'unanswered'
    }
    // the dialog never came up (`claude -p` has none), or came up where there is no one: nobody chose anything
    if (open.close === null || !rt.isInteractive) return 'nobody'
    rt.coldNo.set(r.id, '') // Esc
    return 'settled'
  } finally {
    timer?.cancel()
    rt.coldAsks = rt.coldAsks.filter(ask => ask !== open)
  }
}

/** After a question closed: those behind it that its answer covers, or whose session it woke, close too; the next one's wait begins. */
function passOn() {
  for (const ask of rt.coldAsks) {
    if (rt.isColdUnanswered || settled(ask.to) || rt.woken.has(ask.to)) ask.close?.(SETTLED)
  }
  rt.coldAsks[0]?.arm()
}

/** A message to a cold session goes, `how` saying it wasn't the person who sent it on (null when it was), or doesn't, and why. */
type Decision = { how: string | null } | { why: Why }

/** What becomes of a message to the cold session `r`, by the settings and the person's answers; null to judge it again. `isMarked`: resent with `[send cold]`. */
async function decide($: EngineInterface, text: string, r: Receiver, isMarked: boolean, agentId: string | undefined, signal: AbortSignal): Promise<Decision | null> {
  const before = settled(r.id)
  if (before) return before
  const { coldSend, coldSendUnanswered } = sending()
  const byAgent = { how: ', as the agent decided' }
  if (coldSend === 'never') return { why: { is: 'never' } }
  if (coldSend === 'decide') return isMarked ? byAgent : { why: { is: 'decide' } }
  const noAnswer = (how: keyof typeof NO_ANSWER): Decision =>
    coldSendUnanswered === 'send' ? { how: how === 'nobody' ? ', with no one to ask' : ', unanswered' }
      : coldSendUnanswered === 'decide' && isMarked ? byAgent
      : { why: { is: 'unanswered', how, isAgents: coldSendUnanswered === 'decide' } }
  if (rt.isColdUnanswered) return noAnswer('earlier')
  const came = await askPerson($, text, r, agentId, signal)
  return came === 'once' ? { how: null } : came === 'settled' ? settled(r.id)! : came === 'again' ? null
    : came === 'left' ? { why: { is: 'unanswered', how: 'asked', isAgents: false } } // no one reads it: the turn is over
    : noAnswer(came === 'nobody' ? 'nobody' : 'asked')
}

/** The messages found to be for a cold session and not yet decided, by what tells one from another: one whose hook fails isn't sent. */
const judged = new Map<string, Receiver>()
const keyOf = (e: { to: string; text: string; agentId?: string }) => JSON.stringify([e.agentId ?? '', e.to, e.text])

/** The cold guard for messages between sessions, on the side that sends. */
export function coldSendHooks(on: On) {
  on('session.send', async ($, e, next) => {
    // an agent's message: the model's own, in a plugin's subagent too. A plugin's code answers for what it sends
    if (e.origin.kind !== 'model' && e.agentId === undefined) return next(e)
    const text = unmarked(e.text)
    const message = text === e.text ? e : { ...e, text }
    await syncSettings($)
    if (sending().coldSend === 'send') return next(message)
    let r: Receiver | null = null
    let decision: Decision | null = null
    // fails open until the cache there is found cold, and from then on closed: an error here must not wake it
    try {
      while (!decision) {
        r = await coldReceiver($, e.to)
        if (!r) {
          judged.delete(keyOf(e))
          return next(message)
        }
        judged.set(keyOf(e), r)
        decision = await decide($, text, r, text !== e.text, e.agentId, next.signal)
      }
      if ('why' in decision) {
        await countDay($, { blocked: 1 })
        await save($)
        judged.delete(keyOf(e))
        return { isDelivered: false, reason: notSent(e.to, r!, decision.why, e.agentId !== undefined) }
      }
      judged.delete(keyOf(e))
      const sent = await next(message)
      if (sent.isDelivered) {
        rt.woken.set(r!.id, await $.clock.now())
        if (decision.how !== null) tell($, `sent to "${r!.name}" on a cold cache${decision.how}: ${coldText(r!.view)}, about ${tokens(r!.tokens)} tokens cached again there`)
      }
      return sent
    } finally {
      if (r) passOn()
    }
  }).catch(($, e, next) => {
    const r = judged.get(keyOf(e))
    judged.delete(keyOf(e))
    if (next.called || !r) return next(e)
    return { isDelivered: false, reason: notSent(e.to, r, { is: 'unanswered', how: 'nobody', isAgents: false }, e.agentId !== undefined) }
  })
}
