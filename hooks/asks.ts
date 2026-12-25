// A question of the guard on messages between sessions, about a message held or a setting Claude would loosen: asked,
// timed from when it is drawn, and closed by itself. Claude Code draws one dialog at a time, so one can stand unseen
// behind another. The hooks in guard.ts on `AskUserQuestion` give each its `close` and call its `arm`.
import type { EngineInterface } from 'claude-code'
import { LEFT_BEHIND, MIN, rt } from './runtime'
import type { Target } from './peers'
import type { HeldAsk } from './runtime'

// why cachebeat closed its own question: the ask's rejection carries it, so none is taken for the person's Esc
const TIMED_OUT = 'unanswered: cachebeat closed the question'
const NOT_SEEN = 'never shown: cachebeat closed the question'
export const SETTLED = 'answered by an earlier question: cachebeat closed this one'

/** The longest a question stays on show on a five-minute cache: the agent's own cache ages while it waits for the answer. */
export const HELD_5M = 4 * MIN
/** How long a question may stand unseen behind another dialog before it is given up. */
const UNSEEN = 10 * MIN

/**
 * What came of a question: the person's answer, or why there is none. `esc`: they dismissed it. `unanswered`: its time ran
 * out on show, or Claude Code's auto-continue closed it. `unseen`: never drawn, or turned away before anyone saw it.
 * `nobody`: no dialog came up (`claude -p` has none). `settled`: an earlier answer covers it. `left`: the turn or the conversation is over.
 */
export type Came = { answer: string } | { none: 'esc' | 'unanswered' | 'unseen' | 'nobody' | 'settled' | 'left' }

/** Asks the person; `to` is the session a held message is for, null for no message. `isShown` in the answer: whether it was on show at all. */
export async function holdQuestion($: EngineInterface, text: string, ask: { options: string[]; header: string }, wait: number, to: Target | null, signal: AbortSignal): Promise<Came & { isShown: boolean }> {
  let timer: { cancel: () => void }
  const begin = () => {
    timer.cancel()
    timer = $.clock.after(wait, () => open.close?.(TIMED_OUT))
  }
  const open: HeldAsk = {
    text, close: null, afkMs: null, to, isShown: false,
    arm: () => {
      if (open.isShown) return
      open.isShown = true
      begin()
    },
  }
  // behind another of these questions its turn comes, as that one has a wait of its own
  const giveUp = () => {
    if (rt.held.some(other => other.isShown)) timer = $.clock.after(UNSEEN, giveUp)
    else open.close?.(NOT_SEEN)
  }
  timer = $.clock.after(UNSEEN, giveUp)
  rt.held.push(open)
  if (!rt.hasSurface) begin() // nothing here draws it: a host of the SDK shows it its own way, if at all
  const ended = (came: Came) => ({ ...came, isShown: open.isShown })
  try {
    const answer = await $.ui.ask(text, ask)
    open.isShown = true
    // closed by Claude Code's auto-continue with what was typed so far: they were still at it, and haven't answered
    return ended(signal.aborted ? { none: 'left' } : open.afkMs !== null ? { none: 'unanswered' } : { answer })
  } catch (err) {
    const why = String(err)
    if (why.includes(SETTLED)) return ended({ none: 'settled' })
    if (why.includes(LEFT_BEHIND) || signal.aborted) return ended({ none: 'left' })
    if (why.includes(NOT_SEEN)) return ended({ none: 'unseen' })
    if (why.includes(TIMED_OUT) || open.afkMs !== null) {
      open.isShown = true
      return ended({ none: 'unanswered' })
    }
    if (open.close === null) return ended({ none: 'nobody' })
    return ended({ none: open.isShown ? 'esc' : 'unseen' })
  } finally {
    timer.cancel()
    rt.held = rt.held.filter(other => other !== open)
  }
}

/** After one closed: those behind it that `isCovered` says it answers close too, and a typed message's behind them all begins its wait. */
export function passOn(isCovered: (ask: HeldAsk) => boolean) {
  for (const ask of rt.held) if (isCovered(ask)) ask.close?.(SETTLED)
  if (!rt.held.length) rt.asking?.arm()
}
