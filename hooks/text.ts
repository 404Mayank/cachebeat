// Words more than one part says the same way: times of day, the time left and to the next beat, where the interval comes from.
import { fmt } from './settings'
import { rt } from './runtime'

/** A time of day, with the weekday when it isn't `now`'s day: `4:30 PM`, `Thu 4:30 PM`. */
export const clockText = (at: number, now: number) => {
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (new Date(at).toDateString() === new Date(now).toDateString()) return time
  return `${new Date(at).toLocaleDateString([], { weekday: 'short' })} ${time}`
}

/**
 * The keep-alive time left in words, rounded up like the time to the next beat: it counts down to the end, so a time just
 * set reads as asked (`/cachebeat 10m`, then `10m left`), not a minute less a second later. Past it, that it is up (a turn
 * still running ends it at its own end). The cache's own time left is rounded down instead, as it must never say more warmth.
 */
export const keepLeft = (keepUntil: number, now: number) => (keepUntil > now ? `${fmt(keepUntil - now)} left` : rt.busy ? "time's up · ends after this turn" : "time's up")

/**
 * The time to the next beat in words, so a deadline that has passed reads the same everywhere. Rounded up: it counts down to
 * the beat itself, which comes as it reads `due now`, and right after a turn it reads the interval, not a minute less.
 */
export const untilNext = (ms: number) => (ms <= 0 ? 'due now' : `in ${fmt(ms)}`)
/** A conversation with nothing cached and no message yet waits for its first; one whose message cached nothing, its next. */
export const firstOrNext = () => (rt.s.lastWarm === null && rt.s.turns === 0 && rt.s.lastReal === null && rt.s.paused === null ? 'first' : 'next') // a resumed one has messages
/** A cloud session woken from its pause, or continued in a new process: beats stopped with it. */
export const PAUSED_WITH = 'paused with the session'

/** Where the interval comes from: this folder's own, or the settings for all folders. */
export const intervalFrom = () => (rt.own.interval !== undefined ? 'folder' : 'all folders')

/** Where the paths of folders are shown cut to, in answers and in the menu alike. */
export const PATH = 24

/** A time of day as `/cachebeat until` and the set tool's `keepAliveUntil` take it. */
export type ClockTime = { hour: number; minute: number }

/**
 * A clock time, strictly: `5pm`, `5:30pm`, `5:30 pm`, `12am` (midnight), `12pm` (noon), or 24-hour `17:30`, `0:05`, any
 * case. Anything else, ambiguous or not a time (`5`, `5:7`, `25:00`, `13pm`, `tomorrow`), is undefined.
 */
export function parseClock(text: string): ClockTime | undefined {
  const t = text.trim().toLowerCase().replace(/\s+/g, ' ')
  const twelve = /^(\d{1,2})(?::(\d{2}))? ?(am|pm)$/.exec(t)
  if (twelve) {
    const h = Number(twelve[1])
    const m = twelve[2] === undefined ? 0 : Number(twelve[2])
    if (h < 1 || h > 12 || m > 59) return undefined
    return { hour: (h % 12) + (twelve[3] === 'pm' ? 12 : 0), minute: m }
  }
  const day = /^(\d{1,2}):(\d{2})$/.exec(t)
  if (!day) return undefined
  const h = Number(day[1])
  const m = Number(day[2])
  return h > 23 || m > 59 ? undefined : { hour: h, minute: m }
}

/**
 * The next time `at` comes, from `now`, by the local calendar: today, or tomorrow once today's has passed. Set through
 * the local Date, so a daylight-saving change between now and then is the clock's, not a fixed 24 hours.
 */
export function nextClock(at: ClockTime, now: number) {
  const d = new Date(now)
  d.setHours(at.hour, at.minute, 0, 0)
  if (d.getTime() <= now) {
    d.setDate(d.getDate() + 1)
    d.setHours(at.hour, at.minute, 0, 0)
  }
  return d.getTime()
}
