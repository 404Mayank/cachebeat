// What the drawings read and the clocks that move them: the turn line's text, the heart's pulse, and the animation
// tickers. No drawing happens here: render.tsx and paneController.tsx draw from these.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { Pulse } from '../types'
import { fireAndForget, tell } from './alerts'
import { variant } from './animations'
import { statusText } from './pane'
import { floored, frameMs, lookOf } from './settings'
import { COLD, FIRST_TURN, MIN, rt } from './runtime'
import type { Clock } from './runtime'
import { keepLeft, untilNext } from './text'
import { readTtl } from './ttl'
import { cacheNow } from './warmth'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const pulse = atom({ plugin: 'cachebeat', key: 'pulse' } as const, 'hidden' as Pulse)
const frameAtom = atom({ plugin: 'cachebeat', key: 'frame' } as const, 0)
const lineFrameAtom = atom({ plugin: 'cachebeat', key: 'lineFrame' } as const, 0)
const lineAtom = atom({ plugin: 'cachebeat', key: 'line' } as const, '')
const tickAtom = atom({ plugin: 'cachebeat', key: 'tick' } as const, 0)
const nudged = atom({ plugin: 'cachebeat', key: 'nudged' } as const, false)

/** The cooling hint's timer, and the cache expiry it is shown for: it shows through that one stretch, once a session. */
let hintTimer: Clock | undefined
let hintFor: number | null = null

/** How long before the cache goes cold the hint shows: five minutes of an hour's cache, two of five minutes'. */
const hintLead = (ttl: string) => (ttl === '5m' ? 2 : 5) * MIN

function stopHint() {
  hintTimer?.cancel()
  hintTimer = undefined
}

/**
 * With beating off, the hint the turn line shows once a session when the cache is a few minutes from going cold, on a
 * chat the cold guard would ask about: `♡ cache goes cold in 4m · /cachebeat on keeps it warm`. '' while there is none;
 * a timer brings the next look at it. With the turn line off it is told as Notices says, once.
 */
async function coolingHint($: EngineInterface): Promise<string> {
  // after a first turn's single request, turning beating on would keep nothing warm until the next message
  if (rt.s.enabled || !rt.cfg.coolHint || rt.isCloud || rt.busy || rt.s.paused === FIRST_TURN) {
    stopHint()
    hintFor = null
    return ''
  }
  await readTtl($) // the lifetime the cache is judged by, as it is now
  const view = await cacheNow($)
  const isShown = hintFor !== null && hintFor === view.expiresAt
  if (view.state !== 'warm' || view.expiresAt === null || view.contextTokens === null || view.contextTokens < rt.cfg.coldGuardTokens || (!isShown && await read($, nudged))) {
    stopHint()
    hintFor = null
    return ''
  }
  const left = view.expiresAt - view.at
  const until = left - hintLead(view.ttl)
  stopHint()
  hintTimer = $.clock.after(until > 0 ? until : Math.min(MIN, left), () => fireAndForget($, refreshLine($), 'cooling hint'))
  if (until > 0) return ''
  const text = `♡ cache goes cold in ${floored(left)} · /cachebeat on keeps it warm`
  if (!isShown) {
    hintFor = view.expiresAt
    await update($, nudged, () => true)
    if (rt.cfg.statusLine === 'off') tell($, text.slice(2))
  }
  return text
}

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
  let hint = '' // with beating off, the cooling hint
  if (rt.s.enabled && rt.s.small) text = `♡ beats skip · ${rt.s.small}`
  else if (rt.s.enabled && rt.s.paused === COLD) text = '♡ cache went cold · beats start again on your next message'
  else if (rt.s.enabled && rt.s.paused === FIRST_TURN) text = '♡ beats start after your next message'
  else if (rt.s.enabled && rt.s.paused) text = rt.s.beats > 0 ? `${statusText(rt.cfg, rt.s.beats, rt.s.lastRead, null)} · waits for your next message` : '♡ beats wait for your next message'
  else if (!rt.s.enabled && (hint = await coolingHint($))) text = hint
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
