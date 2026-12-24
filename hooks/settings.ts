import type { BeatSettings, Look, Mine, PersonOnly, Ttl } from '../types'
import { STATUS_HEARTS, VARIANTS } from './animations'

/** The chat size, in tokens, under which beating can be skipped and the cold guard doesn't ask: cheap to cache again. */
export const SMALL_CHAT = 20_000

export const DEFAULTS: BeatSettings = {
  defaultOn: false,
  interval: 'auto',
  stopAfterHours: 8,
  stopAtUsage: 90,
  onCold: 'wait',
  skipSmall: false,
  skipSmallTokens: SMALL_CHAT,
  coldGuard: true,
  coldGuardTokens: SMALL_CHAT,
  coldGuardUnanswered: 'drop',
  coldGuardModel: true,
  coldGuardAgents: true,
  coldSend: 'ask',
  coldSendWait: 2,
  coldSendUnanswered: 'drop',
  heartPlacement: 'tail',
  variant: 'classic',
  showCount: true,
  heartColor: 'claude',
  heartHex: '#e6a8b9',
  heartAnimate: true,
  heartEffect: 'steady',
  heartSpeed: 'normal',
  heartTiming: 'lubdub',
  statusLine: 'spaced',
  showCountdown: true,
  showTokens: true,
  statusHeart: 'beat',
  lineColor: 'claude',
  lineHex: '#e6a8b9',
  lineAnimate: true,
  lineEffect: 'steady',
  lineSpeed: 'normal',
  lineTiming: 'lubdub',
  onBeat: 'none',
  onStop: 'log',
  notices: 'log',
  autoContinueWarning: true,
  onModelSwitch: 'wait',
  reduceMotion: false,
  coolHint: true,
}

/** The interval `auto` beats at for each cache lifetime, in minutes: under it, with room for a slow request. */
export const AUTO: Record<Ttl, number> = { '1h': 50, '5m': 4 }

/** What the store keeps: the settings that differ from the defaults, so a new default reaches the rest. */
export const changed = (s: BeatSettings): Partial<BeatSettings> =>
  Object.fromEntries(Object.entries(s).filter(([k, v]) => v !== DEFAULTS[k as keyof BeatSettings]))

/** The parts that draw, and the settings each of them looks by. */
export type Part = 'heart' | 'line'
const LOOK_KEYS = {
  heart: { color: 'heartColor', customColor: 'heartHex', effect: 'heartEffect', animate: 'heartAnimate', speed: 'heartSpeed', timing: 'heartTiming' },
  line: { color: 'lineColor', customColor: 'lineHex', effect: 'lineEffect', animate: 'lineAnimate', speed: 'lineSpeed', timing: 'lineTiming' },
} as const satisfies Record<Part, Record<keyof Look, keyof BeatSettings>>

/** How a part draws and moves: its own color, effect, animation, speed and timing. */
export const lookOf = (s: BeatSettings, part: Part): Look => {
  const k = LOOK_KEYS[part]
  return { color: s[k.color], customColor: s[k.customColor], effect: s[k.effect], animate: s[k.animate], speed: s[k.speed], timing: s[k.timing] }
}

export const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

/** Store values from an older or hand-edited store fall back to the default one by one. */
export function normalize(stored: unknown): BeatSettings {
  const s: Record<string, unknown> = { ...DEFAULTS }
  const from: Record<string, unknown> = isObject(stored) ? { ...stored } : {}
  // before 0.7.0 one look served both parts: each part takes it, unless it has its own
  for (const old of ['color', 'customColor', 'effect', 'animate', 'speed', 'timing'] as const) {
    if (!Object.hasOwn(from, old)) continue
    for (const part of ['heart', 'line'] as const) from[LOOK_KEYS[part][old]] ??= from[old]
    delete from[old]
  }
  // each value as the menu or `set` would take it: a choice from its list, a custom value its reader accepts (in range),
  // a hex for a custom color. One from a hand edit or a newer version falls back, so no clock runs on a speed it can't read
  for (const k of Object.keys(DEFAULTS)) {
    if (!Object.hasOwn(from, k)) continue
    const v = accept(k, from[k])
    if (v !== undefined) s[k] = v
  }
  return s as BeatSettings
}

const FRAME_MS = { slow: 120, normal: 80, fast: 50 } as const
/** A frame's time: a named speed's, or the milliseconds typed in. */
export const frameMs = (look: Look) => (typeof look.speed === 'number' ? look.speed : FRAME_MS[look.speed])

// theme keys with a shimmer pair in Claude Code's themes, so they follow the active theme
const THEME_COLORS = ['claude', 'permission', 'warning', 'fastMode', 'inactive'] as const
// drawn as hex, a raw color every surface takes; the highlight is a lighter shade
const PRESETS: Record<string, string> = {
  red: '#e5534b', magenta: '#c678dd', yellow: '#e5c07b', green: '#98c379', cyan: '#56b6c2', white: '#d7d7d7',
}
const PRESET_COLORS = Object.keys(PRESETS)
const COLORS = ['dim', ...THEME_COLORS, ...PRESET_COLORS, 'custom']

const lighten = (hex: string) => {
  const n = parseInt(hex.slice(1), 16)
  const ch = (shift: number) => {
    const c = (n >> shift) & 0xff
    return Math.round(c + (255 - c) * 0.45).toString(16).padStart(2, '0')
  }
  return `#${ch(16)}${ch(8)}${ch(0)}`
}
export const isHex = (v: string) => /^#[0-9a-f]{6}$/i.test(v)

/** A run of text in one style. `color` undefined with `dim` false is the terminal's own text color. */
export type Span = { text: string; color?: string; dim: boolean }
type Tone = { color?: string; dim: boolean }

/** The color's resting tone and its highlight: the theme's shimmer, a bright preset, a lighter hex. */
function tones(s: Look): { base: Tone; hi: Tone } {
  const c = s.color
  if (c === 'dim') return { base: { dim: true }, hi: { dim: false } }
  if ((THEME_COLORS as readonly string[]).includes(c)) return { base: { color: c, dim: false }, hi: { color: `${c}Shimmer`, dim: false } }
  const hex = c === 'custom' ? (isHex(s.customColor) ? s.customColor : DEFAULTS.heartHex) : (PRESETS[c] ?? PRESETS.red!)
  return { base: { color: hex, dim: false }, hi: { color: lighten(hex), dim: false } }
}

/** A frame with a filled heart in it: the beat of the animation, where `flash` lights up. */
export const isLit = (frame: string) => /[♥❤]/.test(frame)

/** Characters as a terminal cell sees them: a heart's text-presentation selector stays with its heart. */
export const glyphs = (text: string) => [...text].reduce<string[]>((out, ch) => {
  if (ch === '︎' && out.length) out[out.length - 1] += ch
  else out.push(ch)
  return out
}, [])

type Mode = 'flash' | 'flow' | 'both'
const MODES: readonly Mode[] = ['flash', 'flow', 'both']
export const EPISODE = 40 // ticks one mixed mode lasts: 3.2s at normal speed

/**
 * The mode `mixed` plays at `tick`: drawn at random for each episode, never twice in a row. A hash of
 * the episode's number, not a stored roll, so every drawing at one tick agrees.
 */
export function mixedMode(tick: number): Mode {
  const roll = (n: number) => {
    let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b)
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
    return ((h ^ (h >>> 16)) >>> 0) % 2
  }
  // each episode steps one or two modes on from the last, so it always changes
  let i = 0
  for (let n = 1; n <= Math.floor(tick / EPISODE); n++) i = (i + 1 + roll(n)) % 3
  return MODES[i]!
}

/**
 * Styles `text` by the color and effect: steady holds the resting tone, flash lights the whole
 * text while `lit`, flow sweeps a three-glyph highlight across it with `tick`, as the spinner's
 * shimmer does. Both does the two at once, the sweep dipping to the resting tone while lit;
 * mixed plays flash, flow or both, a few seconds of each.
 */
export function spans(text: string, s: Look, tick: number, lit: boolean): Span[] {
  const { base, hi } = tones(s)
  if (s.effect === 'steady' || !s.animate) return [{ text, ...base }]
  const mode = s.effect === 'mixed' ? mixedMode(tick) : s.effect
  if (mode === 'flash') return [{ text, ...(lit ? hi : base) }]
  const [rest, sweep] = mode === 'both' && lit ? [hi, base] : [base, hi]
  const g = glyphs(text)
  const at = (tick % (g.length + 6)) - 3
  const out: Span[] = []
  g.forEach((ch, i) => {
    const tone = Math.abs(i - at) <= 1 ? sweep : rest
    const last = out.at(-1)
    if (last && last.color === tone.color && last.dim === tone.dim) last.text += ch
    else out.push({ text: ch, ...tone })
  })
  return out
}

/**
 * Reads a typed number into a setting's unit, undefined outside its range; it carries that unit and range. `text`
 * writes a value as the reader reads it back exactly: what the menu's custom field is filled with.
 */
export type Reader = ((text: string) => number | undefined) & { unit: string; min: number; max: number; text: (n: number) => string }

/**
 * Reads a typed number with an optional unit (`units` maps each to its scale; '' is none), kept
 * when it lands within [min, max]: '35k' → 35000 tokens, '90m' → 1.5 hours.
 */
function reader(unit: string, units: Record<string, number>, min: number, max: number, isWhole: boolean, text: (n: number) => string): Reader {
  const read = (text: string): number | undefined => {
    const m = /^(\d+(?:\.\d+)?)\s*([a-z%]*)$/i.exec(text.trim().replaceAll(',', ''))
    const scale = m ? units[m[2]!.toLowerCase()] : undefined
    if (scale === undefined) return undefined
    const n = Number(m![1]) * scale
    const v = isWhole ? Math.round(n) : Math.round(n * 100) / 100
    return v >= min && v <= max ? v : undefined
  }
  return Object.assign(read, { unit, min, max, text })
}

export const parseTokens = reader('tokens', { '': 1, k: 1e3, m: 1e6 }, 1_000, 1_000_000, true, n => (n >= 1e6 ? `${n / 1e6}M` : `${n / 1000}k`)) // 35.5k, never rounded
export const parseMinutes = reader('minutes', { '': 1, m: 1, min: 1 }, 1, 55, true, n => `${n}m`) // under the hour the cache lives

/** A beat interval or a keep-alive time in words: 5m, 2h, 1h 30m. */
export const minutesText = (m: number) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`)

/**
 * Whole minutes of elapsed or remaining time, in words: 38m, 1h 52m, then from 24 hours days and hours with the minutes
 * dropped (52d 22h, 3d). Not for settings, which `minutesText` renders as the user types them (48h).
 */
export const durationText = (m: number) => {
  if (m < 24 * 60) return minutesText(m)
  const days = Math.floor(m / (24 * 60))
  const hours = Math.floor((m % (24 * 60)) / 60)
  return `${days}d${hours ? ` ${hours}h` : ''}`
}

/** A wait Claude Code counts in seconds, in words: 30s and 60s as its own setting names them, from 2 minutes in minutes. */
export const secondsText = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)}s` : durationText(Math.round(ms / 60_000)))

/** A time still to come, in words, rounded up to the minute and never under one: 1m, 38m, 1h 52m, 2d 3h. */
export const fmt = (ms: number) => durationText(Math.max(1, Math.ceil(ms / 60_000)))
/**
 * A time gone by, or one left before something lapses, in whole minutes rounded down, so it never says more than it is:
 * `cold for 1m` at 1m 59s, `warm, 4m left` at 4m 59s. Under a minute, `under 1m`. `fmt`, rounded up, is for the time to
 * the next beat and for lengths set in whole minutes.
 */
export const floored = (ms: number) => (ms < 60_000 ? 'under 1m' : durationText(Math.floor(ms / 60_000)))

const DURATION_PART = '(\\d+(?:\\.\\d+)?)\\s*'
const DURATION = new RegExp(`^(?:${DURATION_PART}(?:h|hr|hrs|hour|hours))?\\s*(?:${DURATION_PART}(?:m|min|mins|minute|minutes))?$`)

/**
 * A keep-alive time, in minutes: `30m`, `2h`, `1h30m`, `1.5h`, `90min`. The unit is required (a bare number is
 * the old per-session interval, which a number alone no longer sets), and the time lands within 5 minutes to 48 hours.
 */
export const parseDuration = Object.assign((text: string): number | undefined => {
  const m = DURATION.exec(text.trim().toLowerCase().replaceAll(',', ''))
  if (!m || (m[1] === undefined && m[2] === undefined)) return undefined
  const minutes = Math.round(Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0))
  return minutes >= 5 && minutes <= 2880 ? minutes : undefined
}, { unit: 'minutes', min: 5, max: 2880, text: minutesText }) satisfies Reader
export const parseHours = reader('hours', { '': 1, h: 1, m: 1 / 60, min: 1 / 60 }, 0.5, 48, false, n => `${n}h`)
export const parsePercent = reader('percent', { '': 1, '%': 1 }, 10, 100, true, n => `${n}%`)
export const parseFrameMs = reader('ms a frame', { '': 1, ms: 1 }, 20, 500, true, n => `${n}ms`)
const parseWait = reader('minutes', { '': 1, m: 1, min: 1 }, 1, 15, true, n => `${n}m`) // a cold guard's question left unanswered

/** `3 beats`, `1 turn`. */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** 184000 → 184k, 1250000 → 1.3M. Rounded first, then the unit chosen: 999,600 is 1M, not 1000k. */
export const tokens = (n: number) => {
  if (Math.round(n) < 1000) return `${n}`
  const k = Math.round(n / 1000)
  if (k < 1000) return `${k}k`
  return `${Math.round(n / 100_000) / 10}M`
}

export type Value = string | number | boolean
/**
 * One row of the settings pane. A row of two choices (on/off among them) flips in place on Enter;
 * one of more, or that takes a typed value, opens a list, whose focused choice the preview shows
 * before it is picked. `help` is what the row does, shown while it is focused and above its list.
 */
export type Row = {
  key: keyof BeatSettings
  label: string
  name?: string // the label out of its tab, where it would be unclear: in Claude's transcript line
  values: readonly Value[]
  help: string
  show?: (s: BeatSettings) => boolean
  fmt?: (v: Value, s: BeatSettings) => string
  custom?: { placeholder: string; parse: Reader } // a typed value besides the choices
}

export type Preview = 'heart' | 'status' | 'both'
export type Tab = { id: string; title: string; rows: readonly Row[]; preview?: Preview }

/** A value as its row shows it. */
export const shown = (row: Row, v: Value, s: BeatSettings) => (row.fmt ? row.fmt(v, s) : String(v))

const onOff = (v: Value) => (v ? 'on' : 'off')
const COLD_SEND: Record<BeatSettings['coldSend'], string> = { ask: 'ask me', decide: 'agent decides', never: 'never send', send: 'always send' }
const COLD_UNANSWERED: Record<BeatSettings['coldSendUnanswered'], string> = { drop: "don't send", decide: 'agent decides', send: 'send' }
const ALERTS = ['none', 'log', 'toast', 'both']
const alert = (v: Value) => (v === 'both' ? 'log + toast' : `${v}`)

/** The pane's own row on the Beating tab, not a setting: whether this session beats. */
export const SESSION_HELP = "Beats for this session alone. New sessions start as 'New sessions start' says."

const TERMINAL_ONLY = 'The desktop app draws no heart under the prompt: there the turn line carries it.'

/** The settings a part looks by, each its own: color, animation, effect, speed, timing. */
function lookRows(part: Part, what: string, shown: (s: BeatSettings) => boolean): Row[] {
  const k = LOOK_KEYS[part]
  const title = part === 'heart' ? 'Prompt heart' : 'Turn line'
  const moving = (s: BeatSettings) => shown(s) && (s[k.animate] as boolean) && !s.reduceMotion
  // the heart on the hint line is drawn dim, whatever its color
  const colored = part === 'heart' ? shown : (s: BeatSettings) => s.statusLine !== 'off'
  return [
    {
      key: k.color, label: 'Color', name: `${title} color`, values: COLORS, show: colored, fmt: (v, s) => (v === 'custom' ? `custom ${s[k.customColor]}` : `${v}`),
      help: `The color of ${what}: dim, your theme's, a preset, or any hex color.`,
    },
    {
      key: k.animate, label: 'Animate', name: `${title} animate`, values: [true, false], fmt: onOff,
      show: part === 'heart' ? (s: BeatSettings) => !s.reduceMotion : (s: BeatSettings) => s.statusLine !== 'off' && !s.reduceMotion,
      help: `Animates ${what}. Off, it holds still.`,
    },
    {
      key: k.effect, label: 'Effect', name: `${title} effect`, values: ['steady', 'flash', 'flow', 'mixed'], show: s => moving(s) && colored(s),
      help: 'steady; flash on each beat; flow, a shimmer sweeping across; mixed switches between them.',
    },
    {
      key: k.speed, label: 'Speed', name: `${title} speed`, values: ['slow', 'normal', 'fast'], show: part === 'heart' ? (s: BeatSettings) => (s[k.animate] as boolean) && !s.reduceMotion : moving,
      fmt: v => (typeof v === 'number' ? parseFrameMs.text(v) : `${v} · ${parseFrameMs.text(FRAME_MS[v as keyof typeof FRAME_MS])}`),
      help: `How fast ${what} plays: a speed, or a frame time.`,
      custom: { placeholder: 'e.g. 65ms', parse: parseFrameMs },
    },
    {
      key: k.timing, label: 'Timing', name: `${title} timing`, values: ['lubdub', 'linear'], show: part === 'heart' ? (s: BeatSettings) => (s[k.animate] as boolean) && !s.reduceMotion : moving,
      fmt: v => (v === 'lubdub' ? 'lub-dub' : 'linear'),
      help: `lub-dub beats twice, then rests, and suits the hearts; linear plays evenly, and suits the line animations (${VARIANTS.filter(x => x.isEndless).map(x => x.name).join(', ')}).`,
    },
  ]
}

export const TABS: readonly Tab[] = [
  {
    id: 'beating', title: 'Beating',
    rows: [
      { key: 'defaultOn', label: 'New sessions start', values: [false, true], fmt: onOff, help: 'Whether new sessions start beating. Open sessions keep what they have.' },
      {
        key: 'interval', label: 'Beat after idle', values: ['auto', 4, 15, 30, 45, 55], fmt: v => (v === 'auto' ? 'auto' : parseMinutes.text(Number(v))),
        help: `The minutes you're idle before each beat (Stop when idle for is the hours before beating stops). auto fits your cache: every ${AUTO['1h']}m on a one-hour cache, every ${AUTO['5m']}m on a five-minute one.`,
        custom: { placeholder: 'e.g. 35m', parse: parseMinutes },
      },
      {
        key: 'onModelSwitch', label: 'After /model', values: ['wait', 'warm'],
        fmt: v => (v === 'wait' ? 'wait for your next message' : 'warm the new model'),
        help: "After /model while you're idle: wait for your next message, or have the next beat write the new model's cache, at the cost your message would pay.",
      },
    ],
  },
  {
    id: 'limits', title: 'Limits',
    rows: [
      {
        key: 'stopAfterHours', label: 'Stop when idle for', values: [1, 4, 8, 24], fmt: v => parseHours.text(Number(v)),
        help: 'Beating stops once you have sent no message for this many hours (Beat after idle is the minutes before each beat). A session with its own keep-alive time (/cachebeat 2h) keeps to that instead.',
        custom: { placeholder: 'e.g. 10h or 90m', parse: parseHours },
      },
      {
        key: 'onCold', label: 'If cache goes cold', values: ['wait', 'stop'],
        fmt: v => (v === 'wait' ? 'wait for your next message' : 'stop beating'),
        help: 'If the cache goes cold before a beat (your computer slept, or a beat found it gone): start again on your next message (one beat that finds it gone goes on; a second in a row waits), or stop.',
      },
      {
        key: 'coldGuard', label: 'Cold guard', values: [true, false], fmt: onOff,
        help: "Asks before your message, or another session's, goes to a session whose cache has gone cold, and says how many tokens sending it caches again.",
      },
      {
        key: 'coldGuardTokens', label: '  chats from', values: [10_000, 20_000, 50_000, 100_000], show: s => s.coldGuard,
        fmt: v => parseTokens.text(Number(v)),
        help: "The smallest chat the guard protects, from your messages and other sessions'. A smaller one is cheap to cache again, so messages to it just go.",
        custom: { placeholder: 'e.g. 35k', parse: parseTokens },
      },
      {
        key: 'coldGuardUnanswered', label: '  if unanswered', values: ['drop', 2, 5, 10], show: s => s.coldGuard,
        fmt: v => (v === 'drop' ? "don't send" : parseWait.text(Number(v))),
        help: "Only for messages you type: a question left unanswered doesn't send the message (it closes after 5m, so other incoming messages wait at most 5m), or sends it after this long.",
        custom: { placeholder: 'e.g. 3m', parse: parseWait },
      },
      {
        key: 'coldGuardModel', label: '  after /model', name: 'Cold guard after /model', values: [true, false], show: s => s.coldGuard, fmt: onOff,
        help: 'Asks too after /model, while the new model has no cache of this chat: its first message caches it all again.',
      },
      {
        key: 'coldGuardAgents', label: '  agent messages', name: 'Cold guard for agent messages', values: [true, false], show: s => s.coldGuard, fmt: onOff,
        help: "Whether messages from other sessions' agents into this one are checked while its cache is cold. Off, they just go; your own are still asked about. Only you can turn this off: Claude turning Cold guard off doesn't.",
      },
      {
        key: 'coldSend', label: 'Sending to a cold session', values: ['ask', 'decide', 'never', 'send'], fmt: v => COLD_SEND[v as BeatSettings['coldSend']],
        help: "When an agent here messages another session whose cache has gone cold: ask you first, let the agent decide, never send, or always send. A reply to a session that just messaged this one always goes.",
      },
      {
        key: 'coldSendWait', label: '  wait for me', name: 'Sending to a cold session: wait for me', values: [1, 2, 5, 10], show: s => s.coldSend === 'ask', fmt: v => parseWait.text(Number(v)),
        help: "How long that question stays open. The agent waits with it, so on a five-minute cache it closes after 4m at most, before the agent's own cache goes cold.",
        custom: { placeholder: 'e.g. 3m', parse: parseWait },
      },
      {
        key: 'coldSendUnanswered', label: "  if I don't answer", name: "Sending to a cold session: if I don't answer", values: ['drop', 'decide', 'send'], show: s => s.coldSend === 'ask',
        fmt: v => COLD_UNANSWERED[v as BeatSettings['coldSendUnanswered']],
        help: "What happens when no one answers. After one unanswered question, later messages to cold sessions go the same way without asking, until you write in this session again: send can let several through while you're away.",
      },
      {
        key: 'stopAtUsage', label: 'Stop at usage', values: [80, 90, 100], fmt: v => parsePercent.text(Number(v)),
        help: 'Beating stops once any of your usage limits reaches this. Once one is used up, beats wait for your next message instead.',
        custom: { placeholder: 'e.g. 85%', parse: parsePercent },
      },
      { key: 'skipSmall', label: 'Skip small chats', values: [false, true], fmt: onOff, help: "Doesn't beat chats smaller than the size below." },
      {
        key: 'skipSmallTokens', label: '  smaller than', values: [10_000, 20_000, 50_000, 100_000],
        show: s => s.skipSmall, fmt: v => parseTokens.text(Number(v)),
        help: 'The smallest chat kept warm.',
        custom: { placeholder: 'e.g. 35k', parse: parseTokens },
      },
    ],
  },
  {
    id: 'heart', title: 'Heart', preview: 'heart',
    rows: [
      {
        key: 'reduceMotion', label: 'Reduce motion', values: [false, true], fmt: onOff,
        help: 'Holds the heart and the turn line still, the heart a glyph for its state: ♥ beating, ♡ waiting for a message, ◌ paused, × stopped.',
      },
      {
        key: 'heartPlacement', label: 'Placement', name: 'Prompt heart placement', values: ['tail', 'line'], fmt: v => (v === 'tail' ? 'hint line · dim' : 'own line'),
        help: `At the end of the hint line under the prompt, drawn dim, or on a line of its own, in color. ${TERMINAL_ONLY}`,
      },
      {
        key: 'variant', label: 'Animation', name: 'Prompt heart animation', values: VARIANTS.map(v => v.id), fmt: v => VARIANTS.find(x => x.id === v)?.name ?? `${v}`, show: s => !s.reduceMotion,
        help: `What the heart under the prompt plays. ${TERMINAL_ONLY}`,
      },
      { key: 'showCount', label: 'Beat count', values: [true, false], fmt: onOff, help: `Shows ×3, the beats so far, beside the heart, from the first beat. ${TERMINAL_ONLY}` },
      ...lookRows('heart', 'the heart', s => s.heartPlacement === 'line'),
    ],
  },
  {
    id: 'status', title: 'Turn line', preview: 'status',
    rows: [
      {
        key: 'statusLine', label: 'Show', name: 'Turn line', values: ['spaced', 'below', 'off'],
        fmt: v => ({ spaced: 'after a blank line', below: 'right below the turn row', off: 'off' })[v as string]!,
        help: 'Where the line goes under your latest turn, or off. In the desktop app it sits above the prompt.',
      },
      { key: 'showCountdown', label: 'Countdown', values: [true, false], show: s => s.statusLine !== 'off', fmt: onOff, help: 'Shows the time to the next beat, and the time left on a keep-alive time.' },
      { key: 'showTokens', label: 'Tokens kept', values: [true, false], show: s => s.statusLine !== 'off', fmt: onOff, help: 'Shows how much the last beat kept warm, as · 347k cached.' },
      {
        key: 'statusHeart', label: 'Its heart', name: 'Turn line heart', values: STATUS_HEARTS, show: s => s.statusLine !== 'off' && s.lineAnimate && !s.reduceMotion,
        fmt: v => (v === 'beat' ? 'one heart, beating' : v === 'off' ? 'still' : VARIANTS.find(x => x.id === v)?.name ?? `${v}`),
        help: 'What the heart starting the line plays. One heart beating keeps the words still; a wider animation moves them as it plays.',
      },
      ...lookRows('line', 'the line', s => s.statusLine !== 'off'),
    ],
  },
  {
    id: 'alerts', title: 'Alerts',
    rows: [
      { key: 'onBeat', label: 'On a beat', values: ALERTS, fmt: alert, help: 'How a beat landing is told: a line in the transcript (log), a toast, both, or nothing.' },
      { key: 'onStop', label: 'On stop', values: ALERTS, fmt: alert, help: 'How beating stopping on its own is told, and why; and auto\'s interval changing with how long the cache lasts.' },
      { key: 'notices', label: 'Notices', values: ALERTS, fmt: alert, help: 'How the rest is told: beats waiting, skipping or going on, a new model\'s cache, a cold send, the auto-continue warning.' },
      {
        key: 'autoContinueWarning', label: 'Auto-continue warning', values: [true, false], fmt: onOff,
        help: "At a session's start, says when Claude Code's question auto-continue would close the cold guard's question before its send-after wait, told as Notices says.",
      },
      {
        key: 'coolHint', label: 'Cooling hint', values: [true, false], fmt: onOff,
        help: 'With beating off, on a chat the cold guard would ask about, says once a session in the turn line when the cache goes cold in a few minutes.',
      },
    ],
  },
]

/** A tab of the pane with no settings, only a page drawn from the session's figures. */
export type ReadOnlyPage = { id: string; title: string }

/** The read-only tabs, ahead of the settings tabs: a new one is one entry here and a page for it in the pane. */
export const READ_ONLY: readonly ReadOnlyPage[] = [{ id: 'summary', title: 'Status' }, { id: 'stats', title: 'Stats' }]

/** Every tab the pane walks: the tab bar, the hotkeys and the arrows. `TABS` stays settings alone, which is what `rowOf`, `accept` and the tool read. */
export const PAGES: readonly ReadOnlyPage[] = [...READ_ONLY, ...TABS]

/** The tab an arrow on the tab bar reaches from the one holding the focus (`tab:<id>`): `by` along the tabs, round at either end. */
export const tabBeside = (focus: string, by: number) => PAGES[(PAGES.findIndex(p => `tab:${p.id}` === focus) + by + PAGES.length) % PAGES.length]!

export const rowOf = (key: keyof BeatSettings) => {
  for (const tab of TABS) for (const row of tab.rows) if (row.key === key) return { tab, row }
  return undefined
}

/** The settings only the person changes: in the menu, or a `/cachebeat` they typed. `set` refuses them. */
export const PERSON_ONLY: readonly PersonOnly[] = ['coldGuardAgents', 'coldSend', 'coldSendWait', 'coldSendUnanswered']
/** A folder's own settings that anyone but the person may drop: the person's alone stay. */
export const droppable = (own: Partial<BeatSettings>) => (Object.keys(own) as (keyof BeatSettings)[]).filter(k => !(PERSON_ONLY as readonly string[]).includes(k))
const MINE: readonly (keyof Mine)[] = ['coldGuard', ...PERSON_ONLY]

/** The settings Claude may change that also decide which agents' messages other sessions check before waking a cold session. */
export const AGENT_KEYS = ['coldGuard', 'coldGuardTokens', 'coldGuardModel'] as const
export type AgentGuard = Pick<BeatSettings, (typeof AGENT_KEYS)[number]>
/** What the person had where Claude changed one of those: for all folders, and in a folder, null where it had none of its own. */
export type Theirs = { all: Partial<AgentGuard>; folder: { [K in keyof AgentGuard]?: AgentGuard[K] | null } }

/** Those settings as agents' messages are checked by: the stricter of what the person had and what stands now, so a change Claude made can only tighten them. */
export function agentGuard(global: BeatSettings, own: Partial<BeatSettings>, theirs: Theirs): AgentGuard {
  const now = { ...global, ...own }
  const before = { ...global, ...theirs.all }
  const had = <K extends keyof AgentGuard>(k: K) => ((k in theirs.folder ? theirs.folder[k] : own[k]) ?? before[k]) as AgentGuard[K]
  return {
    coldGuard: now.coldGuard || had('coldGuard'),
    coldGuardTokens: Math.min(now.coldGuardTokens, had('coldGuardTokens')),
    coldGuardModel: now.coldGuardModel || had('coldGuardModel'),
  }
}

/** What the person set for one session alone, from a record or a transcript: those of its keys the menu would take. */
export function mineOf(stored: unknown): Mine {
  const own = normalizeOwn(stored)
  return Object.fromEntries(Object.entries(own).filter(([k]) => (MINE as readonly string[]).includes(k)))
}

/** A row Enter flips in place: two choices and no typed value. Any other opens its list. */
export const isFlip = (row: Row) => row.values.length === 2 && !row.custom

/** The hex each color row takes when it is custom. */
export const HEX_OF: Partial<Record<keyof BeatSettings, keyof BeatSettings>> = { heartColor: 'heartHex', lineColor: 'lineHex' }
export const HEX_KEYS: readonly string[] = Object.values(HEX_OF)

/**
 * `value` as `key` takes it, the way the pane does: one of the row's choices, or a custom value its
 * reader accepts (35000, or '35k'); a hex for the custom color. Undefined when it takes no such value.
 */
export function accept(key: string, value: unknown): Value | undefined {
  if (HEX_KEYS.includes(key)) return typeof value === 'string' && isHex(value) ? value.toLowerCase() : undefined
  const row = rowOf(key as keyof BeatSettings)?.row
  if (!row) return undefined
  if (row.values.includes(value as Value)) return value as Value
  return row.custom && (typeof value === 'number' || typeof value === 'string') ? row.custom.parse(String(value)) : undefined
}

/** A folder's own settings from the store: those of them the menu would take. */
export function normalizeOwn(stored: unknown): Partial<BeatSettings> {
  const kept = Object.entries(isObject(stored) ? stored : {}).flatMap(([k, v]) => {
    const value = accept(k, v)
    return value === undefined ? [] : [[k, value]]
  })
  return Object.fromEntries(kept)
}
