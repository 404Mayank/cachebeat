// The Status page's rows: pure, from the figures `state` reports. No `$`, no imports but the formatters and a pause's reason.
import { durationText, floored, fmt, minutesText, plural, tokens } from './settings'
import { FIRST_TURN } from './runtime'

/** The figures the page draws: what `state`'s `cache`, `session` and `context` sections and its settings report. */
export type StatusFacts = {
  cache: {
    state: 'warm' | 'cold' | 'unknown'
    ttl: '5m' | '1h' | 'unknown'
    lastReadMinutesAgo: number | null
    leftMs: number | null // while warm
    coldForMinutes: number | null
    coldBecause: 'time' | 'model' | null
    contextTokens: number | null
    recacheInputTokens: number | null
    missCause?: string | null // Claude Code's likely cause of the latest miss, in a few words; null before one
  }
  session: {
    enabled: boolean
    intervalMinutes: number
    intervalFrom: string
    keepAliveLeftMs: number | null
    beats: number
    lastBeatReadTokens: number | null
    lastBeatWrittenTokens: number | null
    nextBeat: string | null
    skipping: string | null
    paused: string | null
    coldGuard: boolean
    coldGuardFrom: string
    coldGuardAgentMessages: boolean
    usageLimits: readonly { kind: string; percentUsed: number }[]
  }
  lastMessageMinutesAgo: number | null
  coldGuardTokens: number
  stopAtUsage: number
}

/** A usage window as `stop()` names it in its message: five_hour is five-hour. */
export const usageName = (kind: string) => kind.replace('_', '-')

/** Whole minutes as words (an age, floored); under a minute says so. */
const span = (m: number) => (m < 1 ? 'under 1m' : durationText(m))

function cacheRow(c: StatusFacts['cache']) {
  const life = c.ttl === 'unknown' ? 'lifetime not known yet' : `${c.ttl} lifetime`
  if (c.state === 'unknown' && c.lastReadMinutesAgo !== null) return `may have lapsed (${life}, last read ${span(c.lastReadMinutesAgo)} ago)`
  if (c.state === 'unknown') return `nothing cached yet (${life})`
  const read = `last read ${span(c.lastReadMinutesAgo ?? 0)} ago`
  if (c.state === 'cold') return `${c.coldBecause === 'model' ? 'cold since the model changed' : `cold for ${span(c.coldForMinutes ?? 0)}`} (${life}, ${read})`
  return `warm, ${floored(c.leftMs ?? 0)} left (${life}, ${read})` // what matters first: a narrow pane cuts the end
}

function sizeRow(c: StatusFacts['cache']) {
  if (c.contextTokens === null) return 'not counted yet'
  return `${tokens(c.contextTokens)} tokens`
}

export function beatingRow(s: StatusFacts['session']) {
  if (!s.enabled) return 'off'
  const source = s.intervalFrom === 'auto' ? ' (auto)' : s.intervalFrom === 'all folders' ? '' : ` (this ${s.intervalFrom}'s)`
  const parts = ['on']
  if (s.skipping) parts.push(`beats skip · ${s.skipping}`)
  else if (s.paused === FIRST_TURN) parts.push('beats start after your next message')
  else if (s.paused) parts.push(`beats wait for your next message · ${s.paused}`)
  else if (s.nextBeat === 'none needed') parts.push('no beat needed')
  else if (s.nextBeat) parts.push(s.nextBeat.startsWith('in ') ? `next ${s.nextBeat}` : `next beat ${s.nextBeat}`)
  if (s.keepAliveLeftMs !== null) parts.push(s.keepAliveLeftMs <= 0 ? "time's up" : `${fmt(s.keepAliveLeftMs)} left`)
  // the interval last: a narrow pane cuts a row's end (120 columns leave 34 cells), and what is due matters more
  parts.push(`every ${minutesText(s.intervalMinutes)}${source}`)
  return parts.join(' · ')
}

function sessionRow(s: StatusFacts['session']) {
  if (s.beats === 0) return 'no beats yet'
  const last = s.lastBeatReadTokens === null ? '' : ` · the last read ${tokens(s.lastBeatReadTokens)}, wrote ${tokens(s.lastBeatWrittenTokens ?? 0)}`
  return `${plural(s.beats, 'beat')}${last}`
}

function guardRow(f: StatusFacts) {
  const { coldGuard, coldGuardFrom, coldGuardAgentMessages } = f.session
  const own = coldGuardFrom === 'session' ? ' · this session' : ''
  return coldGuard ? `on${own} · asks from ${tokens(f.coldGuardTokens)} tokens` : `off${coldGuardAgentMessages ? ' for your messages' : ''}${own}`
}

/** Where beats end on usage: they stop at a cutoff under 100%, and wait once a limit is used up, whatever the cutoff. Short: a narrow pane cuts a row's end. */
const usageEnd = (stopAt: number) => (stopAt < 100 ? `stop ${stopAt}%, wait 100%` : 'wait 100%')

/** The page's rows, label and value, the most useful first: a short window cuts the last. Usage only where the account reports limits. */
export function statusRows(f: StatusFacts): { label: string; value: string }[] {
  const limits = f.session.usageLimits
  return [
    { label: 'Cache', value: cacheRow(f.cache) },
    ...(f.cache.missCause ? [{ label: 'Last miss', value: f.cache.missCause }] : []),
    { label: 'Beating', value: beatingRow(f.session) },
    { label: 'Size', value: sizeRow(f.cache) },
    { label: 'Cold guard', value: guardRow(f) },
    ...(limits.length ? [{ label: 'Usage', value: `${limits.map(l => `${usageName(l.kind)} ${Math.round(l.percentUsed)}%`).join(' · ')} · ${usageEnd(f.stopAtUsage)}` }] : []),
    { label: 'This session', value: sessionRow(f.session) },
    { label: 'Last message', value: f.lastMessageMinutesAgo === null ? 'none yet' : `${span(f.lastMessageMinutesAgo)} ago` },
  ]
}

/** One line, under the pane's 76 cells: the page, its rows and this note, and the footer make 11 rows, which a 40-row terminal shows. */
export const STATUS_NOTE = 'Warm or cold: judged by the last read; only the next request confirms it.'
