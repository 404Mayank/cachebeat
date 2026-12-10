# Engine fixes for 0.12.0

Decisions and gotchas from the engine pass on top of the refactor (`hooks/runtime.ts` … `hooks/toolHandlers.ts`). The UX pass ran in parallel; what it needs from the engine is listed at the end.

## The cache's lifetime: evidence, not a finding that sticks (items 1, 2, 11)

**Before:** two beat misses in a row on an hour's cache set `isCacheShort`. Beats then came every 4 minutes (twelve times the cost), and the flag cleared only when a request landed more than six minutes after the last read, which 4-minute beats prevent. It was saved, so it outlived `/clear`, `/resume` and reloads. `missed` was reset only by a beat that was served.

**Now** `ttlOf` (ttl.ts) reads the lifetime from the evidence each time, strongest first:

1. `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, the `promptCacheTtl` setting, `ENABLE_PROMPT_CACHING_1H` (Claude Code's own order).
2. `$.session.usage().promptCache.ttl`, Claude Code's report.
3. `seenTtl`: the lifetime the main conversation's last request wrote its cache for, from its write split (`TurnUsage.ephemeral_1h_input_tokens` / `ephemeral_5m_input_tokens`): any one-hour write says `1h`, five-minute writes alone say `5m` (`splitTtl`). With no split (nothing written, or a provider that names none) it keeps Claude Code's report, as before. It's kept in the conversation's record for a new process.
4. A usage window at 100%: credits pay, at five minutes. A guess (`isTtlSet` false).
5. Unknown.

`seenTtl` moved above the credits guess: it says what the cache actually holds, which a window crossing 100% doesn't change for an entry already written.

**What updates after a fork (a beat), and what only after a main turn,** as the 2.1.340 declarations say:

- The write split is on `TurnUsage` alone (`turn.step`'s and `turn.complete`'s `usage`). A fork's `usage` is a `ModelUsage`, with no split. So beats never move `seenTtl`, and beat Stats keep weighing writes by the current lifetime.
- `promptCache` is "the main conversation's prompt cache: the status line's `prompt_cache` figures". `session.measure` "fires … after each main-thread turn". `expiresAt`'s doc says "each request moves it, inside a turn and between turns", which doesn't say whether a fork counts. **Not checked live.** So the code doesn't assume either way: a miss's cause is taken as the beat's only when `expiresAt` moved after the beat was sent (later than before the fork, and past its send: `freshCause` in beat.ts). Otherwise the cause shown would be an earlier turn's.

**A beat the cache didn't serve, idle** (`got < wrote`): it's counted, the lifetime is read again (quietly: the beat says it in its own words), and `missOutcome` decides:

- **Cache gone cold** set to stop: stops, as before.
- A set interval as long as the (new) lifetime or longer: stops, as before ("beating every 10m outlasts…"). Usually the pre-fork check stops it first; after the fork it can only happen when the lifetime changed during the beat.
- The lifetime changed since the beat was timed (credits started paying, a setting changed, Claude Code now reports another): the miss is explained. Beats follow it (auto: 4m or 50m), the misses count from zero, and it's said.
- Otherwise, an eviction or a changed prefix: the first miss goes on (the beat wrote it afresh), the second in a row pauses until the next turn (`UNREACHED`, "beats aren't reaching the cache"). **Beats never come more often because of a miss**: that would only pay for more writes. A set interval under the lifetime gets the same rule (item 11; before, any miss stopped it, against the README).

`missed` resets when a main request reads the cache (`cache_read_input_tokens > MISSED`, in `turn.step`, or `turn.complete` for a turn whose requests cachebeat didn't see). `/clear` and `/resume` start from `fresh`, so it resets there too.

**A `ttl_expired_5m` cause doesn't override the lifetime on its own.** A cause comes only with `promptCache`, whose `ttl` ranks above it. If that `ttl` says an hour, the beat's request just wrote the cache for an hour, so the expiry was the old entry's; the cause is shown, and the miss counts as any other. If it says five minutes, the lifetime already changed and beats follow it.

**Any interval change from the lifetime is said**, through `announce` (On stop) since the final pass, so it is as visible as a stop when Notices is off; a set interval going on after a miss stays a notice (`tell`). `readTtl` tells "the cache now lasts 5 minutes: beats come every 4m" (or an hour, 50m) when a lifetime it already knew changes and moves the interval, with beating on. The first read (unknown to known) isn't said: that's a new session learning its lifetime, not a change.

**Old saved state:** `restored()` keeps only the keys `fresh` has, so a saved `isCacheShort` is dropped on reload. `Saved` keeps `isCacheShort?: false` as a deprecated field only so `paneController.tsx` (the UX pass's file, `AUTO[rt.s.isCacheShort ? '5m' : rt.ttl]`) still compiles; it should read `AUTO[rt.ttl]`, and the field can go then.

## Compaction

Beats still pause after a compaction until the next message (user's decision, 2026-12): the compacted conversation is a new prefix nobody has cached, so a beat would pay its whole write itself and can't save anything the next message wouldn't pay anyway.

## The store (items 3, 4, 12)

- **`pruneRecords` deletes first and stamps `prunedAt` last, and never throws.** Before, it wrote `prunedAt` first, unguarded: a store over its 4 MiB limit refused it, nothing was deleted (so the store stayed full), and the error escaped `session.start` (the engine skipped the hook after the command and tools were registered, so its `next(e)` never ran). Now a refused stamp only means another pass at the next start; a failure goes to the debug log.
- **`storeSet` retries a refused write once, after a forced prune** (`pruneRecords($, true)`, past the once-a-day gate). `keepRecord` uses it, and so do the settings writes. Pruning only drops records past 30 days, so a store full of recent records still refuses; then the old "can't be written" line is said once, as before. A write also rejects when it can't get the store's lock in time, which the retry covers too.
- **The store has compare-and-set** (2.1.340): `$.store.get(key, { isVersioned: true })` answers `{ value, version }`, and `$.store.set(key, value, { ifVersion })` writes only while the key stands at that version, answering `{ isSet, version }`, decided under the store's lock across sessions. A versioned read may write (to give the key a version), so it can reject as a write does.
- **Settings writes are patches, compare-and-set** (`patchKey` in config.ts): each of `settings`, `folders` and `customs` is read versioned, the change applied to what the store holds (only the keys this change touched), and written with `ifVersion`; a lost race reads again, up to five times. So two sessions changing different settings, or different folders, no longer lose one. `customs` is checked with `isObject` (an array or a string there was spread into the object before).
- **The window left:** each key is atomic on its own, not the three together. A change that touches both `settings` and `folders` (the `set` tool with both `settings` and `folder`) can land one and fail the other; the failure reloads what the store has and says so, and the `set` tool's answer names what was saved (`SettingsError.saved`) as well as what failed. Two sessions writing the same setting still end with the later one's value, as they should. `paneController.tsx` (not this pass's file) reads `customs` with a cast and no `isObject`.
- **A save the store refuses is said** (item 4). `changeSettings` reloads the settings as the store has them (so the session doesn't act on what wasn't saved), says `cachebeat: couldn't save <setting>: <reason>` in the transcript and the debug log (`fault` in alerts.ts: the transcript whatever Notices says, since the person asked for it), and rejects with a `SettingsError` (`what`, `reason`; `message` is the line without the prefix). The `set` tool answers `{ deny }` with it and changes nothing of the session. A pane action's `fireAndForget` still logs it to the debug log, and its `.then(say…)` is skipped, so no false "saved" notice; `/cachebeat global …` rejects, and the engine skips the command's hook.
- **In the test kit a hook that throws is skipped, and the call goes on beneath it.** A refusal has to be thrown by the terminal hook (`store.set` in the harness: `fillStore('all')`, `refuseOnce(key)`); a `store.*` hook a test registers above it that throws is skipped. The kit's reason then reads "no implementation for store.set", so tests match the line's shape, not the reason. A test module can't register `store.set` a second time; `store.*` with `next.event` can.

## Beats that fail or throw (items 5, 9)

- **A thrown beat re-arms.** The timer's beat that finds another beat's claim returns without arming (its chain ends). If the claiming beat (`/cachebeat now`) then threw (say `$.session.model()` rejected), nothing scheduled, and the line read "due now" forever. Now `beat()` catches: unless a newer `schedule()` began since it entered (`rt.scheduling` moved), it arms a retry a minute on (`scheduleRetry`), then rethrows. A timer's beat that throws also goes through `checkSafely`, which sees the newer call number and arms nothing more, so there is one chain.
- **`schedule()` that throws re-arms.** It cancels the timer and clears `nextAt` before its first await, so a throw (the usage read failing) left no timer. Now a throw with no timer armed and no newer call sets one to run `schedule()` a minute later; the error is still rethrown, as callers saw it before. Arm-before-cancel was the alternative; it would leave the old chain running beside the new one in the window, which the call numbers exist to prevent.
- **A failed beat's retry goes through `schedule()`** via `rt.retryAt`, which every `schedule()` keeps to until the cache is read or written (`warmFrom` clears it). Before, the retry set `nextAt` and the timer itself, with no pulse, save or redraw, and any `schedule()` meanwhile dropped the retry time.
- **A retry comes before the cache lapses:** at `min(now + RETRY, ownExpiresAt − 15s)`. On a five-minute cache a beat failing at 4m retries at 4m 45s, not at 5m, where it found the cache gone. When no try is left in time, beats pause (`FAILING`) saying `<error>, and the cache lapses before another try`; a cache that went cold while beats kept failing (a sleep between tries) says `beats kept failing (<error>) until the cache went cold`. The API's failure is the cause, not a cold cache. With **Cache gone cold** set to stop, it stops with the same words.

## Stats (items 6, 7, 10)

- **A beat's cost counts its uncached input and its output:** `input_tokens` at one input token each, `output_tokens` at the model's output ratio (`ratiosOf(...).output`, output price over input price: 5 for every listed model, and the common ratio). A fork's `usage` is its completions summed. On a 90k beat that adds about 10 tokens: an undercount, not a large one.
- **A kept turn's avoided write is weighed by the turn's own split** (`keptAdd(..., split)`: the 5m and 1h write ratios averaged by the tokens written at each), falling back to the lifetime when the turn wrote nothing or names no split. Beats keep weighing writes by the current lifetime, since a fork's usage has no split. Cold sends count raw tokens (`coldTokens`, counted before the send), so there is no write to weigh there.
- **The out-of-reach beat and the one set aside after `/clear` or `/resume` now count** what they read and wrote, as no beat (like a new model's first write). The set-aside one counts in the record this session now keeps (the new conversation's): the Stats page adds every record, so the totals are right, though the day lands under the other conversation.

## Resume (item 8)

`seconds_since_last_response` counts from the last response's end; the record's `turnAt` is when that response's request was sent, earlier by the answer's length. `warmFrom` keeps the later, so the hint won, and a resumed process could think the cache warm up to an answer's length too long and let a cold send through unasked. Now `seedFromResume` doesn't apply a hint later than a recorded `turnAt` (the record's beats, `warm`, still apply). A record whose `turnAt` lags a later turn that never got written (a full store) makes the cache read cold sooner: the guard then asks when it needn't, the safe way round.

## Claude Code's cache figures (item 14)

- `rt.promptCache` holds `$.session.usage().promptCache` as last read (`readTtl`, `cacheNow`, and `session.measure` with `promptCache` in `changed`). It's reset on `/clear` and `/resume`, and `cacheFacts` passes it only once this conversation has been cached here (`lastWarm` set), since Claude Code may still report the conversation left behind's.
- **`expiresAt`:** the view's expiry is the later of cachebeat's own count and Claude Code's (beats renew what Claude Code may not see). **Beats are still timed by cachebeat's own count** (`ownExpiresAt`: `isCovered`, the retry's latest time): whether Claude Code counts from a request's start or its answer's end isn't documented, and the answer's end would make a beat late on a five-minute cache. The cold guard does read the later expiry, so if Claude Code counts from the answer's end, it may let a send through up to an answer's length after the cache lapsed. Not checked live.
- **`recacheTokens`** is preferred for the view's `contextTokens`, which the cold guard asks with and the Status page and `state` show; the last response's size otherwise (before the first response, and after a compaction until the next).
- **`lastMissCauses`** becomes `missCause` (`missCauseText` in cache.ts): a client change wins ("the prompt changed: the tools, the effort level"), then "expired (5m)" or "expired (1h)", then "evicted by the server"; `unknown` is none.
- **`isWarm`** is carried as `claudeCodeWarm`, for the Status page. It judges nothing, since it can't see beats.
- **`session.measure`:** a `promptCache` whose `ttl` differs from the one in use reads the lifetime again; a change re-arms beats at once and is said.

## A backgrounded session (item 13): the API has no link to follow

What 2.1.340's declarations give at a session's start; none of it names the session it came from:

- `session.start`'s input is `{ cwd, surface, isInteractive }`, nothing more.
- `classic.SessionStart` has `source: 'startup' | 'resume' | 'clear' | 'compact' | 'fork'` and `session_id`, which is the **new** id (as `--fork-session` showed live: the hint's id is the fork's own). The resume fields (`seconds_since_last_response`, `context_tokens`, `prompt_cache_likely_expired`, `estimated_cache_write_usd`) describe the transcript, not its origin. No parent, forked-from or resumed-from id.
- `$.session.info()` has `transcriptPath`, `promptId`, `isHosted`, `isWorkspaceRemote`, `state`; no origin. `session.attach` and `session.detach` are a remote client joining or leaving the same session's roster (a phone, the desktop app), not a session moving to the background host.
- `session.end` carries the ending session's own id (`sessionId`, `resume.id`) and a reason of `clear`, `resume`, `logout`, `prompt_input_exit`, `other` or `unload`; nothing says where it goes. `session.load` is raised only for a swap within this process (`/resume`, `/clear`, `/branch`, `/btw`, `/rewind`).

So a session the background host starts under a new id reads no record of its own and starts as **New sessions start** says, losing on/off and the keep-alive time; `--resume` keeps the id, which is why it kept them. Not fixed in this pass. **What would work without an id:** match by content. Keep the conversation's `tail` (length and hash of its last messages, already saved for `/rewind`) in its record, and when a session starts with messages and no record of its own, take the most recent record whose tail matches, carrying on/off, the keep-alive time, the guard and the cache's times (not its Stats days, which the other record keeps). It would also carry them into a `--fork-session` copy, which the README says starts fresh, and two live sessions would then beat one prefix: a product decision. A live probe should come first: which `source` the background host's start raises, and whether `session.start` sees the messages.

## What the UX pass needs from this one

- `paneController.tsx` reads `AUTO[rt.s.isCacheShort ? '5m' : rt.ttl]`; make it `AUTO[rt.ttl]` (or `idle()`), then drop `isCacheShort?: false` from `Saved` in types/index.d.ts. It also reads `customs` without `isObject`.
- `tools.ts`'s `notices` description says "beats every 4m once auto finds the cache lasts 5 minutes"; now it is beats following a change in how long the cache lasts, or waiting after two misses in a row.
- A pane action that saves can catch `SettingsError` (config.ts) for its footer notice: `err.message` is "couldn't save <setting>: <reason>". The line is already said in the transcript.
- `factsOf` returns `EngineStatusFacts`: `cache` adds `missCause`, `claudeCodeWarm`, `expiresAt`. `cacheNow()`'s `CacheView` adds `ownExpiresAt`, `claudeCodeWarm`, `missCause`, and its `contextTokens` prefers Claude Code's `recacheTokens`. A new pause reason, `UNREACHED` ("beats aren't reaching the cache"), shows as `session.paused`.
