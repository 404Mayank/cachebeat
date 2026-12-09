import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Saved } from '../types'
import { VARIANTS, cells, loopIndex, previewFrame, slotText, slotWidths, variant } from './animations'
import { PANE, cut } from './pane'
import { TTL_MS, viewOf } from './cache'
import { ratiosOf } from './prices'
import { coldOutcome } from './guard'
import { restored } from './runtime'
import { DEADLINE, IDLE, RETRY, STEP } from './scheduler'
import { clockText } from './text'
import { beatAdd, statsText, addTo, dayAgo, dayKey, emptyDay, stripOf, signed, statsLines, keptAdd, factsFrom } from './stats'
import type { StatusFacts } from './status'
import { STATUS_NOTE, statusRows } from './status'
import { DEFAULTS, EPISODE, SESSION_HELP, accept, durationText, fmt, glyphs, lookOf, minutesText, mixedMode, normalize, parseDuration, parseFrameMs, parseHours, parseMinutes, parsePercent, parseTokens, spans, tabBeside, PAGES, TABS } from './settings'
import { SET, STATE } from './tools'

/** The tools as the model calls them: `mcp__<plugin>__<name>`, spelled out as register.tsx's matchers are. */
const TOOL = { state: 'mcp__cachebeat__state', set: 'mcp__cachebeat__set' } as const

const M = 60_000
const TICK = 80 // a frame at normal speed
const { loop: BEAT, blast: BLAST } = variant('classic')
const usage = (read: number, wrote: number) => ({
  input_tokens: 5, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: wrote,
})
const OPUS = 'claude-opus-5-5'
const HOME = '/home/me/code/api' // the session's folder
const OTHER = '/home/me/code/web'
// a turn that sent its requests on Opus; one without usage sent none. A turn none of whose requests were seen counts
// from its start, durationMs before its end: these take no time
const turn = { answer: 'ok', durationMs: 0, isAborted: false, turnId: 't', reason: 'answer', usage: { ...usage(90_000, 0), model: OPUS } } as const
const ok = { isAnswered: true, text: '.', usage: usage(90_000, 0) }
const onSonnet = { ...turn, usage: { ...turn.usage, model: 'claude-sonnet-5-5' } } // a turn after /model sonnet

type World = {
  fork?: unknown[]; percentUsed?: number; contextTokens?: number; lastUsage?: unknown
  resetsAt?: string; contextPercent?: number; breakdown?: Record<string, unknown> // the rest of the engine's context figures, with `contextTokens`
  settings?: Partial<typeof DEFAULTS>
  env?: Record<string, string>; settingsFile?: Record<string, unknown>; isSubscription?: boolean
  rateLimits?: { kind: string; percentUsed: number }[] // the usage windows, in place of the one five-hour window `percentUsed` sets
  promptCache?: { ttl: '5m' | '1h' } // the main conversation's cache as Claude Code reports it: absent before its first response
  sources?: Record<string, Record<string, unknown>> // one source's settings, as `$.settings.read({ source })` reads it
  folders?: Record<string, unknown> // the store's folders, by path
  chat?: ReturnType<typeof said>[] // the conversation as the session starts: one there means a resumed session
  id?: string // the session's id, as `$.session.id()` gives it: 's1' unless set
  stored?: Record<string, unknown> // more of the store as the session starts: conversations' records, by key
  isStartLeft?: boolean // the test raises session.start itself, through `start()`
  during?: (n: number) => Promise<void> // runs while beat n (from 1) is on its way: turn events can arrive meanwhile
  endGate?: Promise<void> // a session's end, beneath the plugin, waits for this: a hook further down that runs long
  modelError?: string // `session.model` throws this while it is set: a beat fails after its checks begin, before its fork
}

const setup = async ($: Engine, on: On, world: World = {}) => {
  // wall time the machine slept through: the time the plugin reads jumps, and no timer fires, as when the computer suspends.
  // Registered before mock.clock's hooks, which sit beneath it, and as `clock.*`: a second `clock.now` would be a repeat
  let skew = 0
  let held: Promise<void> | null = null // the next `clock.now` answers once this resolves: a step's check left waiting
  let afters = 0 // the waits asked for since the start: one chain of steps asks one a minute
  on('clock.*', async (_$, e, next) => {
    if (next.event === 'clock.after') afters++
    const r = await next(e)
    if (next.event === 'clock.now' && held) {
      const until = held
      held = null
      await until
    }
    return (next.event === 'clock.now' ? { value: (r as { value: number }).value + skew } : r) as never
  })
  const clock = mock.clock(on)
  const store = new Map<string, unknown>(world.settings ? [['settings', { ...DEFAULTS, ...world.settings }]] : [])
  if (world.folders) store.set('folders', world.folders)
  for (const [k, v] of Object.entries(world.stored ?? {})) store.set(k, v)
  // a key whose `nth` read from now answers once `until` resolves
  const getsHeld = new Map<string, { nth: number; until: Promise<void>; parked: () => void }>()
  const gets: string[] = [] // the keys read from the store
  on('store.get', async (_$, e) => {
    gets.push(e.key)
    const held = getsHeld.get(e.key)
    if (held && --held.nth === 0) {
      getsHeld.delete(e.key)
      held.parked()
      await held.until
    }
    return { value: store.get(e.key) } as never
  })
  on('store.keys', () => ({ value: [...store.keys()] }) as never)
  on('store.delete', (_$, e) => (store.delete(e.key), { value: undefined }) as never)
  on('session.id', () => ({ value: world.id ?? 's1' }) as never)
  let isFull = false // the store refuses a conversation's record, as one over its size limit does
  on('store.set', (_$, e) => {
    if (isFull && e.key.startsWith('session:')) throw new Error('the store is full')
    return (store.set(e.key, JSON.parse(JSON.stringify(e.value))), { value: undefined }) as never
  })
  const forks: number[] = []
  const logs: string[] = []
  const toasts: string[] = []
  const replies = world.fork ?? []
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  // one request of a turn: it read the cache (as `reads` says, else all 90k), then called a tool
  const reads: ReturnType<typeof usage>[] = []
  const lengths: number[] = [] // how long each request takes to answer, timers firing meanwhile; none, at once
  on('turn.step', async function* (_$, e) {
    const ms = lengths.shift()
    if (ms) await clock.advance(ms)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage: { ...(reads.shift() ?? usage(90_000, 0)), model: OPUS } } as never
  })
  on('ui.log', (_$, e) => (logs.push(e.text), { value: undefined }) as never)
  on('ui.toast', (_$, e) => (toasts.push(e.text), { value: undefined }) as never)
  let isUsageBroken = false // session.usage throws: the cold guard's reading of the cache fails
  on('session.usage', () => {
    if (isUsageBroken) throw new Error('usage unavailable')
    return {
    value: {
      startedAt: 0,
      context: {
        tokens: world.contextTokens, window: 200_000, ...(world.contextPercent === undefined ? {} : { percent: world.contextPercent }),
        ...(world.lastUsage || world.breakdown ? { breakdown: { ...(world.lastUsage ? { apiUsage: world.lastUsage } : {}), ...world.breakdown } } : {}),
      },
      rateLimits: world.isSubscription === false ? [] : world.rateLimits ?? [{ kind: 'five_hour', percentUsed: world.percentUsed ?? 10, ...(world.resetsAt ? { resetsAt: world.resetsAt } : {}) }],
      ...(world.promptCache ? { promptCache: { isWarm: true, ...world.promptCache } } : {}),
    },
  } as never
  })
  let model: string = OPUS
  on('session.model', () => {
    if (world.modelError) throw new Error(world.modelError)
    return { value: model } as never
  })
  let root = HOME
  on('session.root', () => ({ value: root }) as never)
  // the conversation as a turn leaves it; /rewind takes it back, and a turn adds to it
  let chat = world.chat ?? [] // a new session's: empty
  on('session.messages', () => ({ value: chat.slice(-4096) }) as never) // the engine lists the newest 4096
  mock.env(on, world.env ?? {})
  on('settings.read', (_$, e) => ({ value: e.source ? world.sources?.[e.source] ?? {} : world.settingsFile ?? {} }) as never)
  const prompts: string[] = []
  on('model.fork', async (_$, e) => {
    prompts.push(e.prompt)
    forks.push(clock.now())
    if (world.during) await world.during(forks.length)
    return { value: replies[forks.length - 1] ?? replies.at(-1) ?? ok } as never
  })
  const tails: (string | undefined)[] = []
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    tails.push(e.props.tail)
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('ui.render', { component: 'TurnDuration' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const opened: string[] = [] // the panes the plugin opened
  on('ui.open', (_$, e) => (opened.push(e.id), { value: { isPlaced: true } }) as never)
  on('command.register', (_$, e) => ({ value: { command: e.name } }) as never)
  const specs: unknown[] = []
  on('tool.register', (_$, e) => (specs.push(e), { value: { tool: e.name === 'state' ? 'mcp__cachebeat__state' : 'mcp__cachebeat__set' } }) as never)
  on('ui.focus', () => ({})) // the engine's ring; a move the test raises lands
  on('session.end', async (_$, e) => (await world.endGate, { sessionId: e.sessionId }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('classic.PostModelSwitch', () => ({}))
  on('classic.SessionStart', () => ({}))
  // the cold guard's question, answered from `answers` in turn: a label or free text, a dismissal, or Claude Code's
  // auto-continue after `afk` ms (with any text typed so far); with none queued, held open until `reply` answers it
  const questions: string[] = []
  const answers: Answer[] = []
  let replyTo: ((a: Answer) => void) | null = null
  let isAsked: (() => void) | null = null
  on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
    const q = e.questions[0]!.question
    questions.push(q)
    isAsked?.()
    const a = answers.length ? answers.shift()! : await new Promise<Answer>(r => (replyTo = r))
    if (typeof a !== 'string' && 'deny' in a) return { deny: a.deny }
    if (typeof a !== 'string') {
      const typed = a.typed === undefined ? {} : { [q]: a.typed }
      return { result: { questions: e.questions, answers: typed, annotations: {}, afkTimeoutMs: a.afk }, text: `No response after ${a.afk / 1000}s — the user may be away from keyboard.` } as never
    }
    return { result: { questions: e.questions, answers: { [q]: a }, annotations: {} } } as never
  })
  const sent: string[] = [] // the messages that went on to be sent
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text }))
  on('session.compact', () => ({ messages: [said('user', 'summary')] }))
  const start = () => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  if (!world.isStartLeft) await start()
  return {
    start, questions, answers, sent, reply: (a: Answer) => replyTo?.(a),
    nextQuestion: () => new Promise<void>(r => (isAsked = r)), breakUsage: () => (isUsageBroken = true),
    // resolves once the read is parked
    holdGet: (key: string, until: Promise<void>, nth = 1) => new Promise<void>(parked => getsHeld.set(key, { nth, until, parked })),
    clock, forks, prompts, logs, toasts, tails, opened, gets, fillStore: () => (isFull = true), store, specs, reads, lengths, sleep: (ms: number) => (skew += ms), holdNow: (until: Promise<void>) => (held = until), afters: () => afters, switchTo: (m: string) => (model = m), moveTo: (r: string) => (root = r),
    rewind: (n: number) => (chat = chat.slice(0, -n)), talk: (text: string) => (chat = [...chat, said('user', text), said('assistant', 'ok')]),
    add: (role: 'user' | 'assistant', text: string) => (chat = [...chat, said(role, text)]),
  }
}

const said = (role: 'user' | 'assistant', text: string) => ({ role, text, toolUses: [] })

/** An answer to the cold guard's question: a label or free text, a dismissal, or Claude Code's auto-continue after `afk` ms. */
type Answer = string | { deny: string } | { afk: number; typed?: string }

const cmd = async ($: Engine, args: string) =>
  (await $.command.run({ command: 'cachebeat', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text

const HINT = {
  plugin: 'cachebeat', surface: 'terminal', component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '← for agents' },
} as const
const row = (requestId: string) => ({
  plugin: 'cachebeat', surface: 'terminal', component: 'TurnDuration', requestId,
  props: { word: 'Brewed', durationMs: 2000 },
} as const)
const SETTINGS_PANE = {
  plugin: 'cachebeat', surface: 'terminal', component: 'Pane', requestId: PANE,
  props: {
    title: 'cachebeat', isFocused: true, bodyColumns: 80, placement: 'inline',
    scroll: { offset: 0, bodyRows: 40 }, view: {},
  },
} as const

/** The texts drawn for a mounted site, then unmounted. */
const draw = async ($: Engine, site: Parameters<Engine['ui']['mount']>[0]) => {
  const ui = await $.ui.mount(site)
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  await ui.unmount()
  return texts
}
const stored = (store: Map<string, unknown>) => normalize(store.get('settings'))

test('fmt counts down by the minute, in hours past one', () => {
  expect([fmt(49.2 * M), fmt(10_000), fmt(60 * M), fmt(125 * M)]).toEqual(['50m', '1m', '1h', '2h 5m'])
})

test('fmt reads from 24 hours as days and hours, the minutes dropped, and never as 0d or 24h', () => {
  const h = 60 * M
  expect([fmt(23 * h + 59 * M), fmt(23 * h + 59.5 * M), fmt(24 * h), fmt(24 * h + 59 * M), fmt(24 * h + 60 * M), fmt(47 * h + 59 * M), fmt(48 * h), fmt(72 * h), fmt(1270 * h + 38 * M)])
    .toEqual(['23h 59m', '1d', '1d', '1d', '1d 1h', '1d 23h', '2d', '3d', '52d 22h'])
  expect([durationText(1439), durationText(1440), durationText(1500), durationText(2879), durationText(4320)]).toEqual(['23h 59m', '1d', '1d 1h', '1d 23h', '3d'])
})

test('every frame of a variant is as wide as the rest of it', () => {
  expect(VARIANTS.length).toBe(19)
  for (const x of VARIANTS) {
    const widths = new Set([...x.loop, ...x.blast].map(cells))
    expect([x.id, widths.size]).toEqual([x.id, 1])
  }
})

test('lub-dub plays the loop twice, then rests as long as one pass; an endless loop slows, never stops', () => {
  const heart = { id: 'h', name: 'h', loop: ['a', 'b', 'c'], blast: [], isEndless: false }
  const line = { ...heart, isEndless: true }
  expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(t => loopIndex(heart, t, 'lubdub'))).toEqual([0, 1, 2, 0, 1, 2, 0, 0, 0, 0])
  expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(t => loopIndex(line, t, 'lubdub'))).toEqual([0, 1, 2, 0, 1, 2, 0, 0, 1, 1, 2, 2, 0])
  expect([0, 1, 2, 3].map(t => loopIndex(heart, t, 'linear'))).toEqual([0, 1, 2, 0])
  expect(VARIANTS.filter(x => x.isEndless).map(x => x.id)).toEqual(['ecg', 'beam', 'dash', 'sine', 'orbit', 'garland', 'bounce'])
})

test('the preview plays five loops, then the blast', () => {
  const x = variant('classic')
  expect(previewFrame(x, 5 * x.loop.length - 1, 'linear')).toBe(x.loop.at(-1))
  expect(previewFrame(x, 5 * x.loop.length, 'linear')).toBe(x.blast[0])
  expect(previewFrame(x, 5 * x.loop.length + x.blast.length, 'linear')).toBe(x.loop[0])
})

test('custom values read their units and keep to their ranges', () => {
  expect(['35k', '0.5m', '40,000', ' 2K ', '500', '1.5m', 'lots'].map(parseTokens)).toEqual([35_000, 500_000, 40_000, 2_000, undefined, undefined, undefined])
  expect(['35', '12m', '56', '0'].map(parseMinutes)).toEqual([35, 12, undefined, undefined])
  expect(['10', '90m', '1.5h', '49', '0.25'].map(parseHours)).toEqual([10, 1.5, 1.5, undefined, undefined])
  expect(['85', '85%', '101', '5'].map(parsePercent)).toEqual([85, 85, undefined, undefined])
  expect(['65', '65ms', '10', '600'].map(parseFrameMs)).toEqual([65, 65, undefined, undefined])
})

test('custom numbers through the pane: an interval, a frame time', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:interval' })
  await ui.input({ key: 'custom', text: '90' }) // out of range: the footer says why, nothing changes
  expect(await ui.find({ type: 'Text', text: 'Beat after idle takes 1–55 minutes, not "90"' })).toBeDefined()
  expect(stored(store).interval).toBe('auto')
  await ui.input({ key: 'custom', text: '35' })
  expect(stored(store).interval).toBe(35)
  expect(await cmd($, 'on')).toBe('this session: on, every 35m idle · starts after your first message')
  await ui.press({ key: 'tab:heart' })
  await ui.press({ key: 'row:heartSpeed' })
  await ui.input({ key: 'custom', text: '65ms' })
  expect(stored(store).heartSpeed).toBe(65)
  expect((await ui.find({ key: 'row:heartSpeed' }))?.text).toContain('65ms ›')
  await ui.unmount()
})

test('every reader reads back the text it writes, across its range', () => {
  for (const r of [parseTokens, parseMinutes, parseHours, parsePercent, parseFrameMs, parseDuration]) {
    for (const n of [r.min, r.max, (r.min + r.max) / 2, r.min + 1, 35_501, 10.25, 7]) {
      const v = r(String(n)) ?? r(r.text(n)) // a value the reader takes, as typed or with its unit
      if (v === undefined) continue
      expect([r.unit, r.text(v), r(r.text(v))]).toEqual([r.unit, r.text(v), v])
    }
  }
  expect([parseTokens.text(35_500), parseHours.text(10.5), parseDuration.text(90)]).toEqual(['35.5k', '10.5h', '1h 30m'])
})

test('a setting\'s number reads one way, as it is typed: shown in the list, filled in, and read back the same', () => {
  for (const row of TABS.flatMap(tab => tab.rows).filter(r => r.custom)) {
    const r = row.custom!.parse
    for (const v of [...row.values.filter(x => typeof x === 'number'), r.min, r.max]) {
      const text = row.fmt ? row.fmt(v, DEFAULTS) : String(v)
      expect([row.key, text, r(text)]).toEqual([row.key, r.text(Number(v)), v])
    }
  }
})

test('every custom value is one Enter from coming back: its field reads back as the same value', async ($: Engine, on: On) => {
  const values: Record<string, number> = { interval: 35, stopAfterHours: 10.5, stopAtUsage: 85, skipSmallTokens: 35_500, coldGuardTokens: 35_500, coldGuardUnanswered: 7, heartSpeed: 65, lineSpeed: 65 }
  const rows = TABS.flatMap(tab => tab.rows.filter(r => r.custom).map(r => [tab.id, r.key] as const))
  expect(rows.map(([, key]) => key).sort()).toEqual(Object.keys(values).sort()) // a new row with a typed value joins this list
  const { store } = await setup($, on, { settings: { ...values, skipSmall: true, coldGuard: true } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  for (const [tab, key] of rows) {
    await ui.press({ key: `tab:${tab}` })
    await ui.press({ key: `row:${key}` })
    const field = (await ui.find({ key: 'custom' }))?.props.value as string
    await ui.input({ key: 'custom', text: field })
    const refused = (await ui.findAll({ type: 'Text' })).map(x => x.text).filter(x => x.includes(' takes '))
    expect({ key, field, refused, value: stored(store)[key] }).toEqual({ key, field, refused: [], value: values[key] })
  }
  await ui.unmount()
})

test('smaller than takes a custom count', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { skipSmall: true } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  await ui.press({ key: 'row:skipSmallTokens' })
  await ui.input({ key: 'custom', text: 'lots' })
  expect(stored(store).skipSmallTokens).toBe(20_000)
  await ui.input({ key: 'custom', text: '35k' })
  expect(stored(store).skipSmallTokens).toBe(35_000)
  expect((await ui.find({ key: 'row:skipSmallTokens' }))?.text).toContain('35k ›')
  await ui.unmount()
})

test('settings from an older store fall back to the defaults one by one', () => {
  expect(normalize({ interval: 5, variant: 'gone', speed: 3, extra: 1, statusLine: 'inline' })).toEqual({ ...DEFAULTS, interval: 5 })
  expect(normalize(undefined)).toEqual(DEFAULTS)
  // a fixed list's setting takes only its choices
  expect(normalize({ notices: 'loud', onBeat: 'toast', onStop: 'shout', lineTiming: 'swing', heartEffect: 'glow', heartPlacement: 'line' }))
    .toEqual({ ...DEFAULTS, onBeat: 'toast', heartPlacement: 'line' })
  // a typed value keeps to its reader's range, as the menu and `set` do: out of it, or unreadable, it falls back
  expect(normalize({ stopAtUsage: 0, stopAfterHours: -3, skipSmallTokens: 5, heartSpeed: 'turbo', lineSpeed: 'fast', heartHex: 'zz', lineHex: '#AABBCC' }))
    .toEqual({ ...DEFAULTS, lineSpeed: 'fast', lineHex: '#aabbcc' })
  expect(normalize({ stopAtUsage: 85, stopAfterHours: 12, skipSmallTokens: 35_000, heartSpeed: 65, interval: '30' }))
    .toEqual({ ...DEFAULTS, stopAtUsage: 85, stopAfterHours: 12, skipSmallTokens: 35_000, heartSpeed: 65, interval: 30 })
  // names every object has are no settings
  expect(normalize(JSON.parse('{"toString": 1, "__proto__": {"interval": 7}, "constructor": "x"}'))).toEqual(DEFAULTS)
  // one setting at a time: [stored, read as]
  const cases: [Partial<Record<keyof typeof DEFAULTS, unknown>>, Partial<typeof DEFAULTS>][] = [
    [{ coldGuardTokens: 5, coldGuardUnanswered: 90 }, { coldGuardTokens: 20_000, coldGuardUnanswered: 'drop' }],
    [{ coldGuardTokens: 35_000, coldGuardUnanswered: 7 }, { coldGuardTokens: 35_000, coldGuardUnanswered: 7 }],
    [{ coldGuardUnanswered: 'later' }, { coldGuardUnanswered: 'drop' }],
    [{ statusHeart: 'nope' }, { statusHeart: 'beat' }], [{ statusHeart: 'ecg' }, { statusHeart: 'ecg' }],
    [{ onCold: 'never' }, { onCold: 'wait' }], [{ onCold: 'stop' }, { onCold: 'stop' }],
  ]
  for (const [stored, read] of cases) expect(normalize(stored)).toEqual({ ...DEFAULTS, ...read })
})

test('flow sweeps a highlight across the text; flash lights it on a full heart', () => {
  const s = { ...lookOf(DEFAULTS, 'line'), color: 'claude', effect: 'flow' as const }
  expect(spans('abcdefgh', s, 5, false)).toEqual([
    { text: 'a', color: 'claude', dim: false },
    { text: 'bcd', color: 'claudeShimmer', dim: false },
    { text: 'efgh', color: 'claude', dim: false },
  ])
  const flash = { ...s, effect: 'flash' as const }
  expect(spans('x', flash, 0, true)).toEqual([{ text: 'x', color: 'claudeShimmer', dim: false }])
  expect(spans('x', flash, 0, false)).toEqual([{ text: 'x', color: 'claude', dim: false }])
  expect(spans('x', { ...flash, color: 'custom', customColor: '#000000' }, 0, true)).toEqual([{ text: 'x', color: '#737373', dim: false }])
})

test('mixed holds a mode for an episode, never repeats one, and plays all three', () => {
  const modes = Array.from({ length: 30 }, (_, n) => mixedMode(n * EPISODE))
  expect(new Set(modes)).toEqual(new Set(['flash', 'flow', 'both']))
  modes.slice(1).forEach((m, n) => expect(m).not.toBe(modes[n]))
  expect(mixedMode(EPISODE + 1)).toBe(mixedMode(2 * EPISODE - 1))
})

test('both flashes and flows at once: lit, the sweep dips to the resting tone', () => {
  const s = { ...lookOf(DEFAULTS, 'line'), color: 'claude', effect: 'mixed' as const }
  const start = Array.from({ length: 30 }, (_, n) => n * EPISODE).find(k => mixedMode(k) === 'both')!
  const t = start + ((5 - (start % 14)) + 14) % 14 // the sweep centred on 'c', as at tick 5 in an 8-glyph text
  expect(spans('abcdefgh', s, t, true)).toEqual([
    { text: 'a', color: 'claudeShimmer', dim: false },
    { text: 'bcd', color: 'claude', dim: false },
    { text: 'efgh', color: 'claudeShimmer', dim: false },
  ])
})

test('off by default: no beats', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await $.turn.complete(turn)
  await clock.advance(IDLE * 3)
  expect(forks.length).toBe(0)
})

test('commands answer for the state they find', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await cmd($, 'off')).toBe('this session: already off')
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · starts after your first message')
  expect(await cmd($, 'on')).toBe('this session: already on, every 50m idle · starts after your first message')
  expect(await cmd($, 'off')).toBe('this session: off')
  expect(await cmd($, 'bogus')).toBe('usage: on, off, a time like 2h, now, guard on|off, stats, settings · global or local: on, off, minutes, auto · local reset')
})

test('a global default on starts a new session beating', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { defaultOn: true, interval: 5 } })
  await $.turn.complete(turn)
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
})

test('global on sets the default and turns this session on; global off the reverse', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await cmd($, 'global')).toBe('all folders: New sessions start off, Beat after idle auto · usage: /cachebeat global on|off|<minutes>|auto')
  expect(await cmd($, 'global on')).toBe('all folders: new sessions start on · this session: now on, every 50m idle')
  expect(stored(store).defaultOn).toBe(true)
  expect(await cmd($, 'global off')).toBe('all folders: new sessions start off · this session: now off')
  expect(stored(store).defaultOn).toBe(false)
})

test('global and local minutes keep to the menu\'s range, take a unit, and auto, and an out-of-range number changes nothing', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await cmd($, 'global 90')).toBe('nothing changed: Beat after idle takes 1–55 minutes, or auto, not "90"')
  expect(await cmd($, 'local 0')).toBe('nothing changed: Beat after idle takes 1–55 minutes, or auto, not "0"')
  expect(store.get('folders')).toBeUndefined()
  expect(stored(store).interval).toBe('auto')
  expect(await cmd($, 'local 30m')).toContain('): every 30m idle')
  expect(await cmd($, 'global 20')).toStartWith('all folders: every 20m idle')
  expect(stored(store).interval).toBe(20)
  expect(await cmd($, 'global auto')).toStartWith('all folders: auto, every 50m idle')
  expect(stored(store).interval).toBe('auto')
})

test('global minutes set the interval for all folders, which this session follows', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { intervalScope: 'global' } as never }) // 0.7's "the default" is gone
  await cmd($, 'on')
  expect(stored(store).interval).toBe('auto')
  await $.turn.complete(turn)
  expect(await cmd($, 'global 9')).toBe('all folders: every 9m idle · this session: on')
  expect(stored(store).interval).toBe(9)
  expect(await cmd($, '')).toBe('on, every 9m idle · 0 beats · next beat in 9m · cache warm, 1h left')
  expect(store.get('settings')).toEqual({ interval: 9 })
})

test('on mid-idle beats at lastTurn + IDLE, then every IDLE', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · next beat in 40m')
  await clock.advance(40 * M)
  expect(forks).toEqual([IDLE])
  await clock.advance(IDLE)
  expect(forks.length).toBe(2)
  expect(await cmd($, '')).toBe('on, every 50m idle · 2 beats · next beat in 50m · cache warm, 1h left')
})

test('now sends nothing when no request has cached anything yet: a first turn stopped before it sent one', async ($: Engine, on: On) => {
  const { forks, logs } = await setup($, on)
  await cmd($, 'on')
  const { usage: _, ...unsent } = turn
  await $.turn.complete(unsent) // interrupted before its first request: nothing cached
  expect(await cmd($, 'now')).toBe('nothing to keep warm yet: beats start after your next message')
  expect(forks).toEqual([])
  expect(logs.filter(l => l.startsWith('stopped'))).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('now on a session that is off never announces a stop: it was never on', async ($: Engine, on: On) => {
  const { clock, logs, toasts } = await setup($, on, { settings: { onStop: 'both' } })
  await $.turn.complete(turn)
  await clock.advance(9 * 60 * M) // past Stop after idle, and past the cache's hour
  expect(await cmd($, 'now')).toBe('the cache went cold (9h since it was last read); no beat sent')
  expect([...logs, ...toasts].filter(l => l.includes('stopped'))).toEqual([])
})

test('a new conversation never beats before its first message, on from the start or turned on', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { defaultOn: true } })
  expect(await cmd($, 'on')).toBe('this session: already on, every 50m idle · starts after your first message')
  expect(await cmd($, 'now')).toBe('nothing to keep warm yet: beats start after your first message')
  await clock.advance(3 * 60 * M)
  expect(forks).toEqual([])
  expect((await stateNow($)).session.nextBeat).toBe('after the first message')
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } }) // and a /clear's new one
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await clock.advance(3 * 60 * M)
  expect(forks).toEqual([])
  expect((await stateNow($)).session.nextBeat).toBe('after the first message')
})

test('now beats at once and reschedules from it', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 5 } })
  await cmd($, 'on')
  expect(await cmd($, 'now')).toBe('nothing to keep warm yet: beats start after your first message')
  expect(await cmd($, '')).toContain('on, every 5m idle')
  await $.turn.complete(turn)
  await clock.advance(2 * M)
  expect(await cmd($, 'now')).toBe('♥ cache renewed (90,000 read, 0 written)')
  await clock.advance(5 * M)
  expect(forks).toEqual([2 * M, 7 * M])
})

test('a new interval reschedules from the last cache read', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await $.turn.complete(turn)
  await cmd($, 'on')
  await clock.advance(3 * M) // beat 1 at 3
  await cmd($, 'global 4')
  expect(await cmd($, '')).toBe('on, every 4m idle · 1 beat · next beat in 4m · cache warm, 1h left')
  await clock.advance(4 * M)
  expect(forks).toEqual([3 * M, 7 * M])
})

test('turned on within the hour after a turn but past the interval, it beats at once', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(await cmd($, 'on')).toBe('this session: on, every 3m idle · next beat due now')
  await clock.settle()
  expect(forks).toEqual([10 * M])
})

test('off, a new turn and a subagent turn each keep it from beating', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await cmd($, 'off')
  await clock.advance(IDLE * 2)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await clock.advance(IDLE * 2)
  await $.turn.complete({ ...turn, agentId: 'sub' })
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
})

test('one status line, under the latest turn: counts the session\'s beats and down to the next', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { settings: { interval: 3, statusHeart: 'off', showTokens: false } }) // a still heart, no tokens: the countdown is what's checked
  await cmd($, 'on')
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 3m']) // no beat yet
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · next in 3m'])
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×2 · next in 3m'])
  expect(logs).toEqual([]) // the row carries it, no log lines

  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  expect(await draw($, row('r2'))).toEqual(['engine', '♥ cache kept warm ×2 · next in 3m']) // moved, still counting
  expect(await draw($, row('r1'))).toEqual(['engine'])
})

test('the beat line goes after a blank line, or nowhere; with the tokens kept', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3, statusLine: 'spaced', showTokens: true } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, row('r1'))
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · 90k cached · next in 3m'])
  const ui = await $.ui.mount(row('r1'))
  expect((await ui.findAll({ type: 'Box' })).some(b => b.props?.marginTop === 1 && b.text?.includes('kept warm'))).toBe(true)
  await ui.unmount()

  store.set('settings', { ...DEFAULTS, statusLine: 'off' })
  await $.turn.start({ text: 'hi', turnId: 't3' })
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine'])
})

test('a /clear starts the count afresh, still on at the same interval', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(await cmd($, '')).toBe('on, every 3m idle · 1 beat · next beat in 3m · cache warm, 1h left')
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your first message')
  await clock.advance(10 * M)
  expect(forks).toHaveLength(1) // nothing to fork until the new conversation has a turn
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toHaveLength(2)
})

test('with no closing row seen, a beat logs a line instead', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(logs).toEqual(['♥ cache renewed (90,000 read, 0 written)'])
})

test('a beat can log and toast both, closing row or not', async ($: Engine, on: On) => {
  const { clock, logs, toasts } = await setup($, on, { settings: { interval: 3, onBeat: 'both' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, row('r1'))
  await clock.advance(3 * M)
  expect(logs).toEqual(['♥ cache renewed (90,000 read, 0 written)'])
  expect(toasts).toEqual(['♥ cache kept warm · 90k read'])
})

test('a used-up usage limit stops beating without forking, and a stop can log and toast both', async ($: Engine, on: On) => {
  const { clock, forks, logs, toasts } = await setup($, on, { percentUsed: 100, settings: { onStop: 'both', stopAtUsage: 100 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([])
  expect(logs).toEqual(['stopped: five-hour usage limit reached'])
  expect(toasts).toEqual(['cachebeat stopped: five-hour usage limit reached'])
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('Notices on toast: a small chat\'s skip is a toast, not a line', async ($: Engine, on: On) => {
  const { logs, toasts } = await setup($, on, { contextTokens: 8_000, settings: { skipSmall: true, interval: 3, notices: 'toast' } })
  await $.turn.complete(turn)
  await cmd($, 'on')
  expect(toasts).toEqual(['cachebeat beats will skip: this chat is 8k tokens, under your 20k minimum'])
  expect(logs).toEqual([])
})

test('Notices on both: the new model\'s cache is told as a line and a toast, before and after the beat writes it', async ($: Engine, on: On) => {
  const { clock, logs, toasts, switchTo } = await setup($, on, {
    settings: { onModelSwitch: 'warm', notices: 'both' }, fork: [{ ...ok, usage: usage(0, 90_000) }],
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(IDLE)
  const said = ["the next beat writes the new model's cache", "♥ warmed the new model's cache (90,000 written)"]
  expect(logs).toEqual(said)
  expect(toasts).toEqual([`cachebeat ${said[0]}`, said[1]]) // the heart's line reads as a beat's toast
})

test('Notices on none: beats wait for a new model and go on after a switch back, and nothing says so', async ($: Engine, on: On) => {
  const { clock, logs, toasts, switchTo } = await setup($, on, { settings: { notices: 'none' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(2000)
  expect((await stateNow($)).session.paused).toBe('the model changed')
  switchTo(OPUS)
  await $.classic.PostModelSwitch({ ...SWITCH, from_model: 'claude-sonnet-5-5', to_model: OPUS })
  await clock.advance(2000)
  expect((await stateNow($)).session.paused).toBe(null)
  expect([...logs, ...toasts]).toEqual([])
})

test('Notices, not On stop, tells of a missed beat and of beats every 4m once auto finds a five-minute cache', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, logs, toasts } = await setup($, on, { fork: [miss, miss, ok], settings: { onStop: 'none', notices: 'toast' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(logs).toEqual([])
  expect(toasts).toEqual([
    'cachebeat the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on',
    "cachebeat the cache was not served (0 read, 90,000 written) again: this session's cache lasts 5 minutes, so beats come every 4m",
  ])
})

test('Notices on none: a resumed conversation comes back without its line', async ($: Engine, on: On) => {
  const { clock, logs, toasts } = await setup($, on, { settings: { defaultOn: true, notices: 'none' }, chat: [said('user', 'hi'), said('assistant', 'ok')] })
  await clock.advance(1000)
  expect((await stateNow($)).session.paused).toBe('this conversation was resumed')
  expect([...logs, ...toasts]).toEqual([])
})

test('at a fixed interval, stops when the fork was not served from cache', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [{ ...ok, usage: usage(0, 90_000) }], settings: { interval: 50 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE * 3)
  expect(forks.length).toBe(1)
  expect(logs.at(-1)).toContain('stopped: the cache was not served')
  // the beat wrote the cache afresh at 50m: it lasted the hour from there
  expect(await cmd($, '')).toBe('off · cache cold for 40m')
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('stops at the deadline after the last real turn', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(DEADLINE + IDLE * 2)
  expect(forks.length).toBe(Math.ceil(DEADLINE / IDLE) - 1)
  expect(logs.at(-1)).toBe('stopped: 8h since your last message')
})

test('the deadline is a setting, and a stop can toast', async ($: Engine, on: On) => {
  const { clock, forks, logs, toasts } = await setup($, on, { settings: { interval: 20, stopAfterHours: 1, onStop: 'toast' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * 60 * M)
  expect(forks).toEqual([20 * M, 40 * M])
  expect(logs.filter(l => l.startsWith('stopped'))).toEqual([])
  expect(toasts).toEqual(['cachebeat stopped: 1h since your last message'])
})

test('stops at the usage threshold set', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { percentUsed: 92, settings: { stopAtUsage: 90 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks.length).toBe(0)
  expect(logs.at(-1)).toBe('stopped: five-hour usage at 92%, past 90%')
})

test('under the minimum context it says beats will skip, once, and arms when a turn grows it', async ($: Engine, on: On) => {
  const world = { contextTokens: 8_000, settings: { skipSmall: true, interval: 3 } }
  const { clock, forks, logs } = await setup($, on, world)
  await $.turn.complete(turn)
  expect(await cmd($, 'on')).toBe('this session: on, every 3m idle · beats skip: this chat is 8k tokens, under your 20k minimum')
  expect(logs).toEqual(['beats will skip: this chat is 8k tokens, under your 20k minimum'])
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ beats skip · this chat is 8k tokens, under your 20k minimum'])
  expect(logs).toHaveLength(1) // said once, not every turn
  await clock.advance(10 * M)
  expect(forks).toEqual([])

  world.contextTokens = 30_000
  await $.turn.start({ text: 'more', turnId: 't3' })
  await $.turn.complete(turn)
  expect(await draw($, row('r2'))).toEqual(['engine', '♡ next beat in 3m'])
  expect(await draw($, row('r1'))).toEqual(['engine'])
  await clock.advance(3 * M)
  expect(forks).toHaveLength(1)
})

test('the chat\'s size counts the last reply, which a beat reads too', async ($: Engine, on: On) => {
  // the window counts the last prompt: 45k; with its 6k answer the chat is 51k, over a 50k minimum
  const reply = (output: number) => ({ input_tokens: 1_000, output_tokens: output, cache_read_input_tokens: 44_000, cache_creation_input_tokens: 0 })
  const world = { contextTokens: 45_000, lastUsage: reply(6_000), settings: { skipSmall: true, skipSmallTokens: 50_000 } }
  const { logs } = await setup($, on, world)
  await $.turn.complete(turn)
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · next beat in 50m')
  world.lastUsage = reply(4_000) // 49k
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  expect(logs).toEqual(['beats will skip: this chat is 49k tokens, under your 50k minimum'])
})

test('stops on a rate limit', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: usage(0, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [err] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe('stopped: rate limited')
  expect((await stateNow($)).session.enabled).toBe(false)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE]) // not retried
})

test('a beat with nothing to fork stops beating', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [{ isAnswered: false, reason: 'nothing-to-fork' }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('stopped: nothing to keep warm')
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('any usage window past Stop at usage stops beating, the seven-day one too', async ($: Engine, on: On) => {
  const rateLimits = [{ kind: 'five_hour', percentUsed: 40 }, { kind: 'seven_day', percentUsed: 92 }, { kind: 'seven_day_opus', percentUsed: 95 }]
  const { clock, forks, logs } = await setup($, on, { rateLimits })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([])
  expect(logs.at(-1)).toBe('stopped: seven-day usage at 92%, past 90%') // the first window past it
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('retries a transient error a minute later', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { fork: [err, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY])
})

test('retries a failing beat three times, a minute apart, then waits for the next turn', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [err, err, err, err, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE, IDLE + RETRY, IDLE + 2 * RETRY, IDLE + 3 * RETRY])
  expect(logs.at(-1)).toBe('beats wait for your next turn: overloaded 4 times in a row')
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'beats kept failing' })
  // the next turn starts beats again, the retries counted afresh
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks.at(-1)).toBe(2 * IDLE + IDLE)
  expect((await stateNow($)).session.paused).toBe(null)
})

test('a beat that goes through counts the retries afresh', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { fork: [err, err, ok, err, err, err, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 2 * RETRY)
  await clock.advance(IDLE + 2 * RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY, IDLE + 2 * RETRY, 2 * IDLE + 2 * RETRY, 2 * IDLE + 3 * RETRY, 2 * IDLE + 4 * RETRY])
})

for (const [what, status, error] of [
  ['a dropped connection', null, 'unknown'], ['a timeout', 408, 'unknown'], ['a conflict', 409, 'unknown'], ['a server error', 500, 'server_error'],
] as const) {
  test(`${what} is retried a minute later`, async ($: Engine, on: On) => {
    const err = { isAnswered: false, reason: 'api-error', status, error, usage: usage(0, 0) }
    const { clock, forks, logs } = await setup($, on, { fork: [err, ok] })
    await cmd($, 'on')
    await $.turn.complete(turn)
    await clock.advance(IDLE + RETRY)
    expect(forks).toEqual([IDLE, IDLE + RETRY])
    expect(logs.at(-1)).toContain('cache renewed')
  })
}

test('an aborted beat is retried a minute later', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { fork: [{ isAnswered: false, reason: 'aborted', usage: usage(0, 0) }, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + RETRY)
  expect(forks).toEqual([IDLE, IDLE + RETRY])
})

for (const [status, error] of [[401, 'authentication_failed'], [null, 'cloud_credential_error'], [402, 'billing_error']] as const) {
  test(`${error} stops beating, and no beat follows`, async ($: Engine, on: On) => {
    const { clock, forks, logs } = await setup($, on, { fork: [{ isAnswered: false, reason: 'api-error', status, error, usage: usage(0, 0) }] })
    await cmd($, 'on')
    await $.turn.complete(turn)
    await clock.advance(IDLE + 5 * RETRY)
    expect(forks).toEqual([IDLE])
    expect(logs.at(-1)).toBe(`stopped: API error (${error})`)
    expect((await stateNow($)).session.enabled).toBe(false)
  })
}

test('a refused request waits for the next turn, which sends another, and beats go on from it', async ($: Engine, on: On) => {
  const bad = { isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage: usage(0, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [bad, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 5 * RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('beats wait for your next turn: the API refused the beat (400 invalid_request)')
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'the API refused the beat' })
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, IDLE + 5 * RETRY + IDLE])
})

test('a beat that failed after the cache was read counts as kept warm, and is not retried', async ($: Engine, on: On) => {
  const late = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(90_000, 0) }
  const { clock, forks, logs } = await setup($, on, { fork: [late, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 5 * RETRY)
  expect(forks).toEqual([IDLE])
  expect(logs.some(l => l.includes('retry'))).toBe(false)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
})

test('an empty reply is a beat: the request read the cache', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [{ isAnswered: false, reason: 'empty-reply', usage: usage(90_000, 10) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('♥ cache renewed (90,000 read, 10 written)')
  expect((await stateNow($)).session.beats).toBe(1)
})

test('the heart rides the hint row as its dim tail: still while waiting, beating once armed', async ($: Engine, on: On) => {
  const { clock, tails } = await setup($, on)
  await draw($, HINT)
  expect(tails.at(-1)).toBeUndefined()
  await cmd($, 'on')
  await draw($, HINT)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`)
  await $.turn.complete(turn)
  await clock.advance(5 * TICK)
  await draw($, HINT)
  expect(BEAT.map(f => `${f} ×0`)).toContain(tails.at(-1))
})

const WORKING = { ...HINT, props: { ...HINT.props, isWorking: true } } as const

test('the heart shows through a turn: still while a request is on its way or the turn is a conversation\'s first, beating once the turn goes quiet', async ($: Engine, on: On) => {
  const { clock, tails, reads } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' }) // the conversation's first turn: a beat would write what its next request won't read
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`)
  reads.push(usage(30_000, 14_000))
  await step($, 't1', 0)
  await clock.advance(10 * TICK)
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`) // its request has landed, and the first turn still waits for its end
  await $.turn.complete({ ...turn, turnId: 't1' })

  await $.turn.start({ text: 'run the tests', turnId: 't2' })
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`) // a request on its way
  reads.push(usage(20_000, 24_000)) // read short of the 44k cached: it sent the conversation anew
  await step($, 't2', 0)
  await clock.advance(10 * TICK)
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`) // beats wait for the turn's next request
  reads.push(usage(44_000, 300))
  await step($, 't2', 1) // the tool ended and its request read what the last cached: a quiet stretch with its countdown armed
  const seen = new Set<string | undefined>()
  for (let i = 0; i < BEAT.length; i++) {
    await draw($, WORKING)
    seen.add(tails.at(-1))
    await clock.advance(TICK)
  }
  expect(seen.size).toBeGreaterThan(1)
  expect([...seen].every(t => BEAT.map(f => `${f} ×0`).includes(t!))).toBe(true)
})

test('off, no heart shows through a turn', async ($: Engine, on: On) => {
  const { tails } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await draw($, WORKING)
  expect(tails.at(-1)).toBeUndefined()
})

test('a beat plays the blast in place of the heartbeat', async ($: Engine, on: On) => {
  const { clock, tails } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M + 3 * TICK + TICK / 2)
  await draw($, HINT)
  expect(BLAST.map(f => `${f} ×1`)).toContain(tails.at(-1))
  await clock.advance(2000)
  await draw($, HINT)
  expect(BEAT.map(f => `${f} ×1`)).toContain(tails.at(-1))
})

test('the variant picks the frames; the count can hide; still when not animated', async ($: Engine, on: On) => {
  const { clock, tails, store } = await setup($, on, { settings: { variant: 'ecg', showCount: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * TICK)
  await draw($, HINT)
  expect(variant('ecg').loop).toContain(tails.at(-1))
  store.set('settings', { ...DEFAULTS, variant: 'ecg', heartAnimate: false })
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  await clock.advance(7 * TICK)
  await draw($, HINT)
  expect(tails.at(-1)).toBe(`${variant('ecg').loop[0]} ×0`)
})

test('a preset is drawn as hex, lit a lighter shade', () => {
  expect(spans('x', { ...lookOf(DEFAULTS, 'line'), color: 'red', effect: 'flash' }, 0, true)).toEqual([{ text: 'x', color: '#f1a09c', dim: false }])
})

test('on its own line the heart takes the color', async ($: Engine, on: On) => {
  await setup($, on, { settings: { heartPlacement: 'line', heartColor: 'claude' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  const ui = await $.ui.mount(HINT)
  const texts = await ui.findAll({ type: 'Text' })
  await ui.unmount()
  expect(texts[0]?.text).toBe('engine')
  expect(BEAT).toContain(texts[1]?.text)
  expect(texts[1]?.props).toMatchObject({ color: 'claude' })
  expect(texts[2]?.text).toBe(' ×0')
})

/** The day a 90k-token beat on Opus 5.5 leaves: it read 90,000 at a twentieth of an input token each. */
const BEAT_DAY = { ...emptyDay(), beats: 1, read: 90_000, beatCost: 4_500 }

const buttons = async (ui: { findAll: (q: { type: string }) => Promise<{ key?: string }[]> }, prefix: string) =>
  (await ui.findAll({ type: 'Button' })).map(b => b.key ?? '').filter(k => k.startsWith(prefix))

test('the settings pane: seven tabs (Status, Stats and five of settings), two choices flip in place, more open a list, help for what\'s focused', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await cmd($, 'settings')).toBe('settings opened')
  expect(await cmd($, 'config')).toBe('settings opened') // unlisted, for the hand that types it
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await buttons(ui, 'tab:')).toEqual(['tab:summary', 'tab:stats', 'tab:beating', 'tab:limits', 'tab:heart', 'tab:status', 'tab:alerts'])
  expect(await ui.find({ key: 'session' })).toBeDefined() // `settings` opens on Beating
  expect([(await ui.find({ key: 'beatNow' }))?.text, (await ui.find({ key: 'reset' }))?.text]).toEqual(['Beat now', 'Reset all'])
  expect((await ui.find({ key: 'folder' }))?.text).toBe('Settings for          all folders')

  await ui.press({ key: 'row:defaultOn' }) // two values: flips
  expect(stored(store).defaultOn).toBe(true)
  await move($, 'row:defaultOn') // the kit moves no focus on a press: the person's arrows do
  expect(await ui.find({ type: 'Text', text: /^Whether new sessions start beating/ })).toBeDefined() // the focused row's help
  await ui.press({ key: 'row:onModelSwitch' }) // two named choices flip too
  expect(stored(store).onModelSwitch).toBe('warm')
  expect(await buttons(ui, 'opt:')).toHaveLength(0)

  await ui.press({ key: 'row:interval' }) // more: a list, its help above it
  expect(await buttons(ui, 'opt:')).toHaveLength(6)
  expect(await ui.find({ type: 'Text', text: /^How long you're idle before a beat/ })).toBeDefined()
  await ui.press({ key: 'opt:1' })
  expect(stored(store).interval).toBe(4)
  expect(await ui.find({ key: 'row:interval' })).toBeDefined() // back on the tab

  await ui.press({ key: 'session' })
  expect(await cmd($, '')).toContain('on, every 4m idle')

  await ui.press({ key: 'tab:limits' })
  expect(await ui.find({ key: 'row:skipSmallTokens' })).toBeUndefined() // shows only once skipping
  await ui.press({ key: 'row:skipSmall' })
  expect(await ui.find({ key: 'row:skipSmallTokens' })).toBeDefined()
  expect(await ui.find({ key: 'beatNow' })).toBeUndefined()

  await ui.press({ key: 'tab:heart' })
  await ui.press({ key: 'row:variant' })
  expect(await buttons(ui, 'opt:')).toHaveLength(19)
  await ui.press({ key: 'opt:13' })
  expect(stored(store).variant).toBe('orbit')

  await ui.press({ key: 'row:heartTiming' }) // lub-dub, the default, flips to linear
  expect(stored(store).heartTiming).toBe('linear')
  await move($, 'row:heartTiming')
  expect(await ui.find({ type: 'Text', text: /^lub-dub beats twice, then rests/ })).toBeDefined()
  expect(await ui.find({ key: 'row:heartColor' })).toBe(undefined) // on the hint line the heart is dim: no color to pick
  expect(await ui.find({ key: 'folder' })).toBeDefined() // on every tab

  await ui.press({ key: 'tab:alerts' })
  expect(await ui.find({ key: 'reset' })).toBe(undefined)
  await ui.unmount()
})

const move = ($: Engine, element: string) => $.ui.focus({ component: 'Pane', requestId: PANE, element, origin: { kind: 'person' } })

test('on the tab bar the arrows switch tabs, and do not go down into one', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await move($, 'tab:heart')).toEqual({})
  expect(await ui.find({ key: 'row:variant' })).toBeDefined() // the page follows
  expect((await move($, 'row:variant')).deny).toBeDefined() // Enter goes in, not ↓
  await move($, 'tab:alerts')
  expect(await move($, 'row:onBeat')).toEqual({}) // off the last tab: round to the first, Status
  expect(await ui.find({ key: 'row:onBeat' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Cache' })).toBeDefined()
  expect(await move($, 'row:interval')).toEqual({}) // off the first tab, the other way: round to the last
  expect(await ui.find({ key: 'row:onBeat' })).toBeDefined()
  await move($, 'tab:beating')
  expect((await move($, 'row:interval')).deny).toBeDefined() // from a middle tab, Enter goes in
  await ui.unmount()
})

test('in a tab\'s settings the arrows do not climb out to the tab bar', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await move($, 'row:interval')).toEqual({})
  expect((await move($, 'tab:alerts')).deny).toBeDefined() // Esc does
  expect(await move($, 'row:defaultOn')).toEqual({})
  await ui.unmount()
})

test('the focused option of a picker shows in the preview before it is picked', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:status' })
  await ui.press({ key: 'row:lineColor' })
  await $.ui.focus({ component: 'Pane', requestId: PANE, element: 'opt:2', origin: { kind: 'person' } }) // permission
  const line = (await ui.findAll({ type: 'Text' })).find(t => t.text?.includes('cache kept warm'))
  expect(line?.props).toMatchObject({ color: 'permission' })
  expect(stored(store).lineColor).toBe('claude')
  await ui.unmount()
})

test('the store keeps only what differs from the defaults', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'global on')
  expect(store.get('settings')).toEqual({ defaultOn: true })
})

test('by default the beat line keeps a blank line from the turn row', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, row('r1'))
  await clock.advance(3 * M)
  const ui = await $.ui.mount(row('r1'))
  expect((await ui.findAll({ type: 'Box' })).some(b => b.props?.marginTop === 1 && b.text?.includes('kept warm'))).toBe(true)
  await ui.unmount()
})

test('settings changes keep another session\'s; reset asks twice', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:defaultOn' })
  store.set('settings', { ...stored(store), interval: 10 }) // another session's change
  await ui.press({ key: 'tab:limits' })
  await ui.press({ key: 'row:stopAtUsage' })
  await ui.press({ key: 'opt:0' })
  expect(stored(store)).toMatchObject({ interval: 10, stopAtUsage: 80, defaultOn: true })
  await ui.press({ key: 'tab:beating' })
  await ui.press({ key: 'reset' })
  expect(stored(store).interval).toBe(10)
  expect((await ui.find({ key: 'reset' }))?.text).toBe('Press again to reset all')
  await ui.press({ key: 'reset' })
  expect(stored(store)).toEqual(DEFAULTS)
  await ui.unmount()
})

type Args = Record<string, unknown>
const call = ($: Engine, name: keyof typeof TOOL, args: Args = {}) =>
  $.tool.call({ tool: name === 'state' ? 'mcp__cachebeat__state' : 'mcp__cachebeat__set', ...args } as never)
const stateNow = async ($: Engine, args: Args = {}) => JSON.parse((await call($, 'state', args)).result as string)
const FRESH = { enabled: false, intervalMinutes: 50, intervalFrom: 'auto', keepAliveUntil: null, keepAliveUntilLocal: null, keepAliveMinutesLeft: null, beats: 0, lastBeatReadTokens: null, lastBeatWrittenTokens: null, nextBeat: null, skipping: null, paused: null, coldGuard: true, coldGuardFrom: 'settings', coldGuardAsked: 0, coldSends: 0, coldSendTokens: 0 }
const FRESH_CACHE = { state: 'unknown', ttl: '1h', lastReadMinutesAgo: null, minutesLeft: null, coldForMinutes: null, coldBecause: null, contextTokens: null, recacheInputTokens: null }
const LIMITS = [{ kind: 'five_hour', percentUsed: 10 }] // the stub's usage windows
const FRESH_CONTEXT = { tokens: null, window: 200_000, percent: null, autoCompactAt: null, compactions: 0, lastCompactionMinutesAgo: null, lastMessageMinutesAgo: null }
const props = (x: unknown) => (x as { properties: Record<string, unknown> }).properties
const toolRow = (component: 'ToolUse' | 'ToolResult', tool: string, input: unknown) => ({
  plugin: 'cachebeat', surface: 'terminal', component, requestId: 'u1',
  props: component === 'ToolUse'
    ? { tool_use_id: 'u1', tool, input, isRunning: false, isErrored: false, isInterrupted: false }
    : { tool_use_id: 'u1', tool, output: '{}', isErrored: false },
}) as never

test('each tool\'s description fits the 4096 characters the model reads before tool search', () => {
  // $.tool.register warns at load, on every user's screen, past this
  for (const spec of [STATE, SET]) expect(spec.description.length).toBeLessThanOrEqual(4096)
})

test('both tools register, every setting in the schema with the pane\'s ranges', async ($: Engine, on: On) => {
  const { specs } = await setup($, on)
  expect(specs).toEqual([STATE, SET])
  expect([STATE.name, SET.name]).toEqual(['state', 'set']) // the names TOOL spells out
  const settings = props(props(SET.inputSchema).settings)
  expect(Object.keys(settings).sort()).toEqual(Object.keys(DEFAULTS).sort())
  expect((settings.interval as Args).anyOf).toEqual([{ enum: ['auto'] }, { type: 'number', minimum: parseMinutes.min, maximum: parseMinutes.max }, { type: 'null' }])
  expect((settings.heartSpeed as Args).anyOf).toEqual([{ enum: ['slow', 'normal', 'fast'] }, { type: 'number', minimum: 20, maximum: 500 }, { type: 'null' }])
})

test('state on a fresh session: off, at the default interval, the settings as they are', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await stateNow($)).toEqual({ session: { ...FRESH, usageLimits: LIMITS }, cache: FRESH_CACHE, context: FRESH_CONTEXT, settings: DEFAULTS, folder: { path: HOME, own: {} }, defaults: {} })
  await call($, 'set', { settings: { interval: 30, showTokens: false } })
  expect((await stateNow($)).defaults).toEqual({ interval: 'auto', showTokens: true })
})

const set = async ($: Engine, args: Args) => JSON.parse((await call($, 'set', args)).result as string)

test('a keep-alive time turns beating on and leaves the interval; null drops it', async ($: Engine, on: On) => {
  const { store, clock } = await setup($, on)
  const until = new Date(clock.now() + 120 * M).toISOString()
  const local = clockText(clock.now() + 120 * M, clock.now())
  expect(await set($, { session: { keepAliveMinutes: 120 } })).toEqual({
    changed: ['session.enabled', 'session.keepAliveMinutes'],
    session: { ...FRESH, enabled: true, keepAliveUntil: until, keepAliveUntilLocal: local, keepAliveMinutesLeft: 120, nextBeat: 'after the first message' }, settings: {}, shadowed: [],
  })
  expect(stored(store).interval).toBe('auto')
  expect(await set($, { session: { keepAliveMinutes: null } })).toEqual({
    changed: ['session.keepAliveMinutes'], session: { ...FRESH, enabled: true, nextBeat: 'after the first message' }, settings: {}, shadowed: [],
  })
  expect((await set($, { session: { keepAliveMinutes: null } })).changed).toEqual([]) // none to drop
})

test('turning off through the tool drops the keep-alive time with it', async ($: Engine, on: On) => {
  await setup($, on)
  await set($, { session: { keepAliveMinutes: 120 } })
  const off = await set($, { session: { enabled: false } })
  expect([off.changed, off.session.keepAliveUntil, off.session.keepAliveMinutesLeft]).toEqual([['session.enabled'], null, null])
})

test('set answers with what changed and those settings alone; null resets a setting', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await set($, { settings: { skipSmall: true, skipSmallTokens: 35_000, interval: 'auto' } })).toEqual({
    changed: ['settings.skipSmall', 'settings.skipSmallTokens'], session: FRESH, settings: { skipSmall: true, skipSmallTokens: 35_000 }, shadowed: [],
  })
  expect(await set($, { settings: { skipSmallTokens: null, heartHex: null } })).toEqual({
    changed: ['settings.skipSmallTokens'], session: FRESH, settings: { skipSmallTokens: 20_000 }, shadowed: [],
  })
  expect(stored(store)).toEqual({ ...DEFAULTS, skipSmall: true })
  // a session that follows the default moves with it, but the call changed the default alone
  expect(await set($, { settings: { interval: 30 } })).toEqual({
    changed: ['settings.interval'], session: { ...FRESH, intervalMinutes: 30, intervalFrom: 'all folders' }, settings: { interval: 30 }, shadowed: [],
  })
})

test('a default interval is saved, and a session that follows it beats at it', async ($: Engine, on: On) => {
  const { clock, forks, store } = await setup($, on)
  await call($, 'set', { session: { enabled: true }, settings: { interval: 30 } })
  expect(stored(store).interval).toBe(30)
  await $.turn.complete(turn)
  await clock.advance(30 * M)
  expect(forks).toEqual([30 * M])
})

test('settings take the pane\'s values: named or custom, with units', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await call($, 'set', { settings: { skipSmall: true, skipSmallTokens: 35_000, lineSpeed: 65 } })
  expect([stored(store).skipSmall, stored(store).skipSmallTokens, stored(store).lineSpeed]).toEqual([true, 35_000, 65])
  await call($, 'set', { settings: { lineSpeed: 'fast', skipSmall: false } })
  expect([stored(store).lineSpeed, stored(store).skipSmall]).toEqual(['fast', false])
  expect([accept('skipSmallTokens', '35k'), accept('skipSmall', false), accept('heartHex', '#AABBCC')]).toEqual([35_000, false, '#aabbcc'])
  expect([accept('lineHex', 'red'), accept('interval', 56), accept('heartTiming', 3), accept('nope', 1)]).toEqual([undefined, undefined, undefined, undefined])
})

test('a call with any bad value is refused whole, saying what each takes', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  const deny = async (args: Args) => (await call($, 'set', args)).deny
  expect(await deny({ session: { keepAliveMinutes: 4 } })).toBe('nothing changed: session.keepAliveMinutes takes 5–2880 minutes or null, not 4')
  expect(await deny({ session: { keepAliveMinutes: 2881 } })).toBe('nothing changed: session.keepAliveMinutes takes 5–2880 minutes or null, not 2881')
  expect(await deny({ session: { keepAliveMinutes: 30, enabled: false } }))
    .toBe('nothing changed: session.keepAliveMinutes keeps this session beating for that long, so it can\'t come with enabled: false')
  // a session still holding the schema from before the interval became a setting
  expect(await deny({ session: { intervalMinutes: 20 } }))
    .toBe('nothing changed: session has no intervalMinutes: the beat interval is settings.interval (or folder.interval), and session.keepAliveMinutes keeps the cache warm for that long')
  expect(await deny({ settings: { variant: 'nope' } })).toStartWith('nothing changed: settings.variant takes classic, pulse,')
  expect(await deny({ settings: { skipSmallTokens: 5 } })).toBe('nothing changed: settings.skipSmallTokens takes 1000–1000000 tokens or null, not 5')
  expect(await deny({ settings: { bogus: 1 }, session: 'on' })).toBe('nothing changed: session is an object, not "on"; settings has no bogus')
  // names every object has are refused like any other, not read off Object.prototype
  expect(await deny({ settings: { toString: null, constructor: 1 } })).toBe('nothing changed: settings has no toString; settings has no constructor')
  expect(await deny(JSON.parse('{"folder": {"__proto__": 1, "hasOwnProperty": null}}'))).toBe('nothing changed: folder has no __proto__; folder has no hasOwnProperty')
  expect(await deny({ session: { keepAliveMinutes: 20 }, settings: { interval: 30, stopAtUsage: 5, heartTiming: 'fast' } }))
    .toBe('nothing changed: settings.stopAtUsage takes 10–100 percent or null, not 5; settings.heartTiming takes lubdub, linear, or null, not "fast"')
  expect(store.has('settings')).toBe(false)
  expect((await stateNow($)).session).toEqual({ ...FRESH, usageLimits: LIMITS })
})

test('a setting or a session key beside session, settings and folder is refused by name, not answered "no change"', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  const denied = async (args: Args) => (await call($, 'set', args)).deny
  // as a model called it: the setting at the top level, its value a string
  expect(await denied({ coldGuardTokens: '1000' }))
    .toBe('nothing changed: coldGuardTokens is a setting: put it in settings (all folders) or folder (this folder), as settings.coldGuardTokens')
  expect(await denied({ enabled: true, keepAliveMinutes: 30 }))
    .toBe('nothing changed: enabled belongs in session, as session.enabled; keepAliveMinutes belongs in session, as session.keepAliveMinutes')
  // refused whole: the rest of the call isn't applied either
  expect(await denied({ settings: { interval: 30 }, interval: 20 })).toStartWith('nothing changed: interval is a setting')
  expect(store.has('settings')).toBe(false)
  expect((await stateNow($)).session.enabled).toBe(false)
  // the same setting in its place goes through
  expect((await set($, { settings: { coldGuardTokens: '1000' } })).changed).toEqual(['settings.coldGuardTokens'])
})

test('the names Claude Code carries beside a call\'s arguments are not read as misplaced', async ($: Engine, on: On) => {
  await setup($, on)
  const r = await call($, 'set', { session: { enabled: true }, tool_use_id: 'toolu_1', requestMeta: { trace: 'x' }, somethingNew: 1 })
  expect(r.deny).toBeUndefined()
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('turned on mid-turn, it says so, and beats an interval after the turn ends', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  const r = JSON.parse((await call($, 'set', { session: { enabled: true } })).result as string)
  expect(r.session.nextBeat).toBe('50m after the request on its way was sent') // the turn's first request
  await $.turn.complete(turn)
  expect((await stateNow($)).session.nextBeat).toBe('in 50m')
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE])
})

test('turned off with a settings change too, the beat already set does not come', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await call($, 'set', { session: { enabled: true } })
  await $.turn.complete(turn)
  await call($, 'set', { session: { enabled: false }, settings: { skipSmall: false } })
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
})

test('the tools answer without the permission path beneath them', async ($: Engine, on: On) => {
  on('classic.PreToolUse', () => ({ deny: 'no' }))
  await setup($, on)
  const bash = await $.tool.call({ tool: 'Bash', command: 'ls' }) // the hook is live for other tools
  expect([bash.isError, bash.text]).toEqual([true, 'no'])
  expect((await stateNow($)).session).toEqual({ ...FRESH, usageLimits: LIMITS })
})

test('a subagent can read, never change', async ($: Engine, on: On) => {
  await setup($, on)
  expect((await call($, 'set', { agentId: 'sub', session: { enabled: true } })).deny).toBe('Only the main conversation changes cachebeat.')
  expect((await stateNow($, { agentId: 'sub' })).session).toEqual({ ...FRESH, usageLimits: LIMITS })
})

/** The sections an answer has, in the order it gives them. */
const keysOf = (answer: Record<string, unknown>) => Object.keys(answer)

test('state with only answers the sections named, once the loop has read the whole', async ($: Engine, on: On) => {
  await setup($, on)
  await stateNow($) // the first read
  expect(keysOf(await stateNow($, { only: ['context'] }))).toEqual(['context'])
  expect(keysOf(await stateNow($, { only: ['session', 'cache'] }))).toEqual(['session', 'cache']) // in the order the answer keeps, not the order asked
  expect(keysOf(await stateNow($, { only: ['settings'] }))).toEqual(['settings', 'folder', 'defaults']) // no allFolders while the folder has none of its own
  await call($, 'set', { folder: { stopAtUsage: 80 } })
  expect(keysOf(await stateNow($, { only: ['settings'] }))).toEqual(['settings', 'folder', 'allFolders', 'defaults'])
  expect(keysOf(await stateNow($, { only: [] }))).toEqual(['session', 'cache', 'context', 'settings', 'folder', 'allFolders', 'defaults']) // nothing named: all
  expect(keysOf(await stateNow($))).toEqual(['session', 'cache', 'context', 'settings', 'folder', 'allFolders', 'defaults'])
})

test('a loop\'s first read is answered whole whatever it names, and says why; the next is not widened', async ($: Engine, on: On) => {
  await setup($, on)
  const first = await stateNow($, { only: ['context'] })
  expect(keysOf(first)).toEqual(['whole', 'session', 'cache', 'context', 'settings', 'folder', 'defaults'])
  expect(first.whole).toBe('your first read in this conversation')
  expect(keysOf(await stateNow($, { only: ['context'] }))).toEqual(['context'])
  expect(keysOf(await stateNow($))).not.toContain('whole') // a read that named nothing was whole already
})

test('a read that named nothing, as a loop\'s first, says nothing of being widened', async ($: Engine, on: On) => {
  await setup($, on)
  expect(keysOf(await stateNow($))).toEqual(['session', 'cache', 'context', 'settings', 'folder', 'defaults'])
  expect(keysOf(await stateNow($, { only: ['cache'] }))).toEqual(['cache']) // and it counts as the first read
})

test('after /clear, a compaction of the main conversation, or a /rewind, a narrow read is whole again', async ($: Engine, on: On) => {
  const { rewind, talk } = await setup($, on)
  const narrow = async () => keysOf(await stateNow($, { only: ['cache'] }))
  const WHOLE = ['whole', 'session', 'cache', 'context', 'settings', 'folder', 'defaults']
  talk('long question')
  await $.turn.complete(turn)
  expect(await narrow()).toEqual(WHOLE)
  expect(await narrow()).toEqual(['cache'])
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect(await narrow()).toEqual(WHOLE)
  expect(await narrow()).toEqual(['cache'])
  await $.session.compact({ messages: [said('user', 'summary')] } as never)
  expect(await narrow()).toEqual(WHOLE)
  expect(await narrow()).toEqual(['cache'])
  await $.session.compact({ messages: [said('user', 'summary')], agentId: 'sub' } as never) // a subagent's own: not the conversation Claude read it in
  expect(await narrow()).toEqual(['cache'])
  talk('another question')
  await $.turn.complete(turn)
  rewind(2)
  await $.turn.start({ text: 'again', turnId: 't3' }) // the turn after a /rewind, which no event tells of
  expect(await narrow()).toEqual(WHOLE)
  expect(await narrow()).toEqual(['cache'])
})

// beating off, or the next message before a beat is due: nothing but the turn's start sees the rewind
for (const [name, isOn] of [['with beating off', false], ['with beating on, the next turn before a beat is due', true]] as const) {
  test(`a /rewind clears what Claude read of the state ${name}`, async ($: Engine, on: On) => {
    const { rewind, talk } = await setup($, on)
    if (isOn) await cmd($, 'on')
    talk('long question')
    await $.turn.start({ text: 'long question', turnId: 't1' })
    expect(keysOf(await stateNow($, { only: ['context'] }))).toContain('whole')
    expect(keysOf(await stateNow($, { only: ['context'] }))).toEqual(['context'])
    await $.turn.complete(turn)
    rewind(2) // back to before the question
    await $.turn.start({ text: 'another question', turnId: 't2' })
    expect(keysOf(await stateNow($, { only: ['context'] }))).toContain('whole')
  })
}

test('an ordinary turn, with no rewind, keeps what Claude read of the state', async ($: Engine, on: On) => {
  const { talk } = await setup($, on)
  talk('long question')
  await $.turn.start({ text: 'long question', turnId: 't1' })
  expect(keysOf(await stateNow($, { only: ['context'] }))).toContain('whole')
  await $.turn.complete(turn)
  talk('another question')
  await $.turn.start({ text: 'another question', turnId: 't2' }) // the conversation only grew
  expect(keysOf(await stateNow($, { only: ['context'] }))).toEqual(['context'])
})

test('a subagent\'s own compaction clears its own read, and no other\'s', async ($: Engine, on: On) => {
  await setup($, on)
  const narrow = async (agentId?: string) => keysOf(await stateNow($, { only: ['cache'], ...(agentId ? { agentId } : {}) }))
  await narrow()
  await narrow('sub')
  await narrow('other')
  expect(await narrow('sub')).toEqual(['cache'])
  await $.session.compact({ messages: [said('user', 'summary')], agentId: 'sub' } as never)
  expect(await narrow('sub')).toContain('whole')
  expect(await narrow('sub')).toEqual(['cache'])
  expect(await narrow('other')).toEqual(['cache'])
  expect(await narrow()).toEqual(['cache'])
  await $.session.compact({ messages: [said('user', 'summary')], agentId: 'other', trigger: 'precompute' } as never) // installs nothing
  expect(await narrow('other')).toEqual(['cache'])
})

test('a subagent\'s first read is whole after the main loop\'s, and its context says whose it is', async ($: Engine, on: On) => {
  await setup($, on)
  const main = await stateNow($, { only: ['context'] })
  expect(main.context).not.toHaveProperty('of')
  const sub = await stateNow($, { only: ['context'], agentId: 'sub' })
  expect(keysOf(sub)).toEqual(['whole', 'session', 'cache', 'context', 'settings', 'folder', 'defaults'])
  expect(sub.context.of).toBe('main conversation')
  expect(keysOf(await stateNow($, { only: ['context'], agentId: 'sub' }))).toEqual(['context'])
  expect(keysOf(await stateNow($, { only: ['cache'], agentId: 'other' }))).toContain('whole') // each subagent has its own first read
  expect(keysOf(await stateNow($, { only: ['context'] }))).toEqual(['context'])
})

test('context: the engine\'s figures, null where it has none, and the compactions cachebeat saw', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { contextTokens: 80_000, contextPercent: 40, breakdown: { isAutoCompactEnabled: true, autoCompactThreshold: 167_000 } })
  await stateNow($)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await clock.advance(5 * M)
  expect((await stateNow($, { only: ['context'] })).context).toEqual({
    tokens: 80_000, window: 200_000, percent: 40, autoCompactAt: 167_000, compactions: 0, lastCompactionMinutesAgo: null, lastMessageMinutesAgo: 5,
  })
  await $.turn.complete(turn)
  await $.session.compact({ messages: [said('user', 'summary')] } as never)
  await clock.advance(3 * M)
  expect((await stateNow($, { only: ['context'] })).context).toMatchObject({ compactions: 1, lastCompactionMinutesAgo: 3, lastMessageMinutesAgo: 3 }) // the turn ended at 5m
  await $.session.compact({ messages: [said('user', 'summary')] } as never)
  expect((await stateNow($, { only: ['context'] })).context).toMatchObject({ compactions: 2, lastCompactionMinutesAgo: 0 })
  await $.session.compact({ messages: [said('user', 'summary')], agentId: 'sub' } as never)
  expect((await stateNow($, { only: ['context'] })).context.compactions).toBe(2) // a subagent's compaction is not the conversation's
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect((await stateNow($, { only: ['context'] })).context).toMatchObject({ compactions: 0, lastCompactionMinutesAgo: null, lastMessageMinutesAgo: null })
})

test('context is null where the engine has no figure, and auto-compact off gives no threshold', async ($: Engine, on: On) => {
  await setup($, on, { breakdown: { isAutoCompactEnabled: false, autoCompactThreshold: 167_000 } })
  expect((await stateNow($)).context).toEqual(FRESH_CONTEXT) // no tokens, no percent yet
})

test('a bad only is refused, naming the sections', async ($: Engine, on: On) => {
  await setup($, on)
  await stateNow($)
  const ONLY = 'nothing read: only takes context, cache, session, or settings'
  expect((await call($, 'state', { only: 'cache' })).deny).toBe(`${ONLY}, in a list, not "cache"`)
  expect((await call($, 'state', { only: ['beats'] })).deny).toBe(`${ONLY}, not "beats"`)
  expect((await call($, 'state', { only: ['cache', 'beats', 'x'] })).deny).toBe(`${ONLY}, not "beats" or "x"`)
  expect((await call($, 'state', { only: ['cache', 'beats'], agentId: 'sub' })).deny).toBe(`${ONLY}, not "beats"`)
  expect(keysOf(await stateNow($, { agentId: 'sub', only: ['cache'] }))).toContain('whole') // a refusal reads nothing: the loop's first read is still to come
})

test('set answers which settings it saved that this folder has its own of, and needs no read first', async ($: Engine, on: On) => {
  await setup($, on)
  expect((await set($, { settings: { interval: 30 } })).shadowed).toEqual([]) // the loop's first call, with no read before it
  await call($, 'set', { folder: { interval: 20, showTokens: false } })
  expect((await set($, { settings: { interval: 25, showTokens: false, skipSmall: true } })).shadowed).toEqual(['interval', 'showTokens'])
  expect((await set($, { settings: { interval: 25 } })).shadowed).toEqual(['interval']) // the saved value didn't change, and this folder still keeps its own
  const same = await set($, { settings: { interval: 'auto', showTokens: true } }) // all folders at their defaults already
  expect([same.changed, same.shadowed]).toEqual([['settings.interval', 'settings.showTokens'], ['interval', 'showTokens']])
  const again = await set($, { settings: { interval: 'auto' } })
  expect([again.changed, again.shadowed]).toEqual([[], ['interval']]) // nothing changed for all folders, and this folder still keeps its own 20
  expect((await set($, { settings: { interval: 40 }, folder: { interval: null } })).shadowed).toEqual([]) // dropped by the same call
  expect(keysOf(await stateNow($, { only: ['cache'] }))).toContain('whole') // a set is not a read
})

test('the folder schema repeats no description, and its limits stay', async ($: Engine, on: On) => {
  await setup($, on)
  const own = props((props(SET.inputSchema).folder as { anyOf: unknown[] }).anyOf[0])
  const all = props(props(SET.inputSchema).settings)
  expect(Object.keys(own).sort()).toEqual(Object.keys(all).sort())
  expect(Object.values(own).filter(f => 'description' in (f as object))).toEqual([])
  expect(typeof (all.interval as Args).description).toBe('string')
  expect((own.interval as Args).anyOf).toEqual((all.interval as Args).anyOf)
  expect((await call($, 'set', { folder: { interval: 0 } })).deny).toBe('nothing changed: folder.interval takes auto, 1–55 minutes, or null, not 0')
})

test('the answers print compact, on one line', async ($: Engine, on: On) => {
  await setup($, on)
  expect((await call($, 'state')).result).not.toContain('\n')
  expect((await call($, 'set', { settings: { interval: 30 }, folder: { stopAtUsage: 80 } })).result).not.toContain('\n')
})

test('state names the usage windows, and when each resets', async ($: Engine, on: On) => {
  await setup($, on, { percentUsed: 37, resetsAt: '2026-11-23T18:00:00Z' })
  expect((await stateNow($)).session.usageLimits).toEqual([{ kind: 'five_hour', percentUsed: 37, resetsAt: '2026-11-23T18:00:00Z' }])
})

// what writing the context again comes to, in input tokens: 1.25× for a five-minute cache and 2× for an hour's
for (const [ttl, env, tokens] of [['1h', {}, 240_012], ['5m', { FORCE_PROMPT_CACHING_5M: '1' }, 150_008]] as const) {
  test(`cache.recacheInputTokens is the conversation at the ${ttl} cache's write price`, async ($: Engine, on: On) => {
    await setup($, on, { lastUsage: usage(40_000, 80_000), env })
    expect((await stateNow($, { only: ['cache'] })).cache).toMatchObject({ ttl, contextTokens: 120_006, recacheInputTokens: tokens })
  })
}

test('the transcript row names what was read', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await draw($, toolRow('ToolUse', TOOL.state, { only: ['context', 'cache'] }))).toEqual(['cachebeat · read context, cache'])
  expect(await draw($, toolRow('ToolUse', TOOL.state, { only: ['settings', 'context'] }))).toEqual(['cachebeat · read context, settings'])
  expect(await draw($, toolRow('ToolUse', TOOL.state, { only: [] }))).toEqual(['cachebeat · read the state'])
  expect(await draw($, toolRow('ToolUse', TOOL.state, { only: ['beats'] }))).toEqual(['cachebeat · read the state'])
})

test('a call is one dim line in the transcript, its answer not drawn', async ($: Engine, on: On) => {
  await setup($, on)
  const change = { session: { enabled: true, keepAliveMinutes: 120 }, settings: { interval: 30, heartPlacement: 'line' } }
  expect(await draw($, toolRow('ToolUse', TOOL.set, change))).toEqual(['cachebeat · this session on for 2h · all folders: Beat after idle 30m, Prompt heart placement own line'])
  expect(await draw($, toolRow('ToolUse', TOOL.set, { session: { keepAliveMinutes: null } }))).toEqual(['cachebeat · this session without a time limit'])
  expect(await draw($, toolRow('ToolUse', TOOL.state, {}))).toEqual(['cachebeat · read the state'])
  expect(await draw($, toolRow('ToolResult', TOOL.set, change))).toEqual([''])
  expect(await draw($, toolRow('ToolResult', TOOL.state, {}))).toEqual([''])
})

test('a call\'s row has a blank line above it, as the engine\'s own tool rows do; its empty answer adds none', async ($: Engine, on: On) => {
  await setup($, on)
  for (const site of [toolRow('ToolUse', TOOL.state, {}), toolRow('ToolUse', TOOL.set, { session: { enabled: true } })]) {
    const ui = await $.ui.mount(site)
    const boxes = await ui.findAll({ type: 'Box' })
    expect(boxes.filter(b => b.props?.marginTop === 1).map(b => b.text)).toEqual([expect.stringMatching(/^cachebeat · /)])
    await ui.unmount()
  }
  const ui = await $.ui.mount(toolRow('ToolResult', TOOL.set, {}))
  expect((await ui.findAll({ type: 'Box' })).some(b => b.props?.marginTop !== undefined && b.props.marginTop !== 0)).toBe(false)
  await ui.unmount()
})

// the cache's lifetime, by Claude Code's own order (code.claude.com/docs/en/prompt-caching)
const TTL_CASES: [string, World, string, number][] = [
  ['a subscription within its usage', {}, '1h', 50],
  ['no subscription: an API key or a cloud provider, as Claude Code reports it', { isSubscription: false, promptCache: { ttl: '5m' } }, '5m', 4],
  ['Claude Code\'s report, over the usage windows', { promptCache: { ttl: '5m' } }, '5m', 4],
  // empty windows are a new process before its first response as much as an API key: no reading says which
  ['no usage windows and no report: unknown, and beats keep the hour they start with', { isSubscription: false }, 'unknown', 50],
  ['a subscription on usage credits', { percentUsed: 100, settings: { stopAtUsage: 100 } }, '5m', 4],
  ['FORCE_PROMPT_CACHING_5M, over every other choice', { env: { FORCE_PROMPT_CACHING_5M: '1', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } }, '5m', 4],
  ['CLAUDE_CODE_PROMPT_CACHE_TTL, over the setting', { env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' }, settingsFile: { promptCacheTtl: '1h' } }, '5m', 4],
  ['the promptCacheTtl setting, off a subscription', { isSubscription: false, settingsFile: { promptCacheTtl: '1h' } }, '1h', 50],
  ['the setting, over ENABLE_PROMPT_CACHING_1H', { env: { ENABLE_PROMPT_CACHING_1H: '1' }, settingsFile: { promptCacheTtl: '5m' } }, '5m', 4],
  ['ENABLE_PROMPT_CACHING_1H, off a subscription', { isSubscription: false, env: { ENABLE_PROMPT_CACHING_1H: 'true' } }, '1h', 50],
  ['a value Claude Code ignores', { isSubscription: false, promptCache: { ttl: '5m' }, env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '2h' }, settingsFile: { promptCacheTtl: 'long' } }, '5m', 4],
]
for (const [name, world, ttl, minutes] of TTL_CASES) {
  test(`auto reads the cache's lifetime: ${name}`, async ($: Engine, on: On) => {
    await setup($, on, world)
    const { session, cache } = await stateNow($)
    expect([cache.ttl, session.intervalMinutes]).toEqual([ttl, minutes])
  })
}

test('auto beats at 4m on a five-minute cache', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { isSubscription: false, promptCache: { ttl: '5m' } })
  expect(await cmd($, 'on')).toBe('this session: on, every 4m idle · starts after your first message')
  await $.turn.complete(turn)
  expect(await cmd($, '')).toBe('on, every 4m idle · 0 beats · next beat in 4m · cache warm, 5m left')
  await clock.advance(8 * M)
  expect(forks).toEqual([4 * M, 8 * M])
})

test('under auto, one beat the cache did not serve goes on at the hour: it was an eviction, not the lifetime', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, forks, logs } = await setup($, on, { fork: [miss, ok] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
  expect(logs).toContain('the cache was not served (0 read, 90,000 written): it was written afresh, and beats go on')
  expect((await stateNow($)).cache.ttl).toBe('1h')
})

test('under auto, two beats in a row the cache did not serve beat every 4m from there, and two more misses wait for the next turn', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, forks, logs } = await setup($, on, { fork: [miss, miss, ok, miss, miss] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect(logs.at(-1)).toBe("the cache was not served (0 read, 90,000 written) again: this session's cache lasts 5 minutes, so beats come every 4m")
  expect(await cmd($, '')).toBe('on, every 4m idle · 0 beats · next beat in 4m · cache warm, 5m left')
  expect((await stateNow($)).cache.ttl).toBe('5m')
  await clock.advance(12 * M)
  expect(forks).toEqual([IDLE, 2 * IDLE, 2 * IDLE + 4 * M, 2 * IDLE + 8 * M, 2 * IDLE + 12 * M])
  expect(logs.at(-1)).toBe('beats wait for your next turn: the cache was not served (0 read, 90,000 written)')
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('a request reading the whole cache past five minutes undoes the five-minute finding', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const { clock, logs } = await setup($, on, { fork: [miss, miss] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't' })
  await step($, 't', 0)
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  expect((await stateNow($)).cache.ttl).toBe('5m')
  await cmd($, 'off')
  await clock.advance(20 * M) // no beats, and the whole cache read 20m on
  await $.turn.start({ text: 'and now?', turnId: 't2' })
  await step($, 't2', 0)
  expect(logs.at(-1)).toBe('the cache outlasted 5 minutes: beats go back to every 50m')
  expect((await stateNow($)).cache.ttl).toBe('1h')
})

test('under auto with Cache gone cold set to stop, a cache gone before the hour stops beating there', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { fork: [{ ...ok, usage: usage(0, 90_000) }, ok], settings: { onCold: 'stop' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(IDLE + 8 * M)
  expect(forks).toEqual([IDLE])
  expect(logs.at(-1)).toBe('stopped: the cache was not served (0 read, 90,000 written)')
  expect((await stateNow($)).session.enabled).toBe(false)
})

const SWITCH = {
  from_model: 'claude-opus-5-5', to_model: 'claude-sonnet-5-5', requested_model: 'sonnet', source: 'command', context_tokens: 90_000,
  prompt_cache_warm: true, cache_ttl: '1h', estimated_cache_write_usd: 0.5, pricing: 'catalog',
} as const

test('after /model, beats wait for the next turn', async ($: Engine, on: On) => {
  const { clock, forks, logs, switchTo } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  expect(logs.at(-1)).toBe('beats wait for your next turn: the new model has no cache yet')
  expect((await stateNow($)).session).toMatchObject({ nextBeat: 'after the next turn', paused: 'the model changed' })
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
  await $.turn.complete(onSonnet)
  expect((await stateNow($)).session.paused).toBe(null)
  await clock.advance(IDLE)
  expect(forks.length).toBe(1)
})

test('after /model set to warm, the next beat writes the new model\'s cache and keeps it from there', async ($: Engine, on: On) => {
  const { clock, forks, logs, switchTo } = await setup($, on, {
    settings: { onModelSwitch: 'warm' }, fork: [{ ...ok, usage: usage(0, 90_000) }, ok],
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  expect(logs.at(-1)).toBe("the next beat writes the new model's cache")
  await clock.advance(IDLE)
  expect(logs.at(-1)).toBe("♥ warmed the new model's cache (90,000 written)")
  expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · next beat in 50m · cache warm, 1h left')
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE, 2 * IDLE])
  expect(await cmd($, '')).toBe('on, every 50m idle · 1 beat · next beat in 50m · cache warm, 1h left')
})

test('a model changed with no event in between is caught when the beat comes: it waits, never forks', async ($: Engine, on: On) => {
  const { clock, forks, switchTo } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
  expect((await stateNow($)).session).toMatchObject({ paused: 'the model changed', nextBeat: 'after the next turn' })
})

test('a turn that sent no request warms nothing', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await cmd($, 'on')
  const { usage: _, ...noRequest } = turn
  await $.turn.complete(noRequest)
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
})

test('commands and turns arriving together leave one beat armed', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await Promise.all([cmd($, 'global 5'), $.turn.complete(turn), cmd($, 'global 5'), call($, 'state')])
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M, 10 * M])
})

test('after a compaction between turns, beats wait for the next turn', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.session.compact({ messages: [said('user', 'hi'), said('assistant', 'ok')] } as never) // the transcript, which a session supplies
  expect(logs.at(-1)).toBe('beats wait for your next turn: compaction replaced the conversation')
  expect((await stateNow($)).session.paused).toBe('compaction replaced the conversation')
  await clock.advance(IDLE * 2)
  expect(forks.length).toBe(0)
})

const BAND = (surface: 'terminal' | 'desktop', isWorking = false) => ({
  plugin: 'cachebeat', surface, component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
}) as never
/**
 * cachebeat's texts on the desktop band, once it's checked that what's drawn there besides ('engine', the test's own
 * hook; on a desktop, perhaps another mod's) stays, drawn once. Up to 2.1.322 the band is one chain, which cachebeat's
 * hook wraps, keeping the rest above its line; from 2.1.329 each plugin draws a row of its own, stacked
 */
const bandTexts = async ($: Engine, isWorking = false) => {
  const texts = await draw($, BAND('desktop', isWorking))
  expect(texts.filter(t => t === 'engine')).toHaveLength(1)
  expect([texts[0], texts.at(-1)]).toContain('engine')
  return texts.filter(t => t !== 'engine')
}

test('on the desktop the band keeps its line through a turn', async ($: Engine, on: On) => {
  await setup($, on, { settings: { heartAnimate: false, lineAnimate: false, showTokens: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0) // a request of the turn landed: the countdown is on, the turn running on a tool
  expect(await bandTexts($, true)).toEqual(['♡ next beat in 50m'])
})

test('a command typed over a running turn takes effect at once, and a toast gives its reply', async ($: Engine, on: On) => {
  const { toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const reply = await cmd($, 'on')
  expect((await stateNow($)).session.enabled).toBe(true)
  expect(toasts).toEqual([`cachebeat: ${reply}`])
  await cmd($, '')
  expect(toasts.length).toBe(2) // every command of cachebeat's, not only the one that turns it on
  await $.turn.complete(turn)
  await cmd($, 'off')
  expect(toasts.length).toBe(2) // between turns the reply is drawn at once, and no toast repeats it
})

test('every form of the command typed over a running turn toasts its reply, a mistyped one too', async ($: Engine, on: On) => {
  const { toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const forms = ['on', '30m', '30', 'now', 'banana', 'global 20', 'off', '']
  const replies: string[] = []
  for (const form of forms) replies.push((await cmd($, form))!)
  expect(toasts).toEqual(replies.map(r => `cachebeat: ${r}`))
  expect(replies).toContain(`usage: on, off, a time like 2h, now, guard on|off, stats, settings · global or local: on, off, minutes, auto · local reset`) // banana
})

test('the settings command typed over a running turn toasts nothing: the pane it opens holds toasts until it closes', async ($: Engine, on: On) => {
  const { toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  expect(await cmd($, 'settings')).toBe('settings opened')
  expect(await cmd($, 'config')).toBe('settings opened')
  expect(toasts).toEqual([])
})

test('on the desktop the band above the prompt carries the status line, and a beat logs no line', async ($: Engine, on: On) => {
  const { clock, logs, tails } = await setup($, on, { settings: { heartAnimate: false, lineAnimate: false, showTokens: false } })
  const band = async () => (await draw($, BAND('desktop'))).filter(t => t !== 'engine').join('').replace('\u00a0', ' ') // the space after the heart can't collapse
  expect(await draw($, BAND('terminal'))).toEqual(['engine']) // the terminal has the hint row and the status line
  await cmd($, 'on')
  await $.turn.complete(turn)
  // what's drawn besides (here the engine; on a desktop, perhaps another mod's band) stays
  expect(await bandTexts($)).toEqual(['♡ next beat in 50m']) // one glyph: one run of text, its space kept
  await draw($, { ...HINT, surface: 'desktop' } as never)
  expect(tails.at(-1)).toBe(undefined) // the desktop draws no tail: nothing is added there
  await clock.advance(IDLE)
  expect(logs.some(l => l.startsWith('♥ cache renewed'))).toBe(false)
  expect(await band()).toBe('♥ cache kept warm ×1 · next in 50m')
  await $.classic.PostModelSwitch(SWITCH)
  expect(await band()).toBe('♥ cache kept warm ×1 · waits for your next turn')
})

test('the status line\'s heart beats as one glyph by default, and its setting takes any animation or none', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, HINT) // the hint row starts the heart's clock
  const lead = async () => (await draw($, row('r1'))).filter(t => t !== 'engine').join('')
  const seen = new Set<string>()
  for (let i = 0; i < BEAT.length; i++) {
    seen.add((await lead()).split(' ')[0]!)
    await clock.advance(TICK)
  }
  expect(seen).toEqual(new Set(['♡', '♥'])) // one glyph, never wider
  // a wide animation on the desktop takes a cell per character, as the terminal's grid has it, with a
  // cell's margin before the words
  await set($, { settings: { statusHeart: 'classic' } })
  const texts = await bandTexts($) // what's drawn beside it stays with a wide animation too
  expect(texts.length).toBe(6) // Classic's five cells, then the words
  expect(texts.slice(0, 5).every(t => glyphs(t).length === 1)).toBe(true)
  expect(texts[5]).toBe('next beat in 50m') // a cell's margin before it, not a space
})

test('Claude sets what 0.7.0 added: auto, and what /model does', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { interval: 30 } })
  expect(await set($, { settings: { interval: 'auto', onModelSwitch: 'warm' } })).toMatchObject({
    changed: ['settings.interval', 'settings.onModelSwitch'], session: { intervalMinutes: 50 },
  })
  expect([stored(store).interval, stored(store).onModelSwitch]).toEqual(['auto', 'warm'])
  expect((await call($, 'set', { settings: { onModelSwitch: 'later' } })).deny)
    .toBe('nothing changed: settings.onModelSwitch takes wait, warm, or null, not "later"')
  expect((await call($, 'set', { settings: { interval: 0 } })).deny).toBe('nothing changed: settings.interval takes auto, 1–55 minutes, or null, not 0')
  expect((await stateNow($)).session.intervalFrom).toBe('auto')
  await set($, { settings: { interval: 30 } })
  expect((await stateNow($)).session.intervalFrom).toBe('all folders')
})

test('on a proportional font a heart\'s slot is half again a cell, and line characters overlap into one line', () => {
  expect(slotWidths(variant('wave'))).toEqual([1.5, 1.5, 1.5, 1.5, 1.5])
  expect(slotWidths(variant('charge')).slice(0, 4)).toEqual([1.5, 0.6, 0.6, 1.5]) // its blast's hearts sit among the lines
  expect([slotText('━', 1.5), slotText('━', 0.6), slotText('♥', 1.5)]).toEqual(['━━━', '━', '♥']) // a line spans its slot
  expect(slotWidths(variant('beam')).slice(0, 5)).toEqual([0.6, 0.6, 0.6, 0.6, 0.6]) // lines alone: they touch
  expect(slotWidths(variant('classic'))[0]).toBe(1.5)
  expect(slotWidths(variant('ecg'))[1]).toBe(0.6) // a line character
  expect(slotWidths(variant('ecg')).at(-1)).toBe(1.5) // the heart at its end
  for (const x of VARIANTS) expect(slotWidths(x).length).toBe(cells(x.loop[0]!))
})

test('on the desktop the pane leaves the keys to the app: Tab goes anywhere, and a tab opens when pressed', async ($: Engine, on: On) => {
  const { logs } = await setup($, on)
  // where cachebeat itself tries to put the focus: the kit has none to move, so each try logs why
  const moved = () => logs.filter(l => l.startsWith('focus ')).map(l => l.split(':')[0]!.slice(6))
  await cmd($, 'settings')
  const ui = await $.ui.mount({ ...SETTINGS_PANE, surface: 'desktop' } as never)
  expect(await move($, 'tab:heart')).toEqual({})
  expect(await ui.find({ key: 'row:variant' })).toBe(undefined) // focus alone doesn't open the tab
  expect(await move($, 'row:interval')).toEqual({}) // Tab crosses from the tabs into the settings
  const before = moved().length // the pane opening landed it on the tabs
  await ui.press({ key: 'tab:heart' })
  expect(await ui.find({ key: 'row:variant' })).toBeDefined()
  expect(moved().slice(before)).toEqual([]) // the focus stays where the person put it
  await ui.press({ key: 'row:variant' }) // a list of choices opens: the focus lands in it
  expect(moved().slice(before)).toEqual(['opt'])
  await ui.press({ key: 'opt:1' }) // picked: back on the tab, the focus left alone
  expect(moved().slice(before)).toEqual(['opt'])
  expect(await ui.find({ key: 'row:variant' })).toBeDefined()
  expect((await ui.findAll({ type: 'Text' })).some(t => t.text === 'tab moves · enter or a click changes · 1-7 tabs · esc closes')).toBe(true)
  await ui.unmount()
})

test('switched to another model and back while idle, beats go on from the cache still warm', async ($: Engine, on: On) => {
  const { clock, forks, logs, switchTo } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(2000)
  expect((await stateNow($)).session.paused).toBe('the model changed')
  switchTo(OPUS)
  await $.classic.PostModelSwitch({ ...SWITCH, from_model: 'claude-sonnet-5-5', to_model: OPUS })
  await clock.advance(2000)
  expect(logs.at(-1)).toBe('beats go on: back on the model the cache was warmed on')
  expect((await stateNow($)).session.paused).toBe(null)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE]) // counted from the turn, which warmed it
})

test('a beat by hand works while beating is off, after a turn', async ($: Engine, on: On) => {
  const { forks } = await setup($, on)
  await $.turn.complete(turn)
  expect(await cmd($, 'now')).toBe('♥ cache renewed (90,000 read, 0 written)')
  expect(forks.length).toBe(1)
  expect(await cmd($, '')).toBe('off · cache warm, 1h left') // and it stays off
})

test('a refusal in the footer goes once the person moves on', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:interval' })
  await ui.input({ key: 'custom', text: '90' })
  const refusal = { type: 'Text', text: 'Beat after idle takes 1–55 minutes, not "90"' } as const
  expect(await ui.find(refusal)).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find(refusal)).toBe(undefined)
  await ui.unmount()
})

test('settings saved before the parts had their own look carry over to both, a part\'s own kept', () => {
  const old = { color: 'red', customColor: '#112233', effect: 'flow', animate: false, speed: 65, timing: 'linear', lineColor: 'cyan' }
  const s = normalize(old)
  expect([s.heartColor, s.heartHex, s.heartEffect, s.heartAnimate, s.heartSpeed, s.heartTiming]).toEqual(['red', '#112233', 'flow', false, 65, 'linear'])
  expect([s.lineColor, s.lineHex, s.lineEffect, s.lineAnimate, s.lineSpeed, s.lineTiming]).toEqual(['cyan', '#112233', 'flow', false, 65, 'linear'])
  expect('color' in s).toBe(false)
})

test('the prompt heart and the turn line each take their own color', async ($: Engine, on: On) => {
  await setup($, on, { settings: { heartPlacement: 'line', heartColor: 'claude', lineColor: 'red', heartAnimate: false, lineAnimate: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  const ui = await $.ui.mount(row('r1'))
  expect((await ui.findAll({ type: 'Text' })).find(t => t.text?.includes('next beat'))?.props).toMatchObject({ color: '#e5534b' })
  await ui.unmount()
  const hint = await $.ui.mount(HINT)
  expect((await hint.findAll({ type: 'Text' })).find(t => t.props?.color)?.props).toMatchObject({ color: 'claude' })
  await hint.unmount()
})

test('r takes the focused setting back to its default; a custom value stays in its list', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:interval' })
  await ui.input({ key: 'custom', text: '35' })
  expect(stored(store).interval).toBe(35)
  await move($, 'row:interval')
  expect((await ui.find({ key: 'resetRow' }))?.text).toBe('back to auto') // the hotkey draws its own 'r: '
  await ui.press({ key: 'resetRow' })
  expect(stored(store).interval).toBe('auto')
  expect(await ui.find({ key: 'resetRow' })).toBe(undefined) // at its default: nothing to reset
  await ui.press({ key: 'row:interval' })
  expect((await ui.find({ key: 'custom' }))?.props).toMatchObject({ value: '35m' }) // kept, one Enter from back
  await ui.input({ key: 'custom', text: '35m' })
  expect(stored(store).interval).toBe(35)
  await ui.unmount()
})

const USAGE = 'usage: on, off, a time like 2h, now, guard on|off, stats, settings · global or local: on, off, minutes, auto · local reset'

test('a folder\'s own settings win over all folders\', for starting on and the interval', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { folders: { [HOME]: { defaultOn: true, interval: 5 } } })
  expect(await cmd($, '')).toBe('on, every 5m idle (this folder\'s) · 0 beats · starts after your first message')
  expect((await stateNow($)).session.intervalFrom).toBe('folder')
  await $.turn.complete(turn)
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
  expect(await cmd($, 'local 7')).toBe(`this folder (${HOME}): every 7m idle · this session: on`)
  expect(await cmd($, '')).toBe('on, every 7m idle (this folder\'s) · 1 beat · next beat in 7m · cache warm, 1h left')
})

test('another folder\'s settings don\'t apply', async ($: Engine, on: On) => {
  await setup($, on, { folders: { [OTHER]: { defaultOn: true } } })
  expect(await cmd($, '')).toBe('off')
})

test('moved to another folder, a session takes its settings at the next turn, and stays on', async ($: Engine, on: On) => {
  const { moveTo } = await setup($, on, { folders: { [OTHER]: { interval: 5, defaultOn: false } } })
  await cmd($, 'on')
  moveTo(OTHER)
  await $.turn.complete(turn)
  expect(await cmd($, '')).toBe('on, every 5m idle (this folder\'s) · 0 beats · next beat in 5m · cache warm, 1h left')
})

test('another session\'s change to the interval moves the next beat at once', async ($: Engine, on: On) => {
  const { clock, forks, store } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  store.set('folders', { [HOME]: { interval: 5 } })
  expect((await stateNow($)).session.nextBeat).toBe('in 5m') // read when Claude asks, between turns
  await clock.advance(5 * M)
  expect(forks).toEqual([5 * M])
})

test('local and global commands save for this folder or all folders, and apply here too', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  store.set('folders', { [OTHER]: { interval: 9 } }) // another session's
  expect(await cmd($, 'local')).toBe(`this folder (${HOME}): follows all folders · usage: /cachebeat local on|off|<minutes>|auto|reset`)
  expect(await cmd($, 'local on')).toBe(`this folder (${HOME}): new sessions start on · this session: now on, every 50m idle`)
  expect(stored(store).defaultOn).toBe(false)
  expect(await cmd($, 'local 45')).toBe(`this folder (${HOME}): every 45m idle · this session: on`)
  expect(store.get('folders')).toEqual({ [OTHER]: { interval: 9 }, [HOME]: { defaultOn: true, interval: 45 } })
  expect(await cmd($, 'local')).toBe(`this folder (${HOME}): New sessions start on, Beat after idle 45m · usage: /cachebeat local on|off|<minutes>|auto|reset`)
  expect(await cmd($, 'global 30')).toBe('all folders: every 30m idle · this folder keeps 45m · this session: on, every 45m idle')
  expect(stored(store).interval).toBe(30)
  expect(await cmd($, 'local off')).toBe(`this folder (${HOME}): new sessions start off · this session: now off`)
  expect(await cmd($, 'local reset')).toBe(`this folder (${HOME}) follows all folders again · this session: off`)
  expect(store.get('folders')).toEqual({ [OTHER]: { interval: 9 } })
})

test('a long folder path is cut from the left, whole folders kept', async ($: Engine, on: On) => {
  const { moveTo } = await setup($, on)
  moveTo('/home/me/work/clients/acme/services/billing-api')
  await $.turn.complete(turn)
  expect(await cmd($, 'local')).toStartWith('this folder (…/services/billing-api): follows all folders')
})

test('Settings for picks where menu changes save; this folder\'s own are marked, and r or Reset folder drop them', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await buttons(ui, '')).toContain('folder')
  expect((await ui.find({ key: 'folder' }))?.props).toMatchObject({ dimColor: true }) // all folders, the usual: out of the way
  await ui.press({ key: 'folder' })
  expect((await ui.find({ key: 'folder' }))?.text).toBe(`Settings for          this folder · ${HOME}`)
  await ui.press({ key: 'row:defaultOn' }) // saved for this folder alone
  await ui.press({ key: 'row:onModelSwitch' })
  expect(store.has('settings')).toBe(false)
  expect(store.get('folders')).toEqual({ [HOME]: { defaultOn: true, onModelSwitch: 'warm' } })
  expect((await ui.find({ key: 'row:defaultOn' }))?.text).toBe('New sessions start    on · this folder')
  expect((await ui.find({ key: 'row:interval' }))?.text).toBe('Beat after idle       auto · 50m now ›') // follows all folders: unmarked

  await ui.press({ key: 'folder' }) // all folders' settings, editable without turning this folder's off
  expect((await ui.find({ key: 'row:defaultOn' }))?.text).toBe('New sessions start    off · here: on')
  await ui.press({ key: 'row:onModelSwitch' })
  expect(stored(store).onModelSwitch).toBe('warm')
  expect(store.get('folders')).toEqual({ [HOME]: { defaultOn: true, onModelSwitch: 'warm' } }) // this folder's untouched

  store.set('settings', { stopAtUsage: 80 }) // another session changes all folders: it reaches what this folder didn't set
  await $.turn.complete(turn)
  await ui.press({ key: 'folder' })
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:stopAtUsage' }))?.text).toBe('Stop at usage         80% ›')
  await ui.press({ key: 'tab:beating' })

  await move($, 'row:defaultOn')
  expect((await ui.find({ key: 'resetRow' }))?.text).toBe('back to off (all folders)')
  await ui.press({ key: 'resetRow' })
  expect(store.get('folders')).toEqual({ [HOME]: { onModelSwitch: 'warm' } })
  await move($, 'row:interval')
  expect(await ui.find({ key: 'resetRow' })).toBe(undefined) // nothing of its own to drop

  expect((await ui.find({ key: 'reset' }))?.text).toBe('Reset folder')
  await ui.press({ key: 'reset' })
  await ui.press({ key: 'reset' })
  expect(store.get('folders')).toEqual({})
  expect(stored(store).stopAtUsage).toBe(80) // all folders' untouched
  await ui.unmount()
})

test('the menu opens on this folder\'s settings when it has its own; This session sits above the switch', async ($: Engine, on: On) => {
  await setup($, on, { folders: { [HOME]: { interval: 5 } } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await ui.find({ key: 'folder' }))?.text).toBe(`Settings for          this folder · ${HOME}`)
  const order = await buttons(ui, '')
  expect(order.indexOf('session')).toBeLessThan(order.indexOf('folder'))
  expect((await ui.find({ key: 'row:interval' }))?.text).toBe('Beat after idle       5m · this folder ›')
  await ui.unmount()
})

test('a keep-alive time shows on the session row, r drops it, and picking an interval keeps it', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, '2h')
  const until = clockText(clock.now() + 120 * M, clock.now())
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await ui.find({ key: 'session' }))?.text).toBe(`${'This session'.padEnd(22)}on · until ${until}`)
  expect(until).toMatch(/^(\w{3} )?\d{1,2}:\d{2}/)
  await move($, 'session')
  expect(await ui.find({ type: 'Text', text: `${SESSION_HELP} It keeps the cache warm until ${until}, then turns off. r drops that time.` })).toBeDefined()
  expect((await ui.find({ key: 'resetRow' }))?.text).toBe('drop the time limit')
  await ui.press({ key: 'row:interval' })
  await ui.press({ key: 'opt:3' }) // 30m for all folders: a setting, which leaves this session's time alone
  expect(await cmd($, '')).toBe('on, every 30m idle · 2h left · 0 beats · starts after your first message')
  await ui.press({ key: 'tab:beating' }) // a bare /cachebeat opens the pane on Status
  await move($, 'session')
  await ui.press({ key: 'resetRow' })
  expect(await cmd($, '')).toBe('on, every 30m idle · 0 beats · starts after your first message')
  await ui.press({ key: 'tab:beating' })
  expect((await ui.find({ key: 'session' }))?.text).toBe(`${'This session'.padEnd(22)}on`)
  expect(await ui.find({ key: 'resetRow' })).toBeUndefined()
  await ui.unmount()
})

test('Claude sets this folder\'s own settings, names it, drops one, and drops them all', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  let r = await set($, { folder: { interval: 20, defaultOn: true } })
  expect(r.changed).toEqual(['folder.interval', 'folder.defaultOn'])
  expect(r.folder).toEqual({ path: HOME, interval: 20, defaultOn: true }) // the path, for Claude to name it
  expect(r.session.intervalFrom).toBe('folder')
  let state = await stateNow($)
  expect(state.folder).toEqual({ path: HOME, own: { interval: 20, defaultOn: true } })
  expect([state.settings.interval, state.allFolders.interval]).toEqual([20, 'auto'])
  r = await set($, { folder: { interval: null } })
  expect([r.changed, r.folder]).toEqual([['folder.interval'], { path: HOME, interval: null }])
  expect(r.session.intervalFrom).toBe('auto')
  r = await set($, { folder: null })
  expect(r.changed).toEqual(['folder.defaultOn'])
  state = await stateNow($)
  expect([state.folder.own, state.allFolders]).toEqual([{}, undefined])
  expect(store.get('folders')).toEqual({})
  expect((await call($, 'set', { folder: { interval: 90 }, settings: { showTokens: false } })).deny)
    .toBe('nothing changed: folder.interval takes auto, 1–55 minutes, or null, not 90')
  expect((await call($, 'set', { folder: 'here' })).deny).toBe('nothing changed: folder is an object or null, not "here"')
  expect(store.has('settings')).toBe(false)
  expect(await draw($, toolRow('ToolUse', TOOL.set, { folder: { interval: 20, defaultOn: null } })))
    .toEqual([`cachebeat · this folder (${HOME}): Beat after idle 20m, New sessions start as all folders`])
  expect(await draw($, toolRow('ToolUse', TOOL.set, { folder: null }))).toEqual([`cachebeat · this folder (${HOME}) follows all folders again`])
})

test('a hand-edited folder entry keeps only what the menu would take', async ($: Engine, on: On) => {
  await setup($, on, { folders: { [HOME]: { interval: 90, defaultOn: 'yes', stopAtUsage: 80, bogus: 1 } } })
  expect((await stateNow($)).folder.own).toEqual({ stopAtUsage: 80 })
})

test('a path is cut at its own separator, on Windows too', () => {
  expect(cut('C:\\Users\\me\\work\\clients\\acme\\api', 20)).toBe('…\\clients\\acme\\api')
  expect(cut('/home/me/code/api', 30)).toBe('/home/me/code/api')
  expect(cut('/x/a-very-long-folder-name-indeed', 12)).toBe('…name-indeed')
})

test('a /clear keeps this session on, with its keep-alive time; Reset all puts the interval back with the rest', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { interval: 7 } })
  await cmd($, '3h')
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect(await cmd($, '')).toBe('on, every 7m idle · 3h left · 0 beats · starts after your first message')
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'reset' })
  await ui.press({ key: 'reset' })
  expect(store.get('settings')).toEqual({})
  expect(await cmd($, '')).toBe('on, every 50m idle · 3h left · 0 beats · starts after your first message')
  await ui.unmount()
})

test('a beat is tagged, so a request log tells it from the user\'s messages', async ($: Engine, on: On) => {
  const { clock, prompts } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(prompts).toEqual(['[cachebeat] Automated prompt cache keep-alive, not a message from the user. Do not continue any task or use any tool. Reply with a single period and nothing else.'])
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
  expect(logs).toContain('beats wait for your next turn: the conversation was rewound')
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
    expect(logs).toContain('beats wait for your next turn: the conversation was rewound')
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
  expect(logs).toContain('beats wait for your next turn: the conversation was rewound')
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

/** One request of a turn, sent and answered. */
const step = async ($: Engine, turnId: string, index: number) => {
  const stream = $.turn.step({ turnId, index, model: OPUS, messageCount: 5 })
  for await (const _ of stream) { /* the stub streams nothing */ }
  return stream.result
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
  expect(logs).toContain('beats wait for your next turn: Claude Code cached this conversation anew, out of a beat\'s reach')
  await clock.advance(9 * M)
  expect(forks).toHaveLength(1) // no beat writing the same again
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your next turn · cache warm, 48m left')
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
  expect(logs.some(l => l.includes('out of a beat'))).toBe(false)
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

/** A conversation's record as a session that held it left it: on, no time limit, no beats. */
const on2 = { v: 1, at: 0, enabled: true, keepUntil: null, beats: 0 }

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
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your next turn')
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
  expect(logs.filter(l => l.includes('out of a beat'))).toEqual([])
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

// resume (step 4 of 0.10.0): each conversation's on/off, keep-alive time and beat count are kept by its id, and Claude Code's
// hint on resuming says when its cache was last read

const CHAT = [said('user', 'hi'), said('assistant', 'ok')]
const DAY = 24 * 60 * M
/** Claude Code's resume hint: `secs` since the conversation's last response. */
const hintOf = (secs: number, id = 's1', source = 'resume') => ({
  source, session_id: id, seconds_since_last_response: secs, context_tokens: 50_000, prompt_cache_likely_expired: secs >= 3600, estimated_cache_write_usd: 0.01,
}) as never

test('a resumed conversation comes back with its keep-alive time and beats, waits for the next message, then beats', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, {
    settings: { interval: 3 }, chat: CHAT, stored: { 'session:s1': { v: 1, at: 0, enabled: true, keepUntil: 120 * M, beats: 3 } },
  })
  const { session } = await stateNow($)
  expect([session.enabled, session.keepAliveMinutesLeft, session.beats, session.paused]).toEqual([true, 120, 3, 'this conversation was resumed'])
  await clock.advance(10 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats resume after your next message'])
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([13 * M])
  expect((await stateNow($)).session.beats).toBe(4)
})

test('a resumed conversation with no record starts as New sessions start says: off, and says nothing', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, chat: CHAT })
  expect((await stateNow($)).session.enabled).toBe(false)
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect([forks, logs]).toEqual([[], []])
})

test('a resumed conversation whose keep-alive time has passed comes back off, keeping its beat count, and says so', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, {
    settings: { interval: 3, defaultOn: true }, chat: CHAT, stored: { 'session:s1': { v: 1, at: -3 * M, enabled: true, keepUntil: -M, beats: 2 } },
  })
  const { session } = await stateNow($)
  expect([session.enabled, session.keepAliveUntil, session.beats]).toEqual([false, null, 2])
  await clock.advance(1000)
  expect(logs).toEqual([`beats are off: the keep-alive time ended at ${clockText(-M, 0)}`])
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect([forks, logs.length]).toEqual([[], 1])
})

test('/resume to a conversation that was off, from one that was on: off, with no line', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 }, stored: { 'session:s2': { v: 1, at: 0, enabled: false, keepUntil: null, beats: 2 } } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  await clock.advance(10 * M)
  expect(logs.some(l => l.includes('resume'))).toBe(false)
  expect(forks).toEqual([])
  const { session } = await stateNow($)
  expect([session.enabled, session.beats]).toEqual([false, 2])
})

test('/resume to a conversation with no record starts as New sessions start says, not as the one left behind', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, '2h')
  await $.turn.complete(turn)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  const { session } = await stateNow($)
  expect([session.enabled, session.keepAliveUntil]).toEqual([false, null])
  await clock.advance(1000)
  expect(logs.at(-1)).toBe('beats are off in this conversation') // the one left behind was on: going off says why
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(forks).toEqual([])
})

test('the resume hint says the cache is likely warm, and for how long', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 } })
  await $.classic.SessionStart(hintOf(42 * 60))
  const { cache } = await stateNow($)
  expect([cache.state, cache.lastReadMinutesAgo, cache.minutesLeft]).toEqual(['warm', 42, 18])
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 18m more'])
})

test('the resume line reads the cache by its lifetime: five minutes, where that is what it lasts', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.classic.SessionStart(hintOf(3 * 60))
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 2m more'])
})

test('the resume hint says the cache is cold, and for how long', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 } })
  await $.classic.SessionStart(hintOf(3 * 3600))
  const { cache } = await stateNow($)
  expect([cache.state, cache.coldForMinutes]).toEqual(['cold', 120])
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache cold for 2h 1m']) // a second on: minutes round up, as every count's do
})

test('the resume hint applies when it comes before session.start', async ($: Engine, on: On) => {
  const { start, clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, isStartLeft: true })
  await $.classic.SessionStart(hintOf(10 * 60))
  await start()
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(10)
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 50m more'])
})

test('the resume hint applies when it comes while session.start is restoring', async ($: Engine, on: On) => {
  const { start, holdGet, clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, isStartLeft: true })
  let release = () => {}
  const parked = holdGet('session:s1', new Promise<void>(r => (release = r))) // the restore's read: pruning comes after
  const starting = start()
  await parked // session.start is reading the record, its state not yet in place
  await $.classic.SessionStart(hintOf(10 * 60))
  release()
  await starting
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(10)
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 50m more'])
})

test('a hint naming another conversation is a hand-over: from then on, changes go to that one\'s record', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 } })
  await $.classic.SessionStart(hintOf(10 * 60, 's9', 'fork'))
  expect(store.get('session:s9')).toMatchObject({ enabled: true, beats: 0 })
  await cmd($, 'off')
  expect(store.get('session:s9')).toMatchObject({ enabled: false })
  expect(store.get('session:s1')).toEqual(on2) // the conversation it came from is left as it was
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(10)
})

test('a hint naming another conversation, come before session.start, hands over once the state is in place', async ($: Engine, on: On) => {
  const { start, store } = await setup($, on, { chat: CHAT, stored: { 'session:s1': on2 }, isStartLeft: true })
  await $.classic.SessionStart(hintOf(10 * 60, 's9', 'fork'))
  await start()
  await cmd($, 'off')
  expect([store.get('session:s1'), store.get('session:s9')]).toEqual([on2, expect.objectContaining({ enabled: false })])
})

test('a forked conversation takes the hint as a resumed one does', async ($: Engine, on: On) => {
  await setup($, on, { chat: CHAT, settings: { defaultOn: true } })
  await $.classic.SessionStart(hintOf(5 * 60, 's1', 'fork'))
  expect((await stateNow($)).cache.lastReadMinutesAgo).toBe(5)
})

test('a conversation\'s record is written when its on/off, keep-alive time or beat count changes, and only then', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3 } })
  expect(store.has('session:s1')).toBe(false) // a new session as its settings start it: nothing to keep
  await cmd($, '2h')
  expect(store.get('session:s1')).toEqual({ v: 1, at: 0, enabled: true, keepUntil: 120 * M, beats: 0, warm: null, guard: null, stats: {} })
  await clock.advance(1 * M)
  await $.turn.complete(turn) // schedules and saves, changing none of them
  expect(store.get('session:s1')).toMatchObject({ at: 0 })
  await clock.advance(3 * M)
  expect(store.get('session:s1')).toEqual({ v: 1, at: 4 * M, enabled: true, keepUntil: 120 * M, beats: 1, warm: 4 * M, guard: null, stats: { [dayKey(0)]: BEAT_DAY } }) // the beat's read
  await cmd($, 'off')
  expect(store.get('session:s1')).toMatchObject({ enabled: false, keepUntil: null, beats: 1 })
})

test("a /clear whose end runs past Claude Code's bound still keeps the new conversation's record, from zero", async ($: Engine, on: On) => {
  // a hook further down the end runs long: Claude Code cuts it at its bound and starts the new conversation meanwhile
  let open!: () => void
  const { clock, store } = await setup($, on, { settings: { interval: 3 }, endGate: new Promise<void>(r => (open = r)) })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M) // a beat: this conversation's count is 1
  const ending = $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  expect(store.get('session:s3')).toMatchObject({ enabled: true, beats: 0, stats: {} }) // not the count left behind
  open()
  await ending
  await cmd($, 'off')
  expect(store.get('session:s3')).toMatchObject({ enabled: false }) // its id kept: the change is saved
  expect(store.get('session:s1')).toMatchObject({ enabled: true, beats: 1 })
})

test('/clear and /resume leave the record of the conversation left behind as it was', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3 }, stored: { 'session:s2': { ...on2, beats: 5 } } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  const left = { v: 1, at: 3 * M, enabled: true, keepUntil: null, beats: 1, warm: 3 * M, guard: null, stats: { [dayKey(0)]: BEAT_DAY } }
  expect(store.get('session:s1')).toEqual(left)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } }) // its count back to zero
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  expect(store.get('session:s3')).toEqual({ v: 1, at: 3 * M, enabled: true, keepUntil: null, beats: 0, warm: null, guard: null, stats: {} })
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(store.get('session:s3')).toMatchObject({ beats: 1 })
  await $.session.end({ reason: 'resume', sessionId: 's3', resume: { id: 's3' } }) // its count back to zero too
  await $.classic.SessionStart(hintOf(60, 's2'))
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(store.get('session:s2')).toMatchObject({ enabled: true, beats: 6 })
  expect(store.get('session:s1')).toEqual(left)
  expect(store.get('session:s3')).toMatchObject({ beats: 1 })
})

test('/resume keeps what this session found of its cache: a five-minute one stays five minutes', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { fork: [{ ...ok, usage: usage(0, 90_000) }], stored: { 'session:s2': on2 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * IDLE)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart(hintOf(60, 's2'))
  expect((await stateNow($)).cache.ttl).toBe('5m')
})

test('a resume reads the cache as the beats left it: the hint counts from the last response, which a beat doesn\'t move', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, beats: 2, warm: -20 * M } } })
  await $.classic.SessionStart(hintOf(70 * 60)) // the last turn: cold by itself
  const { cache } = await stateNow($)
  expect([cache.state, cache.lastReadMinutesAgo, cache.minutesLeft]).toEqual(['warm', 20, 40])
  await clock.advance(1000)
  expect(logs).toEqual(['beats resume after your next message · cache likely warm for 40m more'])
})

test('a beat on its way across /resume is set aside: the resumed conversation keeps its count and its cache', async ($: Engine, on: On) => {
  const { clock, forks, store, logs } = await setup($, on, {
    settings: { interval: 3 }, stored: { 'session:s2': { ...on2, beats: 5 } },
    during: async n => {
      if (n !== 1) return
      await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
      await $.classic.SessionStart(hintOf(3 * 3600, 's2'))
    },
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M + 1000)
  expect(store.get('session:s2')).toMatchObject({ beats: 5 })
  expect((await stateNow($)).cache.state).toBe('cold')
  expect(logs.some(l => l.includes('renewed'))).toBe(false)
  await $.turn.complete(turn) // and beats go on in it: the flag of a beat on its way was cleared
  await clock.advance(3 * M)
  expect(forks.length).toBe(2)
  expect(store.get('session:s2')).toMatchObject({ beats: 6 })
})

test('records not written for 30 days are dropped as a session starts', async ($: Engine, on: On) => {
  const { store } = await setup($, on, {
    settings: { interval: 3 },
    stored: { 'session:old': { ...on2, at: -31 * DAY }, 'session:recent': { ...on2, at: -29 * DAY }, 'session:junk': 'x', customs: { interval: 7 } },
  })
  expect([...store.keys()].filter(k => k !== 'settings').sort()).toEqual(['customs', 'prunedAt', 'session:recent'])
})

test('records are pruned at most once a day', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { stored: { prunedAt: -12 * 60 * M, 'session:old': { ...on2, at: -31 * DAY } } })
  expect(store.has('session:old')).toBe(true) // kept until the next day's start
})

test('a record past 30 days, not yet pruned, is not restored', async ($: Engine, on: On) => {
  await setup($, on, { chat: CHAT, stored: { prunedAt: 0, 'session:s1': { ...on2, at: -31 * DAY } } })
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('pruning comes after the command and the tools are registered', async ($: Engine, on: On) => {
  const { start, holdGet, specs } = await setup($, on, { isStartLeft: true })
  let release = () => {}
  const parked = holdGet('prunedAt', new Promise<void>(r => (release = r)))
  const starting = start()
  await parked
  expect(specs.length).toBe(2)
  release()
  await starting
})

test('a hot reload mid-conversation is not a resume', async ($: Engine, on: On) => {
  const { clock, forks, logs, talk } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  talk('q')
  await $.turn.complete(turn)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true }) // a reload
  await clock.advance(3 * M)
  expect(logs.some(l => l.includes('resumed'))).toBe(false)
  expect(forks).toEqual([3 * M])
})

test('an ending saved by a version before 0.11.2 (another hash) is not read as a rewind after the update', async ($: Engine, on: On) => {
  let isOld = false
  // the reload reads the state the version before saved: its tail in the old form, `length:hash`
  on('state.get', async (_$, e, next) => {
    const r = (await next(e)) as { value: { version: number; value?: { tail?: string | null } } }
    const saved = r.value.value
    return (isOld && e.key === 'saved' && saved?.tail ? { ...r, value: { ...r.value, value: { ...saved, tail: '2:1x2y3z' } } } : r) as never
  })
  const { clock, forks, logs, talk } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  talk('q')
  await $.turn.complete(turn)
  isOld = true
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true }) // the update's reload
  await clock.advance(3 * M)
  expect(logs.some(l => l.includes('rewound'))).toBe(false)
  expect(forks).toEqual([3 * M])
})

test('a turn interrupted before any request: the count goes on from the last warm request', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(1 * M)
  await $.turn.start({ text: 'oops', turnId: 't2' })
  await $.turn.complete({ ...turn, turnId: 't2', isAborted: true, usage: undefined } as never)
  await clock.advance(2 * M)
  expect(forks).toEqual([3 * M])
})

test('a message sent while an idle beat is on its way starts a turn', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) await $.turn.start({ text: 'hi', turnId: 't2' }) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(await cmd($, 'now')).toBe('a turn is running; the beat waits for it to end')
})

test('the running turn ending while its mid-turn beat is on its way ends it', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) await $.turn.complete({ ...turn, turnId: 't2' }) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(await cmd($, 'now')).not.toBe('a turn is running; the beat waits for it to end') // the turn is over
})

test('a failed beat is not retried when a request warmed the cache meanwhile', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, fork: [err, ok], during: async n => {
    if (n === 1) { await $.turn.start({ text: 'build', turnId: 't2' }); await step($, 't2', 0) }
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M) // the beat fails; the turn's request warmed the cache at 3m
  await clock.advance(2 * M + 59_000)
  expect(forks).toEqual([3 * M]) // no retry at 4m
  await clock.advance(1000)
  expect(forks).toEqual([3 * M, 6 * M]) // 3m after the request
})

test('a retry cancels the timer it replaces', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, fork: [err, ok], during: async n => {
    if (n === 1) { await $.turn.start({ text: 'oops', turnId: 't2' }); await $.turn.complete({ ...turn, turnId: 't2', usage: undefined } as never) }
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M) // fails; a turn interrupted before any request re-armed meanwhile
  await clock.advance(1 * M)
  expect(forks).toEqual([3 * M, 4 * M]) // the retry alone
})

test('out of reach is judged on the cache as it was when the beat started', async ($: Engine, on: On) => {
  const { clock, logs, reads } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(32_000, 12_000) }], during: async n => {
    if (n === 1) { await $.turn.start({ text: 'more', turnId: 't2' }); reads.push(usage(32_000, 12_000)); await step($, 't2', 0) }
  } })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(3 * M)
  expect(logs).toContain('beats wait for your next turn: Claude Code cached this conversation anew, out of a beat\'s reach')
})

test('/resume starts another conversation: its count and its first-turn hold from zero', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  expect(await cmd($, '')).toBe('on, every 3m idle · 0 beats · starts after your next turn')
  await $.turn.start({ text: 'build', turnId: 't2' }) // the resumed conversation's first turn here
  await step($, 't2', 0)
  await clock.advance(9 * M)
  expect(forks).toEqual([3 * M]) // no mid-turn beat in it
})

test('an idle beat after the first turn reading a few tokens short, writing a long answer, renews', async ($: Engine, on: On) => {
  const { clock, forks, logs, reads } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(44_964, 1_200) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' })
  reads.push(usage(44_923, 66)) // 44,989 cached
  await step($, 't1', 0)
  await $.turn.complete({ ...turn, turnId: 't1' })
  await clock.advance(6 * M)
  expect(logs.filter(l => l.includes('out of a beat'))).toEqual([])
  expect(forks).toEqual([3 * M, 6 * M])
})

/** The line a mid-turn beat sends, which a fork's own turn would carry on an engine that raises one. */
const ASK_MID = '[cachebeat] Automated prompt cache keep-alive, not a message from the user. The request above is already being carried out elsewhere: do not start or continue it, and do not use any tool. Reply with a single period and nothing else.'
test('a mid-turn fork raising its own turn events neither starts nor ends a turn', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => {
    if (n === 1) { await $.turn.start({ text: ASK_MID, turnId: 'f1' }); await $.turn.complete({ ...turn, turnId: 'f1' }) }
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(await cmd($, 'now')).toBe('a turn is running; the beat waits for it to end') // t2 still runs
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M, 6 * M]) // and its quiet stretch still beats
})

test('after a compaction, the conversation\'s next turn counts as its first: no mid-turn beat in it', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.complete(turn) // two turns in
  await $.session.compact({ messages: [said('user', 'summary')] } as never)
  await $.turn.start({ text: 'build', turnId: 't3' })
  await step($, 't3', 0)
  await clock.advance(9 * M)
  expect(forks).toEqual([])
})

test('state says what the last beat read and wrote', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(44_783, 12) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect((await stateNow($)).session).toMatchObject({ lastBeatReadTokens: 44_783, lastBeatWrittenTokens: 12 })
})

// ---- the cache as one view, and the wall clock as the authority on when a beat is due ----

test('viewOf: unknown before anything is cached, warm to the last millisecond, then cold for as long as it has been', () => {
  const f = { lastWarm: 1000, ttl: '1h', contextTokens: 90_000 } as const
  expect(viewOf({ ...f, lastWarm: null }, 5)).toMatchObject({ state: 'unknown', lastWarm: null, expiresAt: null, coldFor: null })
  expect(viewOf(f, 1000 + TTL_MS['1h'] - 1)).toMatchObject({ state: 'warm', expiresAt: 1000 + TTL_MS['1h'], coldFor: null })
  expect(viewOf(f, 1000 + TTL_MS['1h'])).toMatchObject({ state: 'cold', coldFor: 0 })
  expect(viewOf(f, 1000 + TTL_MS['1h'] + 7)).toMatchObject({ state: 'cold', coldFor: 7 })
  expect(viewOf({ ...f, ttl: '5m' }, 1000 + 5 * M - 1).state).toBe('warm')
  expect(viewOf({ ...f, ttl: '5m' }, 1000 + 5 * M)).toMatchObject({ state: 'cold', ttl: '5m', coldFor: 0 })
})

test('state says whether the cache is warm, with beating off too: unknown, warm, then cold', async ($: Engine, on: On) => {
  const { clock, sleep } = await setup($, on, { contextTokens: 120_000 })
  expect((await stateNow($)).cache).toEqual({ ...FRESH_CACHE, contextTokens: 120_000, recacheInputTokens: 240_000 })
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect((await stateNow($)).cache).toEqual({ state: 'warm', ttl: '1h', lastReadMinutesAgo: 10, minutesLeft: 50, coldForMinutes: null, coldBecause: null, contextTokens: 120_000, recacheInputTokens: 240_000 })
  sleep(80 * M) // 90m since the last read
  expect((await stateNow($)).cache).toEqual({ state: 'cold', ttl: '1h', lastReadMinutesAgo: 90, minutesLeft: null, coldForMinutes: 30, coldBecause: 'time', contextTokens: 120_000, recacheInputTokens: 240_000 })
})

test('state judges a cache found short by its five minutes', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.turn.complete(turn)
  await clock.advance(6 * M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'cold', ttl: '5m', lastReadMinutesAgo: 6, coldForMinutes: 1 })
})

/** On, one turn done, `after` minutes awake, then the computer sleeps for `slept` and a step passes. */
const sleepThrough = async ($: Engine, on: On, world: World, after: number, slept: number) => {
  const t = await setup($, on, { ...world, settings: { statusHeart: 'off', showTokens: false, ...world.settings } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(after * M)
  t.sleep(slept * M)
  await t.clock.advance(STEP)
  return t
}

test('after a sleep past the hour, the cache has gone cold: no beat, the line and the log say so, it stays on', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, {}, 10, 120)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next turn: the cache went cold (2h 11m since it was last read)'])
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ cache went cold · beats start again on your next message'])
  const state = await stateNow($)
  expect(state.session).toMatchObject({ enabled: true, paused: 'the cache went cold' })
  expect(state.cache).toMatchObject({ state: 'cold', lastReadMinutesAgo: 131, coldForMinutes: 71 })
})

test('with Cache gone cold set to stop, a sleep past the hour switches it off', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, { settings: { onCold: 'stop' } }, 10, 120)
  expect(forks).toEqual([])
  expect(logs).toEqual(['stopped: the cache went cold (2h 11m since it was last read)'])
  expect((await stateNow($)).session).toMatchObject({ enabled: false, paused: null })
})

test('a five-minute cache that a sleep let lapse is cold, not written afresh by a beat', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } }, 1, 10)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next turn: the cache went cold (12m since it was last read)'])
})

test('an interval past a known lifetime stops at its first beat, without sending one to the cache gone cold', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { interval: 10 }, env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [{ ...ok, usage: usage(0, 90_000) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(forks).toEqual([])
  expect(logs.at(-1)).toBe('stopped: beating every 10m outlasts this session\'s 5m cache; set Beat after idle under 5m, or to auto')
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a sleep that leaves the cache warm still beats, within a step of waking', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, {}, 45, 10) // the beat was due at 50m; it is 56m since the turn
  expect(forks.length).toBe(1)
  expect(logs.some(l => l.includes('cold'))).toBe(false)
})

test('after the cache went cold, the next turn starts beating again at the usual interval', async ($: Engine, on: On) => {
  const { clock, forks } = await sleepThrough($, on, {}, 10, 120)
  const at = clock.now()
  await $.turn.start({ text: 'back', turnId: 't2' })
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: null })
  await clock.advance(IDLE)
  expect(forks).toEqual([at + IDLE])
})

test('/cachebeat now on a cache that went cold waits for the next turn and stays on', async ($: Engine, on: On) => {
  const waits = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  waits.sleep(2 * 60 * M)
  expect(await cmd($, 'now')).toBe('beats wait for your next turn: the cache went cold (2h since it was last read)')
  expect(waits.forks).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(true)
})

test('/cachebeat now on a cache that went cold, with the setting on stop, switches it off', async ($: Engine, on: On) => {
  const { forks, sleep } = await setup($, on, { settings: { onCold: 'stop' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  sleep(2 * 60 * M)
  expect(await cmd($, 'now')).toBe('stopped: the cache went cold (2h since it was last read)')
  expect(forks).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(false)
})

for (const onCold of ['wait', 'stop'] as const) {
  test(`a sleep past the idle deadline stops it with Cache gone cold on ${onCold}`, async ($: Engine, on: On) => {
    const { forks, logs } = await sleepThrough($, on, { settings: { stopAfterHours: 1, onCold } }, 10, 120)
    expect(forks).toEqual([])
    expect(logs).toEqual(['stopped: 1h since your last message'])
  })
}

test('a deadline that has passed reads "due now" on the line, in state and in /cachebeat', async ($: Engine, on: On) => {
  const { clock, sleep } = await setup($, on, { settings: { statusHeart: 'off', showTokens: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(49 * M)
  sleep(90_000) // 30s past the beat's time, with the step that would beat it still a minute off
  await draw($, HINT) // the heart starts its clock, which redraws the line each second
  await clock.advance(2000)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat due now'])
  expect((await stateNow($)).session.nextBeat).toBe('due now')
  expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · next beat due now · cache warm, 10m left')
})

test('with both animations off, the countdown still moves, a step at a time', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { heartAnimate: false, lineAnimate: false, statusHeart: 'off', showTokens: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 50m'])
  await clock.advance(STEP)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 49m'])
  await clock.advance(10 * STEP)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 39m'])
})

test('Cache gone cold: a bad stored value falls back, the tool takes both, and the menu flips it', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await set($, { settings: { onCold: 'stop' } })).toMatchObject({ changed: ['settings.onCold'] })
  expect(stored(store).onCold).toBe('stop')
  expect((await call($, 'set', { settings: { onCold: 'never' } })).deny).toBe('nothing changed: settings.onCold takes wait, stop, or null, not "never"')
  await set($, { settings: { onCold: null } })
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  expect((await ui.find({ key: 'row:onCold' }))?.text).toMatch(/^Cache gone cold +start on your next message$/)
  await ui.press({ key: 'row:onCold' })
  expect(stored(store).onCold).toBe('stop')
  expect((await ui.find({ key: 'row:onCold' }))?.text).toContain('stop')
  await ui.unmount()
})

test('a new schedule while a step is being checked leaves one chain of steps, not two', async ($: Engine, on: On) => {
  const { clock, forks, holdNow, afters } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  let release!: () => void
  holdNow(new Promise<void>(r => (release = r)))
  await clock.advance(STEP) // the step's check starts, and waits on the time
  await cmd($, 'global 5') // a new interval arms its own chain meanwhile
  release()
  await clock.settle()
  const before = afters()
  await clock.advance(3 * STEP)
  expect(afters() - before).toBe(3) // a second chain would ask two a minute, and beat twice at once on a real clock
  await clock.advance(5 * M)
  expect(forks.length).toBe(1)
})

test('a five-minute cache that a retry carried past its lifetime is cold, not written afresh and stopped', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  const { clock, forks, logs } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [err, { ...ok, usage: usage(0, 90_000) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(forks).toEqual([4 * M]) // the retry at 5m finds the cache gone: no second fork
  expect(logs).toEqual(['beats wait for your next turn: the cache went cold (5m since it was last read)'])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'the cache went cold' })
})

test('a five-minute cache a short sleep let lapse, short of the late mark, is cold too', async ($: Engine, on: On) => {
  const { forks, logs } = await sleepThrough($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } }, 3, 1.5) // 5m30s since the turn; late only from 6m
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next turn: the cache went cold (6m since it was last read)'])
})

test('a custom interval on a five-minute cache: a sleep leaves it cold, with the age said', async ($: Engine, on: On) => {
  const t = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { interval: 10 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(9 * M)
  t.sleep(10 * M)
  await t.clock.advance(STEP)
  expect(t.forks).toEqual([])
  expect(t.logs).toEqual(['beats wait for your next turn: the cache went cold (20m since it was last read)'])
})

test('/cachebeat now with beating off on a cache that went cold says so, and pauses nothing', async ($: Engine, on: On) => {
  const { forks, logs, sleep } = await setup($, on)
  await $.turn.complete(turn)
  sleep(2 * 60 * M)
  expect(await cmd($, 'now')).toBe('the cache went cold (2h since it was last read); no beat sent')
  expect(forks).toEqual([])
  expect(logs).toEqual([])
  expect((await stateNow($)).session).toMatchObject({ enabled: false, paused: null })
})

test('a retry while a step is being checked leaves one chain of steps, not two', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  let t!: Awaited<ReturnType<typeof setup>>
  let release!: () => void
  const world: World = {
    fork: [err, ok],
    settings: { interval: 5 },
    during: async n => { // beat 1 is on its way: a new interval arms a chain, whose first check waits on the time
      if (n !== 1) return
      await cmd($, 'global 3')
      t.holdNow(new Promise<void>(r => (release = r)))
      await t.clock.settle()
    },
  }
  t = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(5 * M) // beat 1 fails; its retry arms the chain the parked check must not run beside
  const before = t.afters()
  release()
  await t.clock.settle()
  expect(t.afters() - before).toBe(0) // the parked check ends; running on, it would arm a second chain beside the retry's
  await t.clock.advance(STEP)
  expect(t.forks.length).toBe(2) // the retry's beat, one minute on
})

test('usage crossing into credits before an on-time beat stops it for the limit, not as a cold cache', async ($: Engine, on: On) => {
  const world: World = { percentUsed: 10, settings: { stopAtUsage: 100 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(49 * M)
  world.percentUsed = 100 // usage credits from here: a five-minute cache for new requests, the one-hour cache written is still warm
  await clock.advance(2 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['stopped: five-hour usage limit reached'])
  expect((await stateNow($)).session.enabled).toBe(false)
})

// ---- how dear a cached token is next to an input token, per model: tokens are weighed by it, never priced ----

test('ratiosOf: each model has its own read ratio, and near-identical ids do not collide', () => {
  const read = (m: string) => ratiosOf(m).read
  expect([read('claude-fable-5-1'), read('claude-fable-5'), read('claude-mythos-5-1')]).toEqual([0.025, 0.1, 0.025])
  expect([read('claude-opus-5-5'), read('claude-opus-5'), read('claude-opus-4-8')]).toEqual([0.05, 0.1, 0.1])
  expect([read('claude-sonnet-5-5'), read('claude-sonnet-5'), read('claude-sonnet-4-6')]).toEqual([0.05, 0.1, 0.1])
  expect([read('claude-haiku-5-5'), read('claude-haiku-4-5')]).toEqual([0.1, 0.1])
})

test('ratiosOf: Fable 5.2 and Mythos 5.2 are listed, from the published rates: a cache read is 0.2 of an $8 input', () => {
  for (const m of ['claude-fable-5-2', 'claude-mythos-5-2']) expect(ratiosOf(m)).toEqual({ read: 0.025, write5m: 1.25, write1h: 2, isListed: true })
})

test('ratiosOf: writes are 1.25× input for five minutes and 2× for an hour, on every listed model', () => {
  for (const m of ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-haiku-4-5']) {
    expect(ratiosOf(m)).toMatchObject({ write5m: 1.25, write1h: 2, isListed: true })
  }
})

test('ratiosOf: a model id is matched as Claude Code writes it; any other gets the common ratios, flagged', () => {
  const common = { read: 0.1, write5m: 1.25, write1h: 2, isListed: false }
  expect(ratiosOf('claude-opus-5-5[1m]')).toEqual(ratiosOf('claude-opus-5-5')) // the 1M-context suffix
  expect(ratiosOf('claude-opus-5-5[1m]').isListed).toBe(true)
  expect(ratiosOf('claude-fable-5-1-20261001')).toEqual(ratiosOf('claude-fable-5-1')) // a snapshot date
  expect(ratiosOf('claude-fable-5-1-20261001').read).toBe(0.025)
  expect(ratiosOf('anthropic.claude-opus-5-5')).toEqual(common) // a provider's id: its pricing is its own
  expect(ratiosOf('claude-future-9')).toEqual(common)
  expect(ratiosOf('constructor')).toEqual(common)
  expect(ratiosOf('toString')).toEqual(common)
})

test('ratiosOf: a newer model the table lacks takes its family\'s newest listed one at or below it, still flagged', () => {
  expect(ratiosOf('claude-opus-5-6')).toEqual({ ...ratiosOf('claude-opus-5-5'), isListed: false }) // 0.05, not the common 0.1
  expect(ratiosOf('claude-fable-5-3-20270101[1m]')).toEqual({ ...ratiosOf('claude-fable-5-2'), isListed: false })
  expect(ratiosOf('claude-sonnet-6')).toEqual({ ...ratiosOf('claude-sonnet-5-5'), isListed: false })
  expect(ratiosOf('claude-opus-4-10')).toEqual({ ...ratiosOf('claude-opus-4-8'), isListed: false }) // 10 after 8, not before
  expect(ratiosOf('claude-haiku-3')).toEqual({ read: 0.1, write5m: 1.25, write1h: 2, isListed: false }) // nothing at or below it
})

test('nothing a user or Claude reads carries a dollar figure', async ($: Engine, on: On) => {
  const { clock, logs, specs } = await setup($, on, { settings: { interval: 3 }, contextTokens: 120_000 })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(logs.at(-1)).toBe('♥ cache renewed (90,000 read, 0 written)')
  const state = await stateNow($)
  expect(Object.keys(state.session)).not.toContain('lastBeatUsd')
  expect(Object.keys(state.cache)).not.toContain('recacheUsd')
  expect(JSON.stringify(specs)).not.toMatch(/usd|dollar|≈/i)
})

// ---- the keep-alive time: /cachebeat 2h keeps the cache warm that long, then turns this session off ----

const H = 60 * M

test('a keep-alive time reads a unit, in hours and minutes, within 5 minutes to 48 hours', () => {
  expect(['30m', '2h', '1h30m', '1h 30m', '1.5h', '90min', '0.5h', '5m', '48h', ' 2H ', '2 hours', '45 minutes'].map(parseDuration))
    .toEqual([30, 120, 90, 90, 90, 90, 30, 5, 2880, 120, 120, 45])
  // no unit (the old meaning of a bare number), nothing, a stray unit, out of range
  expect(['30', '1.5', '', 'h', '2x', '1h30', '4m', '49h', '2881m', '1m'].map(parseDuration)).toEqual(Array(10).fill(undefined))
  expect([5, 59, 60, 90, 125, 2880].map(minutesText)).toEqual(['5m', '59m', '1h', '1h 30m', '2h 5m', '48h'])
})

test('/cachebeat 2h turns this session on until then, from the command', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  const until = clockText(clock.now() + 2 * H, clock.now())
  expect(await cmd($, '2h')).toBe(`this session: on until ${until} (2h), every 50m idle · starts after your first message`)
  expect(await cmd($, '')).toBe('on, every 50m idle · 2h left · 0 beats · starts after your first message')
  await $.turn.complete(turn)
  await clock.advance(30 * M)
  expect(await cmd($, '')).toBe('on, every 50m idle · 1h 30m left · 0 beats · next beat in 20m · cache warm, 30m left') // counted from the command, not the turn
  // the UTC time an agent could misread by the zone's offset, and the same time on the user's clock
  expect((await stateNow($)).session).toMatchObject({
    enabled: true, keepAliveMinutesLeft: 90, keepAliveUntil: new Date(2 * H).toISOString(), keepAliveUntilLocal: clockText(2 * H, 2 * H),
  })
})

test('a keep-alive time can be typed with a space, or after on', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await cmd($, '1h 30m')).toStartWith('this session: on until ')
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(90)
  expect(await cmd($, 'on 45m')).toStartWith('this session: on until ') // replaces the time
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(45)
})

test('a bare number changes nothing and says what it means now', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  const said = 'nothing changed: add a unit, like 30m · interval: /cachebeat global 30'
  expect(await cmd($, '30')).toBe(said)
  expect(await cmd($, '')).toBe('off')
  await cmd($, '2h')
  expect(await cmd($, '30')).toBe(said)
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(120) // the time stays
  expect(store.has('settings')).toBe(false)
})

test('a time out of range, or without sense, is refused with what it takes', async ($: Engine, on: On) => {
  await setup($, on)
  const takes = (said: string) => `nothing changed: /cachebeat takes a time from 5m to 48h with its unit, like 30m, 2h or 1h30m, not "${said}".`
  expect(await cmd($, '1m')).toBe(takes('1m'))
  expect(await cmd($, '72h')).toBe(takes('72h'))
  expect(await cmd($, '2x')).toBe(takes('2x'))
  expect(await cmd($, '1.5')).toBe(takes('1.5'))
  expect(await cmd($, '')).toBe('off')
})

test('beats keep the cache warm until the time is up, then this session turns off, as asked', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '2h')
  await clock.advance(2 * H - 1)
  expect(forks).toEqual([50 * M, 100 * M]) // the cache at 100m lasts to 160m: the beat that would follow is not needed
  expect((await stateNow($)).session).toMatchObject({ enabled: true, nextBeat: 'none needed' })
  expect(await cmd($, '')).toBe('on, every 50m idle · 1m left · 2 beats · no beat needed · cache warm, 41m left')
  await clock.advance(1)
  expect(logs.filter(l => l.startsWith('stopped'))).toEqual([`stopped: kept warm until ${clockText(2 * H, 2 * H)}, as asked`])
  expect(await cmd($, '')).toBe('off · cache warm, 40m left')
  const state = await stateNow($)
  expect([state.session.enabled, state.session.keepAliveUntil, state.session.nextBeat]).toEqual([false, null, null])
  await clock.advance(3 * H)
  expect(forks.length).toBe(2)
})

test('no beat is armed when the cache outlives the time without one', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on)
  await $.turn.complete(turn)
  expect(await cmd($, '55m')).toEndWith('every 50m idle · no beat needed') // the hour's cache read now lasts past 55m
  await clock.advance(54 * M)
  expect(forks).toEqual([])
  await clock.advance(1 * M)
  expect(forks).toEqual([])
  expect(logs).toHaveLength(1)
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a keep-alive time past what the cache lasts gets the beats it needs, a five-minute cache every four minutes', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await $.turn.complete(turn)
  await cmd($, '12m')
  await clock.advance(12 * M)
  expect(forks).toEqual([4 * M, 8 * M]) // 8m's beat keeps it to 13m, past the 12m asked for
})

test('Stop after idle does not apply while a keep-alive time is set, and does again after on', async ($: Engine, on: On) => {
  const { clock, forks, logs } = await setup($, on, { settings: { stopAfterHours: 1 } })
  await $.turn.complete(turn)
  await cmd($, '5h')
  await clock.advance(2 * H)
  expect(forks.length).toBe(2) // 2h since the last message, past the hour it stops at
  expect((await stateNow($)).session.enabled).toBe(true)
  expect(await cmd($, 'on')).toStartWith('this session: on with no time limit, every 50m idle · next beat in ')
  expect((await stateNow($)).session.keepAliveUntil).toBeNull()
  await clock.advance(1 * H)
  expect(logs.at(-1)).toBe('stopped: 1h since your last message')
})

test('on and off drop the keep-alive time', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '2h')
  expect(await cmd($, 'on')).toBe('this session: on with no time limit, every 50m idle · starts after your first message')
  expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · starts after your first message')
  await cmd($, '2h')
  expect(await cmd($, 'off')).toBe('this session: off')
  expect(await cmd($, 'on')).toBe('this session: on, every 50m idle · starts after your first message') // no time left from before
})

test('the same time typed again moves the deadline from now', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, '2h')
  await clock.advance(30 * M)
  await cmd($, '2h')
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(120)
})

test('the time is up even while beats wait for a turn', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on)
  await cmd($, '30m') // no turn yet: nothing cached, so beats wait for one
  await clock.advance(29 * M)
  expect((await stateNow($)).session.enabled).toBe(true)
  await clock.advance(1 * M)
  expect(logs).toEqual([`stopped: keep-alive time up (${clockText(30 * M, 30 * M)})`]) // it never kept anything warm
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a turn running when the time is up ends it at its own end', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '10m')
  await clock.advance(8 * M)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(5 * M) // 13m: the 10m is past, the turn goes on
  expect((await stateNow($)).session.enabled).toBe(true)
  expect(logs).toEqual([])
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect((await stateNow($)).session.enabled).toBe(false)
  expect(logs).toEqual([`stopped: kept warm until ${clockText(10 * M, 13 * M)}, as asked`])
})

test('a sleep past the time ends it at the first step after waking', async ($: Engine, on: On) => {
  const { clock, sleep, logs, forks } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '2h')
  await clock.advance(10 * M)
  sleep(4 * H)
  await clock.advance(STEP)
  expect(forks).toEqual([])
  expect(logs).toHaveLength(1)
  expect(logs[0]).toStartWith('stopped: keep-alive time up (') // the cache lapsed in the sleep
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a cache gone cold before the time is up is not called kept warm', async ($: Engine, on: On) => {
  const { clock, logs, sleep } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '3h')
  await clock.advance(10 * M)
  sleep(120 * M)
  await clock.advance(STEP) // the step after waking finds the cache cold: beats wait for a turn
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'the cache went cold' })
  await clock.advance(50 * M) // past the 3h
  expect(logs.at(-1)).toBe(`stopped: keep-alive time up (${clockText(3 * H, 3 * H)})`)
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('beats waiting after /model did not keep the new model warm to the time, whatever the old cache holds', async ($: Engine, on: On) => {
  const { clock, logs, switchTo } = await setup($, on)
  await $.turn.complete(turn)
  await cmd($, '30m') // the hour's cache outlives it
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(30 * M)
  expect(logs.at(-1)).toBe(`stopped: keep-alive time up (${clockText(30 * M, 30 * M)})`)
})

test('past the time with a turn still running, the line and the status say it is up, not 1m left', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { heartAnimate: false, lineAnimate: false } })
  // the line as the desktop's band above the prompt draws it: in the kit with a turn running, which the real band skips while the engine works
  const band = async () => (await draw($, BAND('desktop'))).filter(t => t !== 'engine').join('').replace('\u00a0', ' ')
  await $.turn.complete(turn)
  await cmd($, '10m')
  expect(await band()).toBe('♡ 10m left')
  await clock.advance(8 * M)
  await $.turn.start({ text: 'build', turnId: 't2' })
  await step($, 't2', 0)
  await clock.advance(1 * M)
  expect(await band()).toBe('♡ 1m left')
  await clock.advance(6 * M) // 15m: the 10m is past, the turn goes on
  expect(await band()).toBe("♡ time's up · ends after this turn")
  expect(await cmd($, '')).toBe("on, every 50m idle · time's up · ends after this turn · 0 beats · cache warm, 53m left")
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect(await cmd($, '')).toBe('off · cache warm, 53m left')
})

test('a keep-alive time under a set interval judges the cache by its lifetime now, not as last read', async ($: Engine, on: On) => {
  const world: World = { settings: { interval: 30 } }
  const { clock, forks } = await setup($, on, world)
  await $.turn.complete(turn)
  world.isSubscription = false // credits pay from here, and no plan window is reported: the cache is written for five minutes
  world.promptCache = { ttl: '5m' } // as Claude Code reports it
  // through the tool: the command reads the lifetime itself. The hour it was would reach past 55m, the five minutes does not
  expect((await set($, { session: { keepAliveMinutes: 55 } })).session.nextBeat).toBe('in 30m')
  await clock.advance(30 * M)
  // the beat comes due and finds the five-minute cache long gone: nothing is sent
  expect(forks).toEqual([])
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('the turn line and the status show the time left, moving with the countdown', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { settings: { interval: 3, statusHeart: 'off' } })
  await cmd($, '2h')
  await $.turn.complete(turn)
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ next beat in 3m · 2h left'])
  await clock.advance(3 * M)
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · 90k cached · next in 3m · 1h 57m left'])
  await set($, { settings: { showCountdown: false } }) // the countdown row hides both
  expect(await draw($, row('r1'))).toEqual(['engine', '♥ cache kept warm ×1 · 90k cached'])
})

test('an interval saved or a /clear leaves the keep-alive time as it was', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, '2h')
  await clock.advance(10 * M)
  await cmd($, 'global 9')
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(110)
  await set($, { settings: { interval: 20 }, folder: { interval: 25 } })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 110, intervalMinutes: 25 })
})

test('a reload keeps the keep-alive time', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '2h')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, keepAliveMinutesLeft: 120 })
})

// the kit's test hooks cannot write $.state, so this tests the reading of a saved state itself
test('a saved state from before the interval became a setting loses its per-session interval and keeps the rest', () => {
  const old = { enabled: true, idle: 7 * M, lastReal: null, lastWarm: 0, beats: 2 } as unknown as Saved // 0.9's: a session with its own 7-minute interval
  const now = restored(old)
  expect('idle' in now).toBe(false)
  expect(now).toMatchObject({ enabled: true, keepUntil: null, lastWarm: 0, beats: 2, paused: null }) // a key it lacks takes its fresh value
  expect(restored({ ...now, keepUntil: 5 * H }).keepUntil).toBe(5 * H)
})

test('a saved state from before the dollars left loses its last beat\'s cost and keeps the rest', () => {
  const old = { enabled: true, lastUsd: 0.0005, lastRead: 47_738, lastWrote: 37, beats: 3 } as unknown as Saved // step 2's: a beat's cost was saved
  const now = restored(old)
  expect('lastUsd' in now).toBe(false)
  expect(now).toMatchObject({ enabled: true, lastRead: 47_738, lastWrote: 37, beats: 3 })
})

// the cache's lifetime runs from a request's start, not the end of its answer (Anthropic's prompt caching docs): a beat
// counts from when the last request was sent, so a long answer brings it sooner

/** A conversation's second turn starts at 0 (its first ended there), so its beats aren't held as a first turn's. */
const secondTurn = async ($: Engine) => {
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'write it all out', turnId: 't2' })
}

test('a beat counts from when the last request was sent, not when its answer ended', async ($: Engine, on: On) => {
  const { clock, forks, lengths } = await setup($, on, { settings: { interval: 3 } })
  await secondTurn($)
  lengths.push(2 * M) // sent at 0, answered at 2m
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  expect((await stateNow($)).session.nextBeat).toBe('in 1m')
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M]) // not 5m
})

test('of several requests in a turn, the last one sent counts', async ($: Engine, on: On) => {
  const { clock, forks, lengths } = await setup($, on, { settings: { interval: 3 } })
  await secondTurn($)
  lengths.push(1 * M, 2 * M)
  await step($, 't2', 0) // 0 to 1m
  await clock.advance(30_000) // a tool runs
  await step($, 't2', 1) // sent at 1m 30s, answered at 3m 30s
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(2 * M)
  expect(forks).toEqual([4 * M + 30_000]) // not 6m 30s
})

test('a turn gone quiet beats an interval after its last request was sent', async ($: Engine, on: On) => {
  const { clock, forks, prompts, lengths } = await setup($, on, { settings: { interval: 3 } })
  await secondTurn($)
  lengths.push(2 * M)
  await step($, 't2', 0) // sent at 0, answered at 2m; then a long tool run
  await clock.advance(1 * M)
  expect(forks).toEqual([3 * M]) // not 5m
  expect(prompts[0]).toStartWith('[cachebeat] Automated prompt cache keep-alive, not a message from the user. The request above')
})

test('an answer longer than the interval but within the cache\'s lifetime gets its beat at once, in time', async ($: Engine, on: On) => {
  const { clock, forks, logs, lengths } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' } })
  await secondTurn($)
  lengths.push(4.5 * M) // the five-minute cache's 4m interval passes while the answer streams
  await step($, 't2', 0)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', minutesLeft: 0 }) // 30s left
  await clock.settle()
  expect(forks).toEqual([4.5 * M]) // the moment it ends, before the cache lapses at 5m
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(4 * M)
  expect(forks).toEqual([4.5 * M, 8.5 * M])
  expect(logs.some(l => l.includes('cold') || l.includes('not served'))).toBe(false)
})

test('an answer longer than the cache\'s lifetime leaves it cold: said once, and beats wait for the next message', async ($: Engine, on: On) => {
  const { clock, forks, logs, lengths } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { statusHeart: 'off', showTokens: false } })
  await secondTurn($)
  lengths.push(6 * M) // the cache read at its start lapsed at 5m, while the answer still streamed
  await step($, 't2', 0)
  await clock.settle()
  await $.turn.complete({ ...turn, turnId: 't2' }) // its end doesn't make the cache warm again
  await clock.advance(20 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['beats wait for your next turn: the cache went cold (6m since it was last read)'])
  expect((await stateNow($)).session).toMatchObject({ enabled: true, paused: 'the cache went cold' })
  expect(await draw($, row('r1'))).toEqual(['engine', '♡ cache went cold · beats start again on your next message'])
})

test('an answer longer than the cache\'s lifetime, with Cache gone cold set to stop, switches it off', async ($: Engine, on: On) => {
  const { clock, forks, logs, lengths } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { onCold: 'stop' } })
  await secondTurn($)
  lengths.push(6 * M)
  await step($, 't2', 0)
  await clock.settle()
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(20 * M)
  expect(forks).toEqual([])
  expect(logs).toEqual(['stopped: the cache went cold (6m since it was last read)'])
  expect((await stateNow($)).session.enabled).toBe(false)
})

// a fork's answer taking time: the wall clock jumps (`sleep`), and the kit's timers, which can't be moved from inside
// a beat's own timer, keep their time, as `forks` records it
test('a beat counts from when it was sent, however long it takes to answer', async ($: Engine, on: On) => {
  const t = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) t.sleep(1 * M) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(5 * M)
  expect(t.forks).toEqual([3 * M, 5 * M]) // sent at 3m, answered at 4m; the next at 6m on the wall, not 7m
})

test('a beat warming a new model counts from when it was sent, however long it takes to answer', async ($: Engine, on: On) => {
  const t = await setup($, on, {
    settings: { onModelSwitch: 'warm', interval: 3 }, fork: [{ ...ok, usage: usage(0, 90_000) }, ok],
    during: async n => { if (n === 1) t.sleep(1 * M) },
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  t.switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await t.clock.advance(5 * M)
  expect(t.logs).toContain("♥ warmed the new model's cache (90,000 written)")
  expect(t.forks).toEqual([3 * M, 5 * M]) // sent at 3m, answered at 4m; the next at 6m on the wall, not 7m
})

test('a beat finding the short cache counts from when it was sent, however long it takes to answer', async ($: Engine, on: On) => {
  const miss = { ...ok, usage: usage(0, 90_000) }
  const t = await setup($, on, { fork: [miss, miss, ok], during: async n => { if (n === 2) t.sleep(1 * M) } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(2 * IDLE + 3 * M)
  expect(t.forks).toEqual([IDLE, 2 * IDLE, 2 * IDLE + 3 * M]) // sent at 100m, answered at 101m; the next at 104m on the wall, not 105m
})

test('a beat answered after a request sent later than it keeps the later one', async ($: Engine, on: On) => {
  const t = await setup($, on, { settings: { interval: 3 }, during: async n => {
    if (n !== 1) return
    await $.turn.start({ text: 'hi', turnId: 't2' })
    t.sleep(30_000)
    await step($, 't2', 0) // sent at 3m 30s, while the beat sent at 3m is on its way
    await $.turn.complete({ ...turn, turnId: 't2' })
  } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(5.5 * M)
  expect(t.forks).toEqual([3 * M]) // not 6m on the wall: the request at 3m 30s read the cache later
  await t.clock.advance(30_000)
  expect(t.forks).toEqual([3 * M, 6 * M]) // 6m 30s on the wall
})

test('a turn whose requests cachebeat didn\'t see counts from the turn\'s start', async ($: Engine, on: On) => {
  const { clock, forks } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await clock.advance(10 * M)
  await $.turn.complete({ ...turn, durationMs: 2 * M }) // begun at 8m, before cachebeat saw it
  await clock.advance(3 * M)
  expect(forks).toEqual([11 * M]) // not 13m
})

test('a turn ending while the beat its long last answer brought is on its way sends no second beat', async ($: Engine, on: On) => {
  let release!: () => void
  const t = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, during: async n => { if (n === 1) await new Promise<void>(r => (release = r)) } })
  await secondTurn($)
  t.lengths.push(4.5 * M) // sent at 0, answered at 4m 30s: a beat is due at once
  await step($, 't2', 0)
  await t.clock.settle() // it forks mid-turn, and is held on its way
  await $.turn.complete({ ...turn, turnId: 't2' }) // the stamp stays at 0: a beat is due at once again
  await t.clock.settle()
  expect(t.forks).toEqual([4.5 * M])
  release()
  await t.clock.settle()
  expect(t.forks).toEqual([4.5 * M])
  expect(t.logs.filter(l => l.startsWith('♥ cache renewed'))).toHaveLength(1)
  expect((await stateNow($)).session.beats).toBe(1)
})

test('a beat that fails while later requests came due, and were dropped as it ran, leaves the next beat to the one that warmed', async ($: Engine, on: On) => {
  const err = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) }
  let release!: () => void
  const t = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, fork: [err, ok], during: async n => { if (n === 1) await new Promise<void>(r => (release = r)) } })
  await secondTurn($)
  t.lengths.push(4.5 * M, 4.5 * M)
  await step($, 't2', 0) // sent at 0, answered at 4m 30s: a beat is due at once
  await t.clock.settle() // it forks mid-turn, and is held on its way (the API overloaded, retrying)
  await step($, 't2', 1) // sent at 4m 30s, answered at 9m: its beat is due at once, and the guard drops it
  await $.turn.complete({ ...turn, turnId: 't2' }) // due at once again, dropped again
  await t.clock.settle()
  release() // the held beat fails, overloaded; a request since warmed the cache
  await t.clock.settle()
  expect(t.forks).toEqual([4.5 * M, 9 * M]) // the beat it left is sent from that request, at once
  await t.clock.advance(8 * M)
  expect(t.forks).toEqual([4.5 * M, 9 * M, 13 * M, 17 * M]) // and every 4m after
})

test('/cachebeat now while a beat is on its way sends no second one', async ($: Engine, on: On) => {
  let said = ''
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) said = (await cmd($, 'now'))! } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect(forks).toEqual([3 * M])
  expect(said).toBe('a beat is on its way; the next counts from it')
})

test('a timer beat and /cachebeat now that both enter while the first is parked in its checks send one fork', async ($: Engine, on: On) => {
  const { clock, forks, holdNow } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(2 * M)
  let release!: () => void
  holdNow(new Promise<void>(r => (release = r)))
  const manual = cmd($, 'now') // enters beat() and waits on the time: no fork yet, and `beating` not yet set
  await clock.settle()
  await clock.advance(M) // the timer's beat comes due and enters beat() beside it
  expect(forks).toEqual([])
  release()
  expect(await manual).toBe('♥ cache renewed (90,000 read, 0 written)')
  await clock.settle()
  expect(forks.length).toBe(1) // both passing the guard would have forked twice
  await clock.advance(3 * M)
  expect(forks.length).toBe(2) // and the next beat counts from the one that went
})

test('a beat that fails before its fork leaves the next one free to go', async ($: Engine, on: On) => {
  const world: World = { settings: { interval: 3 } }
  const { clock, forks } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(M)
  world.modelError = 'no model'
  await expect(cmd($, 'now')).rejects.toThrow() // the command's hook is skipped for it
  world.modelError = undefined
  expect(await cmd($, 'now')).toBe('♥ cache renewed (90,000 read, 0 written)') // a claim left behind would answer "a beat is on its way"
  expect(forks.length).toBe(1)
})

test('a beat check that throws is said once and tried again a minute later, not left with no timer', async ($: Engine, on: On) => {
  const world: World = { settings: { interval: 3 } }
  const { clock, forks, logs } = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  world.modelError = 'no model'
  await clock.advance(3 * M + 2 * RETRY)
  expect(forks).toEqual([])
  const said = logs.filter(l => l.includes('failed'))
  expect(said).toHaveLength(1) // once, though it failed at every try
  expect(said[0]).toMatch(/^cachebeat: a beat check failed \(.+\); trying again in a minute$/)
  world.modelError = undefined
  await clock.advance(RETRY)
  expect(forks).toEqual([3 * M + 3 * RETRY])
})

test("a beat finishing after a newer one has entered leaves that one's claim alone", async ($: Engine, on: On) => {
  let t!: Awaited<ReturnType<typeof setup>>
  let release!: () => void
  let parked!: () => void
  const isParked = new Promise<void>(r => (parked = r))
  const world: World = {
    settings: { interval: 3 },
    during: async n => {
      if (n === 1) t.holdNow(new Promise<void>(r => (release = r))) // beat 1's next read of the time, once it is answered, waits
      if (n === 2) { parked(); await new Promise<void>(() => {}) } // beat 2 is on its way, and stays so
    },
  }
  t = await setup($, on, world)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(2 * M)
  const first = cmd($, 'now') // answered; its schedule() waits on the time, the claim already let go
  await t.clock.settle()
  void cmd($, 'now').catch(() => {}) // a newer beat holds the claim, on its way; the engine's end rejects its parked promise
  await isParked
  release() // beat 1 ends while beat 2 holds the claim
  await first
  expect(await cmd($, 'now')).toBe('a beat is on its way; the next counts from it') // letting go of beat 2's claim would send a third
  expect(t.forks.length).toBe(2)
})

test('a turn whose end was skipped leaves the next turn its own start, if none of its requests are seen', async ($: Engine, on: On) => {
  // an end that isn't the running turn's, arriving while a beat is on its way, is passed by (as after a reload)
  const { clock, forks } = await setup($, on, { settings: { interval: 3 }, during: async n => { if (n === 1) await $.turn.complete({ ...turn, turnId: 'x' }) } })
  await secondTurn($)
  await step($, 't2', 0) // sent and answered at 0; t2's own end never comes
  await clock.advance(10 * M) // its quiet stretch beats at 3m, 6m and 9m
  await $.turn.start({ text: 'next', turnId: 't3' })
  await clock.advance(2 * M)
  await $.turn.complete({ ...turn, turnId: 't3', durationMs: 2 * M }) // begun at 10m, none of its requests seen
  await clock.advance(1 * M)
  expect(forks).toEqual([3 * M, 6 * M, 9 * M, 13 * M]) // not at 12m: t3 counts from its start
})

// the cold guard (step 5 of 0.10.0): a message to a session whose cache has gone cold is asked about first

const ASK_COLD = 'The cache has been cold for 2h 14m, so this message caches 184k tokens again. Send it?'
const NOT_SENT = 'cachebeat: not sent. The cache has been cold for 2h 14m, and sending caches 184k tokens again. Send it again to be asked, or /cachebeat guard off.'
const SENT_COLD = 'sent on a cold cache: cold for 2h 14m, 184k tokens cached again'
/** A message as Claude Code raises it: every guard test names its origin, or the hook is skipped and it passes for the wrong reason. */
const submit = ($: Engine, kind = 'composer', more: Record<string, unknown> = {}) =>
  $.prompt.submit({ text: 'go on', origin: { kind }, wait: false, ...more } as never) as Promise<{ drop?: string }>
/** A session whose 184k-token conversation was last read 3h 14m ago: its one-hour cache cold for 2h 14m. */
const coldSetup = async ($: Engine, on: On, world: World = {}) => {
  const kit = await setup($, on, { contextTokens: 184_000, ...world })
  await $.turn.complete(turn)
  await kit.clock.advance(3 * 60 * M + 14 * M)
  return kit
}

test('Notices on none: a send on a cold cache goes and is counted, unsaid', async ($: Engine, on: On) => {
  const { answers, sent, logs, toasts } = await coldSetup($, on, { settings: { notices: 'none' } })
  answers.push('Send')
  await submit($)
  expect(sent).toEqual(['go on'])
  expect([...logs, ...toasts]).toEqual([])
  expect((await stateNow($)).session.coldSends).toBe(1)
})

// ---- the cold guard after /model: the new model has none of the chat cached ----

const ASK_MODEL = 'The model changed, and this chat has no cache on it yet, so this message caches 184k tokens again. Send it?'
/** A 184k-token conversation read 10m ago on Opus, its cache still warm there, then /model to Sonnet while idle. */
const switchedSetup = async ($: Engine, on: On, world: World = {}) => {
  const kit = await setup($, on, { contextTokens: 184_000, ...world })
  await $.turn.complete(turn)
  await kit.clock.advance(10 * M)
  kit.switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  return kit
}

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
  expect((await submit($)).drop).toBe('cachebeat: not sent. The model changed, and sending caches 184k tokens again. Send it again to be asked, or /cachebeat guard off.')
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
  expect((await statusOf(ui)).Cache).toBe('cold since the model changed (1h TTL, last read 10m ago)')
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
  switchTo('claude-sonnet-5-5') // the session's model by the time the request on Opus is answered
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
  switchTo('claude-sonnet-5-5')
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

test("Don't send, free text, and a dismissal each drop the message, saying why", async ($: Engine, on: On) => {
  const { questions, answers, sent } = await coldSetup($, on)
  answers.push("Don't send", 'send', { deny: 'dismissed' })
  for (let i = 0; i < 3; i++) expect((await submit($)).drop).toBe(NOT_SENT)
  expect([questions.length, sent]).toEqual([3, []])
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends]).toEqual([3, 0])
})

// the dialog's own last two rows: text typed under 3 comes back as the answer, and 4 (Chat about this) is a refusal
// carrying Claude Code's note to the model. Under a send-after wait, neither is taken for the wait running out
test('typed text and Chat about this drop the message under if unanswered too', async ($: Engine, on: On) => {
  const { questions, answers, sent } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  answers.push('yes please', { deny: 'The user wants to clarify these questions.' })
  for (let i = 0; i < 2; i++) expect((await submit($)).drop).toBe(NOT_SENT)
  expect([questions.length, sent]).toEqual([2, []])
})

test('a message sent while the question is open is dropped at once, with one dialog open', async ($: Engine, on: On) => {
  const { questions, sent, nextQuestion, reply } = await coldSetup($, on)
  const shown = nextQuestion()
  const first = submit($)
  await shown
  expect((await submit($)).drop).toBe('cachebeat: not sent. A question about the cold cache is open: answer it first. Send it again to be asked, or /cachebeat guard off.')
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
  expect((await first).drop).toBe('cachebeat: not sent. The question went unanswered for 5m. Send it again to be asked, or /cachebeat guard off.')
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
  expect(await cmd($, 'guard')).toBe('Cold guard on (this session) · usage: /cachebeat guard on|off')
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
  expect((await first).drop).toBe("cachebeat: not sent. The question went unanswered for 90s, when Claude Code's auto-continue closed it. Send it again to be asked, or /cachebeat guard off.")
  expect(sent).toEqual([])
})

test("an answer typed by Claude Code's auto-continue still decides", async ($: Engine, on: On) => {
  const { answers, sent } = await coldSetup($, on, { settings: { coldGuardUnanswered: 5 } })
  answers.push({ afk: 60_000, typed: 'later' }, { afk: 60_000, typed: 'Send' })
  expect((await submit($)).drop).toBe(NOT_SENT)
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

/** The pane's line under if unanswered, or undefined. */
const cutLine = async ($: Engine) => {
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  await ui.unmount()
  return texts.find(x => x.includes('auto-continue'))?.trim()
}

test("the pane says under if unanswered when Claude Code's auto-continue cuts its wait short", async ($: Engine, on: On) => {
  await setup($, on, { settings: { coldGuardUnanswered: 5 }, sources: { user: { askUserQuestionTimeout: '60s' } } })
  expect(await cutLine($)).toBe("cut to 60s by Claude Code's auto-continue")
})

const NO_CUT: [string, World][] = [
  ["don't send: dropped either way", { sources: { user: { askUserQuestionTimeout: '60s' } } }],
  ['a wait under the auto-continue', { settings: { coldGuardUnanswered: 5 }, sources: { user: { askUserQuestionTimeout: '10m' } } }],
  ['no auto-continue', { settings: { coldGuardUnanswered: 5 } }],
]
for (const [name, world] of NO_CUT) {
  test(`the pane says nothing under if unanswered: ${name}`, async ($: Engine, on: On) => {
    await setup($, on, world)
    expect(await cutLine($)).toBe(undefined)
  })
}

const CUT_NOTICE = "Claude Code's 30s auto-continue closes the cold guard's question before its 5m wait: unanswered, a cold message is sent once you've been away from the terminal 30s, unless Remote Control is on. To stop this notice: /cachebeat settings › Alerts › Auto-continue warning"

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

// the auto-continue is the terminal dialog's; the desktop app and a run with nobody at it have none of it
const NO_NOTICE_STARTS: [string, { surface: 'desktop' | 'terminal'; isInteractive: boolean }][] = [
  ['the desktop app', { surface: 'desktop', isInteractive: true }],
  ['a run nobody answers', { surface: 'terminal', isInteractive: false }],
]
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

// Claude Code's own order: CLAUDE_AFK_TIMEOUT_MS over the setting, `never` included; the setting from managed settings,
// then --settings, then the user's file; a project's files ignored
const AFK_CASES: [string, World, string | null][] = [
  ['the setting in the user file', { sources: { user: { askUserQuestionTimeout: '60s' } } }, '60s'],
  ['CLAUDE_AFK_TIMEOUT_MS over the setting', { env: { CLAUDE_AFK_TIMEOUT_MS: '90000' }, sources: { user: { askUserQuestionTimeout: '60s' } } }, '90s'],
  ['CLAUDE_AFK_TIMEOUT_MS over never', { env: { CLAUDE_AFK_TIMEOUT_MS: '45000' }, sources: { user: { askUserQuestionTimeout: 'never' } } }, '45s'],
  ['a CLAUDE_AFK_TIMEOUT_MS with no number, the setting', { env: { CLAUDE_AFK_TIMEOUT_MS: 'soon' }, sources: { user: { askUserQuestionTimeout: '60s' } } }, '60s'],
  ['CLAUDE_AFK_TIMEOUT_MS as 1e4', { env: { CLAUDE_AFK_TIMEOUT_MS: '1e4' }, sources: {} }, '10s'],
  ['CLAUDE_AFK_TIMEOUT_MS grouped as 30,000', { env: { CLAUDE_AFK_TIMEOUT_MS: '30,000' }, sources: {} }, '30s'],
  ['a CLAUDE_AFK_TIMEOUT_MS of 0, the setting', { env: { CLAUDE_AFK_TIMEOUT_MS: '0' }, sources: { user: { askUserQuestionTimeout: '60s' } } }, '60s'],
  ['managed settings over the user file', { sources: { policy: { askUserQuestionTimeout: '10m' }, user: { askUserQuestionTimeout: '60s' } } }, null],
  ['--settings over the user file', { sources: { flag: { askUserQuestionTimeout: '60s' }, user: { askUserQuestionTimeout: '10m' } } }, '60s'],
  ['a value Claude Code ignores, the next source', { sources: { flag: { askUserQuestionTimeout: '2m' }, user: { askUserQuestionTimeout: '60s' } } }, '60s'],
  ['never', { sources: { user: { askUserQuestionTimeout: 'never' } } }, null],
  ["a project's settings, ignored", { sources: { project: { askUserQuestionTimeout: '60s' }, local: { askUserQuestionTimeout: '60s' } }, settingsFile: { askUserQuestionTimeout: '60s' } }, null],
]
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
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).toContain('on · this session (settings: off)')
  expect(await ui.find({ key: 'row:coldGuardTokens' })).toBeTruthy()
  expect(await ui.find({ key: 'row:coldGuardUnanswered' })).toBeTruthy()
  await move($, 'row:coldGuard')
  await ui.press({ key: 'row:coldGuard' })
  expect((await stateNow($)).settings.coldGuard).toBe(true)
  expect((await ui.find({ key: 'row:coldGuard' }))?.text).toContain('on · this session (settings: on)')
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

// the Status tab

/** The Status page as drawn: its label and value pairs, between the rules. */
const statusOf = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) => {
  const texts = (await ui.findAll({ type: 'Text' })).map(x => x.text ?? '')
  const body = texts.slice(texts.findIndex(x => /^─+$/.test(x)) + 1, texts.indexOf(STATUS_NOTE))
  return Object.fromEntries(body.flatMap((x, i) => (i % 2 === 0 ? [[x, body[i + 1]!]] : [])))
}

test('bare /cachebeat opens the pane on Status and still answers its line; settings opens on Beating', async ($: Engine, on: On) => {
  const { opened } = await setup($, on)
  expect(await cmd($, '')).toBe('off')
  expect(opened).toEqual([PANE])
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await ui.find({ type: 'Text', text: 'Cache' })).toBeDefined() // the Status page
  expect(await ui.find({ key: 'session' })).toBeUndefined()
  expect(await cmd($, 'settings')).toBe('settings opened')
  expect(opened).toEqual([PANE, PANE])
  expect(await ui.find({ key: 'session' })).toBeDefined() // Beating
  await ui.unmount()
})

test('typed mid-turn, bare /cachebeat opens no pane: its line is toasted at once, as the pane would hold it', async ($: Engine, on: On) => {
  const { opened, toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  expect(await cmd($, '')).toBe('off')
  expect([opened, toasts]).toEqual([[], ['cachebeat: off']])
})

test('bare /cachebeat from a remote client or a -p run opens no pane, and answers its line all the same', async ($: Engine, on: On) => {
  const { opened } = await setup($, on)
  for (const kind of ['bridge', 'sdk'] as const) {
    const r = await $.command.run({ command: 'cachebeat', args: '', origin: { kind }, presentation: { isFullscreen: false, columns: 80 } })
    expect(r.text).toBe('off')
  }
  expect(opened).toEqual([])
})

test('Status after a sleep says cold for how long, with the conversation\'s size weighed for a one-hour cache', async ($: Engine, on: On) => {
  await coldSetup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(await statusOf(ui)).toEqual({
    Cache: 'cold for 2h 14m (1h TTL, last read 3h 14m ago)',
    Size: '184k tokens',
    Beating: 'off',
    'This session': 'no beats yet',
    'Cold guard': 'on · asks from 20k tokens',
    Usage: 'five-hour 10% · beats stop at 90%',
    'Last message': '3h 14m ago',
  })
  await ui.unmount()
})

test('Status draws warm with the time left, and the beating row with its interval, next beat and keep-alive time', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { contextTokens: 184_000 })
  await cmd($, '2h')
  await $.turn.complete(turn)
  await clock.advance(12 * M)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const rows = await statusOf(ui)
  expect(rows.Cache).toBe('warm (1h TTL, last read 12m ago) · 48m left')
  expect(rows.Beating).toBe('on · every 50m idle (auto) · next in 38m · 1h 48m left')
  await ui.unmount()
})

test('Status rounds a time left up, as the turn line does, and an age down', async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { contextTokens: 184_000 })
  await cmd($, '2h')
  await $.turn.complete(turn)
  await clock.advance(12 * M + 30_000) // the cache has 47m30s left, the keep-alive time 1h 47m 30s
  const line = await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const rows = await statusOf(ui)
  expect(rows.Cache).toBe('warm (1h TTL, last read 12m ago) · 48m left')
  expect(rows.Beating).toBe('on · every 50m idle (auto) · next in 38m · 1h 48m left')
  expect(line).toContain('1h 48m left') // the answer line says the same
  await ui.unmount()
})

test('Status hides the Usage row where no limits are reported', async ($: Engine, on: On) => {
  await setup($, on, { isSubscription: false })
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect(Object.keys(await statusOf(ui))).toEqual(['Cache', 'Beating', 'Size', 'Cold guard', 'This session', 'Last message'])
  await ui.unmount()
})

test('Status rows for a cache never written, a beat or two, a session\'s own guard, and a pause', () => {
  const facts: StatusFacts = {
    cache: { state: 'unknown', ttl: '5m', lastReadMinutesAgo: null, leftMs: null, coldForMinutes: null, coldBecause: null, contextTokens: null, recacheInputTokens: null },
    session: {
      enabled: true, intervalMinutes: 4, intervalFrom: 'folder', keepAliveLeftMs: null, beats: 1, lastBeatReadTokens: 184_212, lastBeatWrittenTokens: 412,
      nextBeat: 'after the next turn', skipping: null, paused: null, coldGuard: false, coldGuardFrom: 'session', usageLimits: [],
    },
    lastMessageMinutesAgo: null, coldGuardTokens: 20_000, stopAtUsage: 90,
  }
  const rows = (f: StatusFacts) => Object.fromEntries(statusRows(f).map(r => [r.label, r.value]))
  expect(rows(facts)).toEqual({
    Cache: 'nothing cached yet (5m TTL)', Size: 'not counted yet',
    Beating: "on · every 4m idle (this folder's) · next beat after the next turn",
    'This session': '1 beat · the last read 184k, wrote 412', 'Cold guard': 'off · this session', 'Last message': 'none yet',
  })
  const later = (session: Partial<StatusFacts['session']>) => rows({ ...facts, session: { ...facts.session, ...session } }).Beating
  expect(later({ paused: 'the cache went cold' })).toBe("on · every 4m idle (this folder's) · beats wait for your next message · the cache went cold")
  expect(later({ skipping: 'chat under 20k tokens' })).toBe("on · every 4m idle (this folder's) · beats skip · chat under 20k tokens")
  expect(later({ nextBeat: 'none needed', keepAliveLeftMs: 0 })).toBe("on · every 4m idle (this folder's) · no beat needed · time's up")
  expect(later({ nextBeat: 'due now', intervalFrom: 'auto' })).toBe('on · every 4m idle (auto) · next beat due now')
  expect(rows({ ...facts, session: { ...facts.session, usageLimits: [{ kind: 'five_hour', percentUsed: 42 }, { kind: 'seven_day', percentUsed: 18 }] } }).Usage)
    .toBe('five-hour 42% · seven-day 18% · beats stop at 90%')
  expect(rows({ ...facts, cache: { ...facts.cache, state: 'warm', leftMs: 0, lastReadMinutesAgo: 5, contextTokens: 9000, recacheInputTokens: null } }).Size).toBe('9k tokens')
  // a long cold reads in days, but the interval a user typed keeps its hours
  const long = rows({ ...facts, cache: { ...facts.cache, state: 'cold', coldForMinutes: 1270 * 60 + 38, lastReadMinutesAgo: 1271 * 60 + 38 }, lastMessageMinutesAgo: 49 * 60 })
  expect([long.Cache, long['Last message']]).toEqual(['cold for 52d 22h (5m TTL, last read 52d 23h ago)', '2d 1h ago'])
  expect(later({ intervalMinutes: 48 * 60 })).toContain('every 48h idle')
})

test('Status fits 40 rows: eleven rows with every figure, the note one line under the pane\'s 76 cells, the likeliest to be cut last', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const texts = (await ui.findAll({ type: 'Text' })).map(x => x.text ?? '')
  // the tab bar, the rule, seven rows of a label and a value, the note, the footer
  expect(1 + 1 + (texts.length - 3) / 2 + 1 + 1).toBe(11)
  expect(texts.filter(x => /^─+$/.test(x))).toHaveLength(1)
  expect(STATUS_NOTE.length).toBeLessThan(76)
  expect(Object.keys(await statusOf(ui))).toEqual(['Cache', 'Beating', 'Size', 'Cold guard', 'Usage', 'This session', 'Last message'])
  await ui.unmount()
})

test('Status takes the pane\'s real width, and has no rows to focus or press', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '')
  const ui = await $.ui.mount({ ...SETTINGS_PANE, props: { ...SETTINGS_PANE.props, bodyColumns: 60 } })
  expect((await ui.findAll({ type: 'Text' })).filter(x => /^─+$/.test(x.text ?? '')).map(x => x.text?.length)).toEqual([60])
  for (const key of ['session', 'folder', 'beatNow', 'reset', 'resetRow']) expect(await ui.find({ key })).toBeUndefined()
  expect((await buttons(ui, 'row:')).length + (await buttons(ui, 'opt:')).length).toBe(0)
  await ui.unmount()
})

test('the tab bar fits the pane\'s 76 cells on one line: a row more would cut the page\'s footer at 40 rows', () => {
  expect(PAGES.map((p, i) => `${i + 1}: ${p.title}`).join(' ').length).toBeLessThanOrEqual(76) // the engine draws each hotkey as `N: ` before the title
})

test('the tab hotkeys reach every tab, Status and Stats first, and the footer counts them', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  const tabs = (await ui.findAll({ type: 'Button' })).filter(b => b.key?.startsWith('tab:'))
  expect(tabs.map(b => [b.key, b.props?.hotkey])).toEqual([
    ['tab:summary', '1'], ['tab:stats', '2'], ['tab:beating', '3'], ['tab:limits', '4'], ['tab:heart', '5'], ['tab:status', '6'], ['tab:alerts', '7'],
  ])
  expect((await ui.findAll({ type: 'Text' })).some(x => x.text === '↑↓ tabs · enter or 1-7 opens · esc closes')).toBe(true)
  await ui.press({ key: 'tab:limits' })
  expect(await ui.find({ key: 'row:skipSmall' })).toBeDefined()
  await ui.press({ key: 'tab:summary' }) // a press on Status shows it, with nothing to go into
  expect(await ui.find({ type: 'Text', text: 'Cache' })).toBeDefined()
  expect(await ui.find({ key: 'folder' })).toBeUndefined()
  await ui.unmount()
})

test('the arrows along the tab bar walk Status in, and wrap from Alerts to it and back', () => {
  expect(['tab:alerts', 'tab:summary', 'tab:beating'].map((from, i) => tabBeside(from, i === 0 ? 1 : i === 1 ? -1 : 1).id)).toEqual(['summary', 'alerts', 'limits'])
  expect(tabBeside('tab:summary', 1).id).toBe('stats')
  expect(tabBeside('tab:stats', -1).id).toBe('summary')
})

test('Status counts on while beating is off and nothing else redraws it: the cold time moves each step', async ($: Engine, on: On) => {
  const { clock, sleep } = await coldSetup($, on)
  await cmd($, '')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await statusOf(ui)).Cache).toBe('cold for 2h 14m (1h TTL, last read 3h 14m ago)')
  sleep(10 * M)
  await clock.advance(STEP)
  expect((await statusOf(ui)).Cache).toBe('cold for 2h 25m (1h TTL, last read 3h 25m ago)')
  await ui.unmount()
})

// the Stats tab

/** The Stats page as drawn: its lines, and a row's four columns. */
const statsTexts = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) => (await ui.findAll({ type: 'Text' })).map(x => x.text ?? '')
const columns = (texts: string[], label: string) => {
  const line = texts.find(x => x.startsWith(label))
  return line === undefined ? undefined : [[23, 36], [36, 49], [49, 62], [62, 76]].map(([a, b]) => line.slice(a, b).trim())
}
const STATS_PANE = SETTINGS_PANE
const day = (more: Partial<ReturnType<typeof emptyDay>>) => ({ ...emptyDay(), ...more })
const stepped = async ($: Engine, id: string) => {
  await $.turn.start({ text: 'hi', turnId: id })
  await step($, id, 0)
  await $.turn.complete({ ...turn, turnId: id })
}

test('a beat adds to today: its tokens, and their weight by its model and the cache\'s lifetime', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3 }, fork: [{ ...ok, usage: usage(90_000, 1_200) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  // Opus 5.5 reads at a twentieth of an input token, a one-hour write at twice
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(0)]: day({ beats: 1, read: 90_000, wrote: 1_200, beatCost: 90_000 * 0.05 + 1_200 * 2 }) } })
})

test('a five-minute cache weighs a write at 1.25', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { interval: 3 }, fork: [{ ...ok, usage: usage(0, 1_000) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect((store.get('session:s1') as { stats: Record<string, { beatCost: number }> }).stats[dayKey(0)]!.beatCost).toBe(1_250)
})

test('a model the price table lacks is weighed by the common ratios, and the day says so', async ($: Engine, on: On) => {
  const { clock, store, switchTo } = await setup($, on, { settings: { interval: 3 } })
  switchTo('claude-future-9')
  await cmd($, 'on')
  await $.turn.complete({ ...turn, usage: { ...turn.usage, model: 'claude-future-9' } })
  await clock.advance(3 * M)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(0)]: day({ beats: 1, read: 90_000, beatCost: 9_000, common: true }) } })
})

test('a turn that comes back to a cache only beats kept warm is counted, with the re-cache it avoided', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(110 * M) // beats at 50m and 100m; the cache alone would have lapsed at 60m
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  const days = (store.get('session:s1') as { stats: Record<string, ReturnType<typeof emptyDay>> }).stats
  expect(days[dayKey(110 * M)]).toMatchObject({ beats: 2, kept: 1, avoided: 90_000 * (2 - 0.05) })
})

test('a turn the cache would have reached without the beats is not counted as kept', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(55 * M) // one beat at 50m; the cache had 5m left without it
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(55 * M)]: { beats: 1, kept: 0, avoided: 0 } } })
})

test('a turn that found the cache gone, though beats ran, is not counted as kept', async ($: Engine, on: On) => {
  const { clock, store, reads } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(110 * M)
  reads.push(usage(0, 90_000)) // it wrote the whole conversation
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(110 * M)]: { beats: 2, kept: 0 } } })
})

test('a later request of a turn is not a turn coming back', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(110 * M)
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  await step($, 't2', 1)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(110 * M)]: { kept: 1 } } })
})

test('a long turn with beats mid-turn is no turn coming back: only its first request counts', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(5 * M)
  await $.turn.start({ text: 'run it', turnId: 't2' })
  await step($, 't2', 0) // back inside the cache's lifetime: nothing kept
  await clock.advance(110 * M) // a tool runs on, and the quiet turn gets beats
  await step($, 't2', 1) // its next request, past a lifetime from the turn before
  const days = (store.get('session:s1') as { stats: Record<string, ReturnType<typeof emptyDay>> }).stats
  expect(days[dayKey(115 * M)]!.beats).toBeGreaterThan(0)
  expect(days[dayKey(115 * M)]).toMatchObject({ kept: 0, avoided: 0 })
})

test('the guard\'s counts are kept by day in the conversation\'s record, and state reads them from it', async ($: Engine, on: On) => {
  const { clock, store, answers } = await coldSetup($, on)
  answers.push('Send')
  await submit($)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(clock.now())]: { held: 1, cold: 1, coldTokens: 184_000 } } })
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends, session.coldSendTokens]).toEqual([1, 1, 184_000])
})

test('a resumed conversation takes its counts back from its record', async ($: Engine, on: On) => {
  const stats = { [dayKey(0)]: day({ held: 3, cold: 2, coldTokens: 400_000, beats: 4 }) }
  const { start } = await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, beats: 4, stats } }, isStartLeft: true })
  await start()
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends, session.coldSendTokens, session.beats]).toEqual([3, 2, 400_000, 4])
})

test('a /clear starts the conversation\'s counts again', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { stored: { 'session:s1': { ...on2, stats: { [dayKey(0)]: day({ held: 3 }) } } } })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  expect((await stateNow($)).session.coldGuardAsked).toBe(0)
  expect(store.get('session:s3')).toMatchObject({ stats: {} })
})

test('addTo sums into today, drops the days past thirty, and leaves what it was given alone', () => {
  const now = Date.UTC(2026, 10, 23, 12)
  const old = { [dayAgo(now, 29)]: day({ beats: 1 }), [dayAgo(now, 30)]: day({ beats: 7 }) }
  const out = addTo(old, now, { beats: 2, beatCost: 10 })
  expect(Object.keys(out).sort()).toEqual([dayAgo(now, 29), dayKey(now)].sort())
  expect(out[dayKey(now)]).toMatchObject({ beats: 2, beatCost: 10 })
  expect(addTo(out, now, { beats: 1, common: true })[dayKey(now)]).toMatchObject({ beats: 3, common: true })
  expect(Object.keys(old)).toHaveLength(2) // not mutated
})

test('a net draws its sign: a plus, a real minus, or a bare zero; a day of beats is a block, none a dot', () => {
  expect([signed(1_200_000), signed(-30_000), signed(0), signed(0.4)]).toEqual(['+1.2M', '−30k', '0', '0'])
  expect(stripOf([0, 1, 4, 8])).toBe('·▁▄█')
  expect(stripOf([0, 0])).toBe('··')
})

test('the Stats page adds up every session\'s days, by span, and this session\'s own', async ($: Engine, on: On) => {
  const stored = {
    'session:other': { ...on2, stats: {
      [dayKey(0)]: day({ beats: 4, beatCost: 15_500, kept: 1, avoided: 170_000, held: 2, cold: 1, coldTokens: 184_000 }),
      [dayAgo(0, 3)]: day({ beats: 10, beatCost: 50_000, kept: 2, avoided: 340_000 }),
      [dayAgo(0, 40)]: day({ beats: 99, beatCost: 9_000_000 }), // past thirty days: not counted
    } },
  }
  const { clock } = await setup($, on, { settings: { interval: 3 }, stored })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const texts = await statsTexts(ui)
  expect(texts[1]).toBe(`${' '.repeat(23)}        Today       7 days      30 days  This session`) // the last column one wider: two cells between 30 days and This session
  expect(columns(texts, 'Beats · cost')).toEqual(['5 · 20k', '15 · 70k', '15 · 70k', '1 · 5k'])
  expect(columns(texts, 'Kept warm · avoided')).toEqual(['1 · 170k', '3 · 510k', '3 · 510k', '0'])
  expect(columns(texts, 'Net')).toEqual(['+150k', '+440k', '+440k', '−5k']) // this session paid for a beat and had no turn back
  expect(columns(texts, 'Cold sends · re-cached')).toEqual(['1 · 184k', '1 · 184k', '1 · 184k', '0'])
  expect(columns(texts, 'Guard asked')).toEqual(['2', '2', '2', '0'])
  await ui.unmount()
})

test('the Stats page with no records at all is zeros, and no NaN', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const texts = await statsTexts(ui)
  expect(texts.join('\n')).not.toMatch(/NaN|undefined/)
  expect(columns(texts, 'Beats · cost')).toEqual(['0', '0', '0', '0'])
  expect(columns(texts, 'Net')).toEqual(['0', '0', '0', '0'])
  expect(texts.find(x => x.startsWith('Beats by day'))).toBe(`${'Beats by day'.padEnd(23)}${'·'.repeat(30)} 30 days ago → today`)
  await ui.unmount()
})

test('the Stats page shows what beats cost on a day whose only paid write was no beat of the count', () => {
  const f = factsFrom([], { [dayKey(0)]: day({ beats: 0, beatCost: 12_000 }) }, 0) // a beat that found the cache gone, or a new model's first
  const cost = statsLines(f).rows[0]!
  expect(cost).toContain('0 · 12k')
  expect(statsLines(f).rows[2]).toContain('−12k')
  expect(statsLines(factsFrom([], {}, 0)).rows[0]!.trim().split(/\s+/).slice(-4)).toEqual(['0', '0', '0', '0']) // nothing at all: 0
})

test('the Stats page says when a figure used the common rates', async ($: Engine, on: On) => {
  await setup($, on, { stored: { 'session:other': { ...on2, stats: { [dayKey(0)]: day({ beats: 1, beatCost: 100, common: true }) } } } })
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  expect((await statsTexts(ui)).some(x => x === "A model missing from the price table was weighed at a nearby model's rates or the common ones.")).toBe(true)
  await ui.unmount()
})

test('the Stats page fits 40 rows: eleven, one rule, and every line under the pane\'s 76 cells', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const texts = await statsTexts(ui)
  expect(texts).toHaveLength(10) // the rule, the header, five rows, the strip, the note, the footer: with the tab bar, eleven
  expect(texts.filter(x => /^─+$/.test(x))).toHaveLength(1)
  expect(Math.max(...texts.filter(x => !/^─+$/.test(x)).map(x => x.length))).toBeLessThanOrEqual(76)
  await ui.unmount()
})

test('/cachebeat stats opens Stats and answers a line; mid-turn, or from a remote client, no pane', async ($: Engine, on: On) => {
  const { opened } = await setup($, on)
  expect(await cmd($, 'stats')).toBe('30 days: 0 beats cost 0, 0 turns kept warm avoided 0, net 0 input tokens · this session 0')
  expect(statsText(factsFrom([], { [dayKey(0)]: day({ beats: 1, kept: 1 }) }, 0))).toContain('1 beat cost 0, 1 turn kept warm')
  expect(opened).toEqual([PANE])
  const ui = await $.ui.mount(STATS_PANE)
  expect((await statsTexts(ui)).some(x => x.startsWith('Kept warm · avoided'))).toBe(true)
  await ui.unmount()
  const r = await $.command.run({ command: 'cachebeat', args: 'stats', origin: { kind: 'bridge' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(r.text).toContain('30 days:')
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await cmd($, 'stats')
  expect(opened).toEqual([PANE]) // neither opened another
})

test('the Stats page reads the other sessions\' records when it opens, and then every ten minutes', async ($: Engine, on: On) => {
  const { clock, gets } = await setup($, on, { stored: { 'session:other': { ...on2, stats: {} }, 'session:more': { ...on2, stats: {} } } })
  const read = () => gets.filter(k => k.startsWith('session:')).length
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const first = read()
  expect(first).toBeGreaterThanOrEqual(2) // each other session, once
  await ui.redraw()
  await clock.advance(5 * STEP) // the page's own ticker redraws it each minute, from what it holds
  expect(read()).toBe(first)
  await clock.advance(6 * STEP) // ten minutes since it read them
  expect(read()).toBe(first + 2)
  await cmd($, 'stats') // asked again: read afresh
  await ui.redraw()
  expect(read()).toBe(first + 4)
  await ui.unmount()
})

test('/cachebeat stats reads the other sessions\' records afresh where no pane opens', async ($: Engine, on: On) => {
  const { gets } = await setup($, on, { stored: { 'session:other': { ...on2, stats: {} } } })
  const read = () => gets.filter(k => k === 'session:other').length
  const ask = () => $.command.run({ command: 'cachebeat', args: 'stats', origin: { kind: 'bridge' }, presentation: { isFullscreen: false, columns: 80 } })
  await ask()
  const first = read()
  await ask()
  expect(read()).toBe(first + 1)
})

test('a send on a cold cache is counted with the guard off, and under its size, and not said', async ($: Engine, on: On) => {
  const off = await coldSetup($, on, { settings: { coldGuard: false } })
  expect((await submit($)).drop).toBe(undefined)
  expect(off.questions).toEqual([])
  expect(off.store.get('session:s1')).toMatchObject({ stats: { [dayKey(off.clock.now())]: { cold: 1, coldTokens: 184_000, held: 0 } } })
  expect(off.logs.some(l => l.startsWith('sent on a cold cache'))).toBe(false)
})

test('a send on a cold cache under the guard\'s size is counted, not asked about, and not said', async ($: Engine, on: On) => {
  const small = await coldSetup($, on, { contextTokens: 15_000 })
  expect((await submit($)).drop).toBe(undefined)
  expect(small.questions).toEqual([])
  expect(small.store.get('session:s1')).toMatchObject({ stats: { [dayKey(small.clock.now())]: { cold: 1, coldTokens: 15_000, held: 0 } } })
  expect(small.logs.some(l => l.startsWith('sent on a cold cache'))).toBe(false)
})

test('a send on a warm cache is not a cold send, guard on or off', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { contextTokens: 184_000, settings: { coldGuard: false } })
  await $.turn.complete(turn)
  await submit($)
  expect((store.get('session:s1') as { stats?: unknown } | undefined)?.stats ?? {}).toEqual({})
})

test('a store that refuses the record costs the record and Stats, and no beat; it says so once', async ($: Engine, on: On) => {
  const { clock, forks, logs, fillStore } = await setup($, on, { settings: { interval: 3 } })
  fillStore()
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(7 * M) // beats at 3m and 6m
  expect(forks).toHaveLength(2)
  expect(logs.filter(l => l.includes("its store can't be written"))).toHaveLength(1)
  const { session } = await stateNow($)
  expect(session.beats).toBe(2)
})

test('a beat\'s cost and a kept turn\'s re-cache avoided are whole tokens', () => {
  expect(beatAdd('claude-opus-5-5', '5m', 90_001, 1, true).beatCost).toBe(4_501) // 4500.05 + 1.25
  expect(keptAdd('claude-opus-5-5', '1h', 3).avoided).toBe(6) // 3 × 1.95
})

// A cloud machine pauses a few minutes after the last message; the next one restores it, and Claude Code comes back as a
// new process, the conversation resumed. Before that process's first response it reads no usage windows and no lifetime
const RESTORED = { ...on2, enabled: false, ttl: '1h', turnAt: 0 } // the record the process before wrote: its last request at 0

for (const life of ['1h', '5m'] as const) {
  test(`a request keeps the lifetime Claude Code reports for it (${life}), and when it was sent, in the conversation's record`, async ($: Engine, on: On) => {
    const world: World = { isSubscription: false }
    const { clock, store } = await setup($, on, world)
    expect((await stateNow($)).cache.ttl).toBe('unknown') // no usage windows, no report, no record: nothing says
    await $.turn.start({ text: 'hi', turnId: 't' })
    await clock.advance(2 * M)
    world.promptCache = { ttl: life } // reported once the response is in
    await step($, 't', 0)
    await $.turn.complete(turn)
    expect(store.get('session:s1')).toMatchObject({ ttl: life, turnAt: 2 * M })
    world.promptCache = undefined // a new process before its first response: the record is what tells
    expect((await stateNow($)).cache).toMatchObject({ state: 'warm', ttl: life })
  })
}

test('a new process before its first response reads the lifetime from the record: 6 minutes on, the cache is warm and the guard lets the message through', async ($: Engine, on: On) => {
  const { clock, questions, sent } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT, stored: { 'session:s1': RESTORED } })
  await clock.advance(6 * M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', ttl: '1h', lastReadMinutesAgo: 6, minutesLeft: 54 })
  expect(await cmd($, '')).toBe('off · cache warm, 54m left')
  await submit($)
  expect(questions).toEqual([])
  expect(sent).toEqual(['go on'])
})

test('a record from before 0.11.3, with no lifetime or send time, still reads', async ($: Engine, on: On) => {
  await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, beats: 4 } } })
  expect((await stateNow($)).session).toMatchObject({ enabled: true, beats: 4 })
})

test('a record with a lifetime Claude Code has no such thing as is not read', async ($: Engine, on: On) => {
  await setup($, on, { isSubscription: false, chat: CHAT, stored: { 'session:s1': { ...RESTORED, enabled: true, beats: 4, ttl: '2h' } } })
  expect((await stateNow($)).session).toMatchObject({ enabled: false, beats: 0 })
})

test('with no record and nothing read yet the lifetime is unknown: never "has been cold"; past 5 minutes the guard asks what sending may cost', async ($: Engine, on: On) => {
  const { clock, questions, answers, sent } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT })
  await $.classic.SessionStart(hintOf(60)) // its last response a minute ago: the store it was in is gone
  expect((await stateNow($)).cache).toMatchObject({ state: 'unknown', ttl: 'unknown', lastReadMinutesAgo: 1, coldForMinutes: null })
  expect(await cmd($, '')).toBe('off · cache last read 1m ago, its lifetime not known yet')
  await submit($) // within five minutes it is warm, whatever its lifetime
  expect(questions).toEqual([])
  await clock.advance(5 * M)
  answers.push("Don't send")
  const r = await submit($)
  expect(questions).toEqual(["The cache was last read 6m ago, and its lifetime isn't known yet, so this message may cache 315k tokens again if the cache has lapsed. Send it?"])
  expect(r.drop).toContain('may cache 315k tokens again if the cache has lapsed')
  answers.push('Send')
  await submit($)
  expect(sent).toEqual(['go on', 'go on'])
  expect((await stateNow($)).session.coldSends).toBe(0) // not known to be cold: not counted as a cold send
})

test('past the hour a cache whose lifetime is unknown has lapsed whatever it was: the guard says so', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT })
  await $.classic.SessionStart(hintOf(60))
  await clock.advance(60 * M)
  answers.push("Don't send")
  await submit($)
  expect(questions).toEqual(['The cache has been cold for 1m, so this message caches 315k tokens again. Send it?'])
})

test('restored after more than an hour, the guard asks honestly: the cache really has lapsed', async ($: Engine, on: On) => {
  const { clock, questions, answers } = await setup($, on, { isSubscription: false, contextTokens: 315_000, chat: CHAT, stored: { 'session:s1': RESTORED } })
  await clock.advance(61 * M)
  answers.push("Don't send")
  const r = await submit($)
  expect(questions).toEqual(['The cache has been cold for 1m, so this message caches 315k tokens again. Send it?'])
  expect(r.drop).toBeDefined()
})

test('the record keeps the lifetime across /clear: it is the account\'s, not the conversation\'s', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { isSubscription: false, chat: CHAT, stored: { 'session:s1': RESTORED } })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  await clock.advance(M)
  expect((await stateNow($)).cache.ttl).toBe('1h')
  expect(store.get('session:s3')).toMatchObject({ ttl: '1h' })
  expect(store.get('session:s3')).not.toHaveProperty('turnAt') // nothing of the new conversation was sent yet
})

const CLOUD = { CLAUDE_CODE_REMOTE: 'true' }

test('in a cloud session, /cachebeat says what beats can\'t do there, and a restored session reads paused with the session', async ($: Engine, on: On) => {
  const { clock, logs } = await setup($, on, { env: CLOUD, isSubscription: false, chat: CHAT, stored: { 'session:s1': { ...RESTORED, enabled: true } } })
  await clock.advance(6 * M)
  expect(logs).toEqual(['beats paused with the session, and resume after your next message · cache likely warm for 1h more'])
  const line = (await cmd($, '')) ?? ''
  expect(line.split('\n')).toEqual([
    'on, every 50m idle · 0 beats · paused with the session · starts after your next message · cache warm, 54m left',
    'cloud session: the cache already lasts 1 hour after each turn, so a break under an hour stays warm without beats.',
    'Beats only run while the session is awake: the cloud machine pauses a few minutes after your last message, and beats stop with it.',
    'For keep-alive over longer breaks, use Remote Control: the session runs on your own machine, where beats work as usual.',
    "Settings saved with /cachebeat (like global on) stay on this cloud machine and don't carry to a new cloud session.",
  ])
  expect(line).not.toContain('cold')
  expect((await stateNow($)).session.paused).toBe('paused with the session')
  const ui = await $.ui.mount(SETTINGS_PANE)
  expect((await statusOf(ui)).Beating).toBe('on · every 50m idle (auto) · beats wait for your next message · paused with the session')
  await ui.unmount()
})

test('in a cloud session, turning beats on or setting a keep-alive time says it too', async ($: Engine, on: On) => {
  await setup($, on, { env: CLOUD })
  expect(await cmd($, 'on')).toContain('\nFor keep-alive over longer breaks, use Remote Control')
  expect(await cmd($, '2h')).toContain('\nBeats only run while the session is awake')
  expect(await cmd($, 'off')).not.toContain('cloud') // turning off needs no notice
})

test('in a cloud session on a five-minute cache the notice says five minutes', async ($: Engine, on: On) => {
  await setup($, on, { env: { ...CLOUD, FORCE_PROMPT_CACHING_5M: '1' } })
  expect(((await cmd($, '')) ?? '').split('\n')[1]).toBe('cloud session: the cache here lasts 5 minutes after each turn.')
})

for (const [what, env] of [['unset', {}], ['anything but true', { CLAUDE_CODE_REMOTE: 'false' }]] as const) {
  test(`in a local session (CLAUDE_CODE_REMOTE ${what}) nothing changes: no cloud notice, and a resumed conversation reads as before`, async ($: Engine, on: On) => {
    const { clock, logs } = await setup($, on, { env, isSubscription: false, chat: CHAT, stored: { 'session:s1': { ...RESTORED, enabled: true } } })
    await clock.advance(6 * M)
    expect(logs).toEqual(['beats resume after your next message · cache likely warm for 1h more'])
    expect(await cmd($, '')).toBe('on, every 50m idle · 0 beats · starts after your next turn · cache warm, 54m left')
    expect((await stateNow($)).session.paused).toBe('this conversation was resumed')
    expect(await cmd($, 'on')).not.toContain('cloud')
  })
}
