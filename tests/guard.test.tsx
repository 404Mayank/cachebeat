// The cold guard: asking before a message goes to a cold cache, and Claude Code's auto-continue.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { coldOutcome } from '../hooks/guard'
import { clockText } from '../hooks/text'
import { IDLE } from '../hooks/scheduler'
import { AFK_CASES, ASK_COLD, ASK_MODEL, call, CHAT, cmd, coldSetup, CUT_NOTICE, cutLine, hintOf, HOME, M, move, NO_CUT, NO_NOTICE_STARTS, NOT_SENT, ok, on2, onSonnet, OPUS, SENT_COLD, SETTINGS_PANE, setup, stateNow, statusOf, step, submit, SWITCH, switchedSetup, turn, TYPED_BACK, usage } from './harness'

test('Notices on none: a send on a cold cache goes and is counted, unsaid', async ($: Engine, on: On) => {
  const { answers, sent, logs, toasts } = await coldSetup($, on, { settings: { notices: 'none' } })
  answers.push('Send')
  await submit($)
  expect(sent).toEqual(['go on'])
  expect([...logs, ...toasts]).toEqual([])
  expect((await stateNow($)).session.coldSends).toBe(1)
})

test('after /model the guard asks once, saying the model changed; the first message on the new model makes it warm again', async ($: Engine, on: On) => {
  const { questions, answers, sent, logs } = await switchedSetup($, on)
  answers.push('Send')
  expect((await submit($)).drop).toBe(undefined)
  expect([questions, sent]).toEqual([[ASK_MODEL], ['go on']])
  expect(logs.at(-1)).toBe('sent on a cold cache: cold since the model changed, 184k tokens cached again')
  await $.turn.complete(onSonnet) // the message's turn, on the new model
  expect((await stateNow($)).cache.state).toBe('warm')
  expect((await submit($)).drop).toBe(undefined)
  expect(questions).toHaveLength(1)
})

test('after /model, Don\'t send drops the message, saying the model changed', async ($: Engine, on: On) => {
  const { answers } = await switchedSetup($, on)
  answers.push("Don't send")
  expect((await submit($)).drop).toBe('cachebeat: not sent. The model changed, and sending caches 184k tokens again. Your message is back in the prompt: Enter asks again, or /cachebeat guard off stops asking.')
})

test('after /model with its toggle off, the guard doesn\'t ask, and the send is counted quietly', async ($: Engine, on: On) => {
  const { questions, sent, logs } = await switchedSetup($, on, { settings: { coldGuardModel: false } })
  const before = logs.length
  expect((await submit($)).drop).toBe(undefined)
  expect([questions, sent, logs.length]).toEqual([[], ['go on'], before])
  expect((await stateNow($)).session.coldSends).toBe(1)
})

test('after /model set to warm, once a beat wrote the new model\'s cache the guard doesn\'t ask', async ($: Engine, on: On) => {
  const { clock, questions, sent } = await switchedSetup($, on, { settings: { onModelSwitch: 'warm' }, fork: [{ ...ok, usage: usage(0, 184_000) }] })
  await cmd($, 'on')
  expect((await stateNow($)).cache).toMatchObject({ state: 'cold', coldBecause: 'model' }) // before the beat
  await clock.advance(IDLE)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', coldBecause: null })
  expect((await submit($)).drop).toBe(undefined)
  expect([questions, sent]).toEqual([[], ['go on']])
})

test('after /model, state, Status and /cachebeat say the cache is cold because the model changed; back on the first model it is warm', async ($: Engine, on: On) => {
  const { switchTo } = await switchedSetup($, on)
  expect((await stateNow($)).cache).toMatchObject({ state: 'cold', coldBecause: 'model', coldForMinutes: null, lastReadMinutesAgo: 10 })
  expect(await cmd($, '')).toBe('off · cache cold since the model changed')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await statusOf(ui)).Cache).toBe('cold since the model changed (1h lifetime, last read 10m ago)')
  await ui.unmount()
  switchTo(OPUS)
  await $.classic.PostModelSwitch({ ...SWITCH, from_model: 'claude-sonnet-5-5', to_model: OPUS })
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', coldBecause: null })
})

test('a /model landing while a request is on its way: the cache is the request\'s model\'s, so the guard asks after', async ($: Engine, on: On) => {
  const { clock, questions, answers, switchTo } = await setup($, on, { contextTokens: 184_000 })
  answers.push('Send')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'run the tests', turnId: 't2' })
  switchTo(SWITCH.to_model) // the session's model by the time the request on Opus is answered
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(10 * M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'cold', coldBecause: 'model' })
  await submit($)
  expect(questions).toEqual([ASK_MODEL])
})

test('a model id with a snapshot date or the 1M suffix is the same model: no ask', async ($: Engine, on: On) => {
  const { clock, questions, switchTo } = await setup($, on, { contextTokens: 184_000 })
  await $.turn.complete({ ...turn, usage: { ...turn.usage, model: `${OPUS}-20261001` } }) // the id the API reports
  switchTo(`${OPUS}[1m]`)
  await clock.advance(10 * M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', coldBecause: null })
  await submit($)
  expect(questions).toEqual([])
})

test('after /model and past the lifetime, the cache is cold for the time: said so, and asked even with after /model off', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await switchedSetup($, on, { settings: { coldGuardModel: false } })
  await clock.advance(3 * 60 * M + 4 * M) // read 3h 14m ago in all
  expect((await stateNow($)).cache).toMatchObject({ state: 'cold', coldBecause: 'time', coldForMinutes: 134 })
  expect(await cmd($, '')).toBe('off · cache cold for 2h 14m')
  answers.push('Send')
  await submit($)
  expect(questions).toEqual([ASK_COLD])
})

test('a cache known only from a resume hint, with no request seen on any model, is never cold for the model', async ($: Engine, on: On) => {
  const { switchTo, questions } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, contextTokens: 184_000 })
  await $.classic.SessionStart(hintOf(10 * 60))
  switchTo(SWITCH.to_model)
  await $.classic.PostModelSwitch(SWITCH)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', coldBecause: null })
  expect((await submit($)).drop).toBe(undefined)
  expect(questions).toEqual([])
})

test('cold and big: the question says how long it has been cold and the tokens; Send sends it, saying so', async ($: Engine, on: On) => {
  const { questions, answers, sent, logs } = await coldSetup($, on)
  answers.push('Send')
  expect((await submit($)).drop).toBe(undefined)
  expect([questions, sent]).toEqual([[ASK_COLD], ['go on']])
  expect(logs.at(-1)).toBe(SENT_COLD)
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends, session.coldSendTokens]).toEqual([1, 1, 184_000])
})

test("Don't send, free text, and a dismissal each drop the message, saying why; free text goes into the prompt with it", async ($: Engine, on: On) => {
  const { clock, questions, answers, sent, fills } = await coldSetup($, on)
  answers.push("Don't send", { deny: 'dismissed' }, 'send')
  expect((await submit($)).drop).toBe(NOT_SENT)
  expect((await submit($)).drop).toBe(NOT_SENT)
  expect((await submit($)).drop).toBe(TYPED_BACK)
  expect(fills).toEqual([]) // once Claude Code has put the message back
  await clock.advance(250)
  expect(fills).toEqual(['go on\nsend'])
  expect([questions.length, sent]).toEqual([3, []])
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends]).toEqual([3, 0])
})

// the dialog's own last two rows: text typed under 3 comes back as the answer, and 4 (Chat about this) is a refusal
// carrying Claude Code's note to the model. Under a send-after wait, neither is taken for the wait running out
test('typed text and Chat about this drop the message under if unanswered too', async ($: Engine, on: On) => {
  const { questions, answers, sent } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  answers.push('yes please', { deny: 'The user wants to clarify these questions.' })
  expect((await submit($)).drop).toBe(TYPED_BACK)
  expect((await submit($)).drop).toBe(NOT_SENT)
  expect([questions.length, sent]).toEqual([2, []])
})

test('a message sent while the question is open is dropped at once, with one dialog open', async ($: Engine, on: On) => {
  const { questions, sent, nextQuestion, reply } = await coldSetup($, on)
  const shown = nextQuestion()
  const first = submit($)
  await shown
  expect((await submit($)).drop).toBe('cachebeat: not sent. A question about the cold cache is open: answer it first. Your message is back in the prompt: Enter asks again, or /cachebeat guard off stops asking.')
  expect(questions.length).toBe(1)
  reply('Send')
  await first
  expect(sent).toEqual(['go on'])
})

test("unanswered, under the default (don't send), it is never sent, and the question closes at 5m so queued messages go on", async ($: Engine, on: On) => {
  const { clock, sent, questions, answers, nextQuestion } = await coldSetup($, on)
  const shown = nextQuestion()
  const first = submit($)
  await shown
  await clock.advance(5 * M - 1)
  expect(sent).toEqual([])
  await clock.advance(1)
  expect((await first).drop).toBe('cachebeat: not sent. The question went unanswered for 5m. Your message is back in the prompt: Enter asks again, or /cachebeat guard off stops asking.')
  expect(sent).toEqual([])
  answers.push('Send') // the question is closed: the next message is asked anew
  await submit($)
  expect([questions.length, sent]).toEqual([2, ['go on']])
})

test('unanswered, with if unanswered at 5m, it is sent at 5m and not before, saying so', async ($: Engine, on: On) => {
  const { clock, sent, logs, nextQuestion } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  const shown = nextQuestion()
  const first = submit($)
  await shown
  await clock.advance(4 * M)
  expect(sent).toEqual([])
  await clock.advance(1 * M)
  expect((await first).drop).toBe(undefined)
  expect(sent).toEqual(['go on'])
  expect(logs.at(-1)).toBe('sent on a cold cache after 5m unanswered: cold for 2h 19m, 184k tokens cached again') // read as it goes
})

test("an answer before the wait is up wins, and that question's timer closes no later one", async ($: Engine, on: On) => {
  const { clock, sent, nextQuestion, reply } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  let shown = nextQuestion()
  const first = submit($)
  await shown
  await clock.advance(3 * M)
  reply("Don't send")
  expect((await first).drop).toContain('not sent')
  shown = nextQuestion()
  const second = submit($) // asked at 3m: its own wait runs to 8m
  await shown
  await clock.advance(3 * M) // past the first question's 5m
  expect(sent).toEqual([])
  await clock.advance(2 * M)
  expect((await second).drop).toBe(undefined)
  expect(sent).toEqual(['go on'])
})

test("the guard's hook on AskUserQuestion passes every other question, the model's own among them", async ($: Engine, on: On) => {
  const { clock, answers, nextQuestion } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  const shown = nextQuestion()
  const first = submit($)
  await shown
  answers.push('Blue')
  const theirs = await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Which color?', header: 'Color', options: [{ label: 'Blue', description: '' }, { label: 'Red', description: '' }], multiSelect: false }] } as never)
  expect(JSON.stringify(theirs)).toContain('Blue')
  await clock.advance(5 * M)
  await first
})

test('a warm cache, an unknown one, a chat under the size, and a message typed mid-turn are not asked about', async ($: Engine, on: On) => {
  const { clock, questions, sent } = await setup($, on, { contextTokens: 184_000 })
  await submit($) // unknown: nothing read yet
  await $.turn.complete(turn)
  await clock.advance(50 * M)
  await submit($) // warm
  await clock.advance(3 * 60 * M)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await submit($, 'composer', { turnId: 't2' }) // typed over the running turn
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect([questions, sent.length]).toEqual([[], 3])
})

test('a chat under Cold guard\'s size is not asked about', async ($: Engine, on: On) => {
  const { questions, sent } = await coldSetup($, on, { contextTokens: 19_999 })
  await submit($)
  expect([questions, sent]).toEqual([[], ['go on']])
})

test('at the size exactly, it asks', async ($: Engine, on: On) => {
  const { questions, answers } = await coldSetup($, on, { contextTokens: 20_000 })
  answers.push('Send')
  await submit($)
  expect(questions.length).toBe(1)
})

test('a cache cold by its five-minute lifetime is asked about', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await setup($, on, { contextTokens: 184_000, env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.turn.complete(turn)
  await clock.advance(20 * M)
  answers.push('Send')
  await submit($)
  expect(questions).toEqual(['The cache has been cold for 15m, so this message caches 184k tokens again. Send it?'])
})

test('messages nobody can be asked about are sent, said and counted: claude -p, channels and the rest', async ($: Engine, on: On) => {
  const { questions, sent, logs } = await coldSetup($, on)
  const kinds = ['sdk', 'channel', 'slack-ping', 'unclassified', 'task-notification', 'peer', 'plugin']
  for (const kind of kinds) expect((await submit($, kind)).drop).toBe(undefined)
  expect([questions, sent.length]).toEqual([[], kinds.length])
  expect(logs.filter(l => l === SENT_COLD).length).toBe(kinds.length)
  expect((await stateNow($)).session.coldSends).toBe(kinds.length)
})

test('a Remote Control message is asked about like the terminal\'s: Send sends it, Don\'t send drops it', async ($: Engine, on: On) => {
  const { questions, answers, sent, logs } = await coldSetup($, on)
  answers.push('Send', "Don't send")
  expect((await submit($, 'bridge')).drop).toBe(undefined)
  expect((await submit($, 'bridge')).drop).toBe(NOT_SENT)
  expect([questions, sent]).toEqual([[ASK_COLD, ASK_COLD], ['go on']])
  expect(logs.filter(l => l === SENT_COLD).length).toBe(1)
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends]).toEqual([2, 1])
})

test('the guard off for all folders and on for the session asks; on for all folders and off for the session sends', async ($: Engine, on: On) => {
  const { questions, answers, sent, logs } = await coldSetup($, on, { settings: { coldGuard: false } })
  await submit($)
  expect(questions.length).toBe(0)
  expect(await cmd($, 'guard on')).toBe('this session: Cold guard on')
  answers.push('Send')
  await submit($)
  expect(questions.length).toBe(1)
  expect(await cmd($, 'guard')).toBe('Cold guard on (this session) · agent messages on (all folders) · usage: /cachebeat guard on|off|reset · guard agents on|off|reset')
  await call($, 'set', { session: { coldGuard: null } })
  expect((await stateNow($)).session).toMatchObject({ coldGuard: false, coldGuardFrom: 'settings' })
  await call($, 'set', { settings: { coldGuard: true } })
  await cmd($, 'guard off')
  await submit($)
  expect([questions.length, sent.length]).toEqual([1, 3])
  expect(logs.filter(l => l === SENT_COLD).length).toBe(1) // a guard that's off says nothing
})

test("this folder's own if unanswered applies", async ($: Engine, on: On) => {
  const { clock, sent, nextQuestion } = await coldSetup($, on, { folders: { [HOME]: { coldGuardUnanswered: 2 } } })
  const shown = nextQuestion()
  const first = submit($)
  await shown
  await clock.advance(2 * M)
  await first
  expect(sent).toEqual(['go on'])
})

// Claude Code's auto-continue (askUserQuestionTimeout, CLAUDE_AFK_TIMEOUT_MS) closes the question with no answers and its time

// its timeout counts only while nobody is at the terminal, so the question can be open longer: the time said is the time it was open
test("Claude Code's auto-continue sends the message under if unanswered, saying how long it was open", async ($: Engine, on: On) => {
  const { clock, sent, logs, nextQuestion, reply } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  const shown = nextQuestion()
  const first = submit($)
  await shown
  await clock.advance(3 * M)
  reply({ afk: 60_000 })
  expect((await first).drop).toBe(undefined)
  expect(sent).toEqual(['go on'])
  expect(logs.at(-1)).toBe("sent on a cold cache after 3m unanswered, at Claude Code's auto-continue: cold for 2h 17m, 184k tokens cached again")
})

test("Claude Code's auto-continue drops the message under don't send, as unanswered, saying how long it was open", async ($: Engine, on: On) => {
  const { clock, sent, nextQuestion, reply } = await coldSetup($, on)
  const shown = nextQuestion()
  const first = submit($)
  await shown
  await clock.advance(90_000)
  reply({ afk: 30_000 })
  expect((await first).drop).toBe("cachebeat: not sent. The question went unanswered for 90s, when Claude Code's auto-continue closed it. Your message is back in the prompt: Enter asks again, or /cachebeat guard off stops asking.")
  expect(sent).toEqual([])
})

test("an answer typed by Claude Code's auto-continue still decides", async ($: Engine, on: On) => {
  const { answers, sent } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  answers.push({ afk: 60_000, typed: 'later' }, { afk: 60_000, typed: 'Send' })
  expect((await submit($)).drop).toBe(TYPED_BACK)
  expect(sent).toEqual([])
  await call($, 'set', { settings: { coldGuardUnanswered: 'drop' } })
  expect((await submit($)).drop).toBe(undefined)
  expect(sent).toEqual(['go on'])
})

test("the auto-continue's time belongs to its question: the next one, unanswered, waits for the guard's own timer", async ($: Engine, on: On) => {
  const { clock, answers, sent, logs, nextQuestion } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  answers.push({ afk: 60_000 })
  await submit($)
  const shown = nextQuestion()
  const second = submit($)
  await shown
  await clock.advance(5 * M)
  expect((await second).drop).toBe(undefined)
  expect(sent).toEqual(['go on', 'go on'])
  expect(logs.at(-1)).toMatch(/^sent on a cold cache after 5m unanswered: /)
})

test("the pane says under if unanswered when Claude Code's auto-continue cuts its wait short", async ($: Engine, on: On) => {
  await setup($, on, { settings: { coldGuardUnanswered: 5 }, sources: { user: { askUserQuestionTimeout: '60s' } } })
  expect(await cutLine($)).toBe("cut to 60s by Claude Code's auto-continue")
})
for (const [name, world] of NO_CUT) {
  test(`the pane says nothing under if unanswered: ${name}`, async ($: Engine, on: On) => {
    await setup($, on, world)
    expect(await cutLine($)).toBe(undefined)
  })
}

test("the pane says under wait for me when Claude Code's auto-continue cuts it short", async ($: Engine, on: On) => {
  await setup($, on, { sources: { user: { askUserQuestionTimeout: '60s' } } })
  expect(await cutLine($, 'wait for me')).toBe("cut to 60s by Claude Code's auto-continue")
  await cmd($, 'sending wait 1m')
  expect(await cutLine($, 'wait for me')).toBe(undefined) // no longer than the wait
})

test("a session's start says once when Claude Code's auto-continue cuts the guard's wait short; a reload doesn't say it again", async ($: Engine, on: On) => {
  const { logs, start } = await setup($, on, { settings: { coldGuardUnanswered: 5 }, env: { CLAUDE_AFK_TIMEOUT_MS: '30000' } })
  expect(logs.filter(l => l === CUT_NOTICE).length).toBe(1)
  await start() // the hooks module reloaded
  expect(logs.filter(l => l === CUT_NOTICE).length).toBe(1)
})

test('Auto-continue warning off keeps the notice back, and the pane still says it', async ($: Engine, on: On) => {
  const off = await setup($, on, { settings: { coldGuardUnanswered: 5, autoContinueWarning: false }, env: { CLAUDE_AFK_TIMEOUT_MS: '30000' } })
  expect(off.logs.some(l => l.includes('auto-continue'))).toBe(false)
  expect(await cutLine($)).toBe("cut to 30s by Claude Code's auto-continue") // the pane says it all the same
})

test('the notice is not said with the guard off', async ($: Engine, on: On) => {
  const guardOff = await setup($, on, { settings: { coldGuardUnanswered: 5, coldGuard: false }, env: { CLAUDE_AFK_TIMEOUT_MS: '30000' } })
  expect(guardOff.logs.some(l => l.includes('auto-continue'))).toBe(false)
})
for (const [name, how] of NO_NOTICE_STARTS) {
  test(`the notice is not said at the start of ${name}`, async ($: Engine, on: On) => {
    const { logs } = await setup($, on, { isStartLeft: true, settings: { coldGuardUnanswered: 5 }, env: { CLAUDE_AFK_TIMEOUT_MS: '30000' } })
    await $.session.start({ cwd: '/', ...how })
    expect(logs.some(l => l.includes('auto-continue'))).toBe(false)
  })
}

test('the notice goes as Notices says: a toast', async ($: Engine, on: On) => {
  const { logs, toasts } = await setup($, on, { settings: { coldGuardUnanswered: 5, notices: 'toast' }, env: { CLAUDE_AFK_TIMEOUT_MS: '30000' } })
  expect([logs.some(l => l.includes('auto-continue')), toasts]).toEqual([false, [`cachebeat ${CUT_NOTICE}`]])
})
for (const [name, world, after] of AFK_CASES) {
  test(`the auto-continue's time is read as Claude Code reads it: ${name}`, async ($: Engine, on: On) => {
    const { logs } = await setup($, on, { ...world, settings: { coldGuardUnanswered: 5 } })
    expect(logs.find(l => l.includes('auto-continue'))?.match(/^Claude Code's (\S+) auto-continue/)?.[1] ?? null).toBe(after)
  })
}

test("a resumed conversation's first message is asked about when the resume hint says the cache is cold", async ($: Engine, on: On) => {
  const { questions, answers } = await setup($, on, { contextTokens: 184_000, chat: CHAT })
  await $.classic.SessionStart(hintOf(3 * 3600 + 14 * 60))
  answers.push("Don't send")
  expect((await submit($)).drop).toBe(NOT_SENT)
  expect(questions).toEqual([ASK_COLD])
})

test('the guard fails open: a message is sent when the cache cannot be read', async ($: Engine, on: On) => {
  const { questions, sent, breakUsage } = await coldSetup($, on)
  breakUsage()
  expect((await submit($)).drop).toBe(undefined)
  expect([questions, sent]).toEqual([[], ['go on']])
})

test("this session's own Cold guard is kept across /clear, recorded, and restored by /resume", async ($: Engine, on: On) => {
  const { store } = await setup($, on, { stored: { 'session:s2': { ...on2, guard: false } } })
  await cmd($, 'guard on')
  expect(store.get('session:s1')).toMatchObject({ guard: true })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect((await stateNow($)).session).toMatchObject({ coldGuard: true, coldGuardFrom: 'session' })
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  expect((await stateNow($)).session).toMatchObject({ coldGuard: false, coldGuardFrom: 'session' })
})

test("the menu's Cold guard row shows this session's own, and r drops it", async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'guard off')
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).toContain('off · this session')
  await move($, 'row:coldGuard')
  expect((await ui.find({ key: 'resetRow' }))?.text).toBe('follow the setting in this session')
  await ui.press({ key: 'resetRow' })
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).not.toContain('this session')
  expect((await stateNow($)).session.coldGuard).toBe(true)
  await ui.unmount()
})

test('set takes session.coldGuard as true, false or null, and refuses anything else', async ($: Engine, on: On) => {
  await setup($, on)
  const r = JSON.parse((await call($, 'set', { session: { coldGuard: false } })).result as string)
  expect(r.changed).toEqual(['session.coldGuard'])
  expect((await call($, 'set', { session: { coldGuard: 'no' } })).deny).toBe('nothing changed: session.coldGuard takes true, false or null, not "no"')
})

test('a message carrying a turn cachebeat did not see start (loaded mid-turn) is not asked about', async ($: Engine, on: On) => {
  const { questions, sent } = await coldSetup($, on)
  await submit($, 'composer', { turnId: 'unseen' })
  expect([questions, sent]).toEqual([[], ['go on']])
})

test('a message raised while a turn runs, without its turn named, is not asked about', async ($: Engine, on: On) => {
  const { questions, sent } = await coldSetup($, on)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await submit($)
  expect([questions, sent]).toEqual([[], ['go on']])
  await $.turn.complete({ ...turn, turnId: 't2' })
})

test('Cold guard turned off in another session applies to the next message here', async ($: Engine, on: On) => {
  const { questions, sent, store } = await coldSetup($, on)
  store.set('settings', { coldGuard: false }) // another session's change
  await submit($)
  expect([questions, sent]).toEqual([[], ['go on']])
})

// the review of step 5

test('the cold guard decides by the answer first: any answer wins over its timer; with none, send after sends and don\'t send\'s ceiling drops', () => {
  expect([coldOutcome('Send', null, 'drop'), coldOutcome('Send', 'wait', 5), coldOutcome('Send', 'ceiling', 'drop')]).toEqual(['send', 'send', 'send'])
  expect([coldOutcome('Sure', null, 5), coldOutcome('Send it', null, 5)]).toEqual(['drop', 'drop']) // free text: only the label sends
  expect([coldOutcome("Don't send", 'wait', 5), coldOutcome('later', 'wait', 5)]).toEqual(['drop', 'drop']) // answered as the wait ran out
  expect([coldOutcome(null, 'wait', 5), coldOutcome(null, null, 5), coldOutcome(null, null, 'drop')]).toEqual(['send-unanswered', 'drop', 'drop'])
  expect(coldOutcome(null, 'ceiling', 'drop')).toBe('drop-unanswered') // don't send's question closed at its ceiling
  expect([coldOutcome(null, 'left', 5), coldOutcome('Send', 'left', 5)]).toEqual(['drop-left', 'send']) // closed by /clear or /resume
  // Claude Code's auto-continue closed it: the wait ran out, sooner; an answer typed by then still decides
  expect([coldOutcome(null, 'afk', 5), coldOutcome(null, 'afk', 'drop')]).toEqual(['send-unanswered', 'drop-unanswered'])
  expect([coldOutcome('Send', 'afk', 'drop'), coldOutcome('later', 'afk', 5)]).toEqual(['send', 'drop'])
})

test('setting off, session on: the row shows both, its sub-rows show, and Enter visibly flips the setting', async ($: Engine, on: On) => {
  await setup($, on, { settings: { coldGuard: false } })
  await cmd($, 'guard on')
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).toContain('on · this session only')
  expect(await ui.find({ key: 'row:coldGuardTokens' })).toBeTruthy()
  expect(await ui.find({ key: 'row:coldGuardUnanswered' })).toBeTruthy()
  await move($, 'row:coldGuard')
  expect(await ui.find({ type: 'Text', text: /The settings say off\.$/ })).toBeDefined() // the help says what the settings say
  await ui.press({ key: 'row:coldGuard' })
  expect((await stateNow($)).settings.coldGuard).toBe(true)
  expect(await ui.find({ type: 'Text', text: /The settings say on\.$/ })).toBeDefined()
  await ui.unmount()
})

test('bare /cachebeat says the cache: cold for how long, on or off', async ($: Engine, on: On) => {
  const { questions } = await coldSetup($, on)
  expect(await cmd($, '')).toBe('off · cache cold for 2h 14m')
  await cmd($, 'on')
  expect(await cmd($, '')).toContain('· cache cold for 2h 14m')
  expect(questions).toEqual([])
})

test('a question open as the conversation changes is closed, its message dropped, and the next is asked', async ($: Engine, on: On) => {
  const { clock, questions, answers, sent, nextQuestion } = await coldSetup($, on)
  const shown = nextQuestion()
  const first = submit($)
  await shown
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect((await first).drop).toBe('cachebeat: not sent. The conversation changed: send it again.')
  await $.turn.complete(turn)
  await clock.advance(3 * 60 * M + 14 * M)
  answers.push('Send')
  await submit($)
  expect([questions.length, sent]).toEqual([2, ['go on']])
})

test('a cache warmed while the question was open is sent as any message is: not counted, not said', async ($: Engine, on: On) => {
  const { sent, logs, nextQuestion, reply } = await coldSetup($, on)
  const shown = nextQuestion()
  const first = submit($)
  await shown
  await $.turn.start({ text: 'from elsewhere', turnId: 't2' }) // a turn begun meanwhile, as a message from another origin starts
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  reply('Send')
  expect((await first).drop).toBe(undefined)
  expect(sent).toEqual(['go on'])
  expect(logs.some(l => l.startsWith('sent on a cold cache'))).toBe(false)
  expect((await stateNow($)).session.coldSends).toBe(0)
})

// ---- 0.12.0: the question names cachebeat and when it acts by itself, offers to keep warm, and leaves /model to Claude Code ----

test('the question starts with cachebeat and says the clock time it acts at unanswered', async ($: Engine, on: On) => {
  const { clock, asked, answers } = await coldSetup($, on)
  answers.push("Don't send")
  const at = clockText(clock.now() + 5 * M, clock.now())
  await submit($)
  expect(asked[0]).toBe(`cachebeat: ${ASK_COLD.replace(' Send it?', '')} Unanswered, it isn't sent, and this closes at ${at}. Send it?`)
})

test('under a send-after wait the question says when it sends', async ($: Engine, on: On) => {
  const { clock, asked, answers } = await coldSetup($, on, { settings: { coldGuardUnanswered: 2 } })
  answers.push("Don't send")
  const at = clockText(clock.now() + 2 * M, clock.now())
  await submit($)
  expect(asked[0]).toContain(`Unanswered, it's sent at ${at}. Send it?`)
})

test('with beating off, Send and keep warm sends and turns beating on for this session; with it on, it is not offered', async ($: Engine, on: On) => {
  const { answers, sent, offered } = await coldSetup($, on)
  answers.push('Send and keep warm', "Don't send")
  expect((await submit($)).drop).toBe(undefined)
  expect(sent).toEqual(['go on'])
  expect((await stateNow($)).session.enabled).toBe(true)
  expect(offered[0]).toEqual(['Send', 'Send and keep warm', "Don't send"])
})

test('with beating on, the question offers Send and Don\'t send', async ($: Engine, on: On) => {
  const { answers, offered } = await coldSetup($, on)
  await cmd($, 'on')
  answers.push("Don't send")
  await submit($)
  expect(offered[0]).toEqual(['Send', "Don't send"])
})

test("after a /model switch Claude Code asked about (a warm cache, the person's own switch), the guard doesn't ask again", async ($: Engine, on: On) => {
  const { questions, sent, switchTo, clock } = await setup($, on, { contextTokens: 184_000 })
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  await $.classic.PreModelSwitch(SWITCH)
  switchTo(SWITCH.to_model)
  await $.classic.PostModelSwitch(SWITCH)
  expect((await submit($)).drop).toBe(undefined)
  expect([questions, sent]).toEqual([[], ['go on']])
})

for (const [what, pre] of [['a switch from Remote Control or the SDK', { ...SWITCH, source: 'sdk' }], ['a switch made on a cold cache', { ...SWITCH, prompt_cache_warm: false }]] as const) {
  test(`after ${what}, which Claude Code didn't ask about, the guard still asks`, async ($: Engine, on: On) => {
    const { questions, answers, switchTo, clock } = await setup($, on, { contextTokens: 184_000 })
    await $.turn.complete(turn)
    await clock.advance(10 * M)
    await $.classic.PreModelSwitch(pre)
    switchTo(SWITCH.to_model)
    await $.classic.PostModelSwitch(SWITCH)
    answers.push("Don't send")
    await submit($)
    expect(questions).toEqual([ASK_MODEL])
  })
}

test('a switch Claude Code asked about that was declined leaves the guard as it was', async ($: Engine, on: On) => {
  const { questions, answers } = await coldSetup($, on)
  await $.classic.PreModelSwitch(SWITCH) // asked, then declined: the model stays
  answers.push("Don't send")
  await submit($)
  expect(questions).toEqual([ASK_COLD])
})

test('the question counts the tokens Claude Code says the next request caches again, where it says', async ($: Engine, on: On) => {
  const { questions, answers } = await coldSetup($, on, { promptCache: { ttl: '1h', recacheTokens: 201_000 } as never })
  answers.push("Don't send")
  await submit($)
  expect(questions).toEqual([ASK_COLD.replace('184k', '201k')])
})

test('the question names the cause Claude Code gave the latest miss, where it is more than the expiry', async ($: Engine, on: On) => {
  const { questions, answers } = await coldSetup($, on, { promptCache: { ttl: '1h', lastMissCauses: ['likely_server_side'] } as never })
  answers.push("Don't send")
  await submit($)
  expect(questions[0]).toStartWith('The cache has been cold for 2h 14m (last miss: evicted by the server), so this message caches')
})

test('Status shows the latest miss\'s cause in a row of its own, when Claude Code gave one', async ($: Engine, on: On) => {
  await coldSetup($, on, { promptCache: { ttl: '1h', lastMissCauses: ['tools_changed'] } as never })
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await statusOf(ui))['Last miss']).toBe('the prompt changed: the tools')
  await ui.unmount()
})
