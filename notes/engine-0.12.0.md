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

**Any interval change from the lifetime is said** (Notices): `readTtl` tells "the cache now lasts 5 minutes: beats come every 4m" (or an hour, 50m) when a lifetime it already knew changes and moves the interval, with beating on. The first read (unknown to known) isn't said: that's a new session learning its lifetime, not a change.

**Old saved state:** `restored()` keeps only the keys `fresh` has, so a saved `isCacheShort` is dropped on reload. `Saved` keeps `isCacheShort?: false` as a deprecated field only so `paneController.tsx` (the UX pass's file, `AUTO[rt.s.isCacheShort ? '5m' : rt.ttl]`) still compiles; it should read `AUTO[rt.ttl]`, and the field can go then.

## Compaction

Beats still pause after a compaction until the next message (user's decision, 2026-12): the compacted conversation is a new prefix nobody has cached, so a beat would pay its whole write itself and can't save anything the next message wouldn't pay anyway.
