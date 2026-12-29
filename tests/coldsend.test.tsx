// The cold guard for messages between sessions: which messages it stops, what the person is asked, what the agent reads.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { DONT, DONT_ALL, MARK, SEND, SEND_ALL, notSent, unmarked } from '../hooks/coldsend'
import type { Why } from '../hooks/coldsend'
import { ALLOW, DENY, WHY, looserOf, notChanged } from '../hooks/loosen'
import type { Item, Layers } from '../hooks/loosen'
import { coldView, isTo, ownRef, senderOf } from '../hooks/peers'
import { DEFAULTS } from '../hooks/settings'
import { SET, parseSet, summary } from '../hooks/tools'
import type { SetChange } from '../hooks/tools'
import { dayKey } from '../hooks/stats'
import { call, cmd, CONFIG, HOME, M, on2, onSonnet, OTHER, props, SETTINGS_PANE, setup, stateNow, stored, submit, toolRow, turn } from './harness'
import type { World } from './harness'

const SOCKET = '/tmp/cc-socks/7.sock'
const PEER = { ttl: '1h', expiresAt: null, isModelNew: false, tokens: 184_000, busy: false, root: OTHER } as const
/** A running session's file, as Claude Code writes it. */
const runs = (pid: number, id: string, name: string, more: Record<string, unknown> = {}) =>
  ({ [`${CONFIG}/sessions/${pid}.json`]: JSON.stringify({ pid, sessionId: id, name, messagingSocketPath: `/tmp/cc-socks/${pid}.sock`, status: 'idle', ...more }) })
/** A record of another session, last read 2h 14m ago, so cold for 1h 14m, unless `peer` says otherwise. */
const record = (peer: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({ ...on2, enabled: false, warm: -134 * M, peer: { ...PEER, ...peer }, ...more })

type Ui = { press: (at: { key: string }) => Promise<unknown> }
type Peers = World & { peer?: Record<string, unknown>; record?: Record<string, unknown>; live?: Record<string, unknown>; agents?: unknown[]; rows?: unknown[]; whenListed?: () => Promise<void> | undefined; onListing?: (t: { removeFile: (path: string) => void }) => void }

/** This session, and `api-worker` running beside it on a cold cache; `went` collects what reached a session. */
const peers = async ($: Engine, on: On, world: Peers = {}) => {
  const went: { to: string; text: string }[] = []
  let t!: Awaited<ReturnType<typeof setup>>
  let isFailing = false
  on('session.send', (_$, e) => {
    if (isFailing) throw new Error('no such session')
    went.push({ to: e.to, text: e.text })
    return { isDelivered: true } as never
  })
  on('agent.list', async () => (await world.whenListed?.(), { value: world.agents ?? [] }) as never)
  const listings: number[] = []
  on('tool.call', { tool: 'ListAgents' }, () => {
    listings.push(1)
    world.onListing?.(t)
    return { result: world.rows ? { listing: '', sections: [{ kind: 'peers', total: world.rows.length, rows: world.rows }] } : 'listed' } as never
  })
  t = await setup($, on, {
    ...world,
    files: { ...runs(7, 'api', 'api-worker', world.live), ...world.files },
    stored: { 'session:api': record(world.peer, world.record), ...world.stored },
  })
  await $.turn.start({ text: 'go', turnId: 't1' })
  return { ...t, went, listings, failSends: () => (isFailing = true) }
}

/** An agent's SendMessage; `reason` is what it reads when the message isn't delivered. */
const send = ($: Engine, text = 'deploy is done', more: Record<string, unknown> = {}) =>
  $.session.send({ to: 'api-worker', text, origin: { kind: 'model' }, ...more } as never) as Promise<{ isDelivered: boolean; reason?: string }>

const OPENING = '[cachebeat] This message to "api-worker" was blocked and not delivered, because that session\'s prompt cache went cold and sending would re-cache about 184k tokens.'
const DECIDE = 'Send it anyway only if the user asked you to send it, something will break if "api-worker" doesn\'t know yet, or your work can\'t continue without its answer. To do that, resend the full message starting with [send cold]. Otherwise, continue without it, and tell the user it wasn\'t delivered and what it said.'
const REFUSED = `${OPENING} The user was asked and chose not to send it. Don't resend it or reach "api-worker" another way. Continue without it.`
const NO_ANSWER = `${OPENING} The user was asked whether to send it and didn't answer. Don't resend it unless the user asks. Continue without it, and tell the user it wasn't delivered and what it said.`
const NONE_THIS_TURN = `${OPENING} The user chose not to send any messages to cold sessions this turn. Don't resend it or reach "api-worker" another way. Continue without it, and tell the user it wasn't delivered and what it said.`
const NEVER = `${OPENING} The user's settings block all messages to cold sessions. Don't resend it or reach "api-worker" another way. Continue without it, and tell the user it wasn't delivered and what it said.`

// ---- what the agent reads, word for word as the person settled it

test('each reason a message was not delivered, word for word, for Claude and for a subagent', () => {
  const r = { tokens: 184_000, view: { state: 'cold', coldBecause: 'time', coldFor: 134 * M } } as never
  const says = (why: Why, isSub = false) => notSent('api-worker', r, why, isSub)
  expect(says({ is: 'refused', note: '' })).toBe(REFUSED)
  expect(says({ is: 'refused', note: 'wait for\nCI' })).toBe(REFUSED.replace('send it.', 'send it, and wrote: "wait for CI".'))
  expect(says({ is: 'unanswered', how: 'asked', isAgents: false })).toBe(NO_ANSWER)
  expect(says({ is: 'never' })).toBe(NEVER)
  expect(says({ is: 'decide' })).toBe(`${OPENING} ${DECIDE}`)
  expect(says({ is: 'unanswered', how: 'asked', isAgents: true })).toBe(`${OPENING} The user was asked whether to send it and didn't answer. ${DECIDE}`)
  // under claude -p Claude Code turns the question away before any hook hears of it, which only a live run shows (dev notes)
  expect(says({ is: 'unanswered', how: 'nobody', isAgents: false })).toBe(NO_ANSWER.replace("The user was asked whether to send it and didn't answer.", 'There was no one to ask in this session.'))
  const TELL = "tell the user it wasn't", SAY = "say in your result that it wasn't"
  expect(says({ is: 'refused', note: '' }, true)).toBe(REFUSED)
  expect(says({ is: 'unanswered', how: 'asked', isAgents: false }, true)).toBe(NO_ANSWER.replace(' unless the user asks', '').replace(TELL, SAY))
  expect(says({ is: 'never' }, true)).toBe(NEVER.replace(TELL, SAY))
  expect(says({ is: 'decide' }, true)).toBe(`${OPENING} ${DECIDE.replace(TELL, SAY)}`)
})

// ---- asked: the default

test('a message to a cold session is asked about, saying who it is for, how cold, what it costs, how it starts and what no answer does', async ($: Engine, on: On) => {
  const { asked, offered, answers, went, logs } = await peers($, on)
  answers.push(SEND)
  expect(await send($, 'deploy is done,\n\nplease rebase')).toEqual({ isDelivered: true })
  expect(asked).toEqual(['cachebeat: Claude wants to send a message to "api-worker", whose prompt cache went cold 1h 14m ago. Sending it re-caches about 184k tokens. It starts: "deploy is done, please rebase". If you don\'t answer within 2m, it isn\'t sent. Send it?'])
  expect(offered).toEqual([[SEND, SEND_ALL, DONT, DONT_ALL]])
  expect(went).toEqual([{ to: 'api-worker', text: 'deploy is done,\n\nplease rebase' }]) // as written, and nothing added
  expect(logs).toEqual([]) // the person sent it: nothing to tell them
})

test("the question's last sentence follows if I don't answer, and a long message is cut", async ($: Engine, on: On) => {
  const { asked, answers } = await peers($, on, { settings: { coldSendUnanswered: 'decide', coldSendWait: 10 } })
  answers.push(DONT)
  await send($, 'x'.repeat(200))
  expect(asked[0]).toContain(`It starts: "${'x'.repeat(79)}…". If you don't answer within 10m, the agent decides. Send it?`)
  await cmd($, 'sending unanswered send')
  answers.push(DONT)
  await send($, 'hi', { to: 'api-worker' })
  expect(asked).toHaveLength(2) // the command is the person writing: what they said no to before is asked again
  expect(asked[1]).toContain("If you don't answer within 10m, it's sent. Send it?")
})

test("Don't send holds for that session until the person writes here, and [send cold] doesn't override it", async ($: Engine, on: On) => {
  const { answers, asked, went } = await peers($, on, { settings: { coldSendUnanswered: 'decide' }, files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  answers.push(DONT)
  expect(await send($)).toEqual({ isDelivered: false, reason: REFUSED })
  expect((await send($, `${MARK} deploy is done`)).reason).toBe(REFUSED)
  await $.turn.complete(turn)
  await $.turn.start({ text: 'go', turnId: 't2' }) // a later turn, begun by no one typing here
  expect((await send($)).reason).toBe(REFUSED)
  expect(asked).toHaveLength(1)
  answers.push(SEND)
  expect(await send($, 'hi', { to: 'web' })).toEqual({ isDelivered: true }) // another session is its own question
  await $.turn.complete(turn)
  await submit($) // the person writes
  answers.push(SEND)
  expect(await send($)).toEqual({ isDelivered: true })
  expect([asked.length, went.length]).toEqual([3, 2])
})

test('words typed on the question say no and reach the agent; Esc says no', async ($: Engine, on: On) => {
  const { answers } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  answers.push('tell them after lunch')
  expect((await send($)).reason).toBe(REFUSED.replace('send it.', 'send it, and wrote: "tell them after lunch".'))
  answers.push({ deny: 'The user doesn\'t want to proceed' })
  expect((await send($, 'hi', { to: 'web' })).reason).toBe(REFUSED.replaceAll('api-worker', 'web'))
})

test('Send all this turn and Don\'t send any this turn hold for every session, and end with the turn', async ($: Engine, on: On) => {
  const { answers, asked, went } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  answers.push(DONT_ALL)
  expect((await send($)).reason).toBe(REFUSED)
  expect((await send($, 'hi', { to: 'web' })).reason).toBe(NONE_THIS_TURN.replaceAll('api-worker', 'web')) // a message they haven't seen: the agent tells them
  expect(asked).toHaveLength(1)
  await $.turn.complete(turn)
  await $.turn.start({ text: 'go', turnId: 't2' })
  answers.push(SEND_ALL)
  expect(await send($)).toEqual({ isDelivered: true })
  expect(await send($, 'hi', { to: 'web' })).toEqual({ isDelivered: true })
  expect([asked.length, went.length]).toEqual([2, 2])
  await $.turn.complete(turn)
})

for (const [unanswered, reads] of [['drop', NO_ANSWER], ['decide', `${OPENING} The user was asked whether to send it and didn't answer. ${DECIDE}`], ['send', null]] as const) {
  test(`unanswered, if I don't answer: ${unanswered}, for this message and the ones after it until the person writes`, async ($: Engine, on: On) => {
    const { clock, went, asked, answers, logs, nextQuestion } = await peers($, on, { settings: { coldSendUnanswered: unanswered }, files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
    const shown = nextQuestion()
    let result: unknown
    const first = send($).then(r => (result = r))
    await shown
    await clock.advance(2 * M - 1)
    expect([result, went]).toEqual([undefined, []]) // held
    await clock.advance(1)
    await first
    expect(result).toEqual(reads === null ? { isDelivered: true } : { isDelivered: false, reason: reads })
    if (reads === null) expect(logs).toEqual(['sent to "api-worker" on a cold cache, unanswered: cold for 1h 14m, about 184k tokens cached again there'])
    // no second question at the person's empty chair
    const second = await send($, 'hi', { to: 'web' })
    const EARLIER = "The user didn't answer when asked about an earlier message, so wasn't asked about this one."
    expect(second).toEqual(reads === null ? { isDelivered: true } : { isDelivered: false, reason: reads.replaceAll('api-worker', 'web').replace("The user was asked whether to send it and didn't answer.", EARLIER) })
    const marked = await send($, `${MARK} hi`, { to: 'web' })
    expect(marked.isDelivered).toBe(unanswered !== 'drop') // the agent's to decide only where the person left it so
    expect(asked).toHaveLength(1)
    await $.turn.complete(turn)
    if (unanswered !== 'drop') return
    await submit($)
    answers.push(SEND)
    expect(await send($)).toEqual({ isDelivered: true })
    expect(asked).toHaveLength(2)
  })
}

test("Claude Code's auto-continue is no answer, with what was typed so far", async ($: Engine, on: On) => {
  const { answers, went } = await peers($, on)
  answers.push({ afk: 60_000 })
  expect((await send($)).reason).toBe(NO_ANSWER)
  expect(went).toEqual([])
})

test('on a five-minute cache here, and for a subagent, the wait is four minutes at the most', async ($: Engine, on: On) => {
  const { clock, asked, nextQuestion, went } = await peers($, on, { settings: { coldSendWait: 10 }, agents: [{ id: 'a1', name: 'tester' }] })
  const shown = nextQuestion()
  const sub = send($, 'hi', { agentId: 'a1' })
  await shown
  expect(asked[0]).toStartWith('cachebeat: Claude\'s subagent "tester" wants to send a message to "api-worker"')
  expect(asked[0]).toContain("If you don't answer within 4m, it isn't sent.")
  await clock.advance(4 * M)
  expect((await sub).reason).toBe(NO_ANSWER.replace(' unless the user asks', '').replace('tell the user it', 'say in your result that it'))
  expect(went).toEqual([])
})

test('two questions at once: the second waits its turn, its own time counted from then; one answer for all closes it', async ($: Engine, on: On) => {
  const { clock, asked, nextQuestion, went } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() }, agents: [{ id: 'a1', name: 'one' }, { id: 'a2', name: 'two' }] })
  const shown = nextQuestion()
  const first = send($, 'one', { agentId: 'a1' })
  await shown
  const behind = nextQuestion()
  const second = send($, 'two', { to: 'web', agentId: 'a2' })
  await behind
  await clock.advance(2 * M) // the first runs out: no one is there, so the second isn't left standing
  expect((await first).reason).toContain("didn't answer")
  expect((await second).reason).toContain("didn't answer when asked about an earlier message")
  expect([asked.length, went.length]).toEqual([2, 0])
})

test("a question behind another has its own time in full, from when it is the one shown", async ($: Engine, on: On) => {
  const { clock, reply, nextQuestion, went, hideNext, draw } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  const shown = nextQuestion()
  const first = send($, 'one')
  await shown
  const behind = nextQuestion()
  hideNext()
  let second: { isDelivered: boolean; reason?: string } | undefined
  const waiting = send($, 'two', { to: 'web' }).then(r => (second = r))
  await behind
  await clock.advance(110_000)
  reply(SEND, 0)
  expect(await first).toEqual({ isDelivered: true })
  await draw(1)
  await clock.advance(119_000)
  expect(second).toBe(undefined)
  await clock.advance(1_000)
  await waiting
  expect(second!.reason).toContain("The user was asked whether to send it and didn't answer.")
  expect(went).toHaveLength(1)
})

test("a question never drawn, behind another dialog, is no silence of the person's: given up after 10m, unsent whatever if I don't answer says", async ($: Engine, on: On) => {
  const { clock, nextQuestion, went, hideNext, answers } = await peers($, on, { settings: { coldSendUnanswered: 'send' }, files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  const behind = nextQuestion()
  hideNext()
  let result: { isDelivered: boolean; reason?: string } | undefined
  const held = send($).then(r => (result = r))
  await behind
  await clock.advance(10 * M - 1)
  expect(result).toBe(undefined)
  await clock.advance(1)
  await held
  expect(result!.reason).toBe(NO_ANSWER.replace("The user was asked whether to send it and didn't answer.", "The user couldn't be asked about it."))
  expect(went).toEqual([])
  answers.push(SEND)
  expect(await send($, 'hi', { to: 'web' })).toEqual({ isDelivered: true }) // the next is asked about
})

test('a question drawn again, as a terminal redraws it, keeps the time it had', async ($: Engine, on: On) => {
  const { clock, nextQuestion, draw } = await peers($, on)
  const shown = nextQuestion()
  const held = send($)
  await shown
  await clock.advance(1 * M)
  await draw(0)
  await clock.advance(1 * M)
  expect((await held).reason).toBe(NO_ANSWER)
})

test('a question behind a longer one of ours waits for it, however long that is', async ($: Engine, on: On) => {
  const { clock, nextQuestion, hideNext, draw, reply } = await peers($, on, { settings: { coldSendWait: 15 }, files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  const shown = nextQuestion()
  const first = send($, 'one')
  await shown
  const behind = nextQuestion()
  hideNext()
  const second = send($, 'two', { to: 'web' })
  await behind
  await clock.advance(14 * M)
  reply(SEND, 0)
  await first
  await draw(1)
  reply(SEND, 1)
  expect(await second).toEqual({ isDelivered: true })
})

test('two questions for one session: the answer that wakes it lets the other go, and a typed question behind them begins its wait', async ($: Engine, on: On) => {
  const { clock, nextQuestion, hideNext, reply, sent, went } = await peers($, on, { contextTokens: 184_000, settings: { coldGuardUnanswered: 2 }, agents: [{ id: 'a1', name: 'one' }, { id: 'a2', name: 'two' }] })
  await $.turn.complete(turn)
  await clock.advance(134 * M)
  const held: Promise<unknown>[] = []
  for (const agentId of ['a1', 'a2']) {
    const asked = nextQuestion()
    if (agentId === 'a2') hideNext()
    held.push(send($, agentId, { agentId }))
    await asked
  }
  const behind = nextQuestion()
  hideNext()
  const typed = submit($, 'bridge')
  await behind
  reply(SEND, 0)
  expect(await Promise.all(held)).toEqual([{ isDelivered: true }, { isDelivered: true }])
  expect(went).toHaveLength(2)
  await clock.advance(2 * M)
  await typed
  expect(sent).toEqual(['go on'])
})

test("a typed message's question behind a subagent's is not answered for the person: its wait begins once that one is gone", async ($: Engine, on: On) => {
  const { clock, nextQuestion, sent, hideNext, reply, asked } = await peers($, on, { contextTokens: 184_000, settings: { coldGuardUnanswered: 2, coldSendWait: 10 }, agents: [{ id: 'a1', name: 'one' }] })
  await $.turn.complete(turn)
  await clock.advance(134 * M)
  const shown = nextQuestion()
  const held = send($, 'one', { agentId: 'a1' })
  await shown
  const behind = nextQuestion()
  hideNext()
  const typed = submit($, 'bridge')
  await behind
  expect(asked[1]).toContain("Unanswered, it's sent after 2m.") // no clock time: it isn't known yet
  await clock.advance(3 * M)
  expect(sent).toEqual([])
  reply(DONT, 0)
  await held
  await clock.advance(2 * M - 1)
  expect(sent).toEqual([])
  await clock.advance(1)
  await typed
  expect(sent).toEqual(['go on'])
})

test('an answer for the whole turn given while the next question is being made ready is asked no more', async ($: Engine, on: On) => {
  let listings = -Infinity // from the second send on: its receiver's check lists the agents, then the question's words do
  let release!: () => void
  const gate = new Promise<void>(r => (release = r))
  const agents = [{ id: 'a1', name: 'one' }]
  const { asked, reply, nextQuestion, went } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() }, agents, whenListed: () => (++listings === 2 ? gate : undefined) })
  const shown = nextQuestion()
  const first = send($, 'one')
  await shown
  listings = 0
  const second = send($, 'two', { to: 'web', agentId: 'a1' })
  while (listings < 2) await Promise.resolve()
  reply(DONT_ALL)
  await first
  release()
  expect((await second).reason).toBe(NONE_THIS_TURN.replaceAll('api-worker', 'web').replace('tell the user it', 'say in your result that it'))
  expect([asked.length, went.length]).toEqual([1, 0])
})

test('with no turn running, an answer for this turn is for that message alone', async ($: Engine, on: On) => {
  const { answers, asked } = await peers($, on, { files: { ...runs(8, 'web', 'web'), ...runs(9, 'ops', 'ops') }, stored: { 'session:web': record(), 'session:ops': record() }, agents: [{ id: 'a1', name: 'one' }] })
  await $.turn.complete(turn)
  answers.push(SEND_ALL, DONT_ALL, SEND)
  expect(await send($, 'one', { agentId: 'a1' })).toEqual({ isDelivered: true })
  expect((await send($, 'two', { agentId: 'a1', to: 'web' })).isDelivered).toBe(false)
  expect(await send($, 'three', { agentId: 'a1', to: 'ops' })).toEqual({ isDelivered: true })
  expect(asked).toHaveLength(3)
})

test("what the person types mid-turn lifts Don't send any this turn", async ($: Engine, on: On) => {
  const { answers, asked } = await peers($, on)
  answers.push(DONT_ALL)
  await send($)
  await submit($, 'composer', { turnId: 't1' })
  answers.push(SEND)
  expect(await send($)).toEqual({ isDelivered: true })
  expect(asked).toHaveLength(2)
})

test("Don't send holds though the session has warmed since; only a reply to it goes", async ($: Engine, on: On) => {
  const { answers, went, elsewhere, asked } = await peers($, on)
  answers.push(DONT)
  await send($)
  elsewhere('session:api', record({}, { warm: 0 }))
  expect((await send($)).reason).toBe(REFUSED)
  expect([went, asked.length]).toEqual([[], 1])
  await $.prompt.submit({ text: `<cross-session-message from="uds:${SOCKET}" from-name="api-worker">\nhi`, origin: { kind: 'peer-send-message' }, turnId: 't1' } as never)
  expect(await send($)).toEqual({ isDelivered: true })
})

test('an answer that holds for the turn closes the questions behind it, each settled the same way', async ($: Engine, on: On) => {
  const { reply, nextQuestion, went } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  const shown = nextQuestion()
  const first = send($, 'one')
  await shown
  const behind = nextQuestion()
  const second = send($, 'two', { to: 'web' })
  await behind
  reply(SEND_ALL, 0)
  expect([await first, await second]).toEqual([{ isDelivered: true }, { isDelivered: true }])
  expect(went).toHaveLength(2)
})

test('a question open as the conversation is cleared is closed, and its message not sent', async ($: Engine, on: On) => {
  const { nextQuestion, went, answers, asked } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  answers.push(DONT)
  await send($, 'hi', { to: 'web' })
  const shown = nextQuestion()
  const held = send($)
  await shown
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect((await held).isDelivered).toBe(false)
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await $.turn.start({ text: 'go', turnId: 't2' })
  answers.push(SEND, SEND)
  expect(await send($)).toEqual({ isDelivered: true }) // nothing said in the conversation before holds here
  expect(await send($, 'hi', { to: 'web' })).toEqual({ isDelivered: true })
  expect([asked.length, went.length]).toEqual([4, 2])
})

test('a question turned away before anyone saw it is no refusal: unsent this once, whatever if I don\'t answer says', async ($: Engine, on: On) => {
  const world: Peers = { isUndrawn: true, settings: { coldSendUnanswered: 'send' } }
  const { answers, went, asked } = await peers($, on, world)
  answers.push({ deny: 'AskUserQuestion is denied by a rule' }, SEND)
  expect((await send($)).reason).toContain("The user couldn't be asked about it. Don't resend it unless the user asks.")
  expect(went).toEqual([])
  expect(await send($)).toEqual({ isDelivered: true }) // and the next is asked about
  expect(asked).toHaveLength(2)
})

test("a dismissal of a question that was drawn is the person's no, in a session that isn't interactive too", async ($: Engine, on: On) => {
  const { answers, went } = await peers($, on, { isStartLeft: true, settings: { coldSendUnanswered: 'send' } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  answers.push({ deny: 'skipped' })
  expect((await send($)).reason).toBe(REFUSED)
  expect(went).toEqual([])
})

test('with no surface to draw it, as in a host of the SDK, each question has its time from when it is asked, and one turned away is not the person\'s no', async ($: Engine, on: On) => {
  const { clock, nextQuestion, answers, went, store } = await peers($, on, { isStartLeft: true, isUndrawn: true, settings: { coldSendUnanswered: 'decide' }, files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  answers.push({ deny: 'denied by a rule' })
  expect((await send($)).reason).toContain("The user couldn't be asked about it. Don't resend it unless the user asks.") // and is not left to the agent
  const first = nextQuestion()
  const one = send($)
  await first
  const second = nextQuestion()
  const two = send($, 'hi', { to: 'web' })
  await second
  await clock.advance(2 * M)
  for (const r of [await one, await two]) expect(r.reason).toContain("didn't answer")
  expect(went).toEqual([])
  expect((store.get('session:s1') as { stats: Record<string, unknown> }).stats[dayKey(0)]).toMatchObject({ held: 1, blocked: 3 }) // the one that ran out
})

test('on a five-minute cache, the main conversation holds a message four minutes at the most', async ($: Engine, on: On) => {
  const { asked, answers } = await peers($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { coldSendWait: 10 } })
  answers.push(DONT)
  await $.turn.complete(turn)
  await send($)
  expect(asked[0]).toContain("If you don't answer within 4m, it isn't sent.")
})

test('never send, set after Send all this turn, is the later word', async ($: Engine, on: On) => {
  const { answers, went } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  answers.push(SEND_ALL)
  await send($)
  await cmd($, 'sending never')
  expect((await send($, 'hi', { to: 'web' })).reason).toBe(NEVER.replaceAll('api-worker', 'web'))
  expect(went).toHaveLength(1)
})

test("only the person's own words lift Don't send: a host's count, another session's message and a scheduled task don't", async ($: Engine, on: On) => {
  const { answers, asked } = await peers($, on, { files: runs(8, 'web', 'web'), stored: { 'session:web': record() } })
  answers.push(DONT)
  await send($)
  for (const kind of ['peer', 'scheduled-trigger', 'plugin']) await submit($, kind, { turnId: 't1' })
  expect((await send($)).reason).toBe(REFUSED)
  expect(asked).toHaveLength(1)
  await submit($, 'sdk', { turnId: 't1' })
  answers.push(SEND)
  expect(await send($)).toEqual({ isDelivered: true })
})

// ---- files

/** An agent's SendFile; what it reads when nothing was sent. */
const file = async ($: Engine, more: Record<string, unknown> = {}) => ((await $.tool.call({ tool: 'SendFile', to: 'api-worker', files: ['/home/me/out/report.pdf'], ...more } as never)) as { deny?: string }).deny

test('files to a cold session are asked about as a message is, and stopped by never send', async ($: Engine, on: On) => {
  const files: unknown[] = []
  on('tool.call', { tool: 'SendFile' }, (_$, e) => {
    files.push(e.message)
    return { result: 'sent' } as never
  })
  const { answers, asked } = await peers($, on)
  answers.push(DONT)
  expect(await file($)).toBe(REFUSED)
  expect(asked[0]).toContain('It starts: "files: report.pdf".')
  await cmd($, 'sending never')
  expect(await file($, { message: `${MARK} the report` })).toBe(NEVER)
  await cmd($, 'sending decide')
  expect(await file($, { message: 'the report' })).toBe(`${OPENING} ${DECIDE}`)
  expect(files).toEqual([])
  expect(await file($, { message: `${MARK} the report` })).toBe(undefined)
  expect(files).toEqual(['the report'])
  expect(await send($)).toEqual({ isDelivered: true }) // woken by them
})

test('files with no message take the mark alone; ones that fail to go wake no one', async ($: Engine, on: On) => {
  const took: unknown[] = []
  const answersOf = [{ result: { success: false, message: 'no such file', files: [] } }, { result: 'failed', isError: true }, { result: { success: true, message: 'sent', files: [] } }]
  on('tool.call', { tool: 'SendFile' }, (_$, e) => {
    took.push(e.message)
    return answersOf.shift() as never
  })
  await peers($, on, { settings: { coldSend: 'decide' } })
  for (const _ of [1, 2, 3]) {
    expect((await send($)).isDelivered).toBe(false) // cold there still
    expect(await file($, { message: MARK })).toBe(undefined)
  }
  expect(took).toEqual(['', '', ''])
  expect(await send($)).toEqual({ isDelivered: true })
})

test("the message Claude Code sends for a file's own is not asked about again", async ($: Engine, on: On) => {
  on('tool.call', { tool: 'SendFile' }, async () => {
    const { isDelivered } = await send($, 'with files', { agentId: 'a1' })
    return { result: { success: isDelivered, message: '', files: [] } } as never
  })
  const { answers, asked, went } = await peers($, on)
  answers.push(SEND)
  await file($)
  expect([asked.length, went.length]).toEqual([1, 1])
})

test("an error once the cache there is found cold stops a file too", async ($: Engine, on: On) => {
  const took: unknown[] = []
  on('tool.call', { tool: 'SendFile' }, (_$, e) => (took.push(e.files), { result: 'sent' }) as never)
  await peers($, on, { agents: [{ id: 'a1', name: {} }] })
  expect(await file($, { agentId: 'a1' })).toContain("The user couldn't be asked about it.")
  expect(took).toEqual([])
})

// ---- the other choices

test('never send: no question, and [send cold] changes nothing', async ($: Engine, on: On) => {
  const { asked, went } = await peers($, on, { settings: { coldSend: 'never' } })
  expect((await send($)).reason).toBe(NEVER)
  expect((await send($, `${MARK} deploy is done`)).reason).toBe(NEVER)
  expect([asked, went]).toEqual([[], []])
})

test('agent decides: not delivered with what to weigh, then sent on its mark, without the mark', async ($: Engine, on: On) => {
  const { asked, went, logs } = await peers($, on, { settings: { coldSend: 'decide' } })
  expect((await send($)).reason).toBe(`${OPENING} ${DECIDE}`)
  expect(await send($, `${MARK} deploy is done`)).toEqual({ isDelivered: true })
  expect([asked, went]).toEqual([[], [{ to: 'api-worker', text: 'deploy is done' }]])
  expect(logs).toEqual(['sent to "api-worker" on a cold cache, as the agent decided: cold for 1h 14m, about 184k tokens cached again there'])
})

test('always send: nothing is asked, a mark left over is taken off, and what it cost is said once per wake', async ($: Engine, on: On) => {
  const { went, asked, logs } = await peers($, on, { settings: { coldSend: 'send' } })
  await send($, `${MARK} hi`)
  await send($, 'and this')
  expect([asked, went.map(m => m.text)]).toEqual([[], ['hi', 'and this']])
  expect(logs).toEqual(['sent to "api-worker" on a cold cache, with always send: cold for 1h 14m, about 184k tokens cached again there'])
})

test('always send says nothing of a warm session, and a lookup that fails, or cachebeat itself, holds nothing', async ($: Engine, on: On) => {
  const { went, logs, breakUsage, files } = await peers($, on, { settings: { coldSend: 'send' }, record: { warm: -10 * M } })
  await send($)
  breakUsage()
  files.clear()
  expect(await send($)).toEqual({ isDelivered: true })
  expect([went.length, logs]).toEqual([2, []])
})

test("always send set in the menu goes past a Don't send from before it", async ($: Engine, on: On) => {
  const { answers, store } = await peers($, on)
  answers.push(DONT)
  expect((await send($)).isDelivered).toBe(false)
  store.set('settings', { coldSend: 'send' })
  expect((await send($)).isDelivered).toBe(true)
})

test('the mark comes off the start alone, and a message of nothing else keeps it', () => {
  expect([unmarked('[send cold] hi'), unmarked('  [send cold]\nhi'), unmarked('say [send cold] hi'), unmarked('[send cold]')]).toEqual(['hi', 'hi', 'say [send cold] hi', '[send cold]'])
})

// ---- which messages just go

for (const [name, world] of [
  ['a warm cache', { record: { warm: -10 * M } }],
  ['a turn running there', { peer: { busy: true }, live: { status: 'busy' } }],
  ['a chat under the size', { peer: { tokens: 9_000 } }],
  ['a size not known', { peer: { tokens: null } }],
  ['Cold guard off there, for all folders', { settings: { coldGuard: false } }],
  ["Cold guard off in that session's folder", { folders: { [OTHER]: { coldGuard: false } } }],
  ['agent messages off there', { settings: { coldGuardAgents: false } }],
  ['the guard turned off by the person in that session', { record: { mine: { coldGuard: false } } }],
  ['agent messages turned off by the person in that session', { record: { mine: { coldGuardAgents: false } } }],
  ['a record from a version before', { stored: { 'session:api': { ...on2, warm: -134 * M } } }],
  ['a damaged record', { peer: { ttl: 'forever' } }],
  ['no record: no cachebeat there', { stored: { 'session:api': undefined } }],
  ['no such session running', { files: { [`${CONFIG}/sessions/7.json`]: '{}' } }],
  ["Claude Code's file unreadable", { files: { [`${CONFIG}/sessions/7.json`]: '{' } }],
  ['a name two sessions share, which Claude Code delivers to neither', { files: runs(8, 'web', 'API-worker') }],
  ["an agent of this session's own by that name", { agents: [{ id: 'a9', name: 'api-worker' }] }],
  ['a session closed since, as listing the sessions shows', { onListing: (t: { removeFile: (path: string) => void }) => t.removeFile(`${CONFIG}/sessions/7.json`) }],
  ['its cache kept warm by the session it moved from', { record: { leftFrom: ['old'] }, stored: { 'session:old': { ...on2, warm: -5 * M } } }],
] as [string, Peers][]) {
  test(`a message just goes: ${name}`, async ($: Engine, on: On) => {
    const { asked, went } = await peers($, on, world)
    expect(await send($)).toEqual({ isDelivered: true })
    expect([asked, went.length]).toEqual([[], 1])
  })
}

test("the size and the guard are that folder's own there, not this session's", async ($: Engine, on: On) => {
  const { answers, asked } = await peers($, on, { folders: { [HOME]: { coldGuard: false, coldGuardTokens: 500_000 } } })
  answers.push(DONT)
  await send($)
  expect(asked).toHaveLength(1)
})

test('a session killed mid-turn, its record left saying a turn runs, is judged by its cache', async ($: Engine, on: On) => {
  const { answers, asked } = await peers($, on, { peer: { busy: true } })
  answers.push(DONT)
  await send($)
  expect(asked).toHaveLength(1)
})

test('after /model there, the message says the model changed; with after /model off, it goes', async ($: Engine, on: On) => {
  const { answers, asked, went, store } = await peers($, on, { peer: { isModelNew: true }, record: { warm: -10 * M } })
  answers.push(DONT)
  expect((await send($)).reason).toStartWith('[cachebeat] This message to "api-worker" was blocked and not delivered, because that session\'s model changed, so none of its chat is cached, and sending would re-cache about 184k tokens.')
  expect(asked[0]).toContain('to "api-worker", whose model changed, so none of its chat is cached.')
  store.set('settings', { ...stored(store), coldGuardModel: false }) // the person's, in another session's menu
  await $.turn.complete(turn)
  await submit($)
  await send($)
  expect(went).toHaveLength(1)
})

test("a session named as another's listed name reads is the one meant", async ($: Engine, on: On) => {
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, files: { ...runs(8, 'web', 'api'), ...runs(9, 'ops', 'api [2]') }, stored: { 'session:ops': record() } })
  expect((await send($, 'hi', { to: 'api [2]' })).isDelivered).toBe(false)
  expect(went).toEqual([])
})

// ---- a name several running sessions share: Claude Code takes it with a ref alone, `api-worker [a1]`

/** `api-worker`, cold, and `web`, warm, a session by its name; `refs` as the store has them. */
const twins = (refs: Record<string, string>, more: Peers = {}): Peers => ({
  settings: { coldSend: 'never' }, ...more, files: { ...runs(8, 'web', 'API-worker'), ...more.files },
  stored: { 'session:web': record({}, { warm: -10 * M }), ...Object.fromEntries(Object.entries(refs).map(([ref, id]) => [`ref:${ref}`, { v: 1, at: 0, id }])), ...more.stored },
})
const BOTH = { a1: 'api', b2: 'web' }

for (const [name, world, to, isHeld] of [
  ['the cold one, by its ref', twins(BOTH), 'api-worker [a1]', true],
  ['the cold one, its ref in capitals', twins(BOTH), 'API-Worker [A1]', true],
  ['the warm one, by its ref', twins(BOTH), 'api-worker [b2]', false],
  ['one whose ref is not known', twins({ b2: 'web' }), 'api-worker [a1]', false],
  ['one whose ref is kept damaged', twins(BOTH, { stored: { 'ref:a1': 'x' } }), 'api-worker [a1]', false],
  ['a ref of a session by another name', twins({ ...BOTH, c3: 'ops' }), 'api-worker [c3]', false],
  ['neither, as no ref is given', twins(BOTH), 'api-worker', false],
  ['a name both have that ends as a ref does', twins({ a1: 'api' }, { live: { name: 'x [a1]' }, files: runs(8, 'web', 'x [a1]') }), 'x [a1]', false],
] as [string, Peers, string, boolean][]) {
  test(`of two sessions that share a name, a message to ${name} ${isHeld ? 'is held' : 'just goes'}`, async ($: Engine, on: On) => {
    const { went } = await peers($, on, world)
    expect((await send($, 'hi', { to })).isDelivered).toBe(!isHeld)
    expect(went).toHaveLength(isHeld ? 0 : 1)
  })
}

test('a name one session has, with a ref: held where the ref is its own or not known, and not where it is known to be another\'s', async ($: Engine, on: On) => {
  const { went, store } = await peers($, on, { settings: { coldSend: 'never' }, stored: { 'ref:a1': { v: 1, at: 0, id: 'api' }, 'ref:b2': { v: 1, at: 0, id: 's1' } } })
  expect((await send($, 'hi', { to: 'api-worker [a1]' })).isDelivered).toBe(false)
  expect((await send($, 'hi', { to: 'api-worker [c3]' })).isDelivered).toBe(false) // a cachebeat there from before refs were kept
  expect(await send($, 'hi', { to: 'api-worker [b2]' })).toEqual({ isDelivered: true })
  store.set('ref:a1', { v: 1, at: 0, id: 'gone' })
  expect(await send($, 'hi', { to: 'api-worker [a1]' })).toEqual({ isDelivered: true })
  expect(went).toHaveLength(2)
})

test('a session told apart by its ref is asked about with it, and files to it are held as a message is', async ($: Engine, on: On) => {
  const { answers, asked } = await peers($, on, twins(BOTH, { settings: {} }))
  answers.push(DONT)
  expect((await send($, 'hi', { to: 'api-worker [a1]' })).reason).toBe(REFUSED.replaceAll('"api-worker"', '"api-worker [a1]"'))
  expect(asked[0]).toContain('to "api-worker [a1]", whose prompt cache went cold')
  expect(await file($, { to: 'api-worker [a1]' })).toBe(REFUSED.replaceAll('"api-worker"', '"api-worker [a1]"'))
  expect(asked).toHaveLength(1)
})

// ---- a ref no session has recorded (an older cachebeat there), on a name several share: it could be for any of them

const row = (name: string, ref: string, type = 'interactive') => ({ name, ref, type, status: 'idle' })
/** `api-worker`, 184k tokens, and `web`, 90k, a session by its name: both cold, with refs Claude Code lists and no one recorded. */
const unknowns = (more: Peers = {}): Peers => ({
  rows: [row('api-worker', 'a1'), row('API-worker', 'b2', 'bg')], ...more, files: { ...runs(8, 'web', 'API-worker'), ...more.files },
  stored: { 'session:web': record({ tokens: 90_000 }), ...more.stored },
})
const A1 = { to: 'api-worker [a1]' }
const guessed = (reason: string) => reason.replaceAll('"api-worker"', '"api-worker [a1]"')
  .replace("that session's prompt cache went cold and", "cachebeat can't tell which of 2 sessions it is for, each had a cold prompt cache, and").replace('184k tokens', '90k to 184k tokens')

test('a cold session with repeated spaces is guarded by its listed name, including files and refs', async ($: Engine, on: On) => {
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, live: { name: 'api  worker' } })
  for (const to of ['api worker', 'API   worker [a1]', 'api\tworker', 'api\u00a0worker']) {
    expect((await send($, 'hi', { to })).isDelivered).toBe(false)
    expect(await file($, { to })).toContain('blocked')
  }
  expect(went).toHaveLength(0)
})

test('an unknown local ref still matches the listing when spacing differs across shared names', async ($: Engine, on: On) => {
  await peers($, on, unknowns({
    settings: { coldSend: 'never' }, live: { name: 'api  worker' },
    files: runs(8, 'web', 'api worker'), rows: [row('api worker', 'a1')],
  }))
  expect((await send($, 'hi', { to: 'api   worker [a1]' })).reason).toContain('2 sessions')
})

test('fold spaces in names only, keeping word boundaries and socket paths distinct', () => {
  const session = { name: 'api worker', address: '/tmp/api  worker.sock' }
  expect(isTo('api  worker', session)).toBe(true)
  expect(isTo('apiworker', session)).toBe(false)
  expect(isTo('uds:/tmp/api worker.sock', session)).toBe(false)
  expect(isTo('uds:/tmp/api%20%20worker.sock', session)).toBe(true)
})

test('with an unknown ref and every session of the name cold, never send blocks it and the question says what is known', async ($: Engine, on: On) => {
  const { answers, asked, went, listings } = await peers($, on, unknowns())
  answers.push(DONT)
  expect((await send($, 'hi', A1)).reason).toBe(guessed(REFUSED))
  expect(asked).toEqual(['cachebeat: Claude wants to send a message to "api-worker [a1]", which could be for any of 2 sessions, each with a cold prompt cache. Sending it re-caches about 90k to 184k tokens. It starts: "hi". If you don\'t answer within 2m, it isn\'t sent. Send it?'])
  expect(listings).toHaveLength(1)
  await cmd($, 'sending never')
  expect((await send($, 'hi', A1)).reason).toBe(guessed(NEVER))
  expect(await file($, A1)).toBe(guessed(NEVER))
  await cmd($, 'sending decide')
  expect((await send($, 'hi', A1)).reason).toBe(guessed(`${OPENING} ${DECIDE}`))
  expect(went).toEqual([])
  expect(await send($, `${MARK} hi`, A1)).toEqual({ isDelivered: true })
})

test('always send says a message with an unknown ref woke one of several, and sizes that read alike are said once', async ($: Engine, on: On) => {
  const { logs } = await peers($, on, unknowns({ settings: { coldSend: 'send' }, stored: { 'session:web': record({ tokens: 184_300 }) } }))
  expect(await send($, 'hi', A1)).toEqual({ isDelivered: true })
  expect(logs).toEqual(['sent to "api-worker [a1]" on a cold cache, with always send: one of 2 sessions, about 184k tokens cached again there'])
})

for (const [name, world, to] of [
  ['one of them is warm', { stored: { 'session:web': record({}, { warm: -10 * M }) } }],
  ['one of them has no cachebeat', { stored: { 'session:web': undefined } }],
  ['one of them has a chat under the size', { stored: { 'session:web': record({ tokens: 9_000 }) } }],
  ['a turn runs in one of them', { stored: { 'session:web': record({ busy: true }) }, files: runs(8, 'web', 'api-worker', { status: 'busy' }) }],
  ['one of them has its guard off', { stored: { 'session:web': record({}, { mine: { coldGuardAgents: false } }) } }],
  ["one of them is this session's conversation in another terminal", { files: { ...runs(5, 's1', 'api-worker'), ...runs(6, 's1', 'api-worker') }, stored: { 'session:s1': record() } }],
  ['the ref is of one in the cloud', { rows: [row('api-worker', 'a1', 'cloud'), row('api-worker', 'b2')] }],
  ['the ref is of one on another computer', { rows: [row('api-worker', 'a1', 'remote_control')] }],
  ['the ref is of one of a kind not known here', { rows: [row('api-worker', 'a1', 'new')] }],
  ['the ref is of one of another name', { rows: [row('ops', 'a1'), row('api-worker', 'b2')] }],
  ['the ref is not listed', { rows: [row('api-worker', 'c3')] }],
  ['the ref is in capitals, which Claude Code delivers to no one', {}, 'api-worker [A1]'],
  ['the list reads otherwise', { rows: undefined }],
  ['no ref is given', {}, 'api-worker'],
  ['it is open in two terminals, and the ref of one in the cloud', { files: runs(8, 'api', 'api-worker'), rows: [row('api-worker', 'a1', 'cloud')] }],
] as [string, Peers, string?][]) {
  test(`with an unknown ref on a shared name, a message just goes: ${name}`, async ($: Engine, on: On) => {
    const { went } = await peers($, on, unknowns({ settings: { coldSend: 'never' }, ...world }))
    expect(await send($, 'hi', { to: to ?? 'api-worker [a1]' })).toEqual({ isDelivered: true })
    expect(went).toHaveLength(1)
  })
}

test('with an unknown ref, one conversation open in two terminals is the one meant', async ($: Engine, on: On) => {
  await peers($, on, unknowns({ settings: { coldSend: 'never' }, files: runs(8, 'api', 'api-worker') }))
  expect((await send($, 'hi', A1)).reason).toBe(NEVER.replaceAll('"api-worker"', '"api-worker [a1]"'))
})

test("one conversation open in two terminals takes one answer, by a ref not known or by its address, but not for the ref of one in the cloud", async ($: Engine, on: On) => {
  const { answers, asked, store } = await peers($, on, unknowns({ files: runs(8, 'api', 'api-worker'), rows: [row('api-worker', 'a1'), row('api-worker', 'b2'), row('api-worker', 'c3', 'cloud')] }))
  answers.push(DONT)
  await send($, 'hi', { to: 'uds:/tmp/cc-socks/7.sock' })
  store.set('session:api', record({}, { warm: 0 }))
  for (const ref of ['a1', 'b2']) expect((await send($, 'hi', { to: `api-worker [${ref}]` })).isDelivered).toBe(false)
  expect(await send($, 'hi', { to: 'api-worker [c3]' })).toEqual({ isDelivered: true })
  expect(asked).toHaveLength(1)
})

test('a question about any of several closes, and its message goes, once one of them is woken', async ($: Engine, on: On) => {
  const { nextQuestion, hideNext, reply, went } = await peers($, on, unknowns({ agents: [{ id: 'a1', name: 'one' }, { id: 'a2', name: 'two' }] }))
  const shown = nextQuestion()
  const first = send($, 'one', { to: 'uds:/tmp/cc-socks/8.sock', agentId: 'a1' })
  await shown
  const behind = nextQuestion()
  hideNext()
  const second = send($, 'two', { ...A1, agentId: 'a2' })
  await behind
  reply(SEND, 0)
  expect([await first, await second]).toEqual([{ isDelivered: true }, { isDelivered: true }])
  expect(went).toHaveLength(2)
})

test("each of several is judged by its own files: one killed mid-turn is not kept busy by another's", async ($: Engine, on: On) => {
  await peers($, on, unknowns({ settings: { coldSend: 'never' }, peer: { busy: true }, files: runs(8, 'web', 'api-worker', { status: 'busy' }) }))
  expect((await send($, 'hi', A1)).isDelivered).toBe(false)
})

test("Don't send holds for the ref it was said of, one of them warm since or not, and for no other", async ($: Engine, on: On) => {
  const { answers, asked, store } = await peers($, on, unknowns())
  answers.push(DONT, SEND)
  await send($, 'hi', A1)
  expect(await send($, 'hi', { to: 'api-worker [b2]' })).toEqual({ isDelivered: true })
  expect(asked).toHaveLength(2)
  store.set('session:web', record({}, { warm: 0 }))
  expect((await send($, 'hi', A1)).reason).toBe(guessed(REFUSED))
})

for (const to of [A1.to, 'uds:/tmp/cc-socks/7.sock']) {
  test(`a refusal still holds via ${to} after the ref becomes known and the session warms`, async ($: Engine, on: On) => {
    const { answers, asked, store } = await peers($, on, unknowns())
    answers.push(DONT)
    expect((await send($, 'hi', A1)).isDelivered).toBe(false)
    store.set('ref:a1', { v: 1, at: 0, id: 'api' })
    store.set('session:api', record({}, { warm: 0 }))
    expect((await send($, 'again', { to })).isDelivered).toBe(false)
    expect(asked).toHaveLength(1)
  })

  test(`a wake still counts via ${to} after the ref becomes known, for five minutes only`, async ($: Engine, on: On) => {
    const { answers, asked, store, clock } = await peers($, on, unknowns())
    answers.push(SEND, DONT, DONT)
    expect((await send($, 'hi', A1)).isDelivered).toBe(true)
    store.set('ref:a1', { v: 1, at: 0, id: 'api' })
    expect((await send($, 'again', { to })).isDelivered).toBe(true)
    expect(asked).toHaveLength(1)
    expect((await send($, 'other', { to: 'uds:/tmp/cc-socks/8.sock' })).isDelivered).toBe(false)
    await clock.advance(5 * M)
    expect((await send($, 'later', { to })).isDelivered).toBe(false)
    expect(asked).toHaveLength(3)
  })
}

test('one refused by its address and warm since counts as warm where a ref could mean it', async ($: Engine, on: On) => {
  const { answers, store } = await peers($, on, unknowns())
  answers.push(DONT)
  expect((await send($, 'hi', { to: 'uds:/tmp/cc-socks/7.sock' })).isDelivered).toBe(false)
  store.set('session:api', record({}, { warm: 0 }))
  expect(await send($, 'hi', A1)).toEqual({ isDelivered: true })
})

test('one woken by an unknown ref takes more for five minutes, then is asked about again; so does any that ref could mean', async ($: Engine, on: On) => {
  const { answers, asked, clock } = await peers($, on, unknowns())
  answers.push(SEND, SEND, SEND)
  await send($, 'hi', A1)
  await send($, 'more', A1)
  expect(asked).toHaveLength(1)
  await clock.advance(5 * M)
  expect(await send($, 'hi', A1)).toEqual({ isDelivered: true })
  expect(asked).toHaveLength(2)
  await clock.advance(5 * M)
  await send($, 'hi', { to: 'uds:/tmp/cc-socks/8.sock' })
  expect(asked).toHaveLength(3)
  expect(await send($, 'hi', A1)).toEqual({ isDelivered: true })
  expect(asked).toHaveLength(3)
})

test('a reply to one an unknown ref could mean just goes', async ($: Engine, on: On) => {
  await peers($, on, unknowns({ settings: { coldSend: 'never' } }))
  await $.prompt.submit({ text: '<cross-session-message from="uds:/tmp/cc-socks/8.sock" from-name="api-worker">\nhi', origin: { kind: 'peer' }, turnId: 't1' } as never)
  expect(await send($, 'yes', A1)).toEqual({ isDelivered: true })
})

test("this session's own name, borne by one other, means that one; by two others, neither", async ($: Engine, on: On) => {
  const { went, files } = await peers($, on, { settings: { coldSend: 'never' }, files: runs(5, 's1', 'api-worker') })
  expect((await send($)).reason).toBe(NEVER)
  for (const [path, text] of Object.entries(runs(8, 'web', 'api-worker'))) files.set(path, text)
  expect(await send($)).toEqual({ isDelivered: true })
  expect(went).toHaveLength(1)
})

test("this session's own conversation, open in another terminal, is not guarded; nor is it taken for another by its name", async ($: Engine, on: On) => {
  const own = { ...runs(5, 's1', 'api-worker'), ...runs(6, 's1', 'api-worker') }
  const { went, files } = await peers($, on, { settings: { coldSend: 'never' }, files: own, stored: { 'ref:a1': { v: 1, at: 0, id: 'api' }, 'ref:b2': { v: 1, at: 0, id: 's1' } } })
  expect(await send($)).toEqual({ isDelivered: true }) // Claude Code delivers it to neither
  expect(await send($, 'hi', { to: 'api-worker [b2]' })).toEqual({ isDelivered: true })
  expect((await send($, 'hi', { to: 'api-worker [a1]' })).isDelivered).toBe(false)
  files.delete(`${CONFIG}/sessions/7.json`)
  expect(await send($)).toEqual({ isDelivered: true })
  expect(went).toHaveLength(3)
})

test('a conversation open in two terminals is one cache: held by the ref of either; with none, Claude Code delivers to neither', async ($: Engine, on: On) => {
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, files: runs(8, 'api', 'api-worker'), stored: { 'ref:a1': { v: 1, at: 0, id: 'api' }, 'ref:b2': { v: 1, at: 0, id: 'api' } } })
  expect((await send($, 'hi', { to: 'api-worker [a1]' })).isDelivered).toBe(false)
  expect((await send($, 'hi', { to: 'api-worker [b2]' })).isDelivered).toBe(false)
  expect(await send($)).toEqual({ isDelivered: true })
  expect(went).toHaveLength(1)
})

for (const pid of [7, 8]) {
  test(`a conversation open in two terminals: a turn running in one (${pid}), or a message read here from it, and a message just goes`, async ($: Engine, on: On) => {
    const idle = { ...runs(7, 'api', 'api-worker'), ...runs(8, 'api', 'api-worker') }
    const { went, files } = await peers($, on, { settings: { coldSend: 'never' }, files: { ...idle, ...runs(pid, 'api', 'api-worker', { status: 'busy' }) }, peer: { busy: true }, stored: { 'ref:a1': { v: 1, at: 0, id: 'api' } } })
    expect(await send($, 'hi', { to: 'api-worker [a1]' })).toEqual({ isDelivered: true })
    for (const [path, text] of Object.entries(idle)) files.set(path, text)
    expect((await send($, 'hi', { to: 'api-worker [a1]' })).isDelivered).toBe(false)
    await $.prompt.submit({ text: `<cross-session-message from="uds:/tmp/cc-socks/${pid}.sock" from-name="api-worker">\nhi`, origin: { kind: 'peer' }, turnId: 't1' } as never)
    expect(await send($, 'yes', { to: 'api-worker [a1]' })).toEqual({ isDelivered: true })
    expect(went).toHaveLength(2)
  })
}

test('one that left its conversation (/clear) as it was looked up is no longer the cold one meant', async ($: Engine, on: On) => {
  let isLeft = false
  const { went, files } = await peers($, on, { settings: { coldSend: 'never' }, onListing: () => {
    if (isLeft) files.set(`${CONFIG}/sessions/7.json`, Object.values(runs(7, 'new', 'api-worker'))[0]!)
  } })
  expect((await send($)).isDelivered).toBe(false)
  isLeft = true
  expect(await send($)).toEqual({ isDelivered: true })
  expect(went).toHaveLength(1)
})

test("a listing's first line gives the ref of the session that asked, whatever its name", () => {
  expect(ownRef('This session is orc [2d6352] — the name other sessions use to message it (it is not listed below).\n\nPeer sessions (1):\n  wk [d51f5c]  ·  idle')).toBe('2d6352')
  expect(ownRef('This session is api [2] [2d6352] — the name other sessions use')).toBe('2d6352')
  expect(ownRef('Peer sessions (1):\n  This session is wk [d51f5c]')).toBe(null)
  expect(ownRef('This session has no name.\n\nPeer sessions (1):\n  wk [d51f5c]')).toBe(null)
})

test('a session killed and resumed has two files, the dead one dropped as they are listed: it is guarded still', async ($: Engine, on: On) => {
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, files: runs(8, 'api', 'api-worker'), onListing: t => t.removeFile(`${CONFIG}/sessions/7.json`) })
  expect((await send($)).reason).toBe(NEVER)
  expect(went).toEqual([])
})

test('one killed mid-turn and resumed is judged by the session that runs, not by the dead one\'s file', async ($: Engine, on: On) => {
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, peer: { busy: true }, live: { status: 'busy' }, files: runs(8, 'api', 'api-worker'), onListing: t => t.removeFile(`${CONFIG}/sessions/7.json`) })
  expect((await send($)).reason).toBe(NEVER)
  expect(went).toEqual([])
})

test("a message from another session makes no reply of one to a third, and a reply is known by an address its envelope writes otherwise", async ($: Engine, on: On) => {
  const odd = '/tmp/a+b c/cc-socks/8.sock'
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, files: runs(8, 'web', 'web', { messagingSocketPath: odd }), stored: { 'session:web': record() } })
  await $.prompt.submit({ text: '<cross-session-message from="uds:/tmp/a%2Bb%20c/cc-socks/8.sock" from-name="web">\nhi', origin: { kind: 'peer' }, turnId: 't1' } as never)
  expect((await send($)).reason).toBe(NEVER)
  expect(await send($, 'yes', { to: 'web' })).toEqual({ isDelivered: true })
  await $.turn.complete(turn)
  expect((await send($, 'and', { to: 'uds:/tmp/a%2Bb%20c/cc-socks/8.sock' })).isDelivered).toBe(false)
  expect(went).toHaveLength(1)
})

test('a reply goes: the session it answers wrote here this turn. After the turn it is asked about', async ($: Engine, on: On) => {
  const { answers, asked, went } = await peers($, on)
  const from = `<cross-session-message from="uds:${SOCKET}" from-name="api-worker" from-mode="prompting">\nwhat changed?\n</cross-session-message>`
  await $.prompt.submit({ text: from, origin: { kind: 'peer' } } as never)
  expect(await send($, 'this did')).toEqual({ isDelivered: true })
  expect(await send($, 'and this', { to: `uds:${SOCKET}` })).toEqual({ isDelivered: true })
  expect(asked).toEqual([])
  await $.turn.complete(turn)
  await $.turn.start({ text: 'go', turnId: 't2' })
  answers.push(DONT)
  await send($, 'one more', { to: `uds:${SOCKET}` })
  expect([asked.length, went.length]).toEqual([1, 2])
  expect(asked[0]).toContain('to "api-worker"') // by name, however the agent addressed it
})

test('a session just woken from here is not asked about again while its turn is on its way', async ($: Engine, on: On) => {
  const { answers, asked, clock } = await peers($, on)
  answers.push(SEND)
  await send($)
  expect(await send($, 'and one more thing')).toEqual({ isDelivered: true })
  expect(asked).toHaveLength(1)
  await clock.advance(5 * M)
  answers.push(DONT)
  await send($) // its record still says cold: nothing came of it
  expect(asked).toHaveLength(2)
})

test("a plugin's code sends as it likes; a subagent's message to its main conversation is no message between sessions", async ($: Engine, on: On) => {
  const { asked, went, answers } = await peers($, on, { files: runs(8, 'web', 'main'), stored: { 'session:web': record() } })
  await send($, 'hi', { origin: { kind: 'plugin', plugin: 'other' } })
  await send($, 'done', { to: 'main', agentId: 'a1' })
  answers.push(DONT)
  expect((await send($, 'hi', { origin: { kind: 'plugin', plugin: 'other' }, agentId: 'a1' })).isDelivered).toBe(false) // but an agent of a plugin's is an agent
  asked.length = 0
  expect([asked, went.length]).toEqual([[], 2])
  await cmd($, 'sending never')
  expect((await send($, 'hi', { to: 'main' })).isDelivered).toBe(false) // from the main conversation, a session by that name
})

test("a recipient as SendMessage takes it: a name in any case, a listing's ref, an address", () => {
  const s = { name: 'api-worker', address: SOCKET }
  expect(['api-worker', ' API-Worker ', 'api-worker [3f2a]', `uds:${SOCKET}`, SOCKET].map(to => isTo(to, s))).toEqual([true, true, true, true, true])
  expect(['api', '', 'uds:api-worker', '/tmp/other.sock'].map(to => isTo(to, s))).toEqual([false, false, false, false])
  expect(isTo('api [2]', { name: 'api [2]', address: '' })).toBe(true) // a name of its own
  expect(isTo('', { name: '', address: '' })).toBe(false)
  expect(isTo('uds:', { name: '', address: '' })).toBe(false)
})

test('the sender of a message from another session is read off its envelope alone', () => {
  expect(senderOf(`<cross-session-message from="uds:${SOCKET}" from-name="orc" from-mode="x">\nhi`)).toEqual({ address: SOCKET, name: 'orc' })
  expect(senderOf('look: <cross-session-message from="uds:/x" from-name="orc">')).toBe(null)
})

// ---- failures: a message goes until the cache there is found cold, and from then on isn't sent on an error

test('a lookup that fails lets the message go', async ($: Engine, on: On) => {
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, agents: [null] }) // reading that listing throws
  expect(await send($)).toEqual({ isDelivered: true })
  expect(went).toHaveLength(1)
})

test('a store that refuses the count changes no answer', async ($: Engine, on: On) => {
  const { went, fillStore, refuseKey } = await peers($, on, { settings: { coldSend: 'never' } })
  refuseKey('session:s1') // the count of it can't be kept: the answer is the same
  expect((await send($)).reason).toBe(NEVER)
  fillStore('all')
  expect((await send($)).reason).toBe(NEVER)
  expect(went).toEqual([])
})

test("an error once the cache there is found cold doesn't wake it: the message isn't sent", async ($: Engine, on: On) => {
  const { went } = await peers($, on, { agents: [{ id: 'a1', name: {} }] }) // a name that is no text: naming the subagent throws
  expect((await send($, 'hi', { agentId: 'a1' })).reason).toStartWith(`${OPENING} The user couldn't be asked about it. Don't resend it.`)
  expect(went).toEqual([])
})

test("a send Claude Code can't make is its own error, and not counted as woken", async ($: Engine, on: On) => {
  const { answers, asked, failSends } = await peers($, on)
  failSends()
  answers.push(SEND)
  await expect(send($)).rejects.toThrow()
  answers.push(DONT)
  await send($)
  expect(asked).toHaveLength(2)
})

// ---- what this session tells the others

test("another session judges this one's cache from its record as this one does, at every age, warmed by beats or by the clock", async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { contextTokens: 90_000 })
  await submit($)
  await $.turn.start({ text: 'go on', turnId: 't' })
  expect((store.get('session:s1') as never as { peer?: unknown } | undefined)?.peer).toBe(undefined) // nothing cached yet
  await $.turn.complete(turn)
  const seen: string[] = []
  for (const minutes of [1, 30, 28, 2, 120]) {
    await clock.advance(minutes * M)
    const { cache } = await stateNow($)
    const other = coldView(store.get('session:s1') as never, DEFAULTS, true, clock.now())
    expect([minutes, other !== null]).toEqual([minutes, cache.state === 'cold'])
    seen.push(cache.state)
  }
  expect(new Set(seen)).toEqual(new Set(['warm', 'cold']))
})

test('the record says a turn runs while one does, its folder, and the model changed after /model', async ($: Engine, on: On) => {
  const { store, switchTo, clock, moveTo } = await setup($, on, { contextTokens: 90_000 })
  const peer = () => (store.get('session:s1') as { peer: Record<string, unknown> }).peer
  await $.turn.complete(turn)
  expect(peer()).toEqual({ ttl: '1h', expiresAt: null, isModelNew: false, tokens: 90_000, busy: false, root: HOME })
  await $.turn.start({ text: 'go on', turnId: 't2' })
  expect(peer()).toMatchObject({ busy: true })
  moveTo(OTHER)
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect(peer()).toMatchObject({ busy: false, root: OTHER })
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch({ from_model: 'claude-opus-5-5', to_model: 'claude-sonnet-5-5', requested_model: 'sonnet', source: 'command', context_tokens: 90_000 } as never)
  await clock.advance(1 * M)
  expect(peer()).toMatchObject({ isModelNew: true })
  await $.turn.complete({ ...onSonnet, turnId: 't3' })
  expect(peer()).toMatchObject({ isModelNew: false })
})

test("just after /resume, the resumed conversation's record keeps its own figures, not those of the one left behind", async ($: Engine, on: On) => {
  const world: World = { contextTokens: 9_000, stored: { 'session:s2': record({ root: HOME }) } }
  const { store, clock } = await setup($, on, world)
  await $.turn.complete(turn)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'resume', session_id: 's2', seconds_since_last_response: 134 * 60, context_tokens: 184_000, prompt_cache_likely_expired: true, estimated_cache_write_usd: 0.01 } as never)
  const tokens = () => (store.get('session:s2') as { peer: { tokens: number } }).peer.tokens
  expect(tokens()).toBe(184_000) // Claude Code still gives the 9k
  await cmd($, 'on') // a change that writes the record
  expect(tokens()).toBe(184_000)
  await clock.advance(500) // on to another within the second, and back
  await $.session.end({ reason: 'resume', sessionId: 's2', resume: { id: 's2' } })
  await $.classic.SessionStart({ source: 'resume', session_id: 's2', seconds_since_last_response: 134 * 60, context_tokens: 184_000, prompt_cache_likely_expired: true, estimated_cache_write_usd: 0.01 } as never)
  await clock.advance(600)
  expect(tokens()).toBe(184_000)
  world.contextTokens = 185_000
  await clock.advance(400)
  expect(tokens()).toBe(185_000)
})

test('/resume, then /clear within the second: the new conversation still tells the others of its cache', async ($: Engine, on: On) => {
  const { store, clock } = await setup($, on, { contextTokens: 9_000, stored: { 'session:s2': record({ root: HOME }) } })
  await $.turn.complete(turn)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'resume', session_id: 's2', seconds_since_last_response: 60, context_tokens: 9_000, prompt_cache_likely_expired: false, estimated_cache_write_usd: 0.01 } as never)
  await clock.advance(500)
  await $.session.end({ reason: 'clear', sessionId: 's2', resume: { id: 's2' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await $.turn.complete(turn)
  await clock.advance(5000)
  expect((store.get('session:s3') as { peer?: unknown }).peer).toMatchObject({ tokens: 9_000 })
})

test("what the person set for a session alone comes back with /resume", async ($: Engine, on: On) => {
  const { went } = await peers($, on, { stored: { 'session:s2': record({ root: HOME }, { mine: { coldSend: 'never' } }) } })
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'resume', session_id: 's2', seconds_since_last_response: 60, context_tokens: 9_000, prompt_cache_likely_expired: false, estimated_cache_write_usd: 0.01 } as never)
  expect((await send($)).reason).toBe(NEVER)
  expect(went).toEqual([])
})

test('a message from another session that did wake this one is told with its sender; quiet with agent messages off', async ($: Engine, on: On) => {
  const { clock, logs, sent } = await setup($, on, { contextTokens: 184_000 })
  await $.turn.complete(turn)
  await clock.advance(134 * M)
  const from = `<cross-session-message from="uds:${SOCKET}" from-name="orc" from-mode="x">\nhi\n</cross-session-message>`
  await $.prompt.submit({ text: from, origin: { kind: 'peer' } } as never)
  expect(logs.at(-1)).toContain('by "orc"')
  const said = logs.length
  await cmd($, 'guard agents off')
  await $.prompt.submit({ text: from, origin: { kind: 'peer' } } as never)
  expect([logs.length, sent.length]).toEqual([said, 2])
})

// ---- only the person changes these

test('/cachebeat sending sets this session alone, over the settings, and reset follows them again', async ($: Engine, on: On) => {
  const { store } = await peers($, on, { folders: { [HOME]: { coldSend: 'decide' } } })
  expect(await cmd($, 'sending')).toStartWith('Sending to a cold session: agent decides (this folder) · usage: ')
  expect(await cmd($, 'sending never')).toBe('this session: Sending to a cold session: never send (this session)')
  expect((await send($)).reason).toBe(NEVER)
  expect(store.get('session:s1')).toMatchObject({ mine: { coldSend: 'never' } })
  expect(stored(store).coldSend).toBe('ask')
  expect(await cmd($, 'sending ask')).toBe("this session: Sending to a cold session: ask me (this session) · wait for me 2m (all folders) · if I don't answer don't send (all folders)")
  expect(await cmd($, 'sending wait 90m')).toStartWith('nothing changed: wait takes 1 to 15 minutes')
  await cmd($, 'sending wait 5m')
  await cmd($, 'sending unanswered send')
  expect(store.get('session:s1')).toMatchObject({ mine: { coldSend: 'ask', coldSendWait: 5, coldSendUnanswered: 'send' } })
  expect(await cmd($, 'sending reset')).toBe('this session: Sending to a cold session: agent decides (this folder)')
  expect((store.get('session:s1') as { mine?: unknown }).mine).toBe(undefined)
})

test("Claude's own switch of this session's guard covers what is typed here, not messages from other sessions; the person's covers both", async ($: Engine, on: On) => {
  const { store } = await setup($, on, { contextTokens: 184_000 })
  await $.turn.complete(turn)
  const wakes = () => coldView(store.get('session:s1') as never, DEFAULTS, true, 134 * M) === null
  await call($, 'set', { session: { coldGuard: false } })
  expect((store.get('session:s1') as { guard: unknown }).guard).toBe(false)
  expect(wakes()).toBe(false)
  await cmd($, 'guard off')
  expect(wakes()).toBe(true)
  await call($, 'set', { session: { coldGuard: true } })
  expect(wakes()).toBe(true)
  expect(await cmd($, 'guard')).toStartWith('Cold guard on (this session) · agent messages off, with Cold guard · ')
  await cmd($, 'guard reset')
  expect(wakes()).toBe(false)
})

test('Stats counts the questions and the messages not delivered', async ($: Engine, on: On) => {
  const { answers, store } = await peers($, on)
  answers.push(DONT)
  await send($)
  await send($)
  expect((store.get('session:s1') as { stats: Record<string, unknown> }).stats[dayKey(0)]).toMatchObject({ held: 1, blocked: 2, cold: 0 })
})

// Claude turning Cold guard off, by any route, covers what is typed alone. Here the session a message goes to is in this
// folder, so this folder's own settings are the ones it goes by
const NEVER_ALL = { coldSend: 'never' } as const
const byClaude = ($: Engine, args: string) => $.command.run({ command: 'cachebeat', args, origin: { kind: 'model' }, presentation: { isFullscreen: false, columns: 80 } } as never)
for (const [name, world, changes] of [
  ['for all folders', {}, [{ settings: { coldGuard: false } }]],
  ['for this folder', {}, [{ folder: { coldGuard: false } }]],
  ['for the session', {}, [{ session: { coldGuard: false } }]],
  ['everywhere at once', {}, [{ session: { coldGuard: false }, settings: { coldGuard: false }, folder: { coldGuard: false } }]],
  ['twice, on in between', {}, [{ settings: { coldGuard: false } }, { settings: { coldGuard: true } }, { settings: { coldGuard: false } }]],
  ['twice for all folders', {}, [{ settings: { coldGuard: false } }, { settings: { coldGuard: false } }]],
  ['twice for this folder', {}, [{ folder: { coldGuard: false } }, { folder: { coldGuard: false } }]],
  ["this folder's own dropped", { settings: { coldGuard: false }, folders: { [HOME]: { coldGuard: true } } }, [{ folder: { coldGuard: null } }]],
  ["all of this folder's own dropped", { settings: { coldGuard: false }, folders: { [HOME]: { coldGuard: true } } }, [{ folder: null }]],
  ["this folder's own dropped by its command", { settings: { coldGuard: false }, folders: { [HOME]: { coldGuard: true } } }, ['local reset']],
  ["this folder's own dropped, then all folders off", { folders: { [HOME]: { coldGuard: true } } }, [{ folder: null }, { settings: { coldGuard: false } }]],
] as [string, Peers, (string | Record<string, unknown>)[]][]) {
  test(`Claude turning Cold guard off lets no agent's message through, and asks nothing: ${name}`, async ($: Engine, on: On) => {
    const { went, asked } = await peers($, on, { ...world, settings: { ...NEVER_ALL, ...world.settings }, peer: { root: HOME, ...world.peer } })
    for (const c of changes) {
      const r = typeof c === 'string' ? await byClaude($, c) : await call($, 'set', c)
      expect((r as { deny?: string }).deny).toBe(undefined)
    }
    expect((await send($)).isDelivered).toBe(false)
    expect([went, asked]).toEqual([[], []])
  })
}

for (const [name, change, open] of [
  ['flipping Cold guard on and off again in the menu', { settings: { coldGuard: false } }, async (ui: Ui) => (await ui.press({ key: 'row:coldGuard' }), await ui.press({ key: 'row:coldGuard' }))],
  ['agent messages, on show with Cold guard off by Claude', { settings: { coldGuard: false } }, async (ui: Ui) => ui.press({ key: 'row:coldGuardAgents' })],
  ["this folder's Cold guard in the menu", { folder: { coldGuard: false } }, async (ui: Ui) => (await ui.press({ key: 'row:coldGuard' }), await ui.press({ key: 'row:coldGuard' }))], // the menu opens on a folder's own
] as [string, Record<string, unknown>, (ui: Ui) => Promise<unknown>][]) {
  test(`after Claude's change the person still opens it, with no card: ${name}`, async ($: Engine, on: On) => {
    const { went, asked } = await peers($, on, { settings: NEVER_ALL, peer: { root: HOME } })
    await call($, 'set', change)
    expect((await send($)).isDelivered).toBe(false)
    await cmd($, 'settings')
    const ui = await $.ui.mount(SETTINGS_PANE)
    await ui.press({ key: 'tab:limits' })
    await open(ui)
    await ui.unmount()
    expect((await send($)).isDelivered).toBe(true)
    expect([went.length, asked]).toEqual([1, []])
  })
}

test("the person's local reset and Reset all let go of the Cold guard kept from Claude's changes", async ($: Engine, on: On) => {
  const { store } = await peers($, on, { folders: { [HOME]: { coldGuard: true } } })
  await call($, 'set', { settings: { coldGuard: false }, folder: { coldGuard: false } })
  expect(store.get('guardTheirs')).toEqual({ all: true, folders: { [HOME]: true } })
  await cmd($, 'local reset')
  expect(store.get('guardTheirs')).toEqual({ all: true, folders: {} })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'reset' })
  await ui.press({ key: 'reset' })
  await ui.unmount()
  expect(store.get('guardTheirs')).toEqual({ folders: {} })
})

test("Claude's Cold guard off that can't keep the person's first isn't made", async ($: Engine, on: On) => {
  const { store, refuseKey } = await peers($, on)
  refuseKey('guardTheirs')
  expect((await call($, 'set', { settings: { coldGuard: false } })).deny).toContain('Nothing was changed.')
  expect(stored(store).coldGuard).toBe(true)
})

test("with Cold guard off by Claude, its answer, the command, Status and the menu say agents' messages are still checked", async ($: Engine, on: On) => {
  await peers($, on)
  const set = async (args: Record<string, unknown>) => JSON.parse((await call($, 'set', args)).result as string)
  const note = 'Cold guard is off only for messages the user types. Messages from agents are still checked before they wake a cold session. If the user wants those to go unchecked too, that is a separate setting: "agent messages" under "Cold guard" (coldGuardAgents).'
  expect((await set({ settings: { skipSmall: true } })).tellTheUser).toBe(undefined)
  expect((await set({ session: { coldGuard: false } })).tellTheUser).toBe(note)
  await set({ session: { coldGuard: null } })
  expect((await set({ folder: { coldGuard: true }, settings: { coldGuard: false } })).tellTheUser).toBe(note) // off in the other folders
  const r = await set({ folder: null })
  expect(Object.keys(r)[0]).toBe('tellTheUser') // ahead of everything else it reads
  expect([r.tellTheUser, r.session.coldGuard, r.session.coldGuardAgentMessages]).toEqual([note, false, true])
  expect(await cmd($, 'guard')).toStartWith('Cold guard off (all folders) · agent messages on (all folders) · ')
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:summary' })
  expect(await ui.find({ type: 'Text', text: /^off for your messages$/ })).toBeDefined()
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).toContain('off for your messages')
  const rows = async () => Promise.all(['coldGuardTokens', 'coldGuardModel', 'coldGuardAgents', 'coldGuardUnanswered'].map(async k => (await ui.find({ key: `row:${k}` })) !== undefined))
  expect(await rows()).toEqual([true, true, true, false]) // what agents' messages still go by, and not what only typed ones do
  await ui.press({ key: 'row:coldGuardModel' })
  expect((await stateNow($)).settings.coldGuardModel).toBe(false)
  await ui.press({ key: 'row:coldGuard' })
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).not.toContain('your messages')
  expect(await rows()).toEqual([true, true, true, true])
  await ui.press({ key: 'row:coldGuard' }) // off by the person: nothing is checked
  expect(await rows()).toEqual([false, false, false, false])
  await ui.unmount()
})

// ---- Claude loosening the guard on agents' messages: the person's Allow

const AT: Layers = { settings: DEFAULTS, folder: {}, session: {}, others: [] }
const item = (name: string, value?: unknown) => ({ scope: name.split('.')[0], key: name.split('.')[1], value }) as Item
for (const [name, at, items, held] of [
  ['chats from up', {}, [item('settings.coldGuardTokens', 50_000)], ['coldGuardTokens']],
  ['chats from down', {}, [item('settings.coldGuardTokens', 10_000)], []],
  ['after /model and agent messages off', {}, [item('settings.coldGuardModel', false), item('session.coldGuardAgents', false)], ['coldGuardModel', 'coldGuardAgents']],
  ['agent messages on', { settings: { coldGuardAgents: false } }, [item('settings.coldGuardAgents', true)], []],
  ['ask to decide', {}, [item('settings.coldSend', 'decide')], ['coldSend']],
  ['never to ask', { settings: { coldSend: 'never' } }, [item('folder.coldSend', 'ask')], ['coldSend']],
  ['send to decide, decide to never', { settings: { coldSend: 'send' }, folder: { coldSend: 'decide' } }, [item('settings.coldSend', 'decide'), item('folder.coldSend', 'never')], []],
  ['decide to ask', { settings: { coldSend: 'decide' } }, [item('settings.coldSend', 'ask')], []],
  ['decide to a question that sends when it runs out', { settings: { coldSend: 'decide', coldSendUnanswered: 'send' } }, [item('settings.coldSend', 'ask')], ['coldSend']],
  ['the same, no longer sending', { settings: { coldSend: 'decide', coldSendUnanswered: 'send' } }, [item('settings.coldSend', 'ask'), item('settings.coldSendUnanswered', 'drop')], []],
  ['no answer: decides', {}, [item('session.coldSendUnanswered', 'decide')], ['coldSendUnanswered']],
  ['no answer: from sends to decides', { settings: { coldSendUnanswered: 'send' } }, [item('settings.coldSendUnanswered', 'decide')], []],
  ['less time to answer', {}, [item('settings.coldSendWait', 1)], ['coldSendWait']],
  ['more time to answer', { settings: { coldSendUnanswered: 'send' } }, [item('settings.coldSendWait', 10)], []],
  ['a value under a stricter one', { settings: { coldSend: 'never' } }, [item('session.coldSend', 'decide')], ['coldSend']],
  ["a folder's stricter one dropped", { folder: { coldSend: 'never' } }, [item('folder.coldSend')], ['coldSend']],
  ["a folder's stricter one dropped, under this session's own", { folder: { coldSend: 'never' }, session: { coldSend: 'never' } }, [item('folder.coldSend')], ['coldSend']],
  ["a folder's looser one dropped", { folder: { coldSend: 'send' } }, [item('folder.coldSend')], []],
  ["a session's stricter one dropped", { settings: { coldSend: 'send' }, session: { coldSend: 'ask' } }, [item('session.coldSend')], ['coldSend']],
  ['looser for all folders, though this one has its own', { folder: { coldSend: 'never' } }, [item('settings.coldSend', 'send')], ['coldSend']],
  ['decide to ask, where another folder sends unanswered', { settings: { coldSend: 'decide' }, others: [{ isHere: false, own: { coldSendUnanswered: 'send' }, mine: {} }] }, [item('settings.coldSend', 'ask')], ['coldSend']],
  ['decide to ask, where another session sends unanswered', { settings: { coldSend: 'decide' }, others: [{ isHere: false, own: {}, mine: { coldSendUnanswered: 'send' } }] }, [item('settings.coldSend', 'ask')], ['coldSend']],
  ['the same, for this folder, another session of it', { settings: { coldSend: 'decide' }, others: [{ isHere: true, own: {}, mine: { coldSendUnanswered: 'send' } }] }, [item('folder.coldSend', 'ask')], ['coldSend']],
  ['the same value again', { settings: { coldSend: 'send' } }, [item('settings.coldSend', 'send'), item('folder.coldSend', 'send')], []],
] as [string, { [K in keyof Layers]?: unknown }, Item[], string[]][]) {
  test(`what loosens the guard: ${name}`, () => {
    const layers = { ...AT, ...at, settings: { ...DEFAULTS, ...(at.settings as object) } } as Layers
    expect(looserOf(layers, items).map(i => i.key)).toEqual(held as never)
  })
}

test('of a call for two scopes, what loosens is held back, and what would follow it', () => {
  const items = [item('settings.coldSend', 'never'), item('folder.coldSend', 'send')]
  expect(looserOf(AT, items)).toEqual([items[1]!])
  const both = [item('settings.coldSend', 'send'), item('folder.coldSend')]
  expect(looserOf({ ...AT, folder: { coldSend: 'decide' } }, both)).toEqual(both)
})

const CARD = `cachebeat: Claude wants to change "Sending to a cold session" from "ask me" to "always send" for all folders. Agents could then wake cold sessions without asking you. If you don't answer within 5m, it stays as it is. Allow this?`
const LOOSEN = { settings: { coldSend: 'send' } }
const STAYS = (name = 'settings.coldSend') => `${name} stays as it was.`

test('a change that loosens the guard is made on Allow, and not a moment before', async ($: Engine, on: On) => {
  const { store, asked, offered, nextQuestion, reply } = await peers($, on)
  const shown = nextQuestion()
  const set = call($, 'set', LOOSEN)
  await shown
  expect([asked, offered, stored(store).coldSend]).toEqual([[CARD], [[ALLOW, DENY]], 'ask'])
  reply(ALLOW)
  const r = JSON.parse((await set).result as string)
  expect([r.changed, r.settings, r.notChanged, r.note, stored(store).coldSend]).toEqual([['settings.coldSend'], { coldSend: 'send' }, undefined, undefined, 'send'])
  expect((await stateNow($)).session.coldGuardAsked).toBe(0) // no message was asked about
})

const DENIED = 'The user was asked to allow this change and chose not to.'
const TELL = "Tell the user it wasn't changed, and that they can change it in /cachebeat settings › Limits. Don't try again unless they ask."
for (const [name, answer, reads] of [
  ["Don't allow", DENY, `${DENIED} ${STAYS()} Don't make this change another way.`],
  ['Esc', { deny: "The user doesn't want to proceed" }, `${DENIED} ${STAYS()} Don't make this change another way.`],
  ['words typed instead', 'only for this\nfolder', `The user was asked to allow this change, didn't press Allow, and wrote: "only for this folder". ${STAYS()} Don't make this change another way.`],
  ["Claude Code's auto-continue", { afk: 60_000 }, `The user was asked to allow this change and didn't answer. ${STAYS()} ${TELL}`],
  ["Claude Code's auto-continue with words typed so far", { afk: 60_000, typed: ALLOW }, `The user was asked to allow this change and didn't answer. ${STAYS()} ${TELL}`],
] as [string, never, string][]) {
  test(`a loosening not allowed changes nothing, and Claude reads why: ${name}`, async ($: Engine, on: On) => {
    const { store, answers } = await peers($, on)
    answers.push(answer)
    const r = await call($, 'set', LOOSEN)
    expect(r.deny).toBe(`Nothing was changed. ${reads}`)
    expect(r.result).toBe(undefined)
    expect(stored(store).coldSend).toBe('ask')
  })
}

test('no answer in five minutes changes nothing, and the next isn\'t shown until the person writes', async ($: Engine, on: On) => {
  const { store, asked, clock, nextQuestion, answers } = await peers($, on)
  const shown = nextQuestion()
  const set = call($, 'set', LOOSEN)
  await shown
  await clock.advance(5 * M)
  expect((await set).deny).toContain("didn't answer")
  expect((await call($, 'set', { settings: { coldGuardAgents: false } })).deny).toBe(`Nothing was changed. The user didn't answer when asked to allow an earlier change, so wasn't asked about this one. ${STAYS('settings.coldGuardAgents')} ${TELL}`)
  expect([asked.length, stored(store).coldSend, stored(store).coldGuardAgents]).toEqual([1, 'ask', true])
  await $.turn.complete(turn)
  await submit($)
  answers.push(ALLOW)
  await call($, 'set', LOOSEN)
  expect([asked.length, stored(store).coldSend]).toEqual([2, 'send'])
})

test('a card never drawn, behind another dialog, is given up after ten minutes, unchanged', async ($: Engine, on: On) => {
  const { store, clock, nextQuestion, hideNext } = await peers($, on)
  const behind = nextQuestion()
  hideNext()
  const set = call($, 'set', LOOSEN)
  await behind
  await clock.advance(10 * M)
  expect((await set).deny).toContain("This change needs the user to allow it, and they couldn't be asked.")
  expect(stored(store).coldSend).toBe('ask')
})

test("a change not allowed isn't asked about again until the person writes; another one is", async ($: Engine, on: On) => {
  const { store, answers, asked } = await peers($, on)
  answers.push(DENY)
  await call($, 'set', LOOSEN)
  expect((await call($, 'set', LOOSEN)).deny).toContain('chose not to')
  expect(asked).toHaveLength(1)
  answers.push(ALLOW)
  await call($, 'set', { session: { coldSend: 'send' } })
  expect([asked.length, stored(store).coldSend]).toEqual([2, 'ask'])
  expect(asked[1]).toContain('"Sending to a cold session" from "ask me" to "always send" for this session.')
  expect(store.get('session:s1')).toMatchObject({ mine: { coldSend: 'send' } })
  expect((await stateNow($)).session.own).toEqual({ coldSend: 'send' })
  await $.turn.complete(turn)
  await submit($)
  answers.push(DENY)
  await call($, 'set', LOOSEN)
  expect(asked).toHaveLength(3)
})

test('what tightens the guard, and what has nothing to do with it, is made at once beside a loosening held back', async ($: Engine, on: On) => {
  const { store, asked, nextQuestion, reply } = await peers($, on, { settings: { coldSend: 'send' } })
  const shown = nextQuestion()
  const set = call($, 'set', { session: { enabled: true, coldSend: 'never' }, settings: { coldGuardAgents: false, coldGuardTokens: 10_000, skipSmall: true }, folder: { coldSend: 'decide' } })
  await shown
  expect(stored(store)).toMatchObject({ coldGuardAgents: true, coldGuardTokens: 10_000, skipSmall: true })
  expect([store.get('folders'), store.get('session:s1')]).toMatchObject([{ [HOME]: { coldSend: 'decide' } }, { enabled: true, mine: { coldSend: 'never' } }])
  reply(DENY)
  const r = JSON.parse((await set).result as string)
  expect(r.changed).toEqual(['session.enabled', 'session.coldSend', 'settings.coldGuardTokens', 'settings.skipSmall', 'folder.coldSend'])
  expect([r.notChanged, r.note]).toEqual([['settings.coldGuardAgents'], `${DENIED} ${STAYS('settings.coldGuardAgents')} Don't make this change another way.`])
  expect(stored(store).coldGuardAgents).toBe(true)
  expect(asked).toHaveLength(1)
})

test('several at once are one card, naming each, its value and where; dropped ones by what they would follow', async ($: Engine, on: On) => {
  const { store, answers, asked } = await peers($, on, { settings: { coldSend: 'send' }, folders: { [HOME]: { coldSend: 'never', interval: 20 } } })
  answers.push(DENY)
  const r = JSON.parse((await call($, 'set', { session: { coldSendUnanswered: 'send' }, settings: { coldGuardTokens: '100k' }, folder: null })).result as string)
  expect(asked[0]).toBe(`cachebeat: Claude wants to change "chats from" under "Cold guard" from 20k to 100k tokens for all folders. Messages to a cold chat under 100k tokens would then go without a check, yours and agents'. It also wants to change "Sending to a cold session" from "never send" to "always send" for this folder, ${HOME}, by dropping this folder's own setting. Agents in this folder could then wake cold sessions without asking you. It also wants to change "if I don't answer" under "Sending to a cold session" from "don't send" to "send" for this session. When you're asked about a message and don't answer within 2m, it's sent. If you don't answer within 5m, these stay as they are. Allow this?`)
  expect([r.changed, r.notChanged]).toEqual([['folder.interval'], ['settings.coldGuardTokens', 'folder.coldSend', 'session.coldSendUnanswered']])
  expect(r.note).toContain('settings.coldGuardTokens, folder.coldSend and session.coldSendUnanswered stay as they were.')
  expect(store.get('folders')).toEqual({ [HOME]: { coldSend: 'never' } })
})

test('an Allow for settings that changed meanwhile, or that the store won\'t take, says so', async ($: Engine, on: On) => {
  const { store, nextQuestion, reply, answers, refuseKey } = await peers($, on, { settings: { coldSend: 'decide' }, folders: { [HOME]: { coldSend: 'never' } } })
  const shown = nextQuestion()
  const set = call($, 'set', { folder: { coldSend: null } }) // would follow: agent decides
  await shown
  store.set('settings', { ...stored(store), coldSend: 'send' })
  reply(ALLOW)
  expect((await set).deny).toContain('The settings changed while the user was asked, so their answer no longer fits. folder.coldSend stays as it was.')
  refuseKey('folders')
  answers.push(ALLOW)
  expect((await call($, 'set', { folder: { coldSend: null } })).deny).toContain("Nothing was changed. The user allowed this change, but cachebeat couldn't save")
  expect(store.get('folders')).toEqual({ [HOME]: { coldSend: 'never' } })
})

test('two cards at once: silence on the first closes the second, and each Allow is for its own', async ($: Engine, on: On) => {
  const { store, clock, nextQuestion, asked } = await peers($, on)
  const shown = nextQuestion()
  const one = call($, 'set', LOOSEN)
  await shown
  const behind = nextQuestion()
  const two = call($, 'set', { settings: { coldGuardAgents: false } })
  await behind
  await clock.advance(5 * M)
  expect([(await one).deny, (await two).deny]).toEqual([expect.stringContaining("didn't answer"), expect.stringContaining('an earlier change')])
  expect([asked.length, stored(store).coldSend, stored(store).coldGuardAgents]).toEqual([2, 'ask', true])
})

test("a card's no closes no question about a message, nor the other way round", async ($: Engine, on: On) => {
  const { nextQuestion, reply, went } = await peers($, on)
  const shown = nextQuestion()
  const set = call($, 'set', LOOSEN)
  await shown
  const behind = nextQuestion()
  const sent = send($)
  await behind
  reply(DENY, 0)
  expect((await set).deny).toContain('chose not to')
  reply(SEND, 1)
  expect([await sent, went.length]).toEqual([{ isDelivered: true }, 1])
})

test("no command an agent runs loosens the guard, nor a subagent's set", async ($: Engine, on: On) => {
  const { store, asked } = await peers($, on, { settings: { coldSend: 'send' }, folders: { [HOME]: { coldSend: 'never', coldGuardTokens: 10_000, coldGuardAgents: false, interval: 20 } } })
  for (const args of ['sending always', 'sending wait 10m', 'sending unanswered send', 'sending reset', 'guard agents off', 'guard agents reset']) expect((await byClaude($, args)).text).toContain('as a command only the user changes this')
  expect((await byClaude($, 'local reset')).text).toContain('except Sending to a cold session never send, Cold guard: chats from 10k')
  expect(store.get('folders')).toEqual({ [HOME]: { coldSend: 'never', coldGuardTokens: 10_000 } })
  await cmd($, 'local reset') // typed, it drops them all
  expect(store.get('folders')).toEqual({})
  expect(asked).toEqual([])
  expect((await $.tool.call({ tool: 'mcp__cachebeat__set', agentId: 'a1', ...LOOSEN } as never) as { deny?: string }).deny).toBe('Only the main conversation changes cachebeat.')
})

test('the transcript row says what was made and what was not', async ($: Engine, on: On) => {
  await peers($, on)
  const drawn = async (more: Record<string, unknown>) => {
    const at = toolRow('ToolUse', 'mcp__cachebeat__set', { settings: { coldSend: 'send', skipSmall: true } }) as unknown as { props: object }
    const ui = await $.ui.mount({ ...at, props: { ...at.props, ...more } } as never)
    const text = (await ui.find({ type: 'Text' }))?.text
    await ui.unmount()
    return text
  }
  expect(await drawn({ output: undefined })).toBe('cachebeat · changing settings')
  expect(await drawn({ output: '{"changed":["settings.skipSmall"],"notChanged":["settings.coldSend"]}' })).toBe('cachebeat · all folders: Skip small chats on · not changed: Sending to a cold session')
  expect(await drawn({ output: '{"changed":[]}' })).toBe('cachebeat · all folders: Sending to a cold session always send, Skip small chats on')
})

// every card, word for word: what changes, from what to what, where, and what that comes to
for (const [world, change, reads] of [
  [{}, { settings: { coldGuardTokens: '50k' } }, `change "chats from" under "Cold guard" from 20k to 50k tokens for all folders. Messages to a cold chat under 50k tokens would then go without a check, yours and agents'.`],
  [{ folders: { [HOME]: { coldGuardTokens: 10_000 } } }, { folder: { coldGuardTokens: null } }, `change "chats from" under "Cold guard" from 10k to 20k tokens for this folder, ${HOME}, by dropping this folder's own setting. Messages to a cold chat under 20k tokens would then go without a check, yours and agents'.`],
  [{}, { settings: { coldGuardModel: false } }, `turn off "after /model" under "Cold guard" for all folders. Messages after a model switch would then go without a check, yours and agents'.`],
  [{}, { settings: { coldGuardAgents: false } }, `turn off "agent messages" under "Cold guard" for all folders. Other sessions' agents could then wake cold sessions without a check.`],
  [{}, { folder: { coldGuardAgents: false } }, `turn off "agent messages" under "Cold guard" for this folder, ${HOME}. Other sessions' agents could then wake cold sessions in this folder without a check.`],
  [{}, { session: { coldGuardAgents: false } }, `turn off "agent messages" under "Cold guard" for this session. Other sessions' agents could then wake this session without a check while its cache is cold.`],
  [{ settings: { coldGuardAgents: false }, folders: { [HOME]: { coldGuardAgents: true } } }, { folder: { coldGuardAgents: null } }, `turn off "agent messages" under "Cold guard" for this folder, ${HOME}, by dropping this folder's own setting. Other sessions' agents could then wake cold sessions in this folder without a check.`],
  [{ settings: { coldSend: 'never' } }, { settings: { coldSend: 'ask' } }, `change "Sending to a cold session" from "never send" to "ask me" for all folders. Agents could then wake a cold session when you say so.`],
  [{ settings: { coldSend: 'never', coldSendUnanswered: 'decide' } }, { settings: { coldSend: 'ask' } }, `change "Sending to a cold session" from "never send" to "ask me" for all folders. Agents could then wake a cold session when you say so. When you're asked about a message and don't answer within 2m, the agent decides.`],
  [{}, { session: { coldSend: 'decide' } }, `change "Sending to a cold session" from "ask me" to "agent decides" for this session. Agents in this session could then decide for themselves to wake a cold session.`],
  [{ settings: { coldSend: 'decide', coldSendUnanswered: 'send' } }, { settings: { coldSend: 'ask' } }, `change "Sending to a cold session" from "agent decides" to "ask me" for all folders. When you're asked about a message and don't answer within 2m, it's sent.`],
  [{ settings: { coldSend: 'decide' }, folders: { [OTHER]: { coldSendUnanswered: 'send' } } }, { settings: { coldSend: 'ask' } }, `change "Sending to a cold session" from "agent decides" to "ask me" for all folders. Where a folder or session has "if I don't answer" at "send", a message you don't answer about would then be sent.`],
  [{}, { settings: { coldSendWait: 1 } }, `change "wait for me" under "Sending to a cold session" from 2 minutes to 1 minute for all folders. When you're asked about a message and don't answer within 1m, it isn't sent.`],
  [{}, { session: { coldSendUnanswered: 'decide' } }, `change "if I don't answer" under "Sending to a cold session" from "don't send" to "agent decides" for this session. When you're asked about a message and don't answer within 2m, the agent decides.`],
] as [Peers, Record<string, unknown>, string][]) {
  test(`the card reads: ${reads.slice(0, 110)}`, async ($: Engine, on: On) => {
    const { answers, asked } = await peers($, on, world)
    answers.push(DENY)
    await call($, 'set', change)
    expect(asked).toEqual([`cachebeat: Claude wants to ${reads} If you don't answer within 5m, it stays as it is. Allow this?`])
  })
}

test('a card for a session that drops its own, and one that says the same of silence but once', async ($: Engine, on: On) => {
  const { answers, asked } = await peers($, on, { settings: { coldSend: 'send' } })
  await cmd($, 'sending never')
  answers.push(DENY, DENY)
  await call($, 'set', { session: { coldSend: null } })
  expect(asked[0]).toContain(`Claude wants to change "Sending to a cold session" from "never send" to "always send" for this session by dropping this session's own setting. Agents in this session`)
  await call($, 'set', { session: { coldSend: 'ask', coldSendWait: 1, coldSendUnanswered: 'send' } })
  expect(asked[1]!.split("don't answer within 1m, it's sent.")).toEqual([expect.stringContaining('"if I don\'t answer" under'), expect.stringContaining('these stay as they are')])
})

test("the tool tells the two sizes apart by the menu's names, and the row says Cold guard off covers what is typed", () => {
  const about = (props(props(SET.inputSchema).settings) as Record<string, { description: string }>)
  expect(about.coldGuardTokens!.description).toStartWith('In the menu: "chats from" under "Cold guard". ')
  expect(about.skipSmallTokens!.description).toStartWith('In the menu: "smaller than" under "Skip small chats". ')
  expect([about.coldGuardTokens!.description, about.skipSmallTokens!.description]).toEqual([expect.stringContaining('not skipSmallTokens'), expect.stringContaining('that is coldGuardTokens')])
  expect(SET.description).toContain('`tellTheUser`')
  const row = (args: Record<string, unknown>) => summary(parseSet(args) as SetChange, DEFAULTS, '~')
  expect(row({ settings: { coldGuard: false } })).toBe('all folders: Cold guard off for messages you type')
  expect(row({ session: { coldGuard: false } })).toBe('this session Cold guard off for messages you type')
  expect(row({ folder: { coldGuard: true } })).toBe('this folder (~): Cold guard on')
})

for (const [name, world] of [
  ['another folder', { folders: { [OTHER]: { coldSendUnanswered: 'send' } } }],
  ['another session', { record: { mine: { coldSendUnanswered: 'send' } } }],
] as [string, Peers][]) {
  test(`a change for all folders that loosens only ${name} needs an Allow too`, async ($: Engine, on: On) => {
    const { store, answers, asked } = await peers($, on, { ...world, settings: { coldSend: 'decide' } })
    answers.push(DENY)
    await call($, 'set', { settings: { coldSend: 'ask' } })
    expect([asked.length, stored(store).coldSend]).toEqual([1, 'decide'])
  })
}

test("a change for this folder that loosens only another session in it needs an Allow too", async ($: Engine, on: On) => {
  const { store, answers, asked } = await peers($, on, { peer: { root: HOME }, record: { mine: { coldSendUnanswered: 'send' } }, settings: { coldSend: 'decide' } })
  answers.push(DENY)
  await call($, 'set', { folder: { coldSend: 'ask' } })
  expect([asked.length, store.get('folders')]).toEqual([1, undefined])
})

test('/clear with the card open leaves the setting, and the new conversation is asked afresh', async ($: Engine, on: On) => {
  const { store, nextQuestion, answers, asked } = await peers($, on)
  answers.push(DENY)
  await call($, 'set', { settings: { coldGuardAgents: false } })
  const shown = nextQuestion()
  const set = call($, 'set', LOOSEN)
  await shown
  await $.session.end({ sessionId: 's1', reason: 'clear' } as never)
  await $.classic.SessionStart({ source: 'clear', session_id: 's1' } as never)
  expect((await set).deny).toContain('settings.coldSend stays as it was.')
  expect(stored(store).coldSend).toBe('ask')
  answers.push(DENY)
  await call($, 'set', { settings: { coldGuardAgents: false } })
  expect(asked).toHaveLength(3)
})

test('on a five-minute cache the card stays four minutes', async ($: Engine, on: On) => {
  const { clock, nextQuestion, asked } = await peers($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } })
  const shown = nextQuestion()
  const set = call($, 'set', LOOSEN)
  await shown
  expect(asked[0]).toContain("If you don't answer within 4m, it stays as it is.")
  await clock.advance(4 * M)
  expect((await set).deny).toContain("didn't answer")
})

test('an Allow the store takes only in part, and an error on the way, are told as they are', async ($: Engine, on: On) => {
  const { store, answers, refuseKey, holdGet } = await peers($, on)
  refuseKey('folders')
  answers.push(ALLOW)
  const r = JSON.parse((await call($, 'set', { settings: { coldSend: 'decide' }, folder: { coldGuardAgents: false } })).result as string)
  expect([r.changed, r.notChanged, stored(store).coldSend, store.get('folders')]).toEqual([['settings.coldSend'], ['folder.coldGuardAgents'], 'decide', undefined])
  expect(r.note).toStartWith("The user allowed this change, but cachebeat couldn't save this folder's agent messages")
  // the settings can't be read for the card's own words
  const broken = Promise.reject(new Error('unreadable'))
  broken.catch(() => undefined)
  void holdGet('folders', broken, 3)
  const failed = await call($, 'set', { settings: { coldSend: 'send' } })
  expect([failed.result, stored(store).coldSend]).toEqual([undefined, 'decide'])
})

test('only what the call itself changed is told as changed, whatever the person did while the card was open', async ($: Engine, on: On) => {
  const { nextQuestion, reply } = await peers($, on)
  const shown = nextQuestion()
  const set = call($, 'set', LOOSEN)
  await shown
  await cmd($, 'on')
  await cmd($, 'guard off')
  reply(DENY)
  expect((await set).deny).toStartWith('Nothing was changed. ')
})

test("a setting saved that this session has its own of is told, and state gives the session's own", async ($: Engine, on: On) => {
  await peers($, on)
  await cmd($, 'sending always')
  for (const scope of ['settings', 'folder']) {
    const r = JSON.parse((await call($, 'set', { [scope]: { coldSend: 'never' } })).result as string)
    expect([r.changed, r.shadowed]).toEqual([[`${scope}.coldSend`], ['coldSend']])
  }
  expect((await stateNow($)).settings.coldSend).toBe('send')
})

test('a change for this session alone that is not allowed names the commands, as the menu has no such scope', async ($: Engine, on: On) => {
  const { answers } = await peers($, on)
  answers.push({ afk: 60_000 })
  expect((await call($, 'set', { session: { coldSend: 'send' } })).deny).toContain("they can change it by typing /cachebeat sending or /cachebeat guard agents. Don't")
})

for (const [none, reads] of [['nobody', 'there was no one to ask in this session'], ['unseen', "they couldn't be asked"], ['unanswered', "didn't answer"], ['earlier', 'an earlier change'], ['moved', 'no longer fits']] as const) {
  test(`why a change wasn't made, for Claude: ${none}`, () => expect(notChanged([item('settings.coldSend', 'send')], none)).toContain(reads))
}

test('each way a card can end without an answer leaves the setting', () => {
  // `nobody` and `left` show live alone: under claude -p no question comes up, and an aborted turn's isn't read
  expect(WHY).toEqual({ esc: 'refused', unanswered: 'unanswered', unseen: 'unseen', nobody: 'nobody', settled: 'earlier', left: 'unanswered' })
})

test('with agent messages off too, the rows only they went by are hidden, and the one that turns them on stays', async ($: Engine, on: On) => {
  await peers($, on, { settings: { coldGuardAgents: false } })
  await call($, 'set', { settings: { coldGuard: false } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  expect(await Promise.all(['coldGuardTokens', 'coldGuardModel', 'coldGuardAgents'].map(async k => (await ui.find({ key: `row:${k}` })) !== undefined))).toEqual([false, false, true])
  await ui.unmount()
})
