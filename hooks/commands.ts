// `/cachebeat` and its words: what each does, and the line it answers with.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'
import type { BeatSettings, Mine } from '../types'
import { cut } from './pane'
import { accept, AUTO, droppable, floored, fmt, parseDuration, parseMinutes, rowOf, shown } from './settings'
import type { Value } from './settings'
import { MIN, RESUMED, rt } from './runtime'
import { statsText } from './stats'
import { label } from './tools'
import { beatNow } from './beat'
import { heardFromPerson } from './coldsend'
import { agentsAt, changeSettings, SettingsError, setSettings, syncSettings } from './config'
import type { Target } from './config'
import { openSettings } from './paneController'
import { save, statsFacts } from './records'
import { schedule, stop } from './scheduler'
import { clockText, firstOrNext, intervalFrom, keepLeft, nextClock, parseClock, PATH, PAUSED_WITH, untilNext } from './text'
import { idle, lifetime, readTtl } from './ttl'
import { cacheNow, coldText } from './warmth'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const cloudNoted = atom({ plugin: 'cachebeat', key: 'cloudNoted' } as const, false)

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

/** The cloud note's one line, once the whole note was said in this session. */
export const CLOUD_POINTER = 'cloud session: beats run only while this cloud machine is awake, which it stops being a few minutes after your last message'

/**
 * A line, with the cloud note under it in a cloud session: in full the first time this session says it, then one line,
 * as five lines under every answer would bury it. Kept in an atom, so a reload of the module doesn't say it again.
 */
async function withCloud($: EngineInterface, text: string) {
  if (!rt.isCloud) return text
  if (await read($, cloudNoted)) return `${text}\n${CLOUD_POINTER}`
  await update($, cloudNoted, () => true)
  return `${text}\n${cloudNote()}`
}

const when = (ms: number | undefined) =>
  rt.s.small ? `beats skip: ${rt.s.small}`
  : ms === undefined && rt.isCloud && rt.s.paused === RESUMED ? `${PAUSED_WITH} · starts after your next message`
  : ms === undefined ? (rt.stepping ? 'counts from when the request on its way was sent' : rt.busy ? 'starts after this turn' : rt.isCovered ? 'no beat needed' : `starts after your ${firstOrNext() === 'first' ? 'first' : 'next'} message`)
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

/** A command's answer; an error isn't echoed, as it names the word it didn't take. */
type Reply = { text: string; isError?: boolean }

/**
 * `/cachebeat global …` and `local …`: whether new sessions start on, saved for all folders or this one and applied
 * to this session too, or the interval, which changes only the interval.
 */
async function scoped($: EngineInterface, to: Target, word: string | undefined, isPerson: boolean): Promise<Reply> {
  await syncSettings($)
  const where = to === 'folder' ? here() : 'all folders'
  const session = () => `this session: ${rt.s.enabled ? `on, ${every()}` : 'off'}`
  const usage = to === 'global' ? 'usage: /cachebeat global on|off|<minutes>|auto' : 'usage: /cachebeat local on|off|<minutes>|auto|reset'
  if (to === 'folder' && word === 'reset') {
    // run by anyone but the person, it leaves what is theirs alone to change
    const drop = droppable(rt.own)
    const isAll = isPerson || drop.length === Object.keys(rt.own).length
    await changeSettings($, { drop: isAll ? 'all' : drop }, isPerson)
    return { text: `${where} follows all folders again${!isAll ? `, except ${listed(rt.own)}` : ''} · ${session()}` }
  }
  // the interval as the menu takes it: 1 to 55 minutes, a unit or none, or auto. Out of range it changes nothing and
  // says why, as the menu does: the setting holds what was typed or nothing
  const isMinutes = word !== undefined && (word === 'auto' || /^\d/.test(word))
  const interval = !isMinutes ? undefined : word === 'auto' ? 'auto' : parseMinutes(word)
  if (isMinutes && interval === undefined) return { text: `nothing changed: Beat after idle takes ${parseMinutes.min}–${parseMinutes.max} minutes, or auto, not "${word}"`, isError: true }
  const wasOn = rt.s.enabled
  if (word === undefined) {
    if (to === 'global') return { text: `${where}: ${listed({ defaultOn: rt.global.defaultOn, interval: rt.global.interval })} · ${usage}` }
    return { text: `${where}: ${Object.keys(rt.own).length ? listed(rt.own) : 'follows all folders'} · ${usage}` }
  }
  if (word !== 'on' && word !== 'off' && !isMinutes) return { text: `didn't understand "${word}" · ${usage}`, isError: true }
  const patch: Partial<BeatSettings> = interval !== undefined ? { interval } : { defaultOn: word === 'on' }
  // the interval is a setting alone: it moves this session's beats if it beats, and turns nothing on
  if (word === 'off' || isMinutes) {
    await setSettings($, patch, to, isPerson)
    if (word === 'off' && rt.s.enabled) await stop($)
  } else await turnOn($, () => setSettings($, patch, to, isPerson))
  const key = isMinutes ? 'interval' : 'defaultOn'
  // what this folder sets for itself, that a change for all folders doesn't reach here
  const kept = to === 'global' && rt.own[key] !== undefined ? ` · this folder keeps ${shown(rowOf(key)!.row, rt.own[key]!, rt.cfg)}` : ''
  // this session as it now is: `now` where the command turned it on or off, its interval unless it's the one just saved
  const now = rt.s.enabled === wasOn ? '' : 'now '
  const sameInterval = isMinutes && rt.cfg.interval === interval // not when this folder keeps its own
  const state = rt.s.enabled ? `${now}on${sameInterval ? '' : `, ${every()}`}` : `${now}off`
  const saved = interval === 'auto' ? `auto, every ${fmt(AUTO[lifetime()] * MIN)} idle` : `every ${interval}m idle`
  return { text: `${where}: ${isMinutes ? saved : `new sessions start ${word}`}${kept} · this session: ${state}` }
}

/** Sets one of what the person has for this session alone (`Mine`), or with undefined drops it, so the setting applies again. */
async function setMine($: EngineInterface, key: keyof Mine, value: Value | undefined) {
  const { [key]: _, ...rest } = rt.s.mine
  rt.s.mine = value === undefined ? rest : { ...rest, [key]: value }
  await save($)
}

/** One of those as it applies here, and where from: `don't send (this folder)`. */
function mineText(key: keyof Mine) {
  const from = rt.s.mine[key] !== undefined ? 'this session' : rt.own[key] !== undefined ? 'this folder' : 'all folders'
  return `${shown(rowOf(key)!.row, rt.s.mine[key] ?? rt.cfg[key], rt.cfg)} (${from})`
}

const THEIRS = 'nothing changed: only the user changes this, by typing it or in /cachebeat settings › Limits'

/**
 * `/cachebeat guard on|off`: this session's own Cold guard, over the setting's, and `guard agents on|off`, that for other
 * sessions' messages alone; `reset` follows the settings again; bare, how they stand. Run by anyone but the person,
 * `on` and `off` cover the messages typed here alone, as `set` does.
 */
async function guardCommand($: EngineInterface, words: string[], isPerson: boolean): Promise<Reply> {
  const usage = 'usage: /cachebeat guard on|off|reset · guard agents on|off|reset'
  const [first, second, ...more] = words
  const isAgents = first === 'agents'
  const word = isAgents ? second : first
  const extra = isAgents ? more.length > 0 : second !== undefined
  if (word !== undefined && (extra || !['on', 'off', 'reset'].includes(word))) return { text: `didn't understand "${words.join(' ')}" · ${usage}`, isError: true }
  if (word !== undefined && isAgents) {
    if (!isPerson) return { text: THEIRS, isError: true }
    await syncSettings($)
    await setMine($, 'coldGuardAgents', word === 'reset' ? undefined : word === 'on')
    return { text: `this session: Cold guard for agent messages ${mineText('coldGuardAgents')}` }
  }
  if (word !== undefined) {
    rt.s.guard = word === 'reset' ? null : word === 'on'
    if (isPerson) await setMine($, 'coldGuard', rt.s.guard ?? undefined)
    else await save($)
    if (word === 'reset') await syncSettings($)
    return { text: `this session: Cold guard ${word === 'reset' ? `as the settings say, ${rt.cfg.coldGuard ? 'on' : 'off'}` : word}` }
  }
  await syncSettings($)
  const from = rt.s.guard !== null ? 'this session' : rt.own.coldGuard !== undefined ? 'this folder' : 'all folders'
  // another session goes by what the person set alone: a switch Claude made covers what is typed
  const agents = rt.s.mine.coldGuard ?? agentsAt('folder').coldGuard ? mineText('coldGuardAgents') : 'off, with Cold guard'
  return { text: `Cold guard ${rt.s.guard ?? rt.cfg.coldGuard ? 'on' : 'off'} (${from}) · agent messages ${agents} · ${usage}` }
}

/** `/cachebeat sending`'s words for what an agent's message to a cold session does. */
const SENDS = { ask: 'ask', decide: 'decide', never: 'never', always: 'send' } as const
const NO_ANSWERS = ['drop', 'decide', 'send']

/** `/cachebeat sending …`: what this session does when an agent here messages a cold session, over the settings. The person's alone. */
async function sendingCommand($: EngineInterface, words: string[], isPerson: boolean): Promise<Reply> {
  const usage = 'usage: /cachebeat sending ask|decide|never|always|reset · sending wait 5m|reset · sending unanswered drop|decide|send|reset'
  await syncSettings($)
  const stands = () => {
    const at = `Sending to a cold session: ${mineText('coldSend')}`
    return (rt.s.mine.coldSend ?? rt.cfg.coldSend) !== 'ask' ? at : `${at} · wait for me ${mineText('coldSendWait')} · if I don't answer ${mineText('coldSendUnanswered')}`
  }
  if (!words.length) return { text: `${stands()} · ${usage}` }
  if (!isPerson) return { text: THEIRS, isError: true }
  const [first, ...rest] = words
  const word = rest.join('')
  if (first === 'reset' && !rest.length) for (const key of ['coldSend', 'coldSendWait', 'coldSendUnanswered'] as const) await setMine($, key, undefined)
  else if (first === 'wait' && word) {
    const wait = word === 'reset' ? undefined : accept('coldSendWait', word)
    if (word !== 'reset' && wait === undefined) return { text: `nothing changed: wait takes 1 to 15 minutes, like 5m, not "${rest.join(' ')}"`, isError: true }
    await setMine($, 'coldSendWait', wait)
  } else if (first === 'unanswered' && (word === 'reset' || NO_ANSWERS.includes(word))) await setMine($, 'coldSendUnanswered', word === 'reset' ? undefined : word)
  else if (!rest.length && Object.hasOwn(SENDS, first!)) await setMine($, 'coldSend', SENDS[first as keyof typeof SENDS])
  else return { text: `didn't understand "${words.join(' ')}" · ${usage}`, isError: true }
  return { text: `this session: ${stands()}` }
}

const OPENED = 'settings opened'

/** `/cachebeat help`: every word, with an example each. */
export const HELP = [
  'commands, each after /cachebeat:',
  '  (nothing), status   on or off here, the cache, the next beat',
  "  on | off            this session's beats, with no time limit",
  '  2h                  keep it warm 2 hours, then off (5m to 48h: 45m, 1h30m)',
  '  until 5pm           keep it warm until then (5pm, 5:30pm, 17:30)',
  '  now                 beat right away',
  '  guard on | off      the cold guard, for this session',
  "  sending never       agents here can't wake a cold session (or ask, always)",
  '  guard agents off    let other sessions wake this one while it is cold',
  '  global on | off     new sessions start on or off, in all folders',
  '  global 30           beat after 30 minutes idle, in all folders (or auto)',
  '  local …             the same for this folder alone; local reset drops it',
  '  stats | settings    the last 30 days | the menu',
  'Or ask Claude in your own words: "keep the cache warm while I\'m at lunch".',
].join('\n')

/** The words `/cachebeat until` takes, for its refusal. */
const CLOCKS = 'takes 5pm, 5:30pm, 5:30 pm or 17:30'

/** What a command with words does, before its echo. */
async function answer($: EngineInterface, words: string[], isPerson: boolean): Promise<Reply> {
  if (words[0] === 'help') return { text: HELP }
  if (words[0] === 'now') return { text: await beatNow($) }
  if (words[0] === 'guard') return guardCommand($, words.slice(1), isPerson)
  if (words[0] === 'sending') return sendingCommand($, words.slice(1), isPerson)
  if (words[0] === 'global' || words[0] === 'local') return scoped($, words[0] === 'local' ? 'folder' : 'global', words.slice(1).join(' ') || undefined, isPerson)
  if (words[0] === 'off') return { text: `this session: ${rt.s.enabled ? await stop($) : 'already off'}` }
  if (words[0] === 'until') {
    const asked = words.slice(1).join(' ')
    const at = parseClock(asked)
    if (!at) return { text: `nothing changed: ${asked ? `didn't understand "${asked}" as a time` : 'until needs a time'} · /cachebeat until ${CLOCKS}`, isError: true }
    const now = await $.clock.now()
    const ms = nextClock(at, now) - now
    if (ms < parseDuration.min * MIN) return { text: `nothing changed: ${clockText(now + ms, now)} is under ${parseDuration.min} minutes away`, isError: true }
    return { text: await withCloud($, `this session: ${await turnOn($, undefined, ms / MIN)}`) }
  }
  // `on` (no time limit), a keep-alive time (`2h`, `1h 30m`), or both
  const rest = words[0] === 'on' ? words.slice(1) : words
  if (words[0] === 'on' && !rest.length) return { text: await withCloud($, `this session: ${await turnOn($, undefined, null)}`) }
  const asked = rest.join('')
  if (!/^\d/.test(asked)) return { text: `didn't understand "${rest[0]}" · /cachebeat help lists the commands`, isError: true }
  // a number alone was the interval of this session, before the interval became a setting: it changes nothing now
  if (/^\d+$/.test(asked)) {
    const minutes = parseMinutes(asked)
    const interval = minutes === undefined ? `/cachebeat global <${parseMinutes.min}–${parseMinutes.max}>` : `/cachebeat global ${minutes}`
    return { text: `nothing changed: "${asked}" needs a unit, like ${asked}m · for the interval: ${interval}`, isError: true }
  }
  const keep = parseDuration(asked)
  if (keep === undefined) return { text: `nothing changed: didn't understand "${rest.join(' ')}" · /cachebeat takes a time from 5m to 48h with its unit, like 30m, 2h or 1h30m`, isError: true }
  return { text: await withCloud($, `this session: ${await turnOn($, undefined, keep)}`) }
}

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
    // typed at this terminal, or sent from the person's own Remote Control client: a plugin can run a command too
    const isPerson = e.origin.kind === 'composer' || e.origin.kind === 'bridge'
    if (isPerson) heardFromPerson()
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
    if (words.length && !(words[0] === 'status' && words.length === 1)) {
      // the transcript shows the command without its words (`❯ /cachebeat`): an answer starts with what it understood
      // a save the store refused is said in the transcript already: the answer says it too, rather than nothing
      const r = await answer($, words, isPerson).catch((err: unknown) => {
        if (err instanceof SettingsError) return { text: err.message, isError: true }
        throw err
      })
      return { text: r.isError || words[0] === 'help' ? r.text : `${words.join(' ')} → ${r.text}` }
    }
    // the pane opens on Status, and the line is the answer all the same: the transcript keeps it, and so do a remote client, a -p
    // run and the toast of a command typed mid-turn. Mid-turn the pane stays shut: it holds toasts, and the line is the feedback.
    // Nor does one open for a command that isn't the person's at this terminal (a Remote Control client, a -p run): no one is at its keys
    if (!rt.busy && e.origin.kind === 'composer') await openSettings($, 'summary')
    // the cache as it stands, on or off: what a message sent now would find
    const view = await cacheNow($)
    const cache = view.state === 'warm' ? ` · cache warm, ${floored(view.expiresAt! - view.at)} left` : view.state === 'cold' ? ` · cache ${coldText(view)}`
      : view.lastWarm !== null ? ` · cache last read ${floored(view.at - view.lastWarm)} ago, its lifetime not known yet` : ''
    if (!rt.s.enabled) return { text: await withCloud($, `off${cache}`) }
    const now = await $.clock.now()
    const at = rt.s.nextAt
    const ms = at === null ? undefined : Math.max(0, at - now)
    const from = intervalFrom()
    const source = from === 'all folders' ? '' : ` (this ${from}'s)`
    const left = rt.s.keepUntil === null ? '' : ` · ${keepLeft(rt.s.keepUntil, now)}`
    const upcoming = rt.s.keepUntil !== null && rt.s.keepUntil <= now ? '' : ` · ${when(ms)}` // past the time, no beat is coming
    return { text: await withCloud($, `on, ${every()}${source}${left} · ${rt.s.beats} beat${rt.s.beats === 1 ? '' : 's'}${upcoming}${cache}`) }
  })
}
