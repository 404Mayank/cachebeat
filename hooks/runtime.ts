// This process's state: one object, `rt`, that every module of the plugin reads and changes. What survives a reload
// of the module is `rt.s`, saved in the `saved` atom; the rest is this load's own.
// The drawn state (the `cachebeat.*` atoms types/index.d.ts lists) is not here: the engine reads an atom's plugin and key
// only from a const of the file that reads or writes it, so each module declares the atoms it uses, alike everywhere.
import type { SessionPromptCache } from 'claude-code'
import type { BeatSettings, Days, Saved, Ttl } from '../types'
import { DEFAULTS } from './settings'
import type { Theirs, Value } from './settings'
import type { Receiver, Target } from './peers'

/** A timer or clock the engine runs for us: `$.clock.after` or `$.clock.every`. */
export type Clock = { cancel: () => void }

/** What Claude Code says about a resumed conversation as it comes back: the time since its last response. */
export type ResumeHint = { id: string | undefined; secondsSince: number | undefined; at: number }

/**
 * The cold guard's question while it's open: its text, which the AskUserQuestion hook knows it by, and how to close it
 * unanswered, with the reason the ask then rejects with; `afkMs`, once Claude Code's auto-continue closed it, its timeout.
 */
export type Asking = { text: string; close: ((reason: string) => void) | null; afkMs: number | null; arm: () => void } // `arm` begins its wait

export const fresh: Saved = {
  enabled: false, keepUntil: null, lastReal: null, lastWarm: null, lastRead: null, lastWrote: null, nextAt: null, beats: 0, row: null, small: null,
  missed: 0, paused: null, warmModel: null, tail: null, asked: null, turns: 0, compactions: 0, lastCompactAt: null,
  guard: null, mine: {}, stats: {}, seenTtl: null, turnAt: null, heldSince: null, leftFrom: [],
}

/** A saved state as this version reads it: the keys it has, so one a past version saved (the per-session `idle`) is dropped. */
export const restored = (prev: Saved): Saved => ({ ...fresh, ...Object.fromEntries(Object.entries(prev).filter(([k]) => Object.hasOwn(fresh, k))) })

export type Runtime = {
  s: Saved // what survives a reload: saved in the `saved` atom, and in the conversation's record
  // settings
  cfg: BeatSettings // as they apply here: this folder's own over those for all folders
  global: BeatSettings // the settings for all folders
  root: string // this session's folder: where it started, or where /cd or a worktree move took it
  own: Partial<BeatSettings> // the settings this folder has of its own
  theirs: Theirs // the person's Cold guard, there, where Claude changed it
  /**
   * The custom value each setting last took, in its own store key: a preset or a reset leaves it in the
   * setting's list, one Enter from coming back.
   */
  customs: Partial<Record<keyof BeatSettings, Value>>
  // the settings pane
  editsFolder: boolean // the menu saves changes for this folder alone, not all folders
  paneTicker: Clock | undefined
  paneTick: number
  paneEvery: number // the pane's ticker redraws at this many ms; 0 while none runs
  isPaneOpen: boolean // the pane is up: a render still reading its figures when it closes arms no ticker
  ring: string[] // the pane's focusable keys as last drawn, in order
  notice: string // the pane's footer line
  isResetArmed: boolean
  paneSurface: string // where the settings pane last drew: the terminal's keys are walked here, a desktop's its own
  autoContinue: number | null // Claude Code's question auto-continue, in ms, as last read; null: it doesn't auto-continue
  // the heart and the turn line
  ticker: Clock | undefined // the prompt heart's animation clock
  lineTicker: Clock | undefined // the turn line's, at its own speed
  frame: number
  lineFrame: number
  blast: number // the blast frame showing after a beat, or -1
  rowPending: boolean // the turn just ended: its closing row is the next new one drawn
  isStatusOnBand: boolean // the desktop draws no closing row: the band above the prompt carries the countdown
  rowsSeen: Set<string>
  // the main conversation's turns
  busy: boolean // a main-thread turn is running
  turnId: string // that turn's id: its end is told from a fork's by it
  stepping: boolean // a request of that turn is on its way, which keeps the cache warm itself
  isFirstStep: boolean // the running turn's first request has not yet answered
  isTurnWarmed: boolean // a request of that turn read the cache, and stamped when it was sent
  cached: number // tokens the main conversation's last request read from the cache or wrote to it
  resent: boolean // that turn's last request sent the conversation anew, caching it where a beat can't reach
  plainFirst: boolean // the running turn is the conversation's first, answered so far by one request in text alone: no thinking, no tool
  beatsSince: number // beats since the main conversation's last request: a turn coming back after them may have been kept warm by them
  // the cache's lifetime
  ttl: Ttl // the main conversation's cache lifetime, as last read; beats are timed by it. An hour until something tells it
  isTtlSet: boolean // that lifetime was chosen (a variable, the setting, or Claude Code's own report), not guessed from usage crossing into credits
  isTtlKnown: boolean // something told that lifetime; not, it reads `unknown` (a new process before its first response, with no record)
  // Claude Code's own figures for the main conversation's cache (`$.session.usage().promptCache`), as last read; null
  // before its first response, and after /clear or /resume until read again
  promptCache: SessionPromptCache | null
  isCloud: boolean // Claude Code runs on an Anthropic-hosted cloud machine, which pauses a few minutes after the last message
  // beats and their timer
  timer: Clock | undefined
  scheduling: number // counts schedule() calls: one still awaiting when a newer starts leaves the timer to it
  isCovered: boolean // the keep-alive time is set and the cache outlives it, so schedule() armed no beat
  beating: boolean
  beatClaimed: boolean // a beat has entered and not yet been answered: the guard's claim, made before its first await
  retries: number // the failed beats in a row since the cache was last read or written
  limitSaid: { kind: string; resetsAt: number } | null // the used-up limit last told, until a beat is answered: not told again after each message usage credits pay for
  retryAt: number | null // when a failed beat is tried again, which every schedule() keeps to until the cache is read or written
  lateAnswerAt: number | null // a beat answered after its next came due: the next waits an interval from it, until the cache is read or written later
  lastFailure: string | null // the last failed beat's error, said if the cache lapses while beats keep failing
  isFaultSaid: boolean // a step check that threw was said once: said again only after a beat or a turn goes through
  // the conversation's record
  conv: string | null // the conversation this session's record is kept under; none while /clear or /resume hands over
  convs: number // conversations this session has held: a beat answered after /clear or /resume was the one left behind's
  lastKept: string // the record as last written or read, so a save writes only what changed
  keeping: Promise<unknown> // record writes, one after another
  isStoreFull: boolean // a write of the conversation's record was refused: said once in this session
  others: { at: number; days: Days[] } | null // the other sessions' recorded days: read when the pane or `/cachebeat stats` opens, then every ten minutes
  resumeHint: ResumeHint | null // Claude Code's figures for the resumed conversation, until they're applied
  isRestored: boolean // session.start put the resumed conversation's own state in place: a hint arriving later applies at once
  isResumeUnsaid: boolean // a /resume paused beats, to be said once the resumed conversation is in place
  offNote: string | null // why a resumed conversation came back off when the one before was on, or its keep-alive time ran out
  lastCarried: string // what the conversation carries in its transcript, as last written, so a save writes only what changed
  parked: string | null // why this process beats this conversation no more: another process beats it (moved.ts, a debug line's words)
  // the move this process's transcript shows, ← to a session where no turn has run yet: this process beats on for it
  handedTo: { to: string; at: number } | null
  // what Claude has read, and the cold guard
  // session.start has put this load's state in place: before it, nothing is saved. A process Claude Code starts for a
  // conversation ← moved mid-turn runs that turn at once, and its hooks can come ahead of session.start: a save then
  // would read to session.start as a reload's state, and the conversation would start as new
  isStarted: boolean
  fullReads: Set<string> // the loops (`main`, or a subagent's id) whose copy of `state` is whole: a narrow read of any other is widened
  asking: Asking | null
  // messages between sessions (peers.ts, coldsend.ts)
  isUsageLate: boolean // just after /resume, Claude Code's figures are still the conversation left behind's
  peer: PeerFacts | null // what other sessions judge this one's cache by, as last worked out between turns: kept in its record
  ref: string | null // what Claude Code tells this process from another of its name by, once known: the same through /clear, /rename and /resume
  refAsks: number // the times it was asked for: from the first, `learnRef` asks again by itself
  lastRef: string // the ref, its conversation and the day as last written, so a save writes only what changed
  hasSurface: boolean // something here draws, so a question is heard as it shows; a run of the SDK's has nothing
  heardFrom: Set<string> // the addresses of the sessions whose messages the running turn read: a message back to one is a reply
  held: HeldAsk[] // the questions open about messages to cold sessions and settings: Claude Code shows one at a time
  coldNo: Map<string, Refused> // the sessions the person chose not to send to, by id: until they write here again
  coldTurn: 'send' | 'drop' | null // their answer for the rest of this turn
  isColdUnanswered: boolean // such a question ran out: later ones go the same way unasked, until they write here again
  loosenNo: Map<string, string> // the changes to the guard the person didn't allow, by the card's words, and what they typed: until they write here again
  isLoosenUnanswered: boolean // such a card ran out: later ones aren't shown until then
  woken: Map<string, { at: number; among: Receiver['among'] }> // the cold sessions a message was delivered to, by id, and when: their caches are being read
}

/** A question about a message to the cold session `to`, or, with none, about a setting Claude would loosen (loosen.ts). */
export type HeldAsk = Asking & { to: Target | null; isShown: boolean }

/** What the person refused to send to: that session as it was found then, and what they typed on the question. */
export type Refused = { note: string; r: Receiver }

/** What a record adds for other sessions to judge this one's cache by, beside when it was last read. */
export type PeerFacts = { ttl: Ttl | 'unknown'; expiresAt: number | null; isModelNew: boolean; tokens: number | null }

/** The state a module starts with when it loads. */
export const newRuntime = (): Runtime => ({
  s: { ...fresh },
  cfg: DEFAULTS, global: DEFAULTS, root: '', own: {}, theirs: {}, customs: {},
  editsFolder: false, paneTicker: undefined, paneTick: 0, paneEvery: 0, isPaneOpen: false, ring: [], notice: '', isResetArmed: false,
  paneSurface: 'terminal', autoContinue: null,
  ticker: undefined, lineTicker: undefined, frame: 0, lineFrame: 0, blast: -1, rowPending: false, isStatusOnBand: false, rowsSeen: new Set(),
  busy: false, turnId: '', stepping: false, isFirstStep: false, isTurnWarmed: false, cached: 0, resent: false, plainFirst: false, beatsSince: 0,
  ttl: '1h', isTtlSet: false, isTtlKnown: false, promptCache: null, isCloud: false,
  timer: undefined, scheduling: 0, isCovered: false, beating: false, beatClaimed: false, retries: 0, limitSaid: null, retryAt: null, lateAnswerAt: null, lastFailure: null, isFaultSaid: false,
  conv: null, convs: 0, lastKept: '', keeping: Promise.resolve(), isStoreFull: false, others: null, resumeHint: null, isRestored: false,
  isResumeUnsaid: false, offNote: null, lastCarried: '', parked: null, handedTo: null,
  isStarted: false, fullReads: new Set(), asking: null,
  isUsageLate: false, peer: null, ref: null, refAsks: 0, lastRef: '', hasSurface: true, heardFrom: new Set(), held: [], coldNo: new Map(), coldTurn: null, isColdUnanswered: false, loosenNo: new Map(), isLoosenUnanswered: false, woken: new Map(),
})

export const rt: Runtime = newRuntime()

/** Puts `keys` back as a module starts them. */
export function reset(keys: readonly (keyof Runtime)[]) {
  const start = newRuntime()
  for (const key of keys) (rt as Record<keyof Runtime, unknown>)[key] = start[key]
}

/**
 * What each session.start begins afresh: it runs again on a reload, and an enable or a worker respawn, where this
 * module's state may be the one before's. The rest carries over (`s` is put in place from what was saved).
 */
export const ON_START = ['isStatusOnBand', 'paneSurface', 'isPaneOpen', 'others', 'isStoreFull'] as const satisfies readonly (keyof Runtime)[]

/** What another conversation (/clear, /resume) begins afresh, beside `s`: Claude's copy of the state went with it, and nothing of it is cached yet. */
export const ON_NEW_CONVERSATION = ['isUsageLate', 'fullReads', 'cached', 'resent', 'beatsSince', 'promptCache', 'retries', 'retryAt', 'lateAnswerAt', 'lastFailure', 'limitSaid', 'parked', 'handedTo', 'peer', 'heardFrom', 'coldNo', 'coldTurn', 'isColdUnanswered', 'loosenNo', 'isLoosenUnanswered'] as const satisfies readonly (keyof Runtime)[]

export const MIN = 60_000

/** Why a cold guard's question closed as /clear or /resume took its conversation away. */
export const LEFT_BEHIND = 'the conversation changed: cachebeat dropped the message'

export const MODEL_CHANGED = 'the model changed'
export const COLD = 'the cache went cold'
export const REWOUND = 'the conversation was rewound'
export const REFUSED = 'the API refused the beat'
export const FAILING = 'beats kept failing'
export const LIMITED = 'a usage or rate limit was reached'
// nothing of a resumed conversation is cached in this process, and Claude Code may warn it's uncached before the next
// message re-reads it: a beat would pay for that re-read before the user chose to
export const RESUMED = 'this conversation was resumed'
// ← or /background continued the conversation in this new process: Claude Code forks nothing for a session until a
// turn has run in it (`nothing-to-fork`), so beats wait for its first message here, as after a resume
export const MOVED = 'this conversation moved here from another session'
export const OUT_OF_REACH = "this chat's cache was just rewritten by Claude Code, so a beat can't reach it yet"
// a conversation's first turn, one request answered in text alone: Claude Code sends the conversation anew with the next
// message, and a beat before it reads only the part every chat shares and writes the rest, for nothing
export const FIRST_TURN = "Claude Code caches a chat's first message again with the next, where a beat can't reach"
// two beats in a row the cache didn't serve, its lifetime as it was: something else evicts it or changes its prefix, and
// beating more often would only pay for more writes
export const UNREACHED = "beats aren't reaching the cache"
/** Tokens past which a beat wrote more than its own line: it missed what the last request cached. */
export const MISSED = 1000
