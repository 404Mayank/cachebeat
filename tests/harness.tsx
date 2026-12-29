// What the tests share: `setup`, which stands a world of hooks beneath the plugin (a mocked clock, store, session, model
// and question dialog), and the helpers and fixtures the test files build on. Not a test file itself.
import { expect, mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { variant } from '../hooks/animations'
import { PANE } from '../hooks/pane'
import { STEP } from '../hooks/scheduler'
import { emptyDay } from '../hooks/stats'
import { STATUS_NOTE } from '../hooks/status'
import { DEFAULTS, normalize } from '../hooks/settings'

/** The tools as the model calls them: `mcp__<plugin>__<name>`, spelled out as the hooks' matchers are (toolHandlers.ts, render.tsx). */
export const TOOL = { state: 'mcp__cachebeat__state', set: 'mcp__cachebeat__set' } as const

export const M = 60_000
export const TICK = 80 // a frame at normal speed
export const { loop: BEAT, blast: BLAST } = variant('classic')
export const usage = (read: number, wrote: number) => ({
  input_tokens: 5, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: wrote,
})
export const OPUS = 'claude-opus-5-5'
export const HOME = '/home/me/code/api' // the session's folder
export const OTHER = '/home/me/code/web'
// a turn that sent its requests on Opus; one without usage sent none. A turn none of whose requests were seen counts
// from its start, durationMs before its end: these take no time
export const turn = { answer: 'ok', durationMs: 0, isAborted: false, turnId: 't', reason: 'answer', usage: { ...usage(90_000, 0), model: OPUS } } as const
export const ok = { isAnswered: true, text: '.', usage: usage(90_000, 0) }
export const onSonnet = { ...turn, usage: { ...turn.usage, model: 'claude-sonnet-5-5' } } // a turn after /model sonnet

export type World = {
  fork?: unknown[]; percentUsed?: number; contextTokens?: number; lastUsage?: unknown
  resetsAt?: string; contextPercent?: number; breakdown?: Record<string, unknown> // the rest of the engine's context figures, with `contextTokens`
  settings?: Partial<typeof DEFAULTS>
  env?: Record<string, string>; settingsFile?: Record<string, unknown>; isSubscription?: boolean
  rateLimits?: { kind: string; percentUsed: number; resetsAt?: string }[] // the usage windows, in place of the one five-hour window `percentUsed` sets
  // the main conversation's cache as Claude Code reports it: absent before its first response
  promptCache?: { ttl: '5m' | '1h'; isWarm?: boolean; expiresAt?: number; lastMissCauses?: string[]; recacheTokens?: number }
  sources?: Record<string, Record<string, unknown>> // one source's settings, as `$.settings.read({ source })` reads it
  folders?: Record<string, unknown> // the store's folders, by path
  chat?: ReturnType<typeof said>[] // the conversation as the session starts: one there means a resumed session
  id?: string // the session's id, as `$.session.id()` gives it: 's1' unless set
  stored?: Record<string, unknown> // more of the store as the session starts: conversations' records, by key
  isUndrawn?: boolean // no dialog is seen drawn: as on a surface that tells no hook, or one turned away before it shows
  isStartLeft?: boolean // the test raises session.start itself, through `start()`
  during?: (n: number) => Promise<void> // runs while beat n (from 1) is on its way: turn events can arrive meanwhile
  endGate?: Promise<void> // a session's end, beneath the plugin, waits for this: a hook further down that runs long
  modelError?: string // `session.model` throws this while it is set: a beat fails after its checks begin, before its fork
  isFirstRun?: boolean // the store as a new install has it: the first-run line not yet said
  carried?: unknown // what the conversation carries in its transcript as the process starts: a move's, a copy's or a resume's
  files?: Record<string, string> // files on disk, by path: the transcripts, in PROJECT
}

export const setup = async ($: Engine, on: On, world: World = {}) => {
  // wall time the machine slept through: the time the plugin reads jumps, and no timer fires, as when the computer suspends.
  // Registered before mock.clock's hooks, which sit beneath it, and as `clock.*`: a second `clock.now` would be a repeat
  let skew = 0
  let held: Promise<void> | null = null // the next `clock.now` answers once this resolves: a step's check left waiting
  let heldAfter = 0 // reads of the time let through before `held` applies
  let afters = 0 // the waits asked for since the start: one chain of steps asks one a minute
  on('clock.*', async (_$, e, next) => {
    if (next.event === 'clock.after') afters++
    const r = await next(e)
    if (next.event === 'clock.now' && held && heldAfter > 0) heldAfter--
    else if (next.event === 'clock.now' && held) {
      const until = held
      held = null
      await until
    }
    return (next.event === 'clock.now' ? { value: (r as { value: number }).value + skew } : r) as never
  })
  const clock = mock.clock(on)
  const store = new Map<string, unknown>(world.settings ? [['settings', { ...DEFAULTS, ...world.settings }]] : [])
  if (!world.isFirstRun) store.set('introduced', true) // the first-run line was said before these tests' sessions
  if (world.folders) store.set('folders', world.folders)
  for (const [k, v] of Object.entries(world.stored ?? {})) store.set(k, v)
  // a key whose `nth` read from now answers once `until` resolves
  // each key's version, as a versioned read gives it and a conditional write checks it: every write moves it
  const versions = new Map<string, number>()
  const bump = (key: string) => versions.set(key, (versions.get(key) ?? 0) + 1)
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
    return { value: store.get(e.key), ...(e.isVersioned ? { version: versions.get(e.key) ?? 0 } : {}) } as never
  })
  on('store.keys', () => ({ value: [...store.keys()] }) as never)
  on('store.delete', (_$, e) => (store.delete(e.key), { value: undefined }) as never)
  on('session.id', () => ({ value: world.id ?? 's1' }) as never)
  // the transcripts, in one project folder, each named by its session's id (ASCII: a character is a byte); `fsReads` lists what was read, and where from
  const files = new Map(Object.entries(world.files ?? {}))
  const fsReads: { path: string; offset?: number; length?: number }[] = []
  const stats: string[] = [] // the paths stat'd
  on('session.info', () => ({ value: { transcriptPath: transcriptOf(world.id ?? 's1') } }) as never)
  on('fs.stat', (_$, e) => {
    stats.push(e.path)
    const text = files.get(e.path)
    if (text === undefined) throw new Error(`${e.path}: ENOENT`)
    return { value: { kind: 'file', size: text.length, mtimeMs: 0, isLink: false } } as never
  })
  on('fs.read', (_$, e) => {
    fsReads.push({ path: e.path, offset: e.offset, length: e.length })
    const text = files.get(e.path)
    if (text === undefined) throw new Error(`${e.path}: ENOENT`)
    const from = e.offset ?? 0 // the tests' transcripts are ASCII: a character is a byte
    return { value: text.slice(from, e.length === undefined ? undefined : from + e.length) } as never
  })
  // a folder's files, as `$.fs.list` gives them: those of `files` directly in it; a folder with none is missing
  const lists: string[] = [] // the folders listed
  on('fs.list', (_$, e) => {
    const dir = `${e.path ?? ''}/`
    lists.push(e.path ?? '')
    const names = [...files.keys()].filter(p => p.startsWith(dir) && !p.slice(dir.length).includes('/')).map(p => p.slice(dir.length))
    if (names.length === 0) throw new Error(`${e.path}: ENOENT`)
    return { value: names.map(name => ({ name, kind: 'file', size: files.get(dir + name)!.length, mtimeMs: 0, isLink: false })) } as never
  })
  // what the conversation carries: the one it came with until the plugin writes its own; each write, as written
  const carriedWrites: unknown[] = []
  on('state.set', { plugin: 'cachebeat', key: 'carried' }, async (_$, e, next) => {
    carriedWrites.push({ value: e.value, lasts: (e as { lasts?: string }).lasts })
    return next(e)
  })
  on('state.get', { plugin: 'cachebeat', key: 'carried' }, async (_$, e, next) => {
    if (carriedWrites.length === 0 && world.carried !== undefined) return { value: { value: world.carried, version: 1 } } as never
    return next(e)
  })
  // the store refuses a conversation's record, or every write, as one over its size limit does; or one key's next write
  let full: 'records' | 'all' | null = null
  const refusing = new Set<string>()
  const refused = new Set<string>() // keys whose writes are all refused, until let through again
  on('store.set', (_$, e) => {
    if (refusing.delete(e.key) || refused.has(e.key) || full === 'all' || (full === 'records' && e.key.startsWith('session:'))) throw new Error('the store is full')
    if (e.ifVersion !== undefined && e.ifVersion !== (versions.get(e.key) ?? 0)) return { value: { isSet: false, version: versions.get(e.key) ?? 0 } } as never
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    bump(e.key)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: versions.get(e.key)! } } as never
  })
  const forks: number[] = []
  const logs: string[] = []
  const refLogs: string[] = [] // apart: any world whose ListAgents isn't stubbed says this, 2.5 minutes on
  const toasts: string[] = []
  const replies = world.fork ?? []
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  // one request of a turn: it read the cache (as `reads` says, else all 90k), then called a tool
  const reads: ReturnType<typeof usage>[] = []
  const lengths: number[] = [] // how long each request takes to answer, timers firing meanwhile; none, at once
  // how each request answers, in turn: `plain`, in text alone, or `thought`, in text after thinking; none queued, a tool call
  const answersAs: ('plain' | 'thought')[] = []
  on('turn.step', async function* (_$, e) {
    const ms = lengths.shift()
    if (ms) await clock.advance(ms)
    const as = answersAs.shift()
    if (as === 'thought') yield { kind: 'thinking', index: 0, text: 'a greeting, then' } as never
    const isText = as !== undefined
    return { turnId: e.turnId, index: e.index, answer: isText ? 'Hi!' : '', toolUses: [], stopReason: isText ? 'end_turn' : 'tool_use', usage: { ...(reads.shift() ?? usage(90_000, 0)), model: OPUS } } as never
  })
  on('ui.log', (_$, e) => ((e.text.startsWith("no ref of this session's own") ? refLogs : logs).push(e.text), { value: undefined }) as never)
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
  // no session bound, as in the process ← leaves behind (the agents view's host): the messages, commands and tools reject
  let isUnbound = false
  const unbound = () => new Error('no session is bound in this process (the REPL has not mounted)')
  on('session.messages', () => {
    if (isUnbound) throw unbound()
    return { value: chat.slice(-4096) } as never // the engine lists the newest 4096
  })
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
  on('command.register', (_$, e) => {
    if (isUnbound) throw unbound()
    return { value: { command: e.name } } as never
  })
  const specs: unknown[] = []
  on('tool.register', (_$, e) => (specs.push(e), { value: { tool: e.name === 'state' ? 'mcp__cachebeat__state' : 'mcp__cachebeat__set' } }) as never)
  on('ui.focus', () => ({})) // the engine's ring; a move the test raises lands
  on('session.end', async (_$, e) => (await world.endGate, { sessionId: e.sessionId }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('classic.PostModelSwitch', () => ({}))
  on('classic.PreModelSwitch', () => ({}))
  on('classic.SessionStart', () => ({}))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  // the cold guard's question, answered from `answers` in turn: a label or free text, a dismissal, or Claude Code's
  // auto-continue after `afk` ms (with any text typed so far); with none queued, held open until `reply` answers it
  const questions: string[] = [] // as asked, less the `cachebeat: ` it starts with and the clock time it acts at unanswered
  const asked: string[] = [] // whole
  const offered: string[][] = [] // each question's options
  const answers: Answer[] = []
  const waiting: ((a: Answer) => void)[] = [] // the questions held open, in the order asked
  let isAsked: (() => void) | null = null
  // Claude Code draws one dialog at a time: a question held open is drawn at once, or, after `hideNext()`, stands behind another until `draw(nth)`
  const dialogs: unknown[][] = []
  let isHidden = false
  const drawn = async (questions: unknown[]) => {
    const ui = await $.ui.mount({ plugin: 'cachebeat', surface: 'terminal', component: 'AskUserQuestion', requestId: `ask${asked.length}`, props: { tool: 'AskUserQuestion', questions } } as never)
    await ui.unmount()
  }
  const draw = (nth: number) => drawn(dialogs[nth]!)
  on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
    const q = e.questions[0]!.question
    asked.push(q)
    offered.push((e.questions[0]!.options as { label: string }[]).map(o => o.label))
    questions.push(q.replace(/^cachebeat: /, '').replace(/ Unanswered, [^.]*\.(?= Send it\?$)/, '')) // the deadline, a clock time, is read through `asked`
    const isOpen = !answers.length
    if (isOpen) dialogs.push(e.questions as unknown[])
    if (!isHidden && !world.isUndrawn) await drawn(e.questions as unknown[])
    isHidden = false
    isAsked?.()
    const a = isOpen ? await new Promise<Answer>(r => waiting.push(r)) : answers.shift()!
    if (typeof a !== 'string' && 'deny' in a) return { deny: a.deny }
    if (typeof a !== 'string') {
      const typed = a.typed === undefined ? {} : { [q]: a.typed }
      return { result: { questions: e.questions, answers: typed, annotations: {}, afkTimeoutMs: a.afk }, text: `No response after ${a.afk / 1000}s — the user may be away from keyboard.` } as never
    }
    return { result: { questions: e.questions, answers: { [q]: a }, annotations: {} } } as never
  })
  const sent: string[] = [] // the messages that went on to be sent
  const fills: string[] = [] // what the plugin put in the prompt box
  on('prompt.fill', (_$, e) => (fills.push(e.text), { isFilled: true }))
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text }))
  on('session.compact', () => ({ messages: [said('user', 'summary')] }))
  const start = () => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  if (!world.isStartLeft) await start()
  return {
    start, draw, hideNext: () => (isHidden = true), questions, asked, offered, answers, sent, fills, reply: (a: Answer, nth = waiting.length - 1) => waiting[nth]?.(a),
    nextQuestion: () => new Promise<void>(r => (isAsked = r)), breakUsage: () => (isUsageBroken = true), unbind: () => (isUnbound = true), fixUsage: () => (isUsageBroken = false),
    // resolves once the read is parked
    holdGet: (key: string, until: Promise<void>, nth = 1) => new Promise<void>(parked => getsHeld.set(key, { nth, until, parked })),
    clock, forks, prompts, logs, refLogs, toasts, tails, opened, gets, fillStore: (what: 'records' | 'all' | null = 'records') => (full = what), refuseOnce: (key: string) => refusing.add(key), refuseKey: (key: string, isRefused = true) => (isRefused ? refused.add(key) : refused.delete(key)),
    elsewhere: (key: string, value: unknown) => (store.set(key, value), bump(key)), // another session's write
    store, specs, reads, lengths, answersAs, sleep: (ms: number) => (skew += ms), holdNow: (until: Promise<void>, after = 0) => ((heldAfter = after), (held = until)), afters: () => afters, switchTo: (m: string) => (model = m), moveTo: (r: string) => (root = r),
    files, fsReads, stats, lists, carriedWrites, writeFile: (path: string, text: string) => files.set(path, text), removeFile: (path: string) => files.delete(path),
    appendTo: (id: string, row: unknown) => files.set(transcriptOf(id), `${files.get(transcriptOf(id)) ?? ''}${JSON.stringify(row)}\n`),
    rewind: (n: number) => (chat = chat.slice(0, -n)), talk: (text: string) => (chat = [...chat, said('user', text), said('assistant', 'ok')]),
    add: (role: 'user' | 'assistant', text: string) => (chat = [...chat, said(role, text)]),
  }
}

export const said = (role: 'user' | 'assistant', text: string) => ({ role, text, toolUses: [] })

// ← and /background (a move), /fork and --fork-session (a copy): the conversation goes on under another session id

/** The folder Claude Code keeps this project's transcripts in, and a session's transcript there. */
export const PROJECT = '/home/me/.claude/projects/-home-me-code-api'
export const transcriptOf = (id: string) => `${PROJECT}/${id}.jsonl`
/** Claude Code's own folder, whose `projects` holds PROJECT: its running sessions in `sessions`, its jobs in `jobs`. */
export const CONFIG = '/home/me/.claude'
/** A running process's file in `sessions`, naming the session it holds. */
export const liveAs = (pid: number, id: string) => ({ [`${CONFIG}/sessions/${pid}.json`]: JSON.stringify({ pid, sessionId: id, kind: 'bg' }) })
/** The file of a session's job (a session ← or /background moved to): `stopped` once removed from the agents view. */
export const jobOf = (id: string, state: string) => ({ [`${CONFIG}/jobs/${id.slice(0, 8)}/state.json`]: JSON.stringify({ state, sessionId: id }) })
/** Rows a transcript holds: a message, the move's mark naming the session it went on in (written at `at` ms), a cost row. */
export const userRow = (id: string, text = 'hi') => ({ type: 'user', sessionId: id, message: { role: 'user', content: text } })
export const continuedIn = (id: string, to: string, at = 0) => ({ type: 'continued-in', timestamp: new Date(at).toISOString(), sessionId: id, continuedInSessionId: to })
export const costRow = (id: string) => ({ type: 'cost-state', sessionId: id })
/** The model's answer in a transcript, written at `at` ms: one at or before a move's mark was copied over with the conversation. */
export const answerRow = (id: string, at: number, more: Record<string, unknown> = {}) => ({
  type: 'assistant', timestamp: new Date(at).toISOString(), sessionId: id, message: { role: 'assistant', model: OPUS, content: [{ type: 'text', text: 'ok' }] }, ...more,
})
/** A transcript's text, from its rows. */
export const jsonl = (...rows: unknown[]) => rows.map(r => `${JSON.stringify(r)}\n`).join('')
/** What a conversation carries from the session `id`, which wrote it: on, with that session's state. */
export const carriedBy = (id: string, more: Record<string, unknown> = {}) => ({
  v: 1, id, enabled: true, keepUntil: null, beats: 2, guard: null, warm: 0, turnAt: 0, ttl: '1h', turns: 2, real: 0, asked: 0, paused: null, model: OPUS, ...more,
})

/** An answer to the cold guard's question: a label or free text, a dismissal, or Claude Code's auto-continue after `afk` ms. */
type Answer = string | { deny: string } | { afk: number; typed?: string }

/** `/cachebeat <args>`'s answer as it reads in full, its echo of the words (`2h → …`) included. */
export const cmdEchoed = async ($: Engine, args: string) =>
  (await $.command.run({ command: 'cachebeat', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text

/** `/cachebeat <args>`'s answer after its echo: what the command did. */
export const cmd = async ($: Engine, args: string) => {
  const text = await cmdEchoed($, args)
  const echo = `${args.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ')} → `
  return text?.startsWith(echo) ? text.slice(echo.length) : text
}

export const HINT = {
  plugin: 'cachebeat', surface: 'terminal', component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '← for agents' },
} as const
export const row = (requestId: string) => ({
  plugin: 'cachebeat', surface: 'terminal', component: 'TurnDuration', requestId,
  props: { word: 'Brewed', durationMs: 2000 },
} as const)
export const SETTINGS_PANE = {
  plugin: 'cachebeat', surface: 'terminal', component: 'Pane', requestId: PANE,
  props: {
    title: 'cachebeat', isFocused: true, bodyColumns: 80, placement: 'inline',
    scroll: { offset: 0, bodyRows: 40 }, view: {},
  },
} as const

/** The texts drawn for a mounted site, then unmounted. */
export const draw = async ($: Engine, site: Parameters<Engine['ui']['mount']>[0]) => {
  const ui = await $.ui.mount(site)
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  await ui.unmount()
  return texts
}
export const stored = (store: Map<string, unknown>) => normalize(store.get('settings'))

export const WORKING = { ...HINT, props: { ...HINT.props, isWorking: true } } as const

/**
 * The day a 90k-token beat on the test model (OPUS) leaves: it read 90,000 at a twentieth of an input token each, and its own 5 input
 * tokens and 1 output token (five times an input token) cost 10 more.
 */
export const BEAT_DAY = { ...emptyDay(), beats: 1, read: 90_000, beatCost: 4_510 }

export const buttons = async (ui: { findAll: (q: { type: string }) => Promise<{ key?: string }[]> }, prefix: string) =>
  (await ui.findAll({ type: 'Button' })).map(b => b.key ?? '').filter(k => k.startsWith(prefix))

export const move = ($: Engine, element: string) => $.ui.focus({ component: 'Pane', requestId: PANE, element, origin: { kind: 'person' } })

export type Args = Record<string, unknown>
export const call = ($: Engine, name: keyof typeof TOOL, args: Args = {}) =>
  $.tool.call({ tool: name === 'state' ? 'mcp__cachebeat__state' : 'mcp__cachebeat__set', ...args } as never)
export const stateNow = async ($: Engine, args: Args = {}) => JSON.parse((await call($, 'state', args)).result as string)
export const FRESH = { enabled: false, intervalMinutes: 50, intervalFrom: 'auto', keepAliveUntil: null, keepAliveUntilLocal: null, keepAliveMinutesLeft: null, beats: 0, lastBeatReadTokens: null, lastBeatWrittenTokens: null, nextBeat: null, skipping: null, paused: null, coldGuard: true, coldGuardFrom: 'settings', coldGuardAgentMessages: true, coldGuardAsked: 0, coldSends: 0, coldSendTokens: 0 }
export const FRESH_CACHE = { state: 'unknown', ttl: '1h', lastReadMinutesAgo: null, minutesLeft: null, coldForMinutes: null, coldBecause: null, contextTokens: null, recacheInputTokens: null }
export const LIMITS = [{ kind: 'five_hour', percentUsed: 10 }] // the stub's usage windows
export const FRESH_CONTEXT = { tokens: null, window: 200_000, percent: null, autoCompactAt: null, compactions: 0, lastCompactionMinutesAgo: null, lastMessageMinutesAgo: null }
export const props = (x: unknown) => (x as { properties: Record<string, unknown> }).properties
export const toolRow = (component: 'ToolUse' | 'ToolResult', tool: string, input: unknown) => ({
  plugin: 'cachebeat', surface: 'terminal', component, requestId: 'u1',
  props: component === 'ToolUse'
    ? { tool_use_id: 'u1', tool, input, isRunning: false, isErrored: false, isInterrupted: false, output: '{}' }
    : { tool_use_id: 'u1', tool, output: '{}', isErrored: false },
}) as never

export const set = async ($: Engine, args: Args) => JSON.parse((await call($, 'set', args)).result as string)

/** The sections an answer has, in the order it gives them. */
export const keysOf = (answer: Record<string, unknown>) => Object.keys(answer)

// the cache's lifetime, by Claude Code's own order (code.claude.com/docs/en/prompt-caching)
export const TTL_CASES: [string, World, string, number][] = [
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

export const SWITCH = {
  from_model: 'claude-opus-5-5', to_model: 'claude-sonnet-5-5', requested_model: 'sonnet', source: 'command', context_tokens: 90_000,
  prompt_cache_warm: true, cache_ttl: '1h', estimated_cache_write_usd: 0.5, pricing: 'catalog',
} as const

export const BAND = (surface: 'terminal' | 'desktop', isWorking = false) => ({
  plugin: 'cachebeat', surface, component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
}) as never
/**
 * cachebeat's texts on the desktop band, once it's checked that what's drawn there besides ('engine', the test's own
 * hook; on a desktop, perhaps another mod's) stays, drawn once. Up to 2.1.322 the band is one chain, which cachebeat's
 * hook wraps, keeping the rest above its line; from 2.1.329 each plugin draws a row of its own, stacked
 */
export const bandTexts = async ($: Engine, isWorking = false) => {
  const texts = await draw($, BAND('desktop', isWorking))
  expect(texts.filter(t => t === 'engine')).toHaveLength(1)
  expect([texts[0], texts.at(-1)]).toContain('engine')
  return texts.filter(t => t !== 'engine')
}

const USAGE = 'usage: on, off, a time like 2h, now, guard on|off, stats, settings · global or local: on, off, minutes, auto · local reset'

/** One request of a turn, sent and answered. */
export const step = async ($: Engine, turnId: string, index: number) => {
  const stream = $.turn.step({ turnId, index, model: OPUS, messageCount: 5 })
  for await (const _ of stream) { /* the stub streams nothing */ }
  return stream.result
}

/** A conversation's record as a session that held it left it: on, no time limit, no beats. */
export const on2 = { v: 1, at: 0, enabled: true, keepUntil: null, beats: 0 }

// resume (step 4 of 0.10.0): each conversation's on/off, keep-alive time and beat count are kept by its id, and Claude Code's
// hint on resuming says when its cache was last read

export const CHAT = [said('user', 'hi'), said('assistant', 'ok')]
export const DAY = 24 * 60 * M
/** Claude Code's resume hint: `secs` since the conversation's last response. */
export const hintOf = (secs: number, id = 's1', source = 'resume') => ({
  source, session_id: id, seconds_since_last_response: secs, context_tokens: 50_000, prompt_cache_likely_expired: secs >= 3600, estimated_cache_write_usd: 0.01,
}) as never

/** The line a mid-turn beat sends, which a fork's own turn would carry on an engine that raises one. */
export const ASK_MID = '[cachebeat] Automated prompt cache keep-alive, not a message from the user. The request above is already being carried out elsewhere: do not start or continue it, and do not use any tool. Reply with a single period and nothing else.'

/** On, one turn done, `after` minutes awake, then the computer sleeps for `slept` and a step passes. */
export const sleepThrough = async ($: Engine, on: On, world: World, after: number, slept: number) => {
  const t = await setup($, on, { ...world, settings: { statusHeart: 'off', showTokens: false, ...world.settings } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await t.clock.advance(after * M)
  t.sleep(slept * M)
  await t.clock.advance(STEP)
  return t
}

// ---- the keep-alive time: /cachebeat 2h keeps the cache warm that long, then turns this session off ----

export const H = 60 * M

// the cache's lifetime runs from a request's start, not the end of its answer (Anthropic's prompt caching docs): a beat
// counts from when the last request was sent, so a long answer brings it sooner

/** A conversation's second turn starts at 0 (its first ended there), so its beats aren't held as a first turn's. */
export const secondTurn = async ($: Engine) => {
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'write it all out', turnId: 't2' })
}

// the cold guard (step 5 of 0.10.0): a message to a session whose cache has gone cold is asked about first

export const ASK_COLD = 'The cache has been cold for 2h 14m, so this message caches 184k tokens again. Send it?'
export const NOT_SENT = 'cachebeat: not sent. The cache has been cold for 2h 14m, and sending caches 184k tokens again. Your message is back in the prompt: Enter asks again, or /cachebeat guard off stops asking.'
/** The drop under typed text: the message is back in the prompt with the words under it. */
export const TYPED_BACK = 'cachebeat: not sent. Your message is back in the prompt with what you typed under it: edit it, and Enter asks again.'
export const SENT_COLD = 'sent on a cold cache: cold for 2h 14m, 184k tokens cached again'
/** A message as Claude Code raises it: every guard test names its origin, or the hook is skipped and it passes for the wrong reason. */
export const submit = ($: Engine, kind = 'composer', more: Record<string, unknown> = {}) =>
  $.prompt.submit({ text: 'go on', origin: { kind }, wait: false, ...more } as never) as Promise<{ drop?: string }>
/** A session whose 184k-token conversation was last read 3h 14m ago: its one-hour cache cold for 2h 14m. */
export const coldSetup = async ($: Engine, on: On, world: World = {}) => {
  const kit = await setup($, on, { contextTokens: 184_000, ...world })
  await $.turn.complete(turn)
  await kit.clock.advance(3 * 60 * M + 14 * M)
  return kit
}

// ---- the cold guard after /model: the new model has none of the chat cached ----

export const ASK_MODEL = 'The model changed, and this chat has no cache on it yet, so this message caches 184k tokens again. Send it?'
/** A 184k-token conversation read 10m ago on Opus, its cache still warm there, then /model to Sonnet while idle. */
export const switchedSetup = async ($: Engine, on: On, world: World = {}) => {
  const kit = await setup($, on, { contextTokens: 184_000, ...world })
  await $.turn.complete(turn)
  await kit.clock.advance(10 * M)
  kit.switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  return kit
}

/** The pane's line under if unanswered, or undefined. */
/** The line under `if unanswered`; `row` "wait for me" reads the one under that, which hides with no question to wait on. */
export const cutLine = async ($: Engine, row: 'if unanswered' | 'wait for me' = 'if unanswered') => {
  if (row === 'if unanswered') await cmd($, 'sending never')
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'tab:limits' })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  await ui.unmount()
  return texts.find(x => x.includes('auto-continue'))?.trim()
}

export const NO_CUT: [string, World][] = [
  ["don't send: dropped either way", { sources: { user: { askUserQuestionTimeout: '60s' } } }],
  ['a wait under the auto-continue', { settings: { coldGuardUnanswered: 5 }, sources: { user: { askUserQuestionTimeout: '10m' } } }],
  ['no auto-continue', { settings: { coldGuardUnanswered: 5 } }],
]

export const CUT_NOTICE = "Claude Code's 30s auto-continue closes the cold guard's question before its 5m wait: unanswered, a cold message is sent once you've been away from the terminal 30s, unless Remote Control is on. To stop this notice: /cachebeat settings › Alerts › Auto-continue warning"

// the auto-continue is the terminal dialog's; the desktop app and a run with nobody at it have none of it
export const NO_NOTICE_STARTS: [string, { surface: 'desktop' | 'terminal'; isInteractive: boolean }][] = [
  ['the desktop app', { surface: 'desktop', isInteractive: true }],
  ['a run nobody answers', { surface: 'terminal', isInteractive: false }],
]

// Claude Code's own order: CLAUDE_AFK_TIMEOUT_MS over the setting, `never` included; the setting from managed settings,
// then --settings, then the user's file; a project's files ignored
export const AFK_CASES: [string, World, string | null][] = [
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

// the Status tab

/** The Status page as drawn: its label and value pairs, between the rules. */
export const statusOf = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) => {
  const texts = (await ui.findAll({ type: 'Text' })).map(x => x.text ?? '')
  const body = texts.slice(texts.findIndex(x => /^─+$/.test(x)) + 1, texts.indexOf(STATUS_NOTE))
  return Object.fromEntries(body.flatMap((x, i) => (i % 2 === 0 ? [[x, body[i + 1]!]] : [])))
}

// the Stats tab

/** The Stats page as drawn: its lines, and a row's four columns. */
export const statsTexts = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) => (await ui.findAll({ type: 'Text' })).map(x => x.text ?? '')
export const columns = (texts: string[], label: string) => {
  const line = texts.find(x => x.startsWith(label))
  return line === undefined ? undefined : [[23, 36], [36, 49], [49, 62], [62, 76]].map(([a, b]) => line.slice(a, b).trim())
}
export const STATS_PANE = SETTINGS_PANE
export const day = (more: Partial<ReturnType<typeof emptyDay>>) => ({ ...emptyDay(), ...more })
export const stepped = async ($: Engine, id: string) => {
  await $.turn.start({ text: 'hi', turnId: id })
  await step($, id, 0)
  await $.turn.complete({ ...turn, turnId: id })
}

// A cloud machine pauses a few minutes after the last message; the next one restores it, and Claude Code comes back as a
// new process, the conversation resumed. Before that process's first response it reads no usage windows and no lifetime
export const RESTORED = { ...on2, enabled: false, ttl: '1h', turnAt: 0 } // the record the process before wrote: its last request at 0

export const CLOUD = { CLAUDE_CODE_REMOTE: 'true' }
