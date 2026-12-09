// The settings: for all folders and this folder's own, read from the store (another session may have changed them),
// saved there, and published where the drawings read them.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { BeatSettings, Folder } from '../types'
import { DEFAULTS, changed, isObject, normalize, normalizeOwn, rowOf } from './settings'
import type { Value } from './settings'
import { rt } from './runtime'
import type { Runtime } from './runtime'
import { save } from './records'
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
  const stored = await $.store.get('customs')
  rt.customs = { ...(stored as Runtime['customs'] | undefined), ...Object.fromEntries(kept) }
  await $.store.set('customs', rt.customs)
}

/** Where a change is saved: the settings for all folders, or this folder's own. */
export type Target = 'global' | 'folder'

/** The settings as they apply here: this folder's own over those for all folders. */
const merged = (): BeatSettings => ({ ...rt.global, ...rt.own })

/** This session's folder, the settings for all folders and the folder's own, from the store: another session may have changed them. */
export async function load($: EngineInterface) {
  rt.root = await $.session.root()
  const stored = await $.store.get('settings')
  rt.global = normalize(stored)
  const folders = await $.store.get('folders')
  rt.own = normalizeOwn(isObject(folders) ? folders[rt.root] : undefined)
  rt.cfg = merged()
}

/** Publishes the settings and the folder where the drawings read them, which a /clear empties. */
export async function publish($: EngineInterface) {
  const copy = { ...rt.cfg }
  await update($, settingsAtom, () => copy)
  const view = { root: rt.root, own: rt.own }
  await update($, folderAtom, () => view)
}

/** Saves this folder's own settings among every other folder's as the store has them; a folder with none goes. */
async function saveOwn($: EngineInterface) {
  const stored = await $.store.get('folders')
  const folders = isObject(stored) ? { ...stored } : {}
  if (Object.keys(rt.own).length) folders[rt.root] = rt.own
  else delete folders[rt.root]
  await $.store.set('folders', folders)
}

/** `settings` without `keys`: those follow all folders again. */
const without = (settings: Partial<BeatSettings>, keys: readonly string[]) =>
  Object.fromEntries(Object.entries(settings).filter(([k]) => !keys.includes(k))) as Partial<BeatSettings>

/** A change to the saved settings: some for all folders, and some of this folder's own set or dropped ('all', every one). */
type Change = { global?: Partial<BeatSettings>; own?: Partial<BeatSettings>; drop?: readonly string[] | 'all' }

/** Saves a change, read against the store as it is now (another session may have changed it), then draws and schedules by it. */
export async function changeSettings($: EngineInterface, change: Change) {
  const set = { ...change.global, ...change.own }
  await keepCustoms($, set)
  await load($)
  if (change.global) {
    rt.global = { ...rt.global, ...change.global }
    await $.store.set('settings', changed(rt.global))
  }
  if (change.own || change.drop) {
    rt.own = change.drop === 'all' ? { ...change.own } : without({ ...rt.own, ...change.own }, change.drop ?? [])
    await saveOwn($)
  }
  rt.cfg = merged()
  await publish($)
  restartClocks($)
  await save($)
  if (rt.s.enabled && !rt.stepping && !rt.beating) await schedule($)
  else await refreshLine($)
}

export function setSettings($: EngineInterface, patch: Partial<BeatSettings>, to: Target) {
  return changeSettings($, to === 'folder' ? { own: patch } : { global: patch })
}

/**
 * Picks up settings another session changed since this one last looked, or the folder a /cd moved it
 * to, publishes them where the drawings read them, which a /clear empties, and moves the next beat
 * if its interval changed.
 */
export async function syncSettings($: EngineInterface) {
  const before = JSON.stringify([rt.global, rt.root, rt.own])
  const was = idle()
  await load($)
  const drawn = JSON.stringify([await read($, settingsAtom), await read($, folderAtom)])
  if (JSON.stringify([rt.global, rt.root, rt.own]) === before && drawn === JSON.stringify([rt.cfg, { root: rt.root, own: rt.own }])) return
  await publish($)
  restartClocks($)
  if (idle() !== was && rt.s.enabled && !rt.stepping && !rt.beating) await schedule($)
}
