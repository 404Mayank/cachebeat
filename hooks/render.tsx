// What cachebeat draws in Claude Code's own rows: the tool calls' transcript lines, the turn line under the latest
// turn's closing row, the heart on the hint row, and the desktop's band above the prompt.
import { atom, read } from 'claude-code'
import type { EngineInterface, On, RenderElement } from 'claude-code'
import type { BeatSettings, Folder, GuardKey, Pulse } from '../types'
import { cells, loopIndex, narrowAt, slotText, slotWidths, statusFrame, variant } from './animations'
import { cut, paint } from './pane'
import { DEFAULTS, glyphs, isLit, lookOf, spans } from './settings'
import type { Span } from './settings'
import { FIRST_TURN, rt } from './runtime'
import { itemsOf, lessOf, nameOf, notMade } from './loosen'
import { label, parseSet, readSummary, summary } from './tools'
import { PATH } from './text'
import { animate, animateLine } from './view'

// the drawn state this module reads or writes: an atom is declared where it is used (see runtime.ts)
const pulse = atom({ plugin: 'cachebeat', key: 'pulse' } as const, 'hidden' as Pulse)
const frameAtom = atom({ plugin: 'cachebeat', key: 'frame' } as const, 0)
const lineFrameAtom = atom({ plugin: 'cachebeat', key: 'lineFrame' } as const, 0)
const lineAtom = atom({ plugin: 'cachebeat', key: 'line' } as const, '')
const settingsAtom = atom({ plugin: 'cachebeat', key: 'settings' } as const, DEFAULTS)
const folderAtom = atom({ plugin: 'cachebeat', key: 'folder' } as const, { root: '', own: {} } as Folder)

/**
 * The heart under Reduce motion: a glyph for the state, never moving. ♥ while a beat is armed, ◌ while beats wait on
 * something of their own (a pause, a small chat), ♡ while they wait for a message or a request, × once beating stopped.
 */
export function stateGlyph(p: Pulse) {
  if (p === 'armed') return '♥'
  if (p === 'hidden') return '×'
  return (rt.s.paused && rt.s.paused !== FIRST_TURN) || rt.s.small ? '◌' : '♡' // after a first turn, beats wait for a message
}

/**
 * The heart as drawn now: the blast after a beat, the loop while armed, else the loop's first frame. `isNarrow`: the
 * terminal is too narrow for the animation, so one heart in one cell plays the loop's beat.
 */
function heartFrame(c: BeatSettings, p: Pulse, f: number, isNarrow = false) {
  if (c.reduceMotion) return stateGlyph(p)
  if (isNarrow) return c.heartAnimate && (p === 'armed' || rt.blast >= 0) ? statusFrame('beat', f, c.heartTiming) : stateGlyph(p) // still: the state's glyph
  const x = variant(c.variant)
  if (!c.heartAnimate) return x.loop[0]!
  if (rt.blast >= 0) return x.blast[rt.blast]!
  return p === 'armed' ? x.loop[loopIndex(x, f, c.heartTiming)]! : x.loop[0]!
}

/**
 * The status line as drawn, in its effect, its leading heart playing the status line's own animation:
 * the heart's spans, then the rest's, and the cells the heart takes at its widest.
 */
function liveLine(line: string, c: BeatSettings, p: Pulse, f: number): { head: Span[]; rest: Span[]; width: number } {
  const look = c.reduceMotion ? { ...lookOf(c, 'line'), animate: false } : lookOf(c, 'line')
  const isPlaying = look.animate && p === 'armed' && c.statusHeart !== 'off'
  const lead = /^[♥♡]/.test(line) ? line[0]! : ''
  const heart = lead && isPlaying ? statusFrame(c.statusHeart, f, look.timing) : lead
  // a flash lights the line as its heart fills, or as one would beat, the heart still or none
  const lit = isLit(isPlaying ? heart : statusFrame('beat', f, look.timing))
  const all = spans(heart + line.slice(lead.length), look.animate && look.effect !== 'steady' ? look : { ...look, effect: 'steady' }, f, lit)
  // the spans split where the heart ends, so it can sit in a box of its own
  const head: Span[] = []
  const rest: Span[] = []
  let left = heart.length
  for (const sp of all) {
    const take = Math.min(left, sp.text.length)
    if (take > 0) head.push({ ...sp, text: sp.text.slice(0, take) })
    if (take < sp.text.length) rest.push({ ...sp, text: sp.text.slice(take) })
    left -= take
  }
  return { head, rest, width: cells(heart) }
}

/** The store key that says the first-run line was said: once per install. */
export const INTRODUCED = 'introduced'

/**
 * The first session after install says, once, that cachebeat is there: with beating off nothing else would show it,
 * and the cold guard, on from the start, may be the first thing of it anyone sees, hours later. Someone updating from
 * an earlier version (settings saved, or another conversation's record) has met it already, and is told nothing.
 */
async function introduce($: EngineInterface) {
  if (await $.store.get(INTRODUCED)) return
  const id = await $.session.id()
  const keys = await $.store.keys()
  await $.store.set(INTRODUCED, true)
  if (keys.some(k => k === 'settings' || k === 'folders' || (k.startsWith('session:') && k !== `session:${id}`))) return
  const beating = rt.s.enabled ? 'Beating is on here' : 'Beating is off here: /cachebeat on keeps this session\'s cache warm while you\'re away'
  const guard = rt.s.guard ?? rt.cfg.coldGuard ? ' The cold guard is on: it asks before a message goes to a cache that has gone cold.' : ''
  // Claude Code draws a plugin's line after its name (`cachebeat: `), so the line doesn't say it again
  $.ui.log(`installed. ${beating}.${guard} /cachebeat help lists the commands.`)
}

/** Spans in a row joined where they look alike, so a line draws as few runs of text as it can. */
const joined = (list: Span[]) => list.reduce<Span[]>((out, sp) => {
  const last = out.at(-1)
  if (last && last.color === sp.color && last.dim === sp.dim) last.text += sp.text
  else out.push({ ...sp })
  return out
}, [])

/** What cachebeat draws in Claude Code: its tool rows, the turn line, the prompt heart and the desktop band. */
export function renderHooks(on: On) {
  // a session's start, after lifecycle.ts's own hook has loaded the settings and this session's state: the first-run line
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    const r = await next(e)
    await introduce($).catch(err => $.ui.log(`first-run line: ${String(err)}`, { to: 'debug' }))
    return r
  })

  // a call is one dim line in the transcript, and its answer, for the model alone, is not drawn. The engine's own row
  // carries the blank line above it, so a row drawn in its place adds it back: every tool row in the transcript has one
  on('ui.render', { component: 'ToolUse', props: { tool: 'mcp__cachebeat__state' } }, async ($, e, next) => {
    if (e.props.isErrored) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return <Box marginTop={1}><Text dimColor>{`cachebeat · ${readSummary((e.props.input as { only?: unknown } | undefined)?.only)}`}</Text></Box>
  })

  on('ui.render', { component: 'ToolUse', props: { tool: 'mcp__cachebeat__set' } }, async ($, e, next) => {
    const change = parseSet((e.props.input ?? {}) as Record<string, unknown>)
    if (e.props.isErrored || 'error' in change) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const { root: path } = await read($, folderAtom)
    // what would loosen the guard may be waiting for the person's Allow, or have been turned down: the row says only what was made
    const looser = itemsOf(change)
    if (e.props.output === undefined && (looser.length || change.folder === null)) return <Box marginTop={1}><Text dimColor>cachebeat · changing settings</Text></Box>
    const names = notMade(e.props.output)
    const held = looser.filter(i => names.includes(nameOf(i)))
    const rest = names.length ? ` · not changed: ${names.map(name => label(name.replace(/^.*\./, '') as GuardKey)).join(', ')}` : ''
    return <Box marginTop={1}><Text dimColor>{`cachebeat · ${summary(lessOf(change, held), await read($, settingsAtom), cut(path, PATH))}${rest}`}</Text></Box>
  })

  on('ui.render', { component: 'ToolResult', props: { tool: 'mcp__cachebeat__state' } }, async ($, e, next) => {
    if (e.props.isErrored) return next(e)
    const { Text } = $.ui.resolve(e)
    return <Text>{''}</Text>
  })

  on('ui.render', { component: 'ToolResult', props: { tool: 'mcp__cachebeat__set' } }, async ($, e, next) => {
    if (e.props.isErrored) return next(e)
    const { Text } = $.ui.resolve(e)
    return <Text>{''}</Text>
  })

  // the status line, under the closing row of the latest turn ("✻ Cogitated for 2s"), counting down.
  // The engine hands that row over whole and full width, so nothing can sit beside it on its line
  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    if (!rt.rowsSeen.has(e.requestId)) {
      rt.rowsSeen.add(e.requestId)
      if (rt.rowPending) {
        rt.rowPending = false
        rt.s.row = e.requestId // saved with the next beat: drawing never writes state
      }
    }
    const isLive = e.requestId === rt.s.row
    const line = isLive ? await read($, lineAtom) : '' // one line, under the latest turn alone
    const c = await read($, settingsAtom)
    if (!line || c.statusLine === 'off') return next(e)
    const moving = c.lineAnimate && !c.reduceMotion && (c.lineEffect !== 'steady' || c.statusHeart !== 'off')
    const f = moving ? await read($, lineFrameAtom) : 0
    const p = moving ? await read($, pulse) : 'hidden'
    if (isLive && p === 'armed') animateLine($)
    const { Box, Text } = $.ui.resolve(e)
    const { head, rest } = liveLine(line, c, p, f)
    const painted = paint(Text, joined([...head, ...rest])) // monospace: the heart needs no box
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Box marginTop={c.statusLine === 'spaced' ? 1 : 0}>{painted}</Box>
      </Box>
    )
  })

  // the heart and beat count. The hint row ("⏸ manual mode on · ...") takes added text only as its dim
  // tail, so the heart rides it dim, or gets its own line under that row to take color. The desktop
  // draws nothing added to the hint row: there the band above the prompt carries it
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const p = await read($, pulse)
    if (e.surface === 'desktop') return next(e)
    const c = await read($, settingsAtom)
    // off, no heart; under Reduce motion, a stop shows as × while the session's beats are on the count
    if (p === 'hidden' && !(c.reduceMotion && rt.s.beats > 0)) return next(e)
    if (p === 'armed' && c.heartAnimate && !c.reduceMotion) animate($)
    const f = await read($, frameAtom)
    // too narrow a terminal for the animation on the hint line: one heart in one cell, so it is never cut off
    const isNarrow = c.heartPlacement === 'tail' && e.viewport !== undefined && e.viewport.columns < narrowAt(variant(c.variant))
    const heart = heartFrame(c, p, f, isNarrow)
    // a space past the frame's own blank edge: the heart sits as far from the count as from the ' · ' before it. None before the first beat
    const count = c.showCount && rt.s.beats > 0 ? ` ×${rt.s.beats}` : ''
    if (c.heartPlacement === 'tail') return next({ ...e, props: { ...e.props, tail: `${heart}${count}` } })
    const { Box, Text } = $.ui.resolve(e)
    const look = p !== 'armed' ? [{ text: heart, dim: true }] : spans(heart, c.reduceMotion ? { ...lookOf(c, 'heart'), animate: false } : lookOf(c, 'heart'), f, isLit(heart))
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Box>
          {paint(Text, look)}
          <Text dimColor>{count}</Text>
        </Box>
      </Box>
    )
  })

  // the desktop has neither the hint row's tail nor the closing row: there the status line stays above
  // the prompt, as it reads under the latest turn on the terminal
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop') return next(e)
    const c = await read($, settingsAtom)
    rt.isStatusOnBand = c.statusLine !== 'off'
    const line = await read($, lineAtom)
    if (!rt.isStatusOnBand || !line || e.props.hasSurvey) return next(e)
    const p = await read($, pulse)
    if (p === 'armed' && c.lineAnimate && !c.reduceMotion) animateLine($)
    const f = c.lineAnimate && !c.reduceMotion ? await read($, lineFrameAtom) : 0
    const { Box, Text } = $.ui.resolve(e)
    // the band is shared: what the other mods and the engine draw on it stays, the line after it
    const below = await next(e)
    const band = (line: RenderElement) => (
      <Box flexDirection="column">
        {below}
        {line}
      </Box>
    )
    // the band's font is proportional: the heart's frames differ in width, so it gets a box of its own
    // and the words after it never move
    const { head, rest, width } = liveLine(line, c, p, f)
    // one glyph keeps its width as it beats: the line is one run of text, spaced as written
    if (width <= 1) return band(<Box>{paint(Text, joined([...head, ...rest]))}</Box>)
    // a wider animation, on this proportional font, would change width from frame to frame and carry
    // the words after it along: each of its characters gets a cell of its own, centered in it, as the
    // terminal's grid has them, so it is as wide as its frames' cells. A cell's margin, not the space,
    // keeps the words off it: that space would collapse at the next box's start, as in HTML
    if (rest[0]) rest[0] = { ...rest[0], text: rest[0].text.replace(/^ /, '') }
    const slots = head.flatMap(sp => glyphs(sp.text).map(ch => ({ ...sp, text: ch })))
    const widths = slotWidths(variant(c.statusHeart)) // a heart's slot is wider, wherever any frame has one
    return band(
      <Box flexDirection="row">
        <Box flexDirection="row" flexShrink={0} marginLeft={1} marginRight={1}>
          {slots.map((sp, i) => (
            <Box width={widths[i] ?? 1} flexShrink={0} justifyContent="center">
              {paint(Text, [{ ...sp, text: slotText(sp.text, widths[i] ?? 1) }])}
            </Box>
          ))}
        </Box>
        {paint(Text, rest)}
      </Box>,
    )
  })
}
