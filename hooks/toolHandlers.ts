// The tools Claude calls, as this session answers them: `state` reads cachebeat and the context, `set` changes it.
// Their specs and the reading of their input are tools.ts's; the Status page draws from the same figures.
import type { EngineInterface, On } from 'claude-code'
import type { BeatSettings, Mine, Section } from '../types'
import type { CacheView } from './cache'
import { BETWEEN, changed, DEFAULTS, fmt } from './settings'
import { ratiosOf } from './prices'
import { MIN, RESUMED, rt } from './runtime'
import type { StatusFacts } from './status'
import { sumOf } from './stats'
import { parseOnly, parseSet } from './tools'
import type { SetChange } from './tools'
import { agentsAt, changeSettings, isAgentGuarded, setMine, SettingsError, syncSettings } from './config'
import { askLoosen, itemsOf, layers, lessOf, looserOf, nameOf, notChanged, onlyOf } from './loosen'
import type { Item } from './loosen'
import { schedule } from './scheduler'
import { clockText, firstOrNext, intervalFrom, PAUSED_WITH, untilNext } from './text'
import { idle, readTtl } from './ttl'
import { cacheNow } from './warmth'

/** What the tools answer: this session's beating, the settings as they apply here, and this folder's own. */
const wholeMinutes = (ms: number | null) => (ms === null ? null : Math.floor(ms / MIN))

/** What this session has for itself of the settings of agents' messages. */
const ownBetween = () => Object.fromEntries(BETWEEN.filter(k => k in rt.s.mine).map(k => [k, rt.s.mine[k]]))
const isOwn = (k: string) => k in ownBetween()

/** This session's beating. */
async function sessionOf($: EngineInterface, now: number) {
  const nextBeat = !rt.s.enabled || rt.s.small ? null
    : rt.s.nextAt !== null ? untilNext(rt.s.nextAt - now)
    : rt.stepping ? `${fmt(idle())} after the request on its way was sent`
    : rt.busy ? 'after this turn'
    : rt.isCovered ? 'none needed'
    : firstOrNext() === 'first' ? 'after the first message' : 'after the next message'
  const from = intervalFrom()
  const mine = sumOf([rt.s.stats], new Set(Object.keys(rt.s.stats)))
  return {
    enabled: rt.s.enabled, intervalMinutes: idle() / MIN, intervalFrom: from === 'all folders' && rt.cfg.interval === 'auto' ? 'auto' : from,
    keepAliveUntil: rt.s.keepUntil === null ? null : new Date(rt.s.keepUntil).toISOString(),
    keepAliveUntilLocal: rt.s.keepUntil === null ? null : clockText(rt.s.keepUntil, now),
    keepAliveMinutesLeft: rt.s.keepUntil === null ? null : Math.ceil(Math.max(0, rt.s.keepUntil - now) / MIN), // rounded up, as the line says it
    beats: rt.s.beats, lastBeatReadTokens: rt.s.lastRead, lastBeatWrittenTokens: rt.s.lastWrote, nextBeat, skipping: rt.s.small,
    paused: rt.isCloud && rt.s.paused === RESUMED ? PAUSED_WITH : rt.s.paused,
    coldGuard: rt.s.guard ?? rt.cfg.coldGuard, coldGuardFrom: rt.s.guard === null ? 'settings' : 'session',
    coldGuardAgentMessages: isAgentGuarded(), ...(Object.keys(ownBetween()).length ? { own: ownBetween() } : {}), coldGuardAsked: mine.held, coldSends: mine.cold, coldSendTokens: mine.coldTokens,
  }
}

/** The prompt cache as it is judged now, and what writing the conversation to it again would come to. */
async function cacheOf($: EngineInterface, view?: CacheView) {
  view ??= await cacheNow($)
  const write = ratiosOf(await $.session.model())[view.ttl === '5m' ? 'write5m' : 'write1h'] // an unknown lifetime at the dearer write
  return {
    state: view.state, ttl: view.ttl,
    lastReadMinutesAgo: wholeMinutes(view.lastWarm === null ? null : view.at - view.lastWarm),
    minutesLeft: wholeMinutes(view.state === 'warm' ? view.expiresAt! - view.at : null),
    coldForMinutes: wholeMinutes(view.coldFor), coldBecause: view.coldBecause, contextTokens: view.contextTokens,
    recacheInputTokens: view.contextTokens === null ? null : Math.round(view.contextTokens * write),
  }
}

/** The main conversation's context window as the engine reports it, and what cachebeat saw of its compactions. */
async function contextOf($: EngineInterface, now: number, isSubagent: boolean) {
  const { context } = await $.session.usage({ breakdown: 'summary' }) // estimated here, no request sent
  const breakdown = context.breakdown
  const lastWord = Math.max(rt.s.lastReal ?? -Infinity, rt.s.asked ?? -Infinity)
  return {
    tokens: context.tokens ?? null, window: context.window, percent: context.percent ?? null,
    autoCompactAt: breakdown?.isAutoCompactEnabled ? breakdown.autoCompactThreshold ?? null : null,
    compactions: rt.s.compactions, lastCompactionMinutesAgo: wholeMinutes(rt.s.lastCompactAt === null ? null : now - rt.s.lastCompactAt),
    lastMessageMinutesAgo: wholeMinutes(lastWord === -Infinity ? null : now - lastWord),
    ...(isSubagent ? { of: 'main conversation' } : {}),
  }
}

/** What `state` answers: each section asked for (none named: all of them), the main conversation's however a subagent asks. */
async function stateOf($: EngineInterface, only: readonly Section[] = [], isSubagent = false) {
  await syncSettings($)
  await readTtl($) // usage can cross into credits between turns
  const now = await $.clock.now()
  const wants = (name: Section) => only.length === 0 || only.includes(name)
  const defaults = Object.fromEntries(Object.keys(changed(rt.cfg)).map(k => [k, DEFAULTS[k as keyof BeatSettings]]))
  const { rateLimits } = wants('session') ? await $.session.usage() : { rateLimits: [] }
  return {
    ...(wants('session') ? { session: { ...await sessionOf($, now), usageLimits: rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })) } } : {}),
    ...(wants('cache') ? { cache: await cacheOf($) } : {}),
    ...(wants('context') ? { context: await contextOf($, now, isSubagent) } : {}),
    ...(wants('settings') ? {
      settings: { ...rt.cfg, ...ownBetween() }, folder: { path: rt.root, own: rt.own },
      ...(Object.keys(rt.own).length ? { allFolders: rt.global } : {}), defaults,
    } : {}),
  }
}

/**
 * The Status page's figures with what Claude Code's own cache figures add, beyond `StatusFacts` (status.ts):
 * `missCause`, the latest miss's likely cause in a few words ("expired (5m)", "evicted by the server", "the prompt
 * changed: the tools"), null when none; `claudeCodeWarm`, whether Claude Code calls the cache warm (it doesn't see beats),
 * null before it reports; `expiresAt`, when the cache lapses (wall ms; the later of cachebeat's count and Claude
 * Code's), null when nothing is cached. `contextTokens` is Claude Code's own re-cache count when it has one.
 */
export type EngineStatusFacts = StatusFacts & {
  cache: StatusFacts['cache'] & { missCause: string | null; claudeCodeWarm: boolean | null; expiresAt: number | null }
}

/** What the Status tab draws: the figures `state` reports, read the same way, and Claude Code's own beside them. */
export async function factsOf($: EngineInterface): Promise<EngineStatusFacts> {
  await readTtl($) // usage can cross into credits between turns
  const now = await $.clock.now()
  const { rateLimits } = await $.session.usage()
  const { lastMessageMinutesAgo } = await contextOf($, now, false)
  const view = await cacheNow($)
  // the cache's time left is drawn as the turn line draws it, rounded down (`floored`), the keep-alive's rounded up (`fmt`): the page and the line must read alike
  return {
    cache: {
      ...await cacheOf($, view), leftMs: view.state === 'warm' ? view.expiresAt! - view.at : null,
      missCause: view.missCause, claudeCodeWarm: view.claudeCodeWarm, expiresAt: view.expiresAt,
    },
    session: {
      ...await sessionOf($, now), keepAliveLeftMs: rt.s.keepUntil === null ? null : Math.max(0, rt.s.keepUntil - now),
      usageLimits: rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed })),
    },
    lastMessageMinutesAgo, coldGuardTokens: rt.cfg.coldGuardTokens, stopAtUsage: rt.cfg.stopAtUsage,
  }
}

/** `set`'s word where Claude turns Cold guard off, first in its answer: what that leaves on. */
const AGENTS_STAY = 'Cold guard is off only for messages the user types. Messages from agents are still checked before they wake a cold session. If the user wants those to go unchecked too, that is a separate setting: "agent messages" under "Cold guard" (coldGuardAgents).'

type Before = { enabled: boolean; keepUntil: number | null; guard: boolean | null; settings: BeatSettings; own: Partial<BeatSettings>; mine: Mine }

/**
 * `set`'s answer: the fields the call changed (this session's own switch and keep-alive time, not what follows
 * from the settings; its own patches, not what another session saved meanwhile), this session's state,
 * and the settings it changed, for all folders and this one. `held`: the part not made, and `why`.
 */
async function answerSet($: EngineInterface, before: Before, change: SetChange, held: readonly Item[], why: string | null) {
  const settings = Object.entries(change.patch).filter(([k, v]) => before.settings[k as keyof BeatSettings] !== v)
  const set = Object.entries(change.folder?.own ?? {}).filter(([k, v]) => before.own[k as keyof BeatSettings] !== v)
  const drop = change.folder?.drop ?? []
  const dropped = drop.filter(k => k in before.own)
  const mine = Object.entries(change.mine ?? {}).filter(([k, v]) => before.mine[k as keyof Mine] !== v)
  const changed = [
    ...(change.enabled !== undefined && before.enabled !== rt.s.enabled ? ['session.enabled'] : []),
    ...(change.keepAliveMinutes !== undefined && before.keepUntil !== rt.s.keepUntil ? ['session.keepAliveMinutes'] : []),
    ...(change.coldGuard !== undefined && before.guard !== rt.s.guard ? ['session.coldGuard'] : []),
    ...mine.map(([k]) => `session.${k}`),
    ...settings.map(([k]) => `settings.${k}`),
    ...[...set.map(([k]) => k), ...dropped].map(k => `folder.${k}`),
  ]
  const folder = change.folder === undefined ? {} : { folder: { path: rt.root, ...Object.fromEntries([...set, ...dropped.map(k => [k, null])]) } }
  await syncSettings($)
  await readTtl($) // the interval it answers is what `auto` comes to
  // saved, and not what applies here: this folder or session has its own, whether the call changed the saved value or not
  const shadowed = [...new Set([...Object.keys(change.patch).filter(k => k in rt.own || isOwn(k)), ...Object.keys(change.folder?.own ?? {}).filter(isOwn)])]
  const isOffHere = change.coldGuard === false || (!rt.cfg.coldGuard && ('coldGuard' in change.patch || 'coldGuard' in (change.folder?.own ?? {}) || drop.includes('coldGuard')))
  const isOffElsewhere = change.patch.coldGuard === false && agentsAt('global') && rt.global.coldGuardAgents
  const isStillOn = (isOffHere && isAgentGuarded()) || isOffElsewhere
  return {
    ...(isStillOn ? { tellTheUser: AGENTS_STAY } : {}),
    changed, session: await sessionOf($, await $.clock.now()), settings: Object.fromEntries(settings), ...folder, shadowed,
    ...(held.length ? { notChanged: held.map(nameOf) } : {}), ...(why ? { note: why } : {}),
  }
}

/** Saves what `change` sets for all folders, this folder and this session; resolves the refusal of a store that didn't take it. */
async function saveChange($: EngineInterface, change: SetChange): Promise<SettingsError | null> {
  const isAll = Object.keys(change.patch).length > 0
  const { own = {}, drop = [] } = change.folder ?? {}
  try {
    if (isAll || Object.keys(own).length || drop.length) await changeSettings($, { ...(isAll ? { global: change.patch } : {}), ...(Object.keys(own).length || drop.length ? { own, drop } : {}) }, false)
  } catch (err) {
    if (!(err instanceof SettingsError)) throw err
    return err
  }
  for (const [k, v] of Object.entries(change.mine ?? {})) await setMine($, k as keyof Mine, v)
  return null
}

const json = (x: unknown) => JSON.stringify(x)

/** The tools Claude calls: `state` reads cachebeat, `set` changes it. */
export function toolHooks(on: On) {
  // a loop's first read is answered whole whatever it names: Claude holds nothing of cachebeat's state until it has read it
  on('tool.call', { tool: 'mcp__cachebeat__state' }, async ($, e) => {
    const only = parseOnly(e.only)
    if ('error' in only) return { deny: only.error }
    const loop = e.agentId ?? 'main'
    const isFirst = !rt.fullReads.has(loop)
    rt.fullReads.add(loop)
    const answer = await stateOf($, isFirst ? [] : only, e.agentId !== undefined)
    return { result: json(isFirst && only.length ? { whole: 'your first read in this conversation', ...answer } : answer) }
  })

  on('tool.call', { tool: 'mcp__cachebeat__set' }, async ($, e, next) => {
    if (e.agentId) return { deny: 'Only the main conversation changes cachebeat.' }
    const asked = parseSet(e) // whole: a setting misplaced beside session, settings and folder is refused by name
    if ('error' in asked) return { deny: asked.error }
    await syncSettings($)
    const before: Before = { enabled: rt.s.enabled, keepUntil: rt.s.keepUntil, guard: rt.s.guard, settings: rt.global, own: rt.own, mine: rt.s.mine }
    const change: SetChange = asked.folder === null ? { ...asked, folder: { own: {}, drop: Object.keys(rt.own) as (keyof BeatSettings)[] } } : asked
    // what would loosen the guard on agents' messages waits for the person's Allow; the rest is made at once
    const items = itemsOf(change)
    const looser = items.length ? looserOf(await layers($), items) : []
    const failed = await saveChange($, lessOf(change, looser))
    if (failed) {
      // said to the person already; Claude is told what was saved, and that nothing of this session changed
      if (!failed.saved) return { deny: `cachebeat ${failed.message}. Nothing was changed.` }
      await syncSettings($) // the part that was saved takes effect: drawn, and the next beat timed by it
      return { deny: `cachebeat ${failed.message}. Saved ${failed.saved}. Nothing else was changed.` }
    }
    const now = await $.clock.now()
    if (change.enabled !== undefined) rt.s.enabled = change.enabled
    if (change.keepAliveMinutes !== undefined) rt.s.keepUntil = change.keepAliveMinutes === null ? null : now + change.keepAliveMinutes * MIN
    if (change.coldGuard !== undefined) rt.s.guard = change.coldGuard
    // always: setSettings reschedules only while on, and this is what cancels a beat when turned off
    await schedule($)
    if (!looser.length) return { result: json(await answerSet($, before, change, [], null)) }
    // the rest is made already, so an error from here on is told with it: a card that failed is no Allow
    let why = await askLoosen($, looser, next.signal).catch(() => notChanged(looser, 'unseen'))
    let held = looser
    if (why === null) {
      const failure = await saveChange($, onlyOf(looser)).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
      const now = { settings: rt.global, folder: rt.own, session: rt.s.mine }
      held = failure ? looser.filter(i => (now[i.scope] as Record<string, unknown>)[i.key] !== i.value) : []
      if (held.length) why = `The user allowed this change, but cachebeat ${failure instanceof SettingsError ? '' : 'failed: '}${failure!.message}.`
    }
    const answer = await answerSet($, before, lessOf(change, held), held, why)
    // all it asked for was held back: a refusal, plain in the transcript too
    return why !== null && !answer.changed.length ? { deny: `Nothing was changed. ${why}` } : { result: json(answer) }
  })
}
