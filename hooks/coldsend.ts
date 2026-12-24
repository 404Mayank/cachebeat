// The cold guard for messages between sessions: an agent here messages another session whose cache has gone cold, and
// this session, the sender's, decides before the message leaves, as the person set it: ask them (the message held while
// the question is open), leave it to the agent, never send, or send. Nothing is asked at the receiver, where an open
// question would hold every message queued behind it. A message that isn't delivered is answered with why, which the
// agent reads as its SendMessage result.
import type { EngineInterface, On } from 'claude-code'
import { floored, fmt, isObject, tokens } from './settings'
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
const NOT_SEEN = 'never shown: cachebeat closed the question'
const SETTLED = 'answered by an earlier question: cachebeat closed this one'

/** The longest a question stays on show on a five-minute cache: the agent's own cache ages while it waits for the answer. */
const HELD_5M = 4 * MIN
/** How long a question may stand unseen behind another dialog before the message is given up. */
const UNSEEN = 10 * MIN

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
  | { is: 'turn' } // they chose, on an earlier question, to send none this turn: they haven't seen this one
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
  if (why.is === 'turn') return `${opening} The user chose not to send any messages to cold sessions this turn. ${stop} C${carryOn}`
  if (why.is === 'never') return `${opening} The user's settings block all messages to cold sessions. ${stop} C${carryOn}`
  if (why.is === 'decide') return `${opening} ${decide}`
  return `${opening} ${NO_ANSWER[why.how]} ${why.isAgents ? decide : `Don't resend it${isSub ? '' : ' unless the user asks'}. C${carryOn}`}`
}

/** How a message came to have no answer: its question ran out, an earlier one did, there was nobody to ask (`claude -p`), or the question failed or was never shown. */
const NO_ANSWER = {
  asked: "The user was asked whether to send it and didn't answer.",
  earlier: "The user didn't answer when asked about an earlier message, so wasn't asked about this one.",
  nobody: 'There was no one to ask in this session.',
  unseen: "The user couldn't be asked about it.",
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
  if (rt.coldTurn === 'drop') rt.coldTurn = null
}

/** What the person has already settled about the session `id`, this turn or since they last wrote; undefined when nothing. */
const settled = (id: string): Decision | undefined => {
  const refused = rt.coldNo.get(id)
  if (refused) return { why: { is: 'refused', note: refused.note } }
  if (rt.coldTurn === 'drop') return { why: { is: 'turn' } }
  // never send, set since, is the later word
  return rt.coldTurn === 'send' && sending().coldSend !== 'never' ? { how: null } : undefined
}

/** A subagent's send names it, as the question is drawn in the main conversation's terminal. */
async function nameOf($: EngineInterface, agentId: string | undefined) {
  if (agentId === undefined) return 'Claude'
  const agent = (await $.agent.list().catch(() => [])).find(a => a.id === agentId)
  const name = agent?.name ?? agent?.description
  return name ? `Claude's subagent "${oneLine(name, 60)}"` : 'A subagent of Claude'
}

/** What came of a question: `refused` where it was not to send any this turn; `answered` where their answer is kept, and read through `settled`; `again` when an earlier question's answer covers this one, or woke the session. */
type Came = 'once' | 'refused' | 'answered' | 'again' | 'unanswered' | 'nobody' | 'unseen' | 'left'

/** Whether an earlier answer, or silence, or a message delivered since, leaves nothing to ask about the session `id`. */
const isOvertaken = (id: string) => rt.isColdUnanswered || settled(id) !== undefined || rt.woken.has(id)

/** Asks the person about a message, held meanwhile. The question's wait runs from when it is drawn (`arm`, guard.ts). */
async function askPerson($: EngineInterface, text: string, r: Receiver, agentId: string | undefined, signal: AbortSignal): Promise<Came> {
  const { coldSendWait, coldSendUnanswered } = sending()
  // a subagent's cache lives five minutes, whatever the main conversation's does
  const isShort = agentId !== undefined || (rt.isTtlKnown && rt.ttl === '5m')
  const wait = isShort ? Math.min(coldSendWait * MIN, HELD_5M) : coldSendWait * MIN
  const from = await nameOf($, agentId)
  if (isOvertaken(r.id)) return 'again'
  let timer: { cancel: () => void }
  const begin = () => {
    timer.cancel()
    timer = $.clock.after(wait, () => open.close?.(TIMED_OUT))
  }
  const open: ColdAsk = {
    text: question(from, text, r, wait, coldSendUnanswered), close: null, afkMs: null, to: r.id, isShown: false,
    arm: () => {
      if (open.isShown) return
      open.isShown = true
      begin()
    },
  }
  // behind another of these questions its turn comes, as that one has a wait of its own
  const giveUp = () => {
    if (rt.coldAsks.some(ask => ask.isShown)) timer = $.clock.after(UNSEEN, giveUp)
    else open.close?.(NOT_SEEN)
  }
  timer = $.clock.after(UNSEEN, giveUp)
  rt.coldAsks.push(open)
  if (!rt.hasSurface) begin() // nothing here draws it: a host of the SDK shows it its own way, if at all
  try {
    const answer = await $.ui.ask(open.text, { options: [SEND, SEND_ALL, DONT, DONT_ALL], header: 'Cold send' })
    open.isShown = true
    if (signal.aborted) return 'left'
    // a background subagent's question can be answered with no turn running, when "this turn" is this message alone
    if (answer === SEND || (answer === SEND_ALL && !rt.busy)) return 'once'
    if (answer === DONT_ALL && rt.busy) {
      rt.coldTurn = 'drop'
      return 'refused'
    }
    if (answer === SEND_ALL) rt.coldTurn = 'send'
    else rt.coldNo.set(r.id, { note: answer === DONT || answer === DONT_ALL ? '' : answer.trim(), r }) // or words typed under the dialog's own last row
    return 'answered'
  } catch (err) {
    const why = String(err)
    if (why.includes(SETTLED)) return 'again'
    if (why.includes(LEFT_BEHIND) || signal.aborted) return 'left'
    if (why.includes(NOT_SEEN)) return 'unseen'
    if (why.includes(TIMED_OUT) || open.afkMs !== null) {
      rt.isColdUnanswered = open.isShown = true
      return 'unanswered'
    }
    if (open.close === null) return 'nobody' // no dialog came up: `claude -p` has none
    if (!open.isShown) return 'unseen' // turned away before anyone saw it, by a rule or another plugin
    rt.coldNo.set(r.id, { note: '', r }) // Esc
    return 'answered'
  } finally {
    timer.cancel()
    rt.coldAsks = rt.coldAsks.filter(ask => ask !== open)
    if (open.isShown) {
      await countDay($, { held: 1 })
      await save($)
    }
  }
}

/** After a question closed: those behind it that its answer covers close too, and a typed message's behind them all begins its wait. */
function passOn() {
  for (const ask of rt.coldAsks) if (isOvertaken(ask.to)) ask.close?.(SETTLED)
  if (!rt.coldAsks.length) rt.asking?.arm()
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
    coldSendUnanswered === 'send' && how !== 'unseen' ? { how: how === 'nobody' ? ', with no one to ask' : ', unanswered' }
      : coldSendUnanswered === 'decide' && isMarked && how !== 'unseen' ? byAgent
      : { why: { is: 'unanswered', how, isAgents: coldSendUnanswered === 'decide' && how !== 'unseen' } }
  if (rt.isColdUnanswered) return noAnswer('earlier')
  const came = await askPerson($, text, r, agentId, signal)
  if (came === 'once') return { how: null }
  if (came === 'refused') return { why: { is: 'refused', note: '' } }
  if (came === 'answered') return settled(r.id)!
  if (came === 'again') return null
  if (came === 'left') return { why: { is: 'unanswered', how: 'asked', isAgents: false } } // no one reads it: the turn is over
  return noAnswer(came === 'unanswered' ? 'asked' : came)
}

/** A message an agent sends to another session: who to, its text less the agent's mark, whether it had one, what the question shows of it, and the subagent that sends it. */
type Outgoing = { to: string; text: string; isMarked: boolean; shown: string; agentId: string | undefined }

/** The messages found to be for a cold session and not yet decided, by what tells one from another: one whose hook fails isn't sent. */
const judged = new Map<string, Receiver>()
const keyOf = (m: Outgoing) => JSON.stringify([m.agentId ?? '', m.to, m.shown, m.isMarked])

/** Why a message whose hook failed isn't sent, once the cache there was found cold; null when it can go. */
function failedClosed(m: Outgoing) {
  const r = judged.get(keyOf(m))
  judged.delete(keyOf(m))
  return r ? notSent(m.to, r, { is: 'unanswered', how: 'unseen', isAgents: false }, m.agentId !== undefined) : null
}

/**
 * Decides about a message: `send` delivers it, and `refuse` answers the agent that it wasn't.
 * It fails open until the cache there is found cold, and from then on closed (`failedClosed`): an error must not wake it.
 */
async function guarded<T>($: EngineInterface, m: Outgoing, signal: AbortSignal, send: () => Promise<T>, isDelivered: (sent: T) => boolean, refuse: (reason: string) => T): Promise<T> {
  await syncSettings($)
  if (sending().coldSend === 'send') return send()
  let r: Receiver | null = null
  let decision: Decision | null = null
  try {
    while (!decision) {
      r = await coldReceiver($, m.to, m.agentId !== undefined)
      if (!r) {
        judged.delete(keyOf(m))
        return send()
      }
      judged.set(keyOf(m), r)
      decision = await decide($, m.shown, r, m.isMarked, m.agentId, signal)
    }
    if ('why' in decision) {
      await countDay($, { blocked: 1 })
      await save($)
      judged.delete(keyOf(m))
      return refuse(notSent(m.to, r!, decision.why, m.agentId !== undefined))
    }
    judged.delete(keyOf(m))
    const { id, name, view, tokens: size } = r!
    rt.woken.set(id, await $.clock.now()) // before it goes: a file's own message, sent beneath it, is not asked about again
    let isSent = false
    try {
      const sent = await send()
      isSent = isDelivered(sent)
      if (isSent && decision.how !== null) tell($, `sent to "${name}" on a cold cache${decision.how}: ${coldText(view)}, about ${tokens(size)} tokens cached again there`)
      return sent
    } finally {
      if (!isSent) rt.woken.delete(id)
    }
  } finally {
    passOn()
  }
}

/** A SendMessage's message. */
const messageOf = (e: { to: string; text: string; agentId?: string }): Outgoing => {
  const text = unmarked(e.text)
  return { to: e.to, text, isMarked: text !== e.text, shown: text, agentId: e.agentId }
}

/** A SendFile's: the message with the files, if there is one, and the files' names. The mark can stand there alone. */
const fileOf = (e: { to: string; files: string[]; message?: string; agentId?: string }): Outgoing => {
  const said = e.message ?? ''
  const text = said.trim() === MARK ? '' : unmarked(said)
  return { isMarked: text !== said, to: e.to, text, shown: text || `files: ${e.files.map(f => f.split(/[\\/]/).at(-1)).join(', ')}`, agentId: e.agentId }
}

/** Whether a SendFile's answer says the files went. */
const isTaken = (sent: { deny?: unknown; isError?: unknown; result?: unknown }) =>
  !sent.deny && !sent.isError && !(isObject(sent.result) && sent.result.success === false)

/** The cold guard for messages between sessions, on the side that sends. */
export function coldSendHooks(on: On) {
  // an agent's message: the model's own, in a plugin's subagent too. A plugin's code answers for what it sends
  on('session.send', async ($, e, next) => {
    if (e.origin.kind !== 'model' && e.agentId === undefined) return next(e)
    const m = messageOf(e)
    return guarded($, m, next.signal, () => next({ ...e, text: m.text }), sent => sent.isDelivered, reason => ({ isDelivered: false, reason }))
  }).catch((_$, e, next) => {
    const reason = next.called ? null : failedClosed(messageOf(e))
    return reason === null ? next(e) : { isDelivered: false, reason }
  })

  // files, where Claude Code has the tool: they wake a session as a message does
  on('tool.call', { tool: 'SendFile' }, async ($, e, next) => {
    if (next.origin.plugin !== 'engine' && e.agentId === undefined) return next(e)
    const m = fileOf(e)
    return guarded($, m, next.signal, () => next(m.isMarked ? { ...e, message: m.text } : e), isTaken, reason => ({ deny: reason }))
  }).catch((_$, e, next) => {
    const reason = next.called ? null : failedClosed(fileOf(e))
    return reason === null ? next(e) : { deny: reason }
  })
}
