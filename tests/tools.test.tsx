// The tools Claude calls, `state` and `set`: their specs, answers and transcript rows.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { IDLE } from '../hooks/scheduler'
import { clockText } from '../hooks/text'
import { accept, DEFAULTS, parseMinutes, PERSON_ONLY } from '../hooks/settings'
import { SET, STATE } from '../hooks/tools'
import { call, cmd, draw, FRESH, FRESH_CACHE, FRESH_CONTEXT, H, HOME, keysOf, LIMITS, M, props, said, set, setup, stateNow, stored, TOOL, toolRow, turn, usage } from './harness'
import type { Args, World } from './harness'
import { missCauseText, viewOf } from '../hooks/cache'

test('each tool\'s description fits the 4096 characters the model reads before tool search', () => {
  // $.tool.register warns at load, on every user's screen, past this
  for (const spec of [STATE, SET]) expect(spec.description.length).toBeLessThanOrEqual(4096)
})

test('both tools register, every setting in the schema with the pane\'s ranges', async ($: Engine, on: On) => {
  const { specs } = await setup($, on)
  expect(specs).toEqual([STATE, SET])
  expect([STATE.name, SET.name]).toEqual(['state', 'set']) // the names TOOL spells out
  const settings = props(props(SET.inputSchema).settings)
  expect(Object.keys(settings).sort()).toEqual(Object.keys(DEFAULTS).filter(k => !(PERSON_ONLY as readonly string[]).includes(k)).sort()) // what only the person changes is left out
  expect((settings.interval as Args).anyOf).toEqual([{ enum: ['auto'] }, { type: 'number', minimum: parseMinutes.min, maximum: parseMinutes.max }, { type: 'null' }])
  expect((settings.heartSpeed as Args).anyOf).toEqual([{ enum: ['slow', 'normal', 'fast'] }, { type: 'number', minimum: 20, maximum: 500 }, { type: 'null' }])
})

test('state on a fresh session: off, at the default interval, the settings as they are', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await stateNow($)).toEqual({ session: { ...FRESH, usageLimits: LIMITS }, cache: FRESH_CACHE, context: FRESH_CONTEXT, settings: DEFAULTS, folder: { path: HOME, own: {} }, defaults: {} })
  await call($, 'set', { settings: { interval: 30, showTokens: false } })
  expect((await stateNow($)).defaults).toEqual({ interval: 'auto', showTokens: true })
})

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

test("the cache's view takes Claude Code's own figures: its expiry when later, and its count of what a cold send re-caches", async ($: Engine, on: On) => {
  const world: World = { promptCache: { ttl: '1h', isWarm: true, expiresAt: 70 * M, lastMissCauses: ['tools_changed'], recacheTokens: 150_000 }, contextTokens: 120_000 }
  const { clock } = await setup($, on, world)
  await $.turn.complete(turn) // read at 0: cachebeat's count lapses at 60m, Claude Code's at 70m
  await clock.advance(5 * M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', minutesLeft: 65, contextTokens: 150_000 })
  world.promptCache = { ttl: '1h', isWarm: false } // beats renew what Claude Code doesn't see: cachebeat's own count stands
  expect((await stateNow($)).cache).toMatchObject({ state: 'warm', minutesLeft: 55, contextTokens: 120_000 })
})

test("viewOf: Claude Code's expiry counts when later, never earlier; its warmth and its latest miss's cause are carried", () => {
  const f = { lastWarm: 0, ttl: '1h' as const, contextTokens: 1 }
  expect(viewOf({ ...f, claudeCode: { isWarm: true, expiresAt: 70 * M, lastMissCauses: ['likely_server_side'] } }, 65 * M))
    .toMatchObject({ state: 'warm', expiresAt: 70 * M, ownExpiresAt: H, claudeCodeWarm: true, missCause: 'evicted by the server' })
  expect(viewOf({ ...f, claudeCode: { isWarm: false, expiresAt: 30 * M } }, 45 * M)).toMatchObject({ state: 'warm', expiresAt: H, claudeCodeWarm: false, missCause: null })
  expect(viewOf(f, 0)).toMatchObject({ claudeCodeWarm: null, missCause: null })
})

test("Claude Code's figures for the conversation left behind are not read for a new one", async ($: Engine, on: On) => {
  const { clock } = await setup($, on, { promptCache: { ttl: '1h', isWarm: true, expiresAt: 70 * M } })
  await $.turn.complete(turn)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await clock.advance(M)
  expect((await stateNow($)).cache).toMatchObject({ state: 'unknown', minutesLeft: null })
})

test('missCauseText words each cause briefly, a change to the prompt first', () => {
  expect(missCauseText(['ttl_expired_5m'])).toBe('expired (5m)')
  expect(missCauseText(['ttl_expired_1h'])).toBe('expired (1h)')
  expect(missCauseText(['likely_server_side'])).toBe('evicted by the server')
  expect(missCauseText(['ttl_expired_1h', 'messages_rewritten', 'model_changed'])).toBe('the prompt changed: earlier messages rewritten, the model')
  expect([missCauseText(['unknown']), missCauseText([]), missCauseText(undefined)]).toEqual([null, null, null])
})
