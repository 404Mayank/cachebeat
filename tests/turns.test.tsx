// The main turn and /rewind: mid-turn beats, requests that cache anew, and the conversation's ending.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { IDLE } from '../hooks/scheduler'
import { FIRST_TURN } from '../hooks/runtime'
import { DEFAULTS } from '../hooks/settings'
import { CHAT, cmd, draw, HINT, M, ok, on2, row, said, SETTINGS_PANE, setup, stateNow, statusOf, step, turn, usage } from './harness'

test('a beat is tagged, so a request log tells it from the user\'s messages', async ($: Engine, on: On) => {
  const { clock, prompts } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(prompts).toEqual(['[cachebeat] Automated prompt cache keep-alive, not a message from the user. Your whole reply is "." (one period), at once: no task, no tool, no reasoning.'])
})

test('after /rewind, beats wait for the next turn instead of warming the conversation as it was', async ($: Engine, on: On) => {
  const { clock, forks, logs, rewind, talk } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  talk('long question')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M]) // beats keep warm what the turn sent
  rewind(2) // /rewind to before the last question: no event says so
  await clock.advance(3 * M)
  expect(forks).toHaveLength(1) // the beat would re-send the conversation from before the rewind
  expect(logs).toContain('beats wait for your next message: the conversation was rewound')
  talk('another question')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toHaveLength(2) // the next turn sends the rewound conversation, and beats follow it
})

// a /rewind that leaves the conversation as long as it was: only the hash of its last messages tells it
for (const [what, before, after] of [
  ['the last question asked again, differently', [['user', 'long question'], ['assistant', 'ok']], [['user', 'other question'], ['assistant', 'ok']]],
  // joined plainly, role then text, both read `useraassistantbassistant`
  ['parts that would run together joined plainly', [['user', 'aassistantb'], ['assistant', '']], [['user', 'a'], ['assistant', 'bassistant']]],
  ['the same words, the roles swapped', [['user', 'x'], ['assistant', 'y']], [['assistant', 'x'], ['user', 'y']]],
  ['one character apart, after quotes and newlines', [['user', 'say "hi"\n:'], ['assistant', 'ok']], [['user', 'say "hi"\n;'], ['assistant', 'ok']]],
] as const) {
  test(`a /rewind to an ending as long as the last is still a rewind: ${what}`, async ($: Engine, on: On) => {
    const { clock, forks, logs, rewind, add } = await setup($, on, { settings: { interval: 3 } })
    await cmd($, 'on')
    for (const [role, text] of before) add(role, text)
    await $.turn.complete(turn)
    await clock.advance(3 * M)
    expect(forks).toEqual([3 * M])
    rewind(before.length)
    for (const [role, text] of after) add(role, text)
    await clock.advance(3 * M)
    expect(forks).toEqual([3 * M])
    expect(logs).toContain('beats wait for your next message: the conversation was rewound')
  })
}

test('an ending of any text (quotes, backslashes, colons, newlines, emoji, a long answer) is not misread as a rewind', async ($: Engine, on: On) => {
  const { clock, forks, logs, add } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  add('user', 'path C:\\x: "quoted" \\" \n\t next: 🎉 \u2028 end')
  add('assistant', `${'long answer: '.repeat(10_000)}\u0000-free`)
  await $.turn.complete(turn)
  await clock.advance(9 * M)
  expect(forks).toEqual([3 * M, 6 * M, 9 * M])
  expect(logs.some(l => l.includes('rewound'))).toBe(false)
})

test('an ending saved before a reload still tells a /rewind after it', async ($: Engine, on: On) => {
  const { clock, forks, logs, rewind, talk } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  talk('question')
  await $.turn.complete(turn)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true }) // a reload keeps the ending
  rewind(2)
  talk('asked again')
  await clock.advance(3 * M)
  expect(forks).toEqual([])
  expect(logs).toContain('beats wait for your next message: the conversation was rewound')
})

for (const tail of ['t2:abc:1x', 't2:5:', 't2:-1:1x', 't2:2.5:1x', '', 'garbage', '2:1x2y3z']) {
  test(`an ending that doesn't read (${JSON.stringify(tail)}) is no rewind, and beats go on`, async ($: Engine, on: On) => {
    let isPlanted = false
    on('state.get', async (_$, e, next) => {
      const r = (await next(e)) as { value: { version: number; value?: { tail?: string | null } } }
      const saved = r.value.value
      return (isPlanted && e.key === 'saved' && saved?.tail ? { ...r, value: { ...r.value, value: { ...saved, tail } } } : r) as never
    })
    const { clock, forks, logs, talk } = await setup($, on, { settings: { interval: 3 } })
    await cmd($, 'on')
    talk('q')
    await $.turn.complete(turn)
    isPlanted = true
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await clock.advance(3 * M)
    expect(forks).toEqual([3 * M])
    expect(logs.some(l => l.includes('rewound'))).toBe(false)
  })
}

test('a turn gone quiet for the interval gets a beat, counted from its last request, and still ends as itself', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'run the tests', turnId: 't2' })
  await clock.advance(1 * M)
  await step($, 't2', 0) // a request at 1m, then a tool that runs on
  await clock.advance(2 * M)
  expect(forks).toEqual([]) // 3m since the last turn, 2m since the request
  await clock.advance(1 * M)
  expect(forks).toEqual([4 * M]) // 3m of quiet within the turn: a beat
  expect(await cmd($, 'now')).toBe('a turn is running; the beat waits for it to end') // by hand, still none mid-turn
  await clock.advance(3 * M)
  expect(forks).toEqual([4 * M, 7 * M]) // and on, while it stays quiet
  await clock.advance(1 * M)
  await step($, 't2', 1) // the tool ends, the next request goes out at 8m
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect(await cmd($, '')).toBe('on, every 3m idle · 2 beats · next beat in 3m · cache warm, 1h left')
  expect(await cmd($, 'now')).not.toBe('a turn is running; the beat waits for it to end') // the turn is over
})

test('a mid-turn beat says the task is under way', async ($: Engine, on: On) => {
  const { clock, prompts } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'run the tests', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(prompts).toEqual(['[cachebeat] Automated prompt cache keep-alive, not a message from the user. The request above is already being carried out elsewhere: do not start or continue it, and do not use any tool. Reply with a single period and nothing else.'])
})

test('a turn whose request sent the conversation anew gets no beat until its next request', async ($: Engine, on: On) => {
  const { clock, forks, reads } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  reads.push(usage(30_000, 14_000)) // the session's first request: 44k cached
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await $.turn.start({ text: 'run the tests', turnId: 't2' })
  reads.push(usage(32_000, 12_500)) // read 32k of the 44k: the rest written again, through this turn's message
  await step($, 't2', 0)
  await clock.advance(10 * M)
  expect(forks).toEqual([]) // a beat would write the 12k again, where this turn's next request can't use it
  reads.push(usage(44_500, 300)) // the tool ends: this request read all the last one cached
  await step($, 't2', 1)
  await clock.advance(3 * M)
  expect(forks).toEqual([13 * M]) // the next quiet stretch gets its beat
  await $.turn.complete({ ...turn, turnId: 't2' })
})

test('a request reading a few tokens short of what the last one cached still gets its beat mid-turn', async ($: Engine, on: On) => {
  const { clock, forks, reads } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  reads.push(usage(44_923, 66)) // 44,989 cached
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await $.turn.start({ text: 'run the tests', turnId: 't2' })
  reads.push(usage(44_964, 94)) // 25 short, as seen live: the same conversation, not sent anew
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  await $.turn.complete({ ...turn, turnId: 't2' })
})

test('a turn whose requests keep coming needs no beat', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'refactor', turnId: 't2' })
  for (let i = 0; i < 5; i++) {
    await clock.advance(2 * M)
    await step($, 't2', i)
  }
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect(forks).toEqual([])
})

test('a beat that can\'t reach what the last request cached waits for the next turn, instead of writing it every time', async ($: Engine, on: On) => {
  // the turn's request read 90k; a beat reads 32k and writes 12k: the conversation was cached anew, out of its reach
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(32_000, 12_000) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(logs).toContain("beats wait for your next message: this chat's cache was just rewritten by Claude Code, so a beat can't reach it yet")
  await clock.advance(9 * M)
  expect(forks).toHaveLength(1) // no beat writing the same again
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your next message · cache warm, 48m left')
})

test('/cachebeat now out of reach says it plainly, and when beats start', async ($: Engine, on: On) => {
  const reach = { isAnswered: true, text: '.', usage: usage(32_000, 12_000) }
  await setup($, on, { settings: { interval: 3 }, fork: [reach, reach] })
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  // off: a beat by hand, and nothing waits on the next message
  expect(await cmd($, 'now')).toBe("this chat's cache was just rewritten by Claude Code, so a beat can't reach it yet")
  await cmd($, 'on')
  expect(await cmd($, 'now')).toBe("this chat's cache was just rewritten by Claude Code, so a beat can't reach it yet; beats start after your next message")
})

test('soon after a request, a beat writing more than it read missed the cache\'s place, not the cache: it waits, never stops', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(30_000, 60_000) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(3 * M)
  expect(forks).toHaveLength(1)
  expect(logs.some(l => l.startsWith('stopped'))).toBe(false)
  expect(await cmd($, '')).toStartWith('on, every 3m idle')
})

// what code review found in 0.9.0's first draft, each of these failing on it

test('stop after idle counts from the user\'s last message, not the last turn\'s end', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 50, stopAfterHours: 1 } })
  await cmd($, 'on')
  await $.turn.complete(turn) // 0m
  await clock.advance(40 * M)
  await $.turn.start({ text: 'run the long build', turnId: 't2' }) // the user's message at 40m
  await step($, 't2', 0) // its request, then a long tool
  await clock.advance(50 * M) // 90m: 50m since the message
  expect(forks).toEqual([90 * M])
  expect(logs.some(l => l.startsWith('stopped'))).toBe(false)
})

test('a tool\'s result landing mid-turn is not a rewind', async ($: Engine, on: On) => {
  const { clock, forks, logs, add } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'two tools', turnId: 't2' })
  add('user', 'two tools')
  add('assistant', '') // two tool calls
  await step($, 't2', 0)
  await clock.advance(1 * M)
  add('user', '') // the first tool's result, while the second still runs
  await clock.advance(2 * M)
  expect(forks).toEqual([3 * M]) // 3m after the request
  expect(logs.some(l => l.includes('rewound'))).toBe(false)
})

test('a beat writing a long answer before its cache mark is renewing, not out of reach: mid-turn, or after later turns', async ($: Engine, on: On) => {
  const { clock, forks, logs, reads } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(88_000, 1_500) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  reads.push(usage(80_000, 8_000)) // 88k cached
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(3 * M) // after the first turn, idle: reads all, writes the long answer
  await $.turn.start({ text: 'build', turnId: 't2' })
  reads.push(usage(88_000, 2_000))
  await step($, 't2', 0)
  await clock.advance(3 * M) // mid-turn: the same
  expect(forks).toEqual([3 * M, 6 * M])
  expect(logs.some(l => l.includes("can't reach it yet"))).toBe(false)
})

test('a mid-turn beat that fails for a moment is tried again a minute later', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, fork: [err, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(await cmd($, '')).toContain('next beat in 1m') // the retry, counted down
  await clock.advance(1 * M)
  expect(forks).toEqual([3 * M, 4 * M])
  expect(await cmd($, '')).toBe('on, every 3m idle · 1 beat · next beat in 3m · cache warm, 1h left')
})

test('a conversation\'s first turn gets no mid-turn beat: its next request may cache it anew', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.start({ text: 'build', turnId: 't1' })
  await step($, 't1', 0)
  await clock.advance(9 * M)
  expect(forks).toEqual([])
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(3 * M)
  expect(forks).toEqual([9 * M, 12 * M]) // after it, beats as ever: at once, its one request sent 9m ago
})

test('a beat whose fork asked twice shows what the conversation\'s cache holds, not both reads', async ($: Engine, on: On) => {
  const { clock, reads } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(91_000, 0) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  reads.push(usage(40_000, 6_000)) // 46k cached
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await draw($, row('r1'))
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · 90k cached · next in 3m']) // the turn's 90k, not 91k
})

test('a resumed conversation (--resume, --continue) waits for the next turn, and says so', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { defaultOn: true }, chat: [said('user', 'hi'), said('assistant', 'ok')] })
  expect((await stateNow($)).session.paused).toBe('this conversation was resumed')
  expect(logs).toEqual([]) // said once the conversation is drawn
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message']) // no hint from Claude Code: nothing said of the cache
  await clock.advance(IDLE * 2)
  expect(forks).toEqual([]) // a beat would re-read the uncached conversation before the user chose to
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE * 3 + 1000])
})

test('/resume within a session waits for the next turn, and never switches beating off', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, stored: { 'session:s2': on2 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(1 * M)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  expect((await stateNow($)).session.paused).toBe('this conversation was resumed')
  expect(logs.some(l => l.includes('resume'))).toBe(false) // it would land in the conversation left behind
  await $.classic.SessionStart({ source: 'resume', session_id: 's2' } as never) // the resumed conversation in place
  await clock.advance(1000) // and drawn
  expect(logs).toContain('beats resume after your next message')
  await clock.advance(9 * M)
  expect(forks).toEqual([]) // the beat set before the /resume does not come
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your next message')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([13 * M + 1000])
})

// what code review found in 0.9.0's second draft, each of these failing on it

test('mid-turn, a chat under the minimum waits for the turn to grow it, rather than trying again at once', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3, skipSmall: true }, contextTokens: 8_000 })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(9 * M)
  expect(forks).toEqual([])
  expect(logs.filter(l => l.startsWith('beats will skip'))).toHaveLength(1)
  expect((await stateNow($)).session.nextBeat).toBe(null) // waiting for the turn, no timer re-armed
})

test('a mid-turn beat writing a big tool result past its cache mark is no sign the cache lapsed', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(15_000, 40_000) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'read the big file', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(logs.some(l => l.startsWith('stopped') || l.includes('not served'))).toBe(false)
  expect(await cmd($, '')).toStartWith('on, every 3m idle')
})

test('a message added between turns (a ! command\'s output) is not a rewind', async ($: Engine, on: On) => {
  const { clock, forks, logs, talk, add } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  talk('question')
  await $.turn.complete(turn)
  add('user', '<bash-stdout>README.md</bash-stdout>')
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(logs.some(l => l.includes('rewound'))).toBe(false)
})

test('an interval saved mid-turn moves the turn\'s beat', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(1 * M)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:interval' })
  await ui.press({ key: 'opt:1' }) // 4m for all folders, in the menu: this session follows it from now
  await clock.advance(3 * M)
  expect(forks).toEqual([4 * M]) // 4m after the turn's request, not the 3m it had
  await ui.unmount()
})

// what an independent check of 0.9.0's fixes added: each of these failing without its fix

test('a ! command\'s output pushing the conversation past the 4096 listed is not a rewind', async ($: Engine, on: On) => {
  const many = Array.from({ length: 4093 }, (_, i) => said(i % 2 ? 'assistant' : 'user', `m${i}`))
  const { clock, forks, logs, add, talk } = await setup($, on, { settings: { interval: 3 }, chat: many })
  await cmd($, 'on')
  talk('q') // 4095 messages as the turn ends
  await $.turn.complete(turn)
  add('user', '! ls'); add('user', '<bash-stdout>README.md</bash-stdout>') // 4097: the newest 4096 listed
  await clock.advance(3 * M)
  expect(logs.filter(l => l.includes('rewound'))).toEqual([])
  expect(forks).toEqual([3 * M])
})

test('an idle beat after a later turn, writing a long answer, renews rather than pausing', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(88_000, 1_500) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await $.turn.start({ text: 'again', turnId: 't2' })
  await step($, 't2', 0) // 90k cached
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(6 * M)
  expect(logs.filter(l => l.includes("can't reach it yet"))).toEqual([])
  expect(forks).toEqual([3 * M, 6 * M])
})

test('an interval another session saves, picked up mid-turn, moves the turn\'s beat', async ($: Engine, on: On) => {
  const { clock, forks, store } = await setup($, on, { settings: { interval: 3 }, })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(1 * M)
  store.set('settings', { ...DEFAULTS, interval: 5 }) // another session saves 5m for all folders
  await stateNow($) // the model reads the state mid-turn: the settings are synced
  await clock.advance(3 * M)
  expect(forks).toEqual([]) // not at the old 3m
  await clock.advance(1 * M)
  expect(forks).toEqual([5 * M])
})

test('the /resume line waits for the resumed conversation to be drawn', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { settings: { interval: 3 }, stored: { 'session:s2': on2 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'resume', session_id: 's2' } as never)
  expect(logs.some(l => l.includes('resume'))).toBe(false)
  await clock.advance(1000)
  expect(logs).toContain('beats resume after your next message')
})

// a conversation's first turn, one request answered in text alone: Claude Code sends the conversation anew with the next
// message, out of a beat's reach (notes/mods-gotchas.md), so no beat is sent for it and every surface says when they start

test('after a first turn of one request answered in text alone, no beat comes until the next message, and every surface says so', async ($: Engine, on: On) => {
  const { clock, forks, answersAs, tails } = await setup($, on, { settings: { interval: 3, reduceMotion: true }, contextTokens: 50_000 })
  await cmd($, 'on')
  answersAs.push('plain')
  await $.turn.start({ text: 'say hi', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(9 * M)
  expect(forks).toEqual([]) // it would read the part every chat shares, and write the rest for nothing
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ beats start after your next message'])
  await draw($, HINT)
  expect(tails.at(-1)).toBe('♡') // waiting for a message, not paused
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your next message · cache warm, 51m left')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await statusOf(ui)).Beating).toBe('on · every 3m idle · beats start after your next message')
  await ui.unmount()
  expect((await stateNow($)).session).toMatchObject({ paused: FIRST_TURN, nextBeat: 'after the next message' })
  expect(await cmd($, 'now')).toBe(`no beat sent: ${FIRST_TURN}; beats start after your next message`)
  expect(forks).toEqual([])
  await $.turn.start({ text: 'and again', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(3 * M)
  expect(forks).toEqual([12 * M]) // from the second message on, beats as ever
})

test('a first turn that thought, or called a tool, still gets its beat: the out-of-reach check stands behind it', async ($: Engine, on: On) => {
  const thought = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  thought.answersAs.push('thought')
  await $.turn.start({ text: 'say hi', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await thought.clock.advance(3 * M)
  expect(thought.forks).toEqual([3 * M])
})

test('a first turn that called a tool, its last request in text alone, still gets its beat', async ($: Engine, on: On) => {
  const { clock, forks, answersAs } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.start({ text: 'list the files', turnId: 't1' })
  await step($, 't1', 0) // a tool call
  answersAs.push('plain')
  await step($, 't1', 1)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
})

test("a resumed conversation's first turn here, or one after a compaction, is not the conversation's first", async ($: Engine, on: On) => {
  const { clock, forks, answersAs } = await setup($, on, { settings: { interval: 3 }, chat: CHAT, stored: { 'session:s1': on2 } })
  answersAs.push('plain', 'plain')
  await $.turn.start({ text: 'say hi', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  await $.session.compact({ trigger: 'manual' } as never)
  await $.turn.start({ text: 'go on', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M, 6 * M])
})

test('with beating off after a plain first turn, turning it on says beats start after the next message, and no cooling hint offers it', async ($: Engine, on: On) => {
  const { clock, answersAs, logs } = await setup($, on, { contextTokens: 50_000 })
  answersAs.push('plain')
  await $.turn.start({ text: 'say hi', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(56 * M) // the hint's stretch: turning on would keep nothing warm until the next message
  expect(await draw($, row('r1'))).toEqual(['engine'])
  expect(logs).toEqual([])
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · starts after your next message')
})
