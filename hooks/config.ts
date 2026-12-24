// The settings: for all folders and this folder's own, read from the store (another session may have changed them),
// saved there, and published where the drawings read them.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { BeatSettings, Folder } from '../types'
import { AGENT_KEYS, DEFAULTS, accept, agentGuard, changed, isObject, normalize, normalizeOwn, rowOf } from './settings'
import type { Theirs, Value } from './settings'
import { rt } from './runtime'
import type { Runtime } from './runtime'
import { fault } from './alerts'
import { pruneRecords, save } from './records'
import { schedule } from './scheduler'
import { idle } from './ttl'
import { refreshLine, restartClocks } from './view'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const settingsAtom = atom({ plugin: 'cachebeat', key: 'settings' } as const, DEFAULTS)
const folderAtom = atom({ plugin: 'cachebeat', key: 'folder' } as const, { root: '', own: {} } as Folder)

async function keepCustoms($: EngineInterface, patch: Partial<BeatSettings>) {
  const kept = Object.entries(patch).filter(([k, v]) => {
    const row = rowOf(k as keyof BeatSettings)?.row
    return row?.custom && !row.values.includes(v as Value)
  })
  if (!kept.length) return
  // only the keys this change touched, over what the store holds now: another session's own custom values stay
  const written = await patchKey($, 'customs', stored => ({ ...(isObject(stored) ? stored : {}), ...Object.fromEntries(kept) }))
  rt.customs = written as Runtime['customs']
}

const TRIES = 5 // conditional writes, each after a fresh read, before another session's writes are given up on

/**
 * Writes `key` as `apply` makes it from the value the store holds, compare-and-set: the read is versioned, and the write
 * lands only while the key still stands at that version, so a change another session saved meanwhile is read again and
 * kept, never written over. A store that refuses the write (full, or its lock not got in time) is pruned and tried
 * once more. Resolves what was written.
 */
async function patchKey($: EngineInterface, key: string, apply: (stored: unknown) => unknown) {
  const attempt = async () => {
    for (let i = 0; i < TRIES; i++) {
      const held = await $.store.get(key, { isVersioned: true })
      const value = apply(held.value)
      const done = await $.store.set(key, value, { ifVersion: held.version })
      if (done.isSet) return value
    }
    throw new Error('another session kept changing it')
  }
  try {
    return await attempt()
  } catch {
    await pruneRecords($, true)
    return attempt()
  }
}

/**
 * A change the store didn't take: `what` names the settings it couldn't save, `reason` why, and `saved` what of the
 * same change it had saved before that ('' when none). Its message is the line said to the person.
 */
export class SettingsError extends Error {
  readonly what: string
  readonly reason: string
  readonly saved: string
  constructor(what: string, reason: string, saved = '') {
    super(`couldn't save ${what}: ${reason}`)
    this.name = 'SettingsError'
    this.what = what
    this.reason = reason
    this.saved = saved
  }
}

/** The settings a change names, as the menu labels them: a few by name, more as "the settings". */
function whatOf(change: Change) {
  const keys = [...new Set([...Object.keys({ ...change.global, ...change.own }), ...(Array.isArray(change.drop) ? change.drop : [])])]
  if (change.drop === 'all' && !Object.keys(change.own ?? {}).length) return "this folder's settings"
  if (!keys.length || keys.length > 3) return 'the settings'
  return keys.map(k => rowOf(k as keyof BeatSettings)?.row.label ?? k).join(', ')
}

/** Where a change is saved: the settings for all folders, or this folder's own. */
export type Target = 'global' | 'folder'

/** The settings as they apply here: this folder's own over those for all folders. */
const merged = (): BeatSettings => ({ ...rt.global, ...rt.own })

/** The settings for all folders and the ones `root` has of its own, as the store has them now, with what the person had where Claude changed one. */
async function storedFor($: EngineInterface, root: string) {
  const global = normalize(await $.store.get('settings'))
  const folders = await $.store.get('folders')
  return { global, own: normalizeOwn(isObject(folders) ? folders[root] : undefined), theirs: theirsIn(await $.store.get(THEIRS), root) }
}

/** The settings as they apply in `root` to a message from another session's agent, which Claude's changes can't let through. */
export async function agentSettingsIn($: EngineInterface, root: string): Promise<BeatSettings> {
  const { global, own, theirs } = await storedFor($, root)
  return { ...global, ...own, ...agentGuard(global, own, theirs) }
}

/**
 * The store key of the person's own values of `AGENT_KEYS`, kept where Claude changed one: `{ all, folders: { path } }`,
 * null in a folder that had none of its own.
 */
const THEIRS = 'guardTheirs'

function theirsIn(stored: unknown, root: string): Theirs {
  const read = (from: unknown) => Object.fromEntries(AGENT_KEYS.flatMap(k => {
    const v = isObject(from) ? from[k] : undefined
    const value = v === null ? null : accept(k, v)
    return value === undefined ? [] : [[k, value]]
  }))
  const at = isObject(stored) ? stored : {}
  return { all: read(at.all), folder: read(isObject(at.folders) ? at.folders[root] : undefined) } as Theirs
}

/** The guard's keys a change sets or drops, for all folders and for this one. */
function guardKeysOf(change: Change) {
  const own = change.drop === 'all' ? AGENT_KEYS : AGENT_KEYS.filter(k => k in (change.own ?? {}) || change.drop?.includes(k))
  return { all: AGENT_KEYS.filter(k => k in (change.global ?? {})), folder: own }
}

/** Keeps the person's values of what Claude is about to change (one kept already is theirs, not Claude's last), or lets go of them at a change of the person's own. */
async function keepTheirs($: EngineInterface, change: Change, isPerson: boolean) {
  const keys = guardKeysOf(change)
  if (!keys.all.length && !keys.folder.length) return
  const { root, global, own } = rt
  if (isPerson) {
    const held = theirsIn(await $.store.get(THEIRS), root)
    if (!keys.all.some(k => k in held.all) && !keys.folder.some(k => k in held.folder)) return
  }
  const written = await patchKey($, THEIRS, stored => {
    const held = theirsIn(stored, root)
    const all = isPerson ? without(held.all, keys.all) : { ...Object.fromEntries(keys.all.map(k => [k, global[k]])), ...held.all }
    const folder = isPerson ? without(held.folder, keys.folder) : { ...Object.fromEntries(keys.folder.map(k => [k, own[k] ?? null])), ...held.folder }
    const { [root]: _, ...folders } = isObject(stored) && isObject(stored.folders) ? stored.folders : {}
    return { all, folders: Object.keys(folder).length ? { ...folders, [root]: folder } : folders }
  })
  rt.theirs = theirsIn(written, root)
}

/** The guard's settings as other sessions' agents' messages go by them, in this folder or in one with none of its own; a session's own switches aside. */
export const agentsAt = (at: Target) => (at === 'folder' ? agentGuard(rt.global, rt.own, rt.theirs) : agentGuard(rt.global, {}, { all: rt.theirs.all, folder: {} }))

/** Whether an agent's message to this session is checked while its cache is cold. */
export const isAgentGuarded = () => (rt.s.mine.coldGuard ?? agentsAt('folder').coldGuard) && { ...rt.cfg, ...rt.s.mine }.coldGuardAgents

/** This session's folder, the settings for all folders and the folder's own, from the store: another session may have changed them. */
export async function load($: EngineInterface) {
  rt.root = await $.session.root()
  const { global, own, theirs } = await storedFor($, rt.root)
  rt.global = global
  rt.own = own
  rt.theirs = theirs
  rt.cfg = merged()
}

/** Publishes the settings and the folder where the drawings read them, which a /clear empties. */
export async function publish($: EngineInterface) {
  const copy = { ...rt.cfg }
  await update($, settingsAtom, () => copy)
  const view = { root: rt.root, own: rt.own }
  await update($, folderAtom, () => view)
}

/** `settings` without `keys`: those follow all folders again. */
const without = <T extends object>(settings: T, keys: readonly string[]) =>
  Object.fromEntries(Object.entries(settings).filter(([k]) => !keys.includes(k))) as Partial<T>

/** A change to the saved settings: some for all folders, and some of this folder's own set or dropped ('all', every one). */
type Change = { global?: Partial<BeatSettings>; own?: Partial<BeatSettings>; drop?: readonly string[] | 'all' }

/**
 * Saves a change, read against the store as it is now (another session may have changed it), then draws and schedules by
 * it. Each key is written compare-and-set with only what this change touched (patch semantics). A write the store
 * refuses leaves the settings as the store has them, says so in one line (`fault`), and rejects with a `SettingsError`.
 * One that isn't the person's (`isPerson`) never loosens the guard on agents' messages: what the person had is kept first.
 */
export async function changeSettings($: EngineInterface, change: Change, isPerson: boolean) {
  const set = { ...change.global, ...change.own }
  let failing = change // what the write in hand carries: the whole change until a part of it is saved
  let saved = ''
  let isLast = false
  try {
    await keepCustoms($, set)
    await load($)
    if (!isPerson) await keepTheirs($, change, false)
    if (change.global) {
      const global = change.global
      rt.global = normalize(await patchKey($, 'settings', stored => changed({ ...normalize(stored), ...global })))
      saved = `for all folders: ${whatOf({ global })}`
      failing = { own: change.own, drop: change.drop }
    }
    if (change.own || change.drop) {
      const root = rt.root
      const folders = await patchKey($, 'folders', stored => {
        const all = isObject(stored) ? { ...stored } : {}
        const own = change.drop === 'all' ? { ...change.own } : without({ ...normalizeOwn(all[root]), ...change.own }, change.drop ?? [])
        if (Object.keys(own).length) all[root] = own
        else delete all[root]
        return all
      })
      rt.own = normalizeOwn((folders as Record<string, unknown>)[root])
    }
    isLast = true
    if (isPerson) await keepTheirs($, change, true) // after the change: were it lost, Claude's value would pass for theirs
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    // after the settings for all folders were saved, what failed is the folder's own part
    const own = whatOf(failing)
    const what = isLast ? `${rowOf('coldGuardAgents')!.row.name}, though the rest is saved` : failing === change || own.startsWith("this folder's") ? own : `this folder's ${own}`
    const failed = new SettingsError(what, reason, saved)
    try {
      await load($) // what the store has: the part of the change written, or none
    } catch { /* the store unreadable too: the settings stay as they were read */ }
    rt.cfg = merged()
    fault($, failed.message)
    throw failed
  }
  rt.cfg = merged()
  await publish($)
  restartClocks($)
  await save($)
  if (rt.s.enabled && !rt.stepping && !rt.beating) await schedule($)
  else await refreshLine($)
}

export function setSettings($: EngineInterface, patch: Partial<BeatSettings>, to: Target, isPerson: boolean) {
  return changeSettings($, to === 'folder' ? { own: patch } : { global: patch }, isPerson)
}

/**
 * Picks up settings another session changed since this one last looked, or the folder a /cd moved it
 * to, publishes them where the drawings read them, which a /clear empties, and moves the next beat
 * if its interval changed.
 */
export async function syncSettings($: EngineInterface) {
  const before = JSON.stringify([rt.global, rt.root, rt.own, rt.theirs])
  const was = idle()
  await load($)
  const drawn = JSON.stringify([await read($, settingsAtom), await read($, folderAtom)])
  if (JSON.stringify([rt.global, rt.root, rt.own, rt.theirs]) === before && drawn === JSON.stringify([rt.cfg, { root: rt.root, own: rt.own }])) return
  await publish($)
  restartClocks($)
  if (idle() !== was && rt.s.enabled && !rt.stepping && !rt.beating) await schedule($)
}
