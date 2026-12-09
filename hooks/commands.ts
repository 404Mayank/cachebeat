// `/cachebeat` and its words: what each does, and the line it answers with.
import type { EngineInterface, On } from 'claude-code'
import type { BeatSettings } from '../types'
import { cut, shown } from './pane'
import { AUTO, fmt, parseDuration, parseMinutes, rowOf } from './settings'
import type { Value } from './settings'
import { MIN, RESUMED, rt } from './runtime'
import { statsText } from './stats'
import { label } from './tools'
import { beatNow } from './beat'
import { changeSettings, setSettings, syncSettings } from './config'
import type { Target } from './config'
import { openSettings } from './paneController'
import { save, statsFacts } from './records'
import { schedule, stop } from './scheduler'
import { clockText, firstOrNext, intervalFrom, keepLeft, PATH, PAUSED_WITH, untilNext } from './text'
import { idle, lifetime, readTtl } from './ttl'
import { cacheNow, coldText } from './warmth'

const every = () => `every ${fmt(idle())} idle`

/**
 * What cachebeat can't do in a cloud session, said by `/cachebeat` and when it is turned on there: the machine pauses a
 * few minutes after the last message, and beats stop with it.
 */
const cloudNote = () => [
  lifetime() === '5m' && rt.isTtlKnown ? 'cloud session: the cache here lasts 5 minutes after each turn.'
    : 'cloud session: the cache already lasts 1 hour after each turn, so a break under an hour stays warm without beats.',
  'Beats only run while the session is awake: the cloud machine pauses a few minutes after your last message, and beats stop with it.',
  'For keep-alive over longer breaks, use Remote Control: the session runs on your own machine, where beats work as usual.',
  "Settings saved with /cachebeat (like global on) stay on this cloud machine and don't carry to a new cloud session.",
].join('\n')

/** A line, with the cloud note under it in a cloud session. */
const withCloud = (text: string) => (rt.isCloud ? `${text}\n${cloudNote()}` : text)

const when = (ms: number | undefined) =>
  rt.s.small ? `beats skip: ${rt.s.small}`
  : ms === undefined && rt.isCloud && rt.s.paused === RESUMED ? `${PAUSED_WITH} · starts after your next message`
  : ms === undefined ? (rt.stepping ? 'counts from when the request on its way was sent' : rt.busy ? 'starts after this turn' : rt.isCovered ? 'no beat needed' : `starts after your ${firstOrNext() === 'first' ? 'first message' : 'next turn'}`)
  : `next beat ${untilNext(ms)}`
const here = () => `this folder (${cut(rt.root, PATH)})`

/**
 * Turns this session on after `change` (a saved setting), saying how its interval moved. `keep` is the
 * keep-alive time in minutes from now, or null for none; left out, the session's time stays as it is.
 */
export async function turnOn($: EngineInterface, change?: () => Promise<void>, keep?: number | null) {
  const wasOn = rt.s.enabled
  const before = idle()
  const limit = rt.s.keepUntil
  if (change) await change()
  const now = await $.clock.now()
  rt.s.enabled = true
  if (keep !== undefined) rt.s.keepUntil = keep === null ? null : now + keep * MIN
  // on until 4:30 PM (2h); with no time limit once one was dropped
  const lead = rt.s.keepUntil !== null ? `on until ${clockText(rt.s.keepUntil, now)} (${fmt(rt.s.keepUntil - now)})` : limit !== null ? 'on with no time limit' : 'on'
  if (rt.stepping) {
    await save($)
    return `${lead}, ${every()}; ${when(undefined)}`
  }
  if (wasOn && idle() === before && limit === rt.s.keepUntil) {
    const at = rt.s.nextAt
    const ms = at === null ? undefined : Math.max(0, at - now)
    return `already ${lead}, ${every()} · ${when(ms)}`
  }
  const ms = await schedule($)
  return `${lead}, ${every()} · ${when(ms)}`
}

/** Settings and their values as the menu names them: `New sessions start on, Beat after idle 45m`. */
const listed = (settings: Partial<BeatSettings>) =>
  (Object.entries(settings) as [keyof BeatSettings, Value][]).map(([k, v]) => `${label(k)} ${shown(rowOf(k)!.row, v, rt.cfg)}`).join(', ')

/**
 * `/cachebeat global …` and `local …`: whether new sessions start on, or the interval, saved for all
 * folders or this one, and applied to this session too.
 */
async function scoped($: EngineInterface, to: Target, word: string | undefined) {
  await syncSettings($)
  const where = to === 'folder' ? here() : 'all folders'
  const session = () => `this session: ${rt.s.enabled ? `on, ${every()}` : 'off'}`
  if (to === 'folder' && word === 'reset') {
    await changeSettings($, { drop: 'all' })
    return `${where} follows all folders again · ${session()}`
  }
  // the interval as the menu takes it: 1 to 55 minutes, a unit or none, or auto. Out of range it changes nothing and
  // says why, as the menu does: the setting holds what was typed or nothing
  const isMinutes = word !== undefined && (word === 'auto' || /^\d/.test(word))
  const interval = !isMinutes ? undefined : word === 'auto' ? 'auto' : parseMinutes(word)
  if (isMinutes && interval === undefined) return `nothing changed: Beat after idle takes ${parseMinutes.min}–${parseMinutes.max} minutes, or auto, not "${word}"`
  const wasOn = rt.s.enabled
  if (word !== 'on' && word !== 'off' && !isMinutes) {
    if (to === 'global') return `${where}: ${listed({ defaultOn: rt.global.defaultOn, interval: rt.global.interval })} · usage: /cachebeat global on|off|<minutes>|auto`
    return `${where}: ${Object.keys(rt.own).length ? listed(rt.own) : 'follows all folders'} · usage: /cachebeat local on|off|<minutes>|auto|reset`
  }
  const patch: Partial<BeatSettings> = interval !== undefined ? { interval } : { defaultOn: word === 'on' }
  if (word === 'off') {
    await setSettings($, patch, to)
    if (rt.s.enabled) await stop($)
  } else await turnOn($, () => setSettings($, patch, to))
  const key = isMinutes ? 'interval' : 'defaultOn'
  // what this folder sets for itself, that a change for all folders doesn't reach here
  const kept = to === 'global' && rt.own[key] !== undefined ? ` · this folder keeps ${shown(rowOf(key)!.row, rt.own[key]!, rt.cfg)}` : ''
  // this session as it now is: `now` where the command turned it on or off, its interval unless it's the one just saved
  const now = rt.s.enabled === wasOn ? '' : 'now '
  const sameInterval = isMinutes && rt.cfg.interval === interval // not when this folder keeps its own
  const state = rt.s.enabled ? `${now}on${sameInterval ? '' : `, ${every()}`}` : `${now}off`
  const saved = interval === 'auto' ? `auto, every ${fmt(AUTO[lifetime()] * MIN)} idle` : `every ${interval}m idle`
  return `${where}: ${isMinutes ? saved : `new sessions start ${word}`}${kept} · this session: ${state}`
}

/** `/cachebeat guard on|off`: this session's own Cold guard, over the setting's; bare, how it stands. */
async function guardCommand($: EngineInterface, word: string | undefined) {
  if (word === 'on' || word === 'off') {
    rt.s.guard = word === 'on'
    await save($)
    return `this session: Cold guard ${word}`
  }
  await syncSettings($)
  const from = rt.s.guard !== null ? 'this session' : rt.own.coldGuard !== undefined ? 'this folder' : 'all folders'
  return `Cold guard ${rt.s.guard ?? rt.cfg.coldGuard ? 'on' : 'off'} (${from}) · usage: /cachebeat guard on|off`
}

const OPENED = 'settings opened'
const USAGE = 'usage: on, off, a time like 2h, now, guard on|off, stats, settings · global or local: on, off, minutes, auto · local reset'

/** `/cachebeat` and its words. */
export function commandHooks(on: On) {
  // typed over a running turn, the command runs at once but its reply is drawn only when the turn ends: the toast says it was taken.
  // The settings pane opens at once and is feedback enough; it holds toasts, so this one would show only after the pane closes
  on('command.run', { command: 'cachebeat' }, async ($, e, next) => {
    const r = await next(e)
    if (rt.busy && r.text && r.text !== OPENED) $.ui.toast(`cachebeat: ${r.text}`)
    return r
  })

  on('command.run', { command: 'cachebeat' }, async ($, e) => {
    await readTtl($) // what `auto` comes to, for the answer
    const words = e.args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (words[0] === 'settings' || words[0] === 'config') {
      await openSettings($)
      return { text: OPENED }
    }
    if (words[0] === 'stats') {
      rt.others = null // read afresh
      if (!rt.busy && e.origin.kind === 'composer') await openSettings($, 'stats')
      return { text: statsText(await statsFacts($)) }
    }
    if (words[0] === 'now') return { text: await beatNow($) }
    if (words[0] === 'guard') return { text: await guardCommand($, words[1]) }
    if (words[0] === 'global' || words[0] === 'local') return { text: await scoped($, words[0] === 'local' ? 'folder' : 'global', words[1]) }
    if (words[0] === 'off') return { text: `this session: ${rt.s.enabled ? await stop($) : 'already off'}` }
    // `on` (no time limit), a keep-alive time (`2h`, `1h 30m`), or both
    const rest = words[0] === 'on' ? words.slice(1) : words
    if (words[0] === 'on' && !rest.length) return { text: withCloud(`this session: ${await turnOn($, undefined, null)}`) }
    const asked = rest.join('')
    if (/^\d/.test(asked)) {
      // a number alone was the interval of this session, before the interval became a setting: it changes nothing now
      if (/^\d+$/.test(asked)) {
        const minutes = parseMinutes(asked)
        const interval = minutes === undefined ? `/cachebeat global <${parseMinutes.min}–${parseMinutes.max}>` : `/cachebeat global ${minutes}`
        return { text: `nothing changed: add a unit, like 30m · interval: ${interval}` }
      }
      const keep = parseDuration(asked)
      if (keep === undefined) return { text: `nothing changed: /cachebeat takes a time from 5m to 48h with its unit, like 30m, 2h or 1h30m, not "${rest.join(' ')}".` }
      return { text: withCloud(`this session: ${await turnOn($, undefined, keep)}`) }
    }
    if (words.length) return { text: USAGE }
    // the pane opens on Status, and the line is the answer all the same: the transcript keeps it, and so do a remote client, a -p
    // run and the toast of a command typed mid-turn. Mid-turn the pane stays shut: it holds toasts, and the line is the feedback.
    // Nor does one open for a command that isn't the person's at this terminal (a Remote Control client, a -p run): no one is at its keys
    if (!rt.busy && e.origin.kind === 'composer') await openSettings($, 'summary')
    // the cache as it stands, on or off: what a message sent now would find
    const view = await cacheNow($)
    const cache = view.state === 'warm' ? ` · cache warm, ${fmt(view.expiresAt! - view.at)} left` : view.state === 'cold' ? ` · cache ${coldText(view)}`
      : view.lastWarm !== null ? ` · cache last read ${fmt(view.at - view.lastWarm)} ago, its lifetime not known yet` : ''
    if (!rt.s.enabled) return { text: withCloud(`off${cache}`) }
    const now = await $.clock.now()
    const at = rt.s.nextAt
    const ms = at === null ? undefined : Math.max(0, at - now)
    const from = intervalFrom()
    const source = from === 'all folders' ? '' : ` (this ${from}'s)`
    const left = rt.s.keepUntil === null ? '' : ` · ${keepLeft(rt.s.keepUntil, now)}`
    const upcoming = rt.s.keepUntil !== null && rt.s.keepUntil <= now ? '' : ` · ${when(ms)}` // past the time, no beat is coming
    return { text: withCloud(`on, ${every()}${source}${left} · ${rt.s.beats} beat${rt.s.beats === 1 ? '' : 's'}${upcoming}${cache}`) }
  })
}
