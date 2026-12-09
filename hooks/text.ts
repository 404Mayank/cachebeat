// Words more than one part says the same way: times of day, the time left and to the next beat, where the interval comes from.
import { fmt } from './settings'
import { rt } from './runtime'

/** A time of day, with the weekday when it isn't `now`'s day: `4:30 PM`, `Thu 4:30 PM`. */
export const clockText = (at: number, now: number) => {
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (new Date(at).toDateString() === new Date(now).toDateString()) return time
  return `${new Date(at).toLocaleDateString([], { weekday: 'short' })} ${time}`
}

/** The keep-alive time left in words; past it, that it is up (a turn still running ends it at its own end). */
export const keepLeft = (keepUntil: number, now: number) => (keepUntil > now ? `${fmt(keepUntil - now)} left` : rt.busy ? "time's up · ends after this turn" : "time's up")

/** The time to the next beat in words, so a deadline that has passed reads the same everywhere. */
export const untilNext = (ms: number) => (ms <= 0 ? 'due now' : `in ${fmt(ms)}`)
/** A conversation with nothing cached and no message yet waits for its first; one whose message cached nothing, its next. */
export const firstOrNext = () => (rt.s.lastWarm === null && rt.s.turns === 0 && rt.s.lastReal === null && rt.s.paused === null ? 'first' : 'next') // a resumed one has messages
/** A cloud session woken from its pause, or continued in a new process: beats stopped with it. */
export const PAUSED_WITH = 'paused with the session'

/** Where the interval comes from: this folder's own, or the settings for all folders. */
export const intervalFrom = () => (rt.own.interval !== undefined ? 'folder' : 'all folders')

/** Where the paths of folders are shown cut to, in answers and in the menu alike. */
export const PATH = 24
