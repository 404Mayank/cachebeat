export type Pulse = 'hidden' | 'waiting' | 'armed'

/** What survives a reload of the module (a file save). */
export type Saved = {
  enabled: boolean
  keepUntil: number | null // wall ms until which beats keep the cache warm, then this session turns off; null: no time limit
  lastReal: number | null
  lastWarm: number | null
  lastRead: number | null // tokens the last beat read from the cache
  lastWrote: number | null // tokens the last beat wrote to the cache: what wasn't cached
  nextAt: number | null
  beats: number // in this session
  row: string | null // the latest turn's closing row, which carries the status line
  small: string | null // why the context is not kept warm, while it is under the minimum
  missed: number // idle beats in a row the cache didn't serve, its lifetime unchanged: one is an eviction, a second pauses beats; a turn reading the cache resets it
  paused: string | null // why beats wait for the next turn though the cache was warm: a model switch, a compaction
  warmModel: string | null // the model the last request ran on, whose cache a beat keeps warm
  tail: string | null // how the conversation ended after the last turn: another ending means /rewind took it back
  asked: number | null // when the user last sent a message (a turn's start): Stop after idle counts from it
  turns: number // turns this conversation has had: after its first, Claude Code can cache it anew out of a beat's reach
  compactions: number // the main conversation's compactions cachebeat has seen; /clear and /resume start the count again
  lastCompactAt: number | null // when the latest was
  guard: boolean | null // this session's own Cold guard, over the setting's; null follows the setting
  mine: Mine // what is set for this session alone about messages between sessions, over the settings'
  stats: Days // this conversation's counts, by day, for the Stats page
  seenTtl: Ttl | null // the cache lifetime the main conversation's last response showed; kept in its record, for a new process before its first response
  turnAt: number | null // when the main conversation's last request was sent; kept in its record, for a new process to count the cache from
  heldSince: number | null // when this process took the conversation's id: a mark in its transcript that it moved on, older than this, is another process's
  // moved here by ←, before its first turn here: the sessions it came from, whose process may beat on for it, so the
  // cache's last read is the latest in their records too (moved.ts); empty once a turn has run here
  leftFrom: string[]
}

/** The settings of messages between sessions, which a session can also have for itself. */
export type Between = 'coldGuardAgents' | 'coldSend' | 'coldSendWait' | 'coldSendUnanswered'
/** The settings the guard on those messages goes by, which Claude loosens only with the person's Allow (loosen.ts); `coldGuard`, too, is kept as they had it. */
export type GuardKey = Between | 'coldGuardTokens' | 'coldGuardModel'

/**
 * What is set for one session alone, over the settings: those, and the Cold guard as the person switched it themselves
 * (`guard` holds the last switch, Claude's `set` included, and is what the person's own messages go by).
 */
export type Mine = Partial<Pick<BeatSettings, Between | 'coldGuard'>>

/**
 * What a conversation carries with it, kept in its transcript: the session that wrote it, and that session's state, so the
 * session ← or /background continues it in can tell it was moved there, and pick up as it was left. Its parts are its record's.
 */
export type Carried = {
  v: 1
  id: string // the session that wrote it
  enabled: boolean
  keepUntil: number | null
  beats: number
  guard: boolean | null
  mine?: Mine
  warm: number | null // the cache's last read
  turnAt: number | null // when the last request was sent
  ttl: Ttl | null
  turns: number
  real: number | null // the last turn's end
  asked: number | null // the last message's
  paused: string | null
  model: string | null // the model the cache was warmed on
}

/** One day's counts for a conversation. `beatCost` and `avoided` are weighed when counted, by the request's own model and lifetime. */
export type Day = {
  beats: number
  read: number // tokens beats read from the cache
  wrote: number // and wrote to it
  beatCost: number // what beats read and wrote, in input-token equivalents
  kept: number // turns that came back to a cache only beats kept warm
  avoided: number // and the re-cache they avoided, in input-token equivalents
  cold: number // messages sent on a cold cache: answered Send, sent unanswered, or from where nobody is asked
  coldTokens: number // and the tokens they cached again
  held: number // messages the cold guard asked about, whatever the answer
  blocked: number // messages from this session's agents to a cold session, not delivered
  common: boolean // some figure was weighed by the common ratios: a model the price table lacks
}
/** Days by local date, `2026-11-23`: at most the last 30. */
export type Days = Record<string, Day>

/** A section of what the `state` tool reads, as its `only` names it. */
export type Section = 'context' | 'cache' | 'session' | 'settings'

/** How long the main conversation's prompt cache lives. */
export type Ttl = '5m' | '1h'

/** How an event is told: a line in the transcript, a toast, both, or not at all. */
export type Alert = 'none' | 'log' | 'toast' | 'both'

export type Effect = 'steady' | 'flash' | 'flow' | 'mixed'
export type Speed = 'slow' | 'normal' | 'fast' | number // a number: ms a frame
export type Timing = 'linear' | 'lubdub'

/** How one part draws and moves: the heart under the prompt, or the turn line. */
export type Look = { color: string; customColor: string; effect: Effect; animate: boolean; speed: Speed; timing: Timing }

/** The settings: kept in the plugin's store for all folders, and a folder may have its own of any of them. */
export type BeatSettings = {
  defaultOn: boolean // new sessions start beating
  interval: number | 'auto' // minutes of idle before a beat; auto fits the cache's lifetime
  stopAfterHours: number // since the last real turn
  stopAtUsage: number // percent of any rate-limit window
  onCold: 'wait' | 'stop' // the cache went cold before a beat reached it (a sleeping computer, retries): wait for the next turn, or stop
  skipSmall: boolean
  skipSmallTokens: number
  coldGuard: boolean // ask before sending a message to a session whose cache has gone cold
  coldGuardTokens: number // the smallest chat it asks about
  coldGuardUnanswered: 'drop' | number // a question left unanswered: the message isn't sent, or is after this many minutes
  coldGuardModel: boolean // the guard asks after /model too, while the new model has no cache of the chat
  coldGuardAgents: boolean // other sessions' messages into this one are checked too, by the session that sends them
  coldSend: 'ask' | 'decide' | 'never' | 'send' // an agent here messages a cold session: ask the person, let the agent decide, never send, or send
  coldSendWait: number // minutes that question stays open, the message held
  coldSendUnanswered: 'drop' | 'decide' | 'send' // and what becomes of the message when no one answers it
  // the heart under the prompt
  heartPlacement: 'tail' | 'line'
  variant: string
  showCount: boolean
  heartColor: string // 'dim', a theme key, a preset, or 'custom'
  heartHex: string // #rrggbb, when heartColor is custom
  heartAnimate: boolean
  heartEffect: Effect
  heartSpeed: Speed
  heartTiming: Timing
  // the line under the latest turn
  statusLine: 'below' | 'spaced' | 'off'
  showCountdown: boolean
  showTokens: boolean
  statusHeart: string // what the heart starting the line plays: beat, off, or an animation's id
  lineColor: string
  lineHex: string
  lineAnimate: boolean
  lineEffect: Effect
  lineSpeed: Speed
  lineTiming: Timing
  onBeat: Alert
  onStop: Alert
  notices: Alert
  autoContinueWarning: boolean // at a session's start, say when Claude Code's question auto-continue cuts the cold guard's send-after wait short
  onModelSwitch: 'wait' | 'warm' // after /model while idle: wait for the next turn, or have the next beat write the new model's cache
  reduceMotion: boolean // the heart and the turn line hold still, the heart a glyph for its state: ♥ armed, ♡ waiting, ◌ paused, × stopped
  coolHint: boolean // while beating is off, once a session, a hint in the turn line when the cache is about to go cold
}

/** A session's folder, and the settings it has of its own: those win over the ones for all folders there. */
export type Folder = { root: string; own: Partial<BeatSettings> }

/** Where the settings pane is: a tab, and the row whose picker is open over it. */
export type PanePage = { tab: string; picker: keyof BeatSettings | null }

declare module 'claude-code' {
  /** The tools this plugin registers, as the model calls them; `parseSet` checks every value. */
  interface McpToolInputs {
    mcp__cachebeat__state: { only?: readonly Section[] } // the sections to read; none named: all of them
    mcp__cachebeat__set: {
      session?: { enabled?: boolean; keepAliveMinutes?: number | null; keepAliveUntil?: string; coldGuard?: boolean | null } & { [K in Between]?: BeatSettings[K] | null }
      settings?: { [K in keyof BeatSettings]?: BeatSettings[K] | null } // null resets to the default
      folder?: { [K in keyof BeatSettings]?: BeatSettings[K] | null } | null // null follows all folders; the whole null drops every one
      global?: { [K in keyof BeatSettings]?: BeatSettings[K] | null } // another name for settings, as /cachebeat says it
      local?: { [K in keyof BeatSettings]?: BeatSettings[K] | null } | null // and for folder
    }
  }
  interface PluginState {
    cachebeat: {
      pulse: Pulse
      saved: Saved | null
      frame: number
      line: string
      lineFrame: number // the turn line's own animation clock
      settings: BeatSettings // as they apply here: this folder's own over those for all folders
      folder: Folder // this session's folder and its own settings
      tick: number // the settings pane's preview clock
      page: PanePage
      focus: string // the key of the pane's focused element, or ''
      cloudNoted: boolean // the cloud note was said in full in this session: one line after
      nudge: string // the hint while beating is off and the cache is about to go cold, or ''
      nudged: boolean // that hint was shown in this session: once is enough
      away: string // what beats did while the person was away, said on their return, or ''
      carried: Carried // kept with the conversation, in its transcript: see Carried
    }
  }
}
