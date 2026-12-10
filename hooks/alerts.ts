// How cachebeat tells the person what it did, as the Alerts settings say: a line, a toast, both or neither.
import type { EngineInterface } from 'claude-code'
import type { Alert } from '../types'
import { rt } from './runtime'

/**
 * Lets `job` run on with nothing awaiting it (a timer's callback, a redraw, a pane action): a failure is logged rather
 * than left unhandled. `to` is where: the debug log (the default, `label` naming the job there) for work whose failure
 * was never shown, or the transcript, as a timer's job (the resume line, a /model switch back) has always said its own.
 */
export function fireAndForget($: EngineInterface, job: Promise<unknown>, label?: string, to: 'debug' | 'transcript' = 'debug') {
  job.catch(err => {
    const why = err instanceof Error ? err.message : String(err)
    // Claude Code leads every line of a plugin's with its name, in the transcript and the debug log alike
    if (to === 'transcript') $.ui.log(why)
    else $.ui.log(`${label ? `${label}: ` : ''}${why}`, { to: 'debug' })
  })
}

export const logs = (how: Alert) => how === 'log' || how === 'both'
export const toasts = (how: Alert) => how === 'toast' || how === 'both'

/** What changes the beats on their own (a stop, an interval the cache's lifetime moved), told as On stop says. */
export function announce($: EngineInterface, text: string) {
  if (logs(rt.cfg.onStop)) $.ui.log(text)
  if (toasts(rt.cfg.onStop)) $.ui.toast(`cachebeat ${text}`)
}

/** What cachebeat does along the way that is neither a beat nor a stop (a wait, a skip, a new model's cache), told as Notices says. */
export function tell($: EngineInterface, text: string) {
  if (logs(rt.cfg.notices)) $.ui.log(text)
  if (toasts(rt.cfg.notices)) $.ui.toast(text.startsWith('♥') ? text : `cachebeat ${text}`) // a heart's line reads as a beat's toast does
}

/**
 * Something the person asked for failed (a setting not saved): said in the transcript whatever Notices says, since they
 * asked for it and would otherwise think it done. A transcript line goes to the debug log (`claude --debug`) too.
 */
export function fault($: EngineInterface, text: string) {
  $.ui.log(text)
}
