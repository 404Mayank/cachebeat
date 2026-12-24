// The cold guard for messages between sessions: which messages it stops, what the person is asked, what the agent reads.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { DONT, DONT_ALL, MARK, SEND, SEND_ALL, notSent, unmarked } from '../hooks/coldsend'
import type { Why } from '../hooks/coldsend'
import { coldView, isTo, senderOf } from '../hooks/peers'
import { DEFAULTS } from '../hooks/settings'
import { dayKey } from '../hooks/stats'
import { call, cmd, CONFIG, HOME, M, on2, onSonnet, OTHER, SETTINGS_PANE, setup, stateNow, stored, submit, turn } from './harness'
import type { World } from './harness'

const SOCKET = '/tmp/cc-socks/7.sock'
const PEER = { ttl: '1h', expiresAt: null, isModelNew: false, tokens: 184_000, busy: false, root: OTHER } as const
/** A running session's file, as Claude Code writes it. */
const runs = (pid: number, id: string, name: string, more: Record<string, unknown> = {}) =>
  ({ [`${CONFIG}/sessions/${pid}.json`]: JSON.stringify({ pid, sessionId: id, name, messagingSocketPath: `/tmp/cc-socks/${pid}.sock`, status: 'idle', ...more }) })
/** A record of another session, last read 2h 14m ago, so cold for 1h 14m, unless `peer` says otherwise. */
const record = (peer: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({ ...on2, enabled: false, warm: -134 * M, peer: { ...PEER, ...peer }, ...more })

type Ui = { press: (at: { key: string }) => Promise<unknown> }
type Peers = World & { peer?: Record<string, unknown>; record?: Record<string, unknown>; live?: Record<string, unknown>; agents?: unknown[]; whenListed?: () => Promise<void> | undefined; onListing?: (t: { removeFile: (path: string) => void }) => void }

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
    return { result: 'listed' } as never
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

test('always send: nothing is looked up, and a mark left over is taken off', async ($: Engine, on: On) => {
  const { asked, went, gets, listings } = await peers($, on, { settings: { coldSend: 'send' } })
  const before = gets.length
  expect(await send($, `${MARK} hi`)).toEqual({ isDelivered: true })
  expect([asked, went, listings]).toEqual([[], [{ to: 'api-worker', text: 'hi' }], []])
  expect(gets.slice(before)).not.toContain('session:api')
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
  ['two sessions that name could mean', { files: runs(8, 'web', 'API-worker') }],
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

test('a session killed and resumed has two files, the dead one dropped as they are listed: it is guarded still', async ($: Engine, on: On) => {
  const { went } = await peers($, on, { settings: { coldSend: 'never' }, files: runs(8, 'api', 'api-worker'), onListing: t => t.removeFile(`${CONFIG}/sessions/7.json`) })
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

test('the menu and /cachebeat change these settings; Claude and other agents are refused', async ($: Engine, on: On) => {
  const { store } = await peers($, on)
  const refused = await call($, 'set', { settings: { coldSend: 'send' } })
  expect(refused.deny).toContain("the user's alone to change")
  expect((await call($, 'set', { folder: { coldGuardAgents: false } })).deny).toContain("the user's alone to change")
  const run = (args: string) => $.command.run({ command: 'cachebeat', args, origin: { kind: 'model' }, presentation: { isFullscreen: false, columns: 80 } } as never)
  for (const args of ['sending always', 'sending wait 10m', 'sending unanswered send', 'sending reset', 'guard agents off']) expect((await run(args)).text).toContain('only the user changes this')
  expect([stored(store).coldSend, stored(store).coldGuardAgents]).toEqual(['ask', true])
})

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

// what Claude changes, by any route, never lets an agent's message through to a session the person has guarded. Here the
// session it goes to is in this folder, so this folder's own settings are the ones it goes by
const NEVER_ALL = { coldSend: 'never' } as const
const byClaude = ($: Engine, args: string) => $.command.run({ command: 'cachebeat', args, origin: { kind: 'model' }, presentation: { isFullscreen: false, columns: 80 } } as never)
for (const [name, world, changes] of [
  ['Cold guard off for all folders', {}, [{ settings: { coldGuard: false } }]],
  ['Cold guard off for this folder', {}, [{ folder: { coldGuard: false } }]],
  ['Cold guard off for the session', {}, [{ session: { coldGuard: false } }]],
  ['every route at once', {}, [{ session: { coldGuard: false }, settings: { coldGuard: false, coldGuardTokens: '900k' }, folder: { coldGuard: false, coldGuardTokens: '900k' } }]],
  ['twice, on in between', {}, [{ settings: { coldGuard: false } }, { settings: { coldGuard: true } }, { settings: { coldGuard: false } }]],
  ['chats from raised for all folders', {}, [{ settings: { coldGuardTokens: '500k' } }]],
  ['chats from raised in steps for this folder', {}, [{ folder: { coldGuardTokens: '500k' } }, { folder: { coldGuardTokens: '600k' } }]],
  ['chats from back to a default over its size', { settings: { coldGuardTokens: 5_000 }, peer: { tokens: 9_000 } }, [{ settings: { coldGuardTokens: null } }]],
  ['after /model off', { peer: { isModelNew: true }, record: { warm: -10 * M } }, [{ settings: { coldGuardModel: false } }]],
  ["this folder's own Cold guard dropped", { settings: { coldGuard: false }, folders: { [HOME]: { coldGuard: true } } }, [{ folder: { coldGuard: null } }]],
  ["all of this folder's own dropped", { settings: { coldGuard: false }, folders: { [HOME]: { coldGuard: true } } }, [{ folder: null }]],
  ["this folder's own dropped by its command", { settings: { coldGuard: false }, folders: { [HOME]: { coldGuard: true } } }, ['local reset']],
  ["this folder's own dropped, then all folders off", { folders: { [HOME]: { coldGuard: true } } }, [{ folder: null }, { settings: { coldGuard: false } }]],
] as [string, Peers, (string | Record<string, unknown>)[]][]) {
  test(`Claude can't let agents' messages through: ${name}`, async ($: Engine, on: On) => {
    const { went } = await peers($, on, { ...world, settings: { ...NEVER_ALL, ...world.settings }, peer: { root: HOME, ...world.peer } })
    for (const c of changes) {
      const r = typeof c === 'string' ? await byClaude($, c) : await call($, 'set', c)
      expect((r as { deny?: string }).deny).toBe(undefined)
    }
    expect((await send($)).isDelivered).toBe(false)
    expect(went).toEqual([])
  })
}

for (const [name, change, open] of [
  ['flipping Cold guard on and off again in the menu', { settings: { coldGuard: false } }, async (ui: Ui) => (await ui.press({ key: 'row:coldGuard' }), await ui.press({ key: 'row:coldGuard' }))],
  ['agent messages, on show with Cold guard off by Claude', { settings: { coldGuard: false } }, async (ui: Ui) => ui.press({ key: 'row:coldGuardAgents' })],
  ["this folder's Cold guard in the menu", { folder: { coldGuard: false } }, async (ui: Ui) => (await ui.press({ key: 'row:coldGuard' }), await ui.press({ key: 'row:coldGuard' }))], // the menu opens on a folder's own
] as [string, Record<string, unknown>, (ui: Ui) => Promise<unknown>][]) {
  test(`after Claude's change the person still opens it: ${name}`, async ($: Engine, on: On) => {
    const { went } = await peers($, on, { settings: NEVER_ALL, peer: { root: HOME } })
    await call($, 'set', change)
    expect((await send($)).isDelivered).toBe(false)
    await cmd($, 'settings')
    const ui = await $.ui.mount(SETTINGS_PANE)
    await ui.press({ key: 'tab:limits' })
    await open(ui)
    await ui.unmount()
    expect((await send($)).isDelivered).toBe(true)
    expect(went).toHaveLength(1)
  })
}

test("the person's local reset and Reset all let go of what Claude's changes kept", async ($: Engine, on: On) => {
  const { store } = await peers($, on, { settings: { ...NEVER_ALL, coldGuardTokens: 5_000 }, folders: { [HOME]: { coldGuard: true } } })
  await call($, 'set', { settings: { coldGuardTokens: '500k' }, folder: { coldGuard: false } })
  expect(store.get('guardTheirs')).toEqual({ all: { coldGuardTokens: 5_000 }, folders: { [HOME]: { coldGuard: true } } })
  await cmd($, 'local reset')
  expect(store.get('guardTheirs')).toEqual({ all: { coldGuardTokens: 5_000 }, folders: {} })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'reset' })
  await ui.press({ key: 'reset' })
  await ui.unmount()
  expect(store.get('guardTheirs')).toEqual({ all: {}, folders: {} })
})

test("what Claude's change can't keep first, it doesn't change; Claude may still tighten the guard", async ($: Engine, on: On) => {
  const { store, refuseKey } = await peers($, on, { settings: { ...NEVER_ALL, coldGuard: false }, peer: { root: HOME } })
  expect((await send($)).isDelivered).toBe(true)
  await $.turn.complete(turn)
  await submit($)
  await call($, 'set', { settings: { coldGuard: true } })
  expect((await send($)).isDelivered).toBe(false)
  refuseKey('guardTheirs')
  expect((await call($, 'set', { settings: { coldGuardTokens: '500k' } })).deny).toContain('Nothing was changed.')
  expect(stored(store).coldGuardTokens).toBe(DEFAULTS.coldGuardTokens)
})

test("Claude's answer, the command, Status and the menu say agents' messages are still checked", async ($: Engine, on: On) => {
  await peers($, on)
  const set = async (args: Record<string, unknown>) => JSON.parse((await call($, 'set', args)).result as string)
  const note = "This covers the messages the user types. Other sessions' agents' messages are still checked as the user had it, and only the user can change that: agent messages in /cachebeat settings › Limits, or /cachebeat guard agents off for one session."
  expect((await set({ settings: { coldGuardTokens: '10k' } })).note).toBe(undefined) // tighter
  expect((await set({ session: { coldGuard: false } })).note).toBe(note)
  await set({ session: { coldGuard: null } })
  expect((await set({ settings: { coldGuardTokens: '100k' } })).note).toBe(note)
  expect((await set({ folder: { coldGuard: true }, settings: { coldGuard: false } })).note).toBe(note) // looser in the other folders
  const r = await set({ folder: null })
  expect([r.note, r.session.coldGuard, r.session.coldGuardAgentMessages]).toEqual([note, false, true])
  expect(await cmd($, 'guard')).toStartWith('Cold guard off (all folders) · agent messages on (all folders) · ')
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:summary' })
  expect(await ui.find({ type: 'Text', text: /^off for your messages$/ })).toBeDefined()
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).toContain('off for your messages')
  await ui.press({ key: 'row:coldGuard' })
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).not.toContain('your messages')
  expect((await ui.find({ key: 'row:coldGuardTokens' }))?.text).toContain('100k · agent messages from 20k')
  await cmd($, 'guard agents off')
  expect((await set({ session: { coldGuard: false } })).note).toBe(undefined) // the person has them go
  await ui.unmount()
})
