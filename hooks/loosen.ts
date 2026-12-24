// Claude's `set` may change the guard on messages between sessions, but only the person loosens it: what would let more
// of agents' messages through, or give the person less of a say, waits for their Allow on a card, and nothing of it is
// saved before. The rest of the call goes ahead. Turning Cold guard off isn't among these: Claude's covers the messages
// typed alone (`guardTheirs`, config.ts).
import type { EngineInterface } from 'claude-code'
import type { BeatSettings, GuardKey, Mine } from '../types'
import { HELD_5M, holdQuestion, passOn } from './asks'
import { oneLine } from './coldsend'
import { otherFolders, syncSettings } from './config'
import { MIN, rt } from './runtime'
import { cut } from './pane'
import { GUARD_KEYS, fmt, isObject, rowOf, shown } from './settings'
import type { Value } from './settings'
import { PATH } from './text'
import { label } from './tools'
import type { SetChange } from './tools'

/** The card's answers. */
export const ALLOW = 'Allow'
export const DENY = "Don't allow"

/** How long the card stays on show before it is taken for no. */
const WAIT = 5 * MIN

type Scope = 'settings' | 'folder' | 'session'
/** One setting of the guard as a call changes it in one scope; no value: it follows the scope beneath again. */
export type Item = { scope: Scope; key: GuardKey; value: Value | undefined }
/** The settings of each scope, and of the folders besides this one: a change for all folders reaches those too. */
export type Layers = { settings: BeatSettings; folder: Partial<BeatSettings>; session: Mine; others: readonly Partial<BeatSettings>[] }

const SENDS = ['never', 'ask', 'decide', 'send']
const NO_ANSWERS = ['drop', 'decide', 'send']

/** Whether `key` going from `was` to `is`, whole settings each, loosens the guard on agents' messages. */
function isLooser(key: GuardKey, was: BeatSettings, is: BeatSettings) {
  if (key === 'coldGuardTokens') return is.coldGuardTokens > was.coldGuardTokens
  if (key === 'coldGuardModel' || key === 'coldGuardAgents') return was[key] && !is[key]
  if (key === 'coldSendUnanswered') return NO_ANSWERS.indexOf(is[key]) > NO_ANSWERS.indexOf(was[key])
  // less time to answer in, where no answer lets the message go
  if (key === 'coldSendWait') return is.coldSendWait < was.coldSendWait && is.coldSendUnanswered !== 'drop'
  // from the agent's judgment to a question that sends when it runs out: looser while nobody is there
  return SENDS.indexOf(is.coldSend) > SENDS.indexOf(was.coldSend) || (was.coldSend === 'decide' && is.coldSend === 'ask' && is.coldSendUnanswered === 'send')
}

const put = <T extends object>(on: T, items: readonly Item[], scope: Scope): T => {
  const next = { ...on } as Record<string, unknown>
  for (const { key, value, ...i } of items) {
    if (i.scope !== scope) continue
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return next as T
}

const changedBy = (at: Layers, items: readonly Item[]): Layers =>
  ({ ...at, settings: put(at.settings, items, 'settings'), folder: put(at.folder, items, 'folder'), session: put(at.session, items, 'session') })

/** Where a setting can apply, each as whole settings, with the scopes whose change shows there, the nearest first. */
const places = ({ settings, folder, session, others }: Layers): { s: BeatSettings; by: Scope[] }[] => [
  { s: settings, by: ['settings'] },
  { s: { ...settings, ...folder }, by: ['folder', 'settings'] },
  { s: { ...settings, ...folder, ...session }, by: ['session', 'folder', 'settings'] },
  ...others.map(own => ({ s: { ...settings, ...own }, by: ['settings'] as Scope[] })),
]

/**
 * Those of a call's `items` that loosen the guard anywhere, judged with the rest of the call in place, and again without
 * them until what is left loosens nothing: a change that is only safe beside one held back is held back with it.
 */
export function looserOf(at: Layers, items: readonly Item[]): Item[] {
  const was = places(at)
  for (let left = items; ;) {
    const is = places(changedBy(at, left))
    const looser = left.filter(i => is.some(({ s, by }, n) =>
      isLooser(i.key, was[n]!.s, s) && by.find(scope => left.some(o => o.key === i.key && o.scope === scope)) === i.scope))
    if (!looser.length) return items.filter(i => !left.includes(i))
    left = left.filter(i => !looser.includes(i))
  }
}

/** The guard's settings a call changes, one by one. */
export function itemsOf(change: SetChange): Item[] {
  const of = (scope: Scope, from: object | undefined, drop: readonly string[] = []) => GUARD_KEYS.flatMap((key): Item[] =>
    from && key in from ? [{ scope, key, value: (from as Record<string, Value | undefined>)[key] }] : drop.includes(key) ? [{ scope, key, value: undefined }] : [])
  return [...of('settings', change.patch), ...of('folder', change.folder?.own, change.folder?.drop), ...of('session', change.mine)]
}

const without = <T extends object>(from: T, keys: readonly string[]) => Object.fromEntries(Object.entries(from).filter(([k]) => !keys.includes(k))) as T

/** `change` less `items`. */
export function lessOf(change: SetChange, items: readonly Item[]): SetChange {
  const keys = (scope: Scope) => items.filter(i => i.scope === scope).map(i => i.key as string)
  return {
    ...change, patch: without(change.patch, keys('settings')),
    ...(change.folder ? { folder: { own: without(change.folder.own, keys('folder')), drop: change.folder.drop.filter(k => !keys('folder').includes(k)) } } : {}),
    ...(change.mine ? { mine: without(change.mine, keys('session')) } : {}),
  }
}

/** Only `items`, as a change. */
export function onlyOf(items: readonly Item[]): SetChange {
  const of = (scope: Scope) => items.filter(i => i.scope === scope)
  const set = (scope: Scope) => Object.fromEntries(of(scope).filter(i => i.value !== undefined).map(i => [i.key, i.value]))
  return {
    patch: set('settings'),
    ...(of('folder').length ? { folder: { own: set('folder'), drop: of('folder').filter(i => i.value === undefined).map(i => i.key) } } : {}),
    ...(of('session').length ? { mine: Object.fromEntries(of('session').map(i => [i.key, i.value])) } : {}),
  }
}

/** The settings now, a scope each. */
export async function layers($: EngineInterface): Promise<Layers> {
  return { settings: rt.global, folder: rt.own, session: rt.s.mine, others: await otherFolders($) }
}

/** An item by its name in the call: `settings.coldSend`. */
export const nameOf = (i: Item) => `${i.scope}.${i.key}`

/** The names a `set` call's result, as the transcript keeps it, gives as not changed. */
export function notMade(output: unknown): string[] {
  if (typeof output === 'string') {
    try {
      const said: unknown = JSON.parse(output)
      return isObject(said) && Array.isArray(said.notChanged) ? said.notChanged.map(String) : []
    } catch {
      return []
    }
  }
  return typeof output === 'object' && output !== null ? Object.values(output).flatMap(notMade) : []
}

/** What the card asks: each setting, the value it would have, and where. */
export function question(at: Layers, items: readonly Item[], wait: number) {
  const after = changedBy(at, items)
  const where = { settings: 'for all folders', folder: `for this folder, ${cut(rt.root, PATH)}`, session: 'for this session' }
  const each = items.map(({ scope, key, value }) => {
    const s = { ...after.settings, ...(scope === 'settings' ? {} : after.folder), ...(scope === 'session' ? after.session : {}) }
    return `"${label(key)}" to "${shown(rowOf(key)!.row, s[key], s)}" ${where[scope]}${value === undefined ? ', as set outside it' : ''}`
  })
  return `cachebeat: Claude wants to set ${each.length < 2 ? each[0] : `${each.slice(0, -1).join('; ')}; and ${each.at(-1)}`}. This loosens the guard on agents' messages to cold sessions. Unanswered within ${fmt(wait)}, it isn't changed. Allow it?`
}

/** Why a change wasn't made. */
export type Refusal = 'refused' | 'unanswered' | 'earlier' | 'nobody' | 'unseen' | 'moved'

/** What Claude reads of a change that wasn't made: what happened, that it stands as it was, and what to do. */
export function notChanged(items: readonly Item[], why: Refusal, note = '') {
  const names = items.map(nameOf)
  const stays = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} stay as they were.` : `${names[0]} stays as it was.`
  const how = {
    refused: `The user was asked to allow this change and chose not to${note ? `, and wrote: "${oneLine(note, 500)}"` : ''}.`,
    unanswered: "The user was asked to allow this change and didn't answer.",
    earlier: "The user didn't answer when asked to allow an earlier change, so wasn't asked about this one.",
    nobody: 'This change needs the user to allow it, and there was no one to ask in this session.',
    unseen: "This change needs the user to allow it, and they couldn't be asked.",
    moved: 'The settings changed while the user was asked, so their answer no longer fits.',
  }[why]
  const next = why === 'refused' ? "Don't make this change another way."
    : why === 'moved' ? 'Read `settings` again before you ask for it again.'
    : "Tell the user it wasn't changed, and that they can change it in /cachebeat settings › Limits. Don't try again unless they ask."
  return `${how} ${stays} ${next}`
}

/** Asks the person to allow `items`; null once they do, or why not, as Claude reads it. */
export async function askLoosen($: EngineInterface, items: readonly Item[], signal: AbortSignal): Promise<string | null> {
  const wait = rt.isTtlKnown && rt.ttl === '5m' ? HELD_5M : WAIT
  const text = question(await layers($), items, wait)
  const settled = () => {
    const note = rt.loosenNo.get(text)
    return note !== undefined ? notChanged(items, 'refused', note) : rt.isLoosenUnanswered ? notChanged(items, 'earlier') : undefined
  }
  const before = settled()
  if (before !== undefined) return before
  try {
    const came = await holdQuestion($, text, { options: [ALLOW, DENY], header: 'Cold guard' }, wait, null, signal)
    if ('answer' in came) {
      if (came.answer === ALLOW) {
        await syncSettings($) // the menu or another session may have changed them meanwhile
        return question(await layers($), items, wait) === text ? null : notChanged(items, 'moved')
      }
      rt.loosenNo.set(text, came.answer === DENY ? '' : came.answer.trim()) // or words typed under the dialog's own last row
      return settled()!
    }
    if (came.none === 'esc') rt.loosenNo.set(text, '')
    if (came.none === 'unanswered') rt.isLoosenUnanswered = true
    if (came.none === 'esc' || came.none === 'settled') return settled()!
    return notChanged(items, came.none === 'left' ? 'unanswered' : came.none)
  } finally {
    // a second card behind this one, where no one answered; the same change asked for twice, where they said no
    passOn(ask => ask.to === null && (rt.isLoosenUnanswered || rt.loosenNo.has(ask.text)))
  }
}
