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
  if (rt.ref === null && rt.s.lastWarm !== null) fireAndForget($, learnRef($), 'its ref')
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

/** How often a session asks for its own ref before it does without. */
const REF_ASKS = 3

/**
 * Finds what Claude Code tells this session from another of its name by: the `[ref]` an agent adds to the name, which its
 * list of sessions says of the one that asks. Kept in the store (`keepRef`), it leads a session about to message one of
 * several by a name to the right one. Not waited for: the list can take a while.
 */
async function learnRef($: EngineInterface) {
  if (rt.isRefAsked || rt.refAsks >= REF_ASKS) return
  rt.isRefAsked = true
  rt.refAsks++
  const listed = (await $.tool.call({ tool: 'ListAgents' }).catch(() => undefined))?.result
  rt.isRefAsked = false
  rt.ref = isObject(listed) && typeof listed.listing === 'string' ? ownRef(listed.listing) : null
  if (rt.ref !== null) await save($)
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

/**
 * A recipient as the SendMessage tool takes it: a session's name, in any case, perhaps with the ` [ref]` a listing gives
 * it, or its address (`uds:<socket>`, or the socket's path alone).
 */
export function isTo(to: string, session: { name: string; address: string }) {
  const said = to.trim()
  const address = said.replace(/^uds:/, '')
  if (address !== said || /^(?:\/|\\\\|[a-z]:\\)/i.test(said)) return session.address !== '' && plain(session.address) === plain(address)
  const name = session.name.trim().toLowerCase()
  return name !== '' && (said.toLowerCase() === name || said.replace(/\s*\[[0-9a-f]+\]$/i, '').toLowerCase() === name)
}

/** The running sessions `to` could mean, this one aside: one by that very name before one that a listing's ref on it would leave. */
const named = (sessions: Running[] | null, to: string) => {
  const own = sessions?.findIndex(s => s.id === rt.conv) ?? -1 // one file: the conversation can be open in another terminal too
  const found = sessions?.filter((s, i) => i !== own && isTo(to, s)) ?? []
  const exact = found.filter(s => isNamed(to, s))
  return exact.length ? exact : found
}

const isNamed = (to: string, session: { name: string }) => session.name.trim().toLowerCase() === to.trim().toLowerCase()

/**
 * The one of `found` that `to` means, as Claude Code picks it: by the ref after the name, where there is one. A name
 * several share, with no ref, it delivers to none of them, and tells the agent their refs. Null too where a ref is no
 * one's of `found`, or is not known here and could be any's.
 */
async function aimed($: EngineInterface, found: Running[], to: string): Promise<Running | null> {
  const ref = found.some(s => isNamed(to, s)) ? undefined : /\[([0-9a-f]+)\]$/i.exec(to.trim())?.[1]?.toLowerCase()
  const id = ref === undefined ? null : await idOf($, ref)
  if (id !== null) return found.find(s => s.id === id) ?? null
  return found.length === 1 ? found[0]! : null
}

/** Has Claude Code list its sessions, which drops the files dead ones left. One that fails leaves the files' word. */
async function freshSessions($: EngineInterface) {
  await $.tool.call({ tool: 'ListAgents' }).catch(() => undefined)
  return runningSessions($)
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

/** The session a message is going to, once its cache is found cold: how cold, and what waking it would cache again. */
export type Receiver = { id: string; name: string; view: CacheView; tokens: number }

/**
 * The session `to` names, when a message would wake its cold cache; null when the message should just go: warm or
 * unguarded (`coldView`), being answered (`rt.heardFrom`), just woken from here, or not a session found running here with
 * a record. One the person refused is given as they saw it, warm since or not. An agent of this session's own by that name is no session.
 */
export async function coldReceiver($: EngineInterface, to: string, isSub: boolean): Promise<Receiver | null> {
  if (isSub && to.trim() === 'main') return null // a subagent's message to its own main conversation
  let sessions = await runningSessions($)
  let found = named(sessions, to)
  // one killed and resumed has two files, the dead one's among them
  if (found.length > 1) found = named(sessions = await freshSessions($), to)
  const session = await aimed($, found, to)
  if (!session || session.id === rt.conv) return null
  const open = sessions?.filter(s => s.id === session.id) ?? [] // a conversation open in two terminals is one cache
  if (open.some(s => s.address && rt.heardFrom.has(plain(s.address)))) return null // a reply: that session waits for it
  const spelled = to.trim()
  if ((await $.agent.list().catch(() => [])).some(a => a.id === spelled || a.name === spelled || a.teammateId === spelled)) return null
  const refused = rt.coldNo.get(session.id)
  if (refused) return refused.r
  const now = await $.clock.now()
  const wokenAt = rt.woken.get(session.id)
  if (wokenAt !== undefined && now - wokenAt < WAKING) return null
  rt.woken.delete(session.id)
  const kept = await recordOf($, session.id)
  if (!kept?.peer) return null // no cachebeat there, or one before this version
  // moved there by ←, and no turn yet: the session it left may have kept its cache warm since
  let behind: number | null = null
  for (const id of leftOf(kept.leftFrom)) behind = Math.max(behind ?? -Infinity, (await recordOf($, id))?.warm ?? -Infinity)
  const view = coldView(kept, await agentSettingsIn($, kept.peer.root), open.every(s => s.isIdle), now, behind)
  if (!view) return null
  // killed, its file is still there: gone once they are listed, the message goes and Claude Code says it can't be delivered
  const still = named(await freshSessions($), to).find(s => s.id === session.id)
  // one of several by that name is told apart as the agent told it, by its ref
  return still ? { id: still.id, name: found.length > 1 ? spelled : still.name || spelled, view, tokens: view.contextTokens! } : null
}
