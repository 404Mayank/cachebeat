// What sessions tell each other of their caches: each keeps in its record what another needs to judge its cache as it
// would itself (`notePeer`, records.ts), and a session about to message another finds it here and reads that
// (`coldReceiver`). Claude Code names a recipient by its session's name or its messaging address, and lists its running
// sessions, with both and their ids, in `sessions/<pid>.json` of its own folder: that is how a name leads to a record.
import type { EngineInterface } from 'claude-code'
import type { BeatSettings } from '../types'
import { viewOf } from './cache'
import type { CacheView } from './cache'
import { agentSettingsIn } from './config'
import { isObject } from './settings'
import { sameModel } from './prices'
import { MIN, rt } from './runtime'
import { configOf, sessionFiles, transcriptOf } from './moved'
import { fireAndForget } from './alerts'
import { idOf, leftOf, recordOf, save } from './records'
import type { Kept } from './records'
import { ttlOf } from './ttl'
import { usageNow } from './warmth'

/** A session just woken by a message from here is warm, or about to be: its record says so once its turn has begun. */
const WAKING = 5 * MIN

/**
 * Works out what other sessions judge this one's cache by, for its record: between turns, when a message would re-read it.
 * The rest of it (whether a turn runs, the last read, the folder) is read as the record is written. A reading that fails
 * leaves the last one.
 */
export async function notePeer($: EngineInterface) {
  if (rt.isUsageLate) return
  if (rt.refAsks === 0 && rt.s.lastWarm !== null) fireAndForget($, learnRef($), 'its ref')
  // nothing cached here: no one can wake it to a cost, and a session never used keeps no record
  if (rt.s.lastWarm === null) {
    rt.peer = null
    return
  }
  try {
    const { size, promptCache } = await usageNow($)
    const { ttl } = await ttlOf($)
    rt.peer = {
      ttl, expiresAt: promptCache?.expiresAt ?? null,
      isModelNew: rt.s.warmModel !== null && !sameModel(await $.session.model(), rt.s.warmModel),
      tokens: promptCache?.recacheTokens ?? size ?? null,
    }
  } catch (err) {
    $.ui.log(`what other sessions read of this one's cache: ${err instanceof Error ? err.message : String(err)}`, { to: 'debug' })
  }
}

/** How long after each try that failed a session asks for its own ref again, before it does without: all while a five-minute cache lives. */
const REF_WAITS = [MIN / 2, 2 * MIN]

/**
 * Finds what Claude Code tells this session from another of its name by: the `[ref]` an agent adds to the name, which its
 * list of sessions says of the one that asks. Kept in the store (`keepRef`), it leads a session about to message one of
 * several by a name to the right one. Not waited for: the list can take a while.
 */
async function learnRef($: EngineInterface) {
  const wait = REF_WAITS[rt.refAsks++]
  const { listed, failure } = await listSessions($)
  rt.ref = typeof listed?.listing === 'string' ? ownRef(listed.listing) : null
  if (rt.ref !== null) await save($)
  else if (wait !== undefined) $.clock.after(wait, () => fireAndForget($, learnRef($), 'its ref'))
  else $.ui.log(`no ref of this session's own after ${rt.refAsks} tries, so others can't tell it from one of its name: ${failure ?? "the list doesn't say it"}`, { to: 'debug' })
}

/** The ref a listing gives the session that asked for it, in its first line: `This session is api [2d6352] …`. */
export const ownRef = (listing: string) => /^This session is .*\[([0-9a-f]+)\]/.exec(listing)?.[1] ?? null

/** A running session, as Claude Code's own file of it says. */
type Running = { id: string; name: string; address: string; isIdle: boolean }

/** Claude Code's running sessions on this machine, or null where its files can't be read; one unreadable is left out. */
async function runningSessions($: EngineInterface): Promise<Running[] | null> {
  const own = await transcriptOf($)
  const config = own && configOf(own.dir)
  if (!config) return null
  const files = await sessionFiles($, config).catch(() => null)
  return files && files.flatMap(f => (isObject(f) && typeof f.sessionId === 'string'
    ? [{ id: f.sessionId, name: typeof f.name === 'string' ? f.name : '', address: typeof f.messagingSocketPath === 'string' ? f.messagingSocketPath : '', isIdle: f.status === 'idle' }] : []))
}

/** An address as its session's file has it: a message's envelope writes some characters (`+`, a space) as %xx. */
export function plain(address: string) {
  try {
    return decodeURIComponent(address)
  } catch {
    return address
  }
}

// Session files keep the original spacing. Claude Code folds whitespace when listing and matching names.
const sessionName = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * A recipient as the SendMessage tool takes it: a session's name, in any case, perhaps with the ` [ref]` a listing gives
 * it, or its address (`uds:<socket>`, or the socket's path alone).
 */
export function isTo(to: string, session: { name: string; address: string }) {
  const said = to.trim()
  const address = said.replace(/^uds:/, '')
  if (address !== said || /^(?:\/|\\\\|[a-z]:\\)/i.test(said)) return session.address !== '' && plain(session.address) === plain(address)
  const name = sessionName(session.name)
  const target = sessionName(said)
  return name !== '' && (target === name || target.replace(/\s*\[[0-9a-f]+\]$/i, '') === name)
}

/** The running sessions `to` could mean, this one aside: one by that very name before one that a listing's ref on it would leave. */
const named = (sessions: Running[] | null, to: string) => {
  const own = sessions?.findIndex(s => s.id === rt.conv) ?? -1 // one file: the conversation can be open in another terminal too
  const found = sessions?.filter((s, i) => i !== own && isTo(to, s)) ?? []
  const exact = found.filter(s => isNamed(to, s))
  return exact.length ? exact : found
}

const isNamed = (to: string, session: { name: string }) => sessionName(session.name) === sessionName(to)

/**
 * Whom a message is for: the conversations it could reach, and what an answer about it is kept by: the conversation's id,
 * or `ref:<ref>` where it isn't certain. `isGuess`: its ref is one no session has recorded; `isElsewhere`: nor listed here.
 */
type Aim = { key: string; ids: string[]; isGuess: boolean; isElsewhere: boolean }

/**
 * Whom of `found` `to` means, as Claude Code picks it: by the ref after the name, where there is one. A name several
 * share, with no ref, it delivers to none of them, and tells the agent their refs. A ref no session has recorded could be
 * any's of them, if `listed` has it here. Null where it is none's.
 */
async function aimed($: EngineInterface, found: Running[], to: string, listed: Listed): Promise<Aim | null> {
  const one = (s: Running | undefined): Aim | null => (s ? { key: s.id, ids: [s.id], isGuess: false, isElsewhere: false } : null)
  const ref = found.some(s => isNamed(to, s)) ? undefined : /\[([0-9a-f]+)\]$/i.exec(to.trim())?.[1]?.toLowerCase()
  const id = ref === undefined ? null : await idOf($, ref)
  if (id !== null) return one(found.find(s => s.id === id))
  if (found.length < 2) return one(found[0])
  if (ref === undefined) return null
  const ids = [...new Set(found.map(s => s.id))]
  const isElsewhere = !isListedHere(listed, to)
  return { key: ids.length === 1 && !isElsewhere ? ids[0]! : `ref:${ref}`, ids, isGuess: true, isElsewhere }
}

/** What ListAgents answered, or null where it didn't. */
type Listed = Record<string, unknown> | null

/** Claude Code's list of sessions, as its ListAgents tool answers, or why there is none. */
async function listSessions($: EngineInterface): Promise<{ listed: Listed; failure?: string }> {
  try {
    const { result, deny } = await $.tool.call({ tool: 'ListAgents' })
    return { listed: isObject(result) ? result : null, failure: deny }
  } catch (err) {
    return { listed: null, failure: err instanceof Error ? err.message : String(err) }
  }
}

/** The running sessions once Claude Code has listed them, which drops the files dead ones left, and its list. One that fails leaves the files' word. */
async function freshSessions($: EngineInterface) {
  const { listed } = await listSessions($)
  return { sessions: await runningSessions($), listed }
}

/** Whether `listed` has `to`, name and ref, as a session on this machine: one of that name can be on another, or in the cloud. */
function isListedHere(listed: Listed, to: string) {
  const sections: unknown[] = Array.isArray(listed?.sections) ? listed.sections : []
  const rows = sections.flatMap((s): unknown[] => (isObject(s) && Array.isArray(s.rows) ? s.rows : []))
  const [, name, ref] = /^(.*?)\s*\[(\w+)\]$/s.exec(to.trim()) ?? []
  return rows.some(r => isObject(r) && r.ref === ref && (r.type === 'interactive' || r.type === 'bg')
    && typeof r.name === 'string' && name !== undefined && sessionName(r.name) === sessionName(name))
}

/** The address a message from another session says it came from, in the envelope Claude Code puts around it; and that session's name. */
export function senderOf(text: string) {
  const head = /^\s*<cross-session-message ([^>]*)>/.exec(text)?.[1]
  if (head === undefined) return null
  const name = /\bfrom-name="([^"]*)"/.exec(head)?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 60)
  return { address: /\bfrom="uds:([^"]+)"/.exec(head)?.[1] ?? null, name: name || null }
}

/**
 * Another session's cache, judged by its record as that session would judge it at the message: null when the message
 * should just go, as a turn runs there, its cache is warm (or its state not known), its chat is under its size, or its
 * guard, or its guard for agent messages, is off. `s` is the settings agents' messages go by in that session's folder.
 */
export function coldView(kept: Kept, s: BeatSettings, isIdle: boolean, now: number, warmedBehind: number | null = null): CacheView | null {
  const { peer } = kept
  // a process that ended mid-turn leaves its record saying a turn runs: Claude Code's own file, idle, says otherwise
  if (!peer || (peer.busy && !isIdle)) return null
  // the person's own switches there: one Claude made, in that session or in the settings, covers their typed messages alone
  const { coldGuard, coldGuardAgents } = { ...s, ...kept.mine }
  if (!coldGuard || !coldGuardAgents) return null
  const lastWarm = kept.warm == null ? warmedBehind : Math.max(kept.warm, warmedBehind ?? -Infinity)
  const view = viewOf({
    lastWarm, ttl: peer.ttl, contextTokens: peer.tokens, isModelNew: peer.isModelNew,
    claudeCode: peer.expiresAt === null ? null : { isWarm: false, expiresAt: peer.expiresAt },
  }, now)
  if (view.state !== 'cold' || view.contextTokens === null || view.contextTokens < s.coldGuardTokens) return null
  return view.coldBecause === 'model' && !s.coldGuardModel ? null : view
}

/**
 * The session a message is going to, once its cache is found cold: how cold, and what waking it would cache again.
 * `among`, where it could be for any of several, each of them cold: which, and the most one would cache again, `tokens`
 * being the least; `id` is then the ref's (`Aim`).
 */
export type Receiver = { id: string; name: string; view: CacheView; tokens: number; among?: { ids: string[]; most: number } }

/** What tells whom a question is about. */
export type Target = Pick<Receiver, 'id' | 'among'>

/** The cache of the conversation `id` where a message would wake it cold; null where one should just go. `isIdle`: as Claude Code's files say. */
async function coldAt($: EngineInterface, id: string, isIdle: boolean, now: number) {
  const kept = await recordOf($, id)
  if (!kept?.peer) return null // no cachebeat there, or one before this version
  // moved there by ←, and no turn yet: the session it left may have kept its cache warm since
  let behind: number | null = null
  for (const from of leftOf(kept.leftFrom)) behind = Math.max(behind ?? -Infinity, (await recordOf($, from))?.warm ?? -Infinity)
  return coldView(kept, await agentSettingsIn($, kept.peer.root), isIdle, now, behind)
}

/** An answer about an unresolved ref follows the conversation once known, even on a retry by socket.
 * Only consult refs that could have meant this conversation when the question was asked. */
async function earlierRefs($: EngineInterface, id: string, now: number) {
  const refs = new Set<string>()
  for (const [key, wake] of rt.woken) {
    if (now - wake.at >= WAKING) rt.woken.delete(key)
    else if (wake.among?.ids.includes(id)) refs.add(key)
  }
  for (const [key, refusal] of rt.coldNo) {
    if (refusal.r.among?.ids.includes(id)) refs.add(key)
  }
  const matches: string[] = []
  for (const key of refs) {
    if (await idOf($, key.slice('ref:'.length)) === id) matches.push(key)
  }
  return matches
}

/**
 * The session `to` names, when a message would wake its cold cache; null when the message should just go: warm or
 * unguarded (`coldView`), being answered (`rt.heardFrom`), just woken from here, or not a session found running here with
 * a record. One the person refused is given as they saw it, warm since or not. An agent of this session's own by that name is no session.
 * Where it could be any of several, it should just go if a message to any one of them should.
 */
export async function coldReceiver($: EngineInterface, to: string, isSub: boolean): Promise<Receiver | null> {
  if (isSub && to.trim() === 'main') return null // a subagent's message to its own main conversation
  let sessions = await runningSessions($)
  let listed: Listed = null
  let found = named(sessions, to)
  // one killed and resumed has two files, the dead one's among them
  if (found.length > 1) {
    ({ sessions, listed } = await freshSessions($))
    found = named(sessions, to)
  }
  const aim = await aimed($, found, to, listed)
  if (!aim || aim.ids.includes(rt.conv ?? '')) return null
  const open = (sessions ?? []).filter(s => aim.ids.includes(s.id)) // a conversation open in two terminals is one cache
  if (open.some(s => s.address && rt.heardFrom.has(plain(s.address)))) return null // a reply: that session waits for it
  const spelled = to.trim()
  if ((await $.agent.list().catch(() => [])).some(a => a.id === spelled || a.name === spelled || a.teammateId === spelled)) return null
  const now = await $.clock.now()
  const earlier = aim.key.startsWith('ref:') ? [] : await earlierRefs($, aim.key, now)
  for (const key of [aim.key, ...earlier]) {
    const refused = rt.coldNo.get(key)
    if (refused) return refused.r
  }
  for (const key of new Set([aim.key, ...aim.ids, ...earlier])) {
    const wake = rt.woken.get(key)
    if (wake && now - wake.at < WAKING) return null
    rt.woken.delete(key)
  }
  if (aim.isElsewhere) return null
  const views: CacheView[] = []
  for (const id of aim.ids) {
    const view = await coldAt($, id, open.every(s => s.id !== id || s.isIdle), now)
    if (!view) return null
    views.push(view)
  }
  const sizes = views.map(v => v.contextTokens!)
  const cold = { id: aim.key, view: views[0]!, tokens: Math.min(...sizes) }
  // just listed: none of them is a dead one's file
  if (aim.isGuess) return { ...cold, name: spelled, ...(views.length > 1 ? { among: { ids: aim.ids, most: Math.max(...sizes) } } : {}) }
  // killed, its file is still there: gone once they are listed, the message goes and Claude Code says it can't be delivered
  const still = named((await freshSessions($)).sessions, to).find(s => s.id === aim.key)
  // one of several by that name is told apart as the agent told it, by its ref
  return still ? { ...cold, name: found.length > 1 ? spelled : still.name || spelled } : null
}
