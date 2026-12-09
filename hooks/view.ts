// What the drawings read and the clocks that move them: the turn line's text, the heart's pulse, and the animation
// tickers. No drawing happens here: render.tsx and paneController.tsx draw from these.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { Pulse } from '../types'
import { fireAndForget } from './alerts'
import { variant } from './animations'
import { statusText } from './pane'
import { frameMs, lookOf } from './settings'
import { COLD, rt } from './runtime'
import { keepLeft, untilNext } from './text'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const pulse = atom({ plugin: 'cachebeat', key: 'pulse' } as const, 'hidden' as Pulse)
const frameAtom = atom({ plugin: 'cachebeat', key: 'frame' } as const, 0)
const lineFrameAtom = atom({ plugin: 'cachebeat', key: 'lineFrame' } as const, 0)
const lineAtom = atom({ plugin: 'cachebeat', key: 'line' } as const, '')
const tickAtom = atom({ plugin: 'cachebeat', key: 'tick' } as const, 0)

/** The animation clocks restart at the settings' speed, or stay stopped, as the next drawing finds them. */
export function restartClocks($: EngineInterface) {
  stopClocks()
  stopPaneTicker()
  fireAndForget($, update($, frameAtom, f => f + 1), 'redraw')
  fireAndForget($, update($, lineFrameAtom, f => f + 1), 'redraw')
  fireAndForget($, update($, tickAtom, t => t + 1), 'redraw')
}

/** The status line under the latest turn's closing row, or '' while there is nothing to say. */
export async function refreshLine($: EngineInterface) {
  let text = ''
  if (rt.s.enabled && rt.s.small) text = `♡ beats skip · ${rt.s.small}`
  else if (rt.s.enabled && rt.s.paused === COLD) text = '♡ cache went cold · beats start again on your next message'
  else if (rt.s.enabled && rt.s.paused) text = rt.s.beats > 0 ? `${statusText(rt.cfg, rt.s.beats, rt.s.lastRead, null)} · waits for your next turn` : '♡ beats wait for your next turn'
  else if (rt.s.enabled || rt.s.beats > 0) {
    let next: string | null = null
    let left: string | null = null
    const at = rt.s.nextAt
    if (rt.s.enabled && (at !== null || rt.s.keepUntil !== null)) {
      const now = await $.clock.now()
      // past the keep-alive time, no beat is coming
      if (at !== null && (rt.s.keepUntil === null || rt.s.keepUntil > now)) next = untilNext(at - now)
      if (rt.s.keepUntil !== null) left = keepLeft(rt.s.keepUntil, now)
    }
    text = statusText(rt.cfg, rt.s.beats, rt.s.lastRead, next, left)
  }
  if (text !== (await read($, lineAtom))) await update($, lineAtom, () => text)
}

/** The prompt heart's animation clock: runs while the hint row draws the heart beating. */
export function animate($: EngineInterface) {
  if (rt.ticker) return
  const ms = frameMs(lookOf(rt.cfg, 'heart'))
  const perSecond = Math.round(1000 / ms)
  rt.ticker = $.clock.every(ms, () => {
    rt.frame++
    if (rt.blast >= 0 && ++rt.blast >= variant(rt.cfg.variant).blast.length) rt.blast = -1
    fireAndForget($, update($, frameAtom, () => rt.frame), 'heart frame')
    if (rt.frame % perSecond === 0) fireAndForget($, refreshLine($), 'turn line') // the countdown, about once a second
  })
}

/** The turn line's animation clock, at the line's own speed: runs while the line is drawn moving. */
export function animateLine($: EngineInterface) {
  if (rt.lineTicker) return
  const ms = frameMs(lookOf(rt.cfg, 'line'))
  const perSecond = Math.round(1000 / ms)
  rt.lineTicker = $.clock.every(ms, () => {
    rt.lineFrame++
    fireAndForget($, update($, lineFrameAtom, () => rt.lineFrame), 'line frame')
    if (rt.lineFrame % perSecond === 0) fireAndForget($, refreshLine($), 'turn line')
  })
}

function stopClocks() {
  rt.ticker?.cancel()
  rt.ticker = undefined
  rt.lineTicker?.cancel()
  rt.lineTicker = undefined
}

export function setPulse($: EngineInterface, p: Pulse) {
  if (p !== 'armed') {
    stopClocks()
    rt.blast = -1
  }
  fireAndForget($, update($, pulse, () => p), 'pulse')
}

export function stopPaneTicker() {
  rt.paneTicker?.cancel()
  rt.paneTicker = undefined
  rt.paneEvery = 0
}
