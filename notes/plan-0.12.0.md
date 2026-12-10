# 0.12.0: the UX pass

What the UX pass of 0.12.0 changed, why, what the 2.1.340 API allows and doesn't, and what was checked live. The engine pass ran beside it: [engine-0.12.0.md](engine-0.12.0.md). Built on the worktree branch off `ccr-c54d07c3-7w0vy4`, with the engine pass merged in (f0322dc).

## Decisions, item by item

### First contact (UX1, FEATURE 1)

- **First-run line.** The first session after install logs once: `installed. Beating is off here: /cachebeat on keeps … The cold guard is on: …`. A store key `introduced` marks it said. An existing user (the store has `settings`, `folders`, or another conversation's `session:*` record) gets the key and no line. Registered in `render.tsx` as `on('session.start', { isInteractive: true }, …)`, after `next(e)`, so lifecycle.ts has loaded the settings and the session's state.
- **Cooling hint** (setting `coolHint`, Alerts, default on). With beating off, on a chat of `coldGuardTokens` or more, the turn line says `♡ cache goes cold in 4m · /cachebeat on keeps it warm`, from 5 minutes before an hour's cache lapses (2 for a five-minute one), counting down each minute, gone when the cache is. Once a session: the atom `nudged`. With the turn line off it's told as Notices says (so Notices none silences it). Not in a cloud session (beats don't outlive the machine's pause there). Lives in `view.ts` (`coolingHint`, called by `refreshLine`): every `schedule()` ends in `refreshLine`, so a turn's end arms it, and its own `$.clock.after` brings the next look. A module timer: a reload drops it, and the reload's `session.start` → `schedule()` arms it again.
- **Away line.** The person's first message after beats ran says `while you were away, 3 beats kept 184k tokens warm` (Notices). Read in the guard's `prompt.submit` from `rt.beatsSince` (beats since the last main request, the engine's counter) and `rt.s.lastRead`; `awaySaidAt` keeps a resent message from saying it twice. Live: the log line drawn from `prompt.submit` *does* show (just above the message), unlike the mid-turn case in mods-gotchas.

### The cold guard (UX2)

- **(a) Copy.** `cachebeat: not sent. … Your message is back in the prompt: Enter asks again, or /cachebeat guard off stops asking.` The `Prompt dropped by a hook:` before it is Claude Code's: `PromptSubmitResult` is `{ drop: string }` alone ("a hook's text is shown to the user as the reason"), with no field to word or hide the prefix. The binary has the string once, in its table. **Not possible** to change.
- **(b) "Type something else".** Claude Code's own Other row; `$.ui.ask` takes only `options`, `header`, `multiSelect`, so it can't be hidden (mods-gotchas G1–G3). The typed text comes back as the answer. Now the message is dropped with `…back in the prompt with what you typed under it…`, and 250 ms later `$.prompt.fill({ text: original + '\n' + typed })` (replace) puts both in the box. **Live:** the box held `say yes` / `and keep it short`. The delay matters: Claude Code puts the dropped text back after the hook returns, so a fill inside the hook would be overwritten. Only for `composer` messages.
- **(c) Countdown.** `$.ui.ask` has no handle to change its text. A `ui.render` hook on `AskUserQuestion` *can* draw up to 12 rows above the dialog and redraw on an atom, so a live countdown is possible; not built (one more site, and the remote surfaces count rows their own way). The question states the clock time instead: `Unanswered, it isn't sent, and this closes at 2:29 PM.` / `Unanswered, it's sent at …`. Claude Code's auto-continue can still act sooner; the question doesn't try to say when (it depends on terminal focus).
- **(d) Send and keep warm.** Offered while beating is off (three options plus Claude Code's two). It sends and sets `rt.s.enabled`; the turn's `turn.start` schedules. **Live:** the turn line read `♥ next beat in 4m` after it.
- **(e) /model.** `classic.PreModelSwitch` (observe only) notes `to_model` when `prompt_cache_warm && source !== 'sdk'`: Claude Code asked "Switch model?" itself. The next message on that model doesn't get the guard's question (it's still counted as a cold send for Stats). A declined switch leaves the model as it was, so nothing changes. `PostModelSwitch` couldn't be registered again: **the engine refuses a second `on()` of an event without a matcher in one module** (`registered twice without a matcher`), and lifecycle.ts has it. PostModelSwitch has `prompt_cache_warm` and `source` too, but the existing tests raise it without a Pre, so Pre is the cleaner signal. **Live:** `/model sonnet` showed Claude Code's question; after Yes, the next message went straight through.
- **(f) Miss cause and tokens.** The view's `contextTokens` prefers Claude Code's `recacheTokens` (engine). The question adds `(last miss: evicted by the server)` or `(last miss: the prompt changed: the tools)` when Claude Code gave a cause other than an expiry ("cold for" says that). Status has a `Last miss` row when there is one.
- The question names itself: text `cachebeat: …`, header chip `Cold cache`.

### Layout (UX3)

- Setting rows are one line: `fit()` cuts the value with `…`, keeping a list's ` ›` at the end, a cell left for the focus mark. Buttons can't take `wrap`; Status values are `<Text wrap="truncate-end">`. Status's label column is 14.
- Status's cache row leads with the time left (`warm, 48m left (1h lifetime, …)`): the cut takes the end.
- Stats keeps as many columns as fit, 30 days and this session first (`KEPT`), each 13 cells; the strip drops its `30 days ago → today` when it wouldn't fit.
- `↓ more` replaces the rule under the tab bar when the page is longer than the window (`scroll.bodyRows`, `scroll.offset` in the Pane props): rows are counted per page (`barRows`, `rowsOf`). Drawn only where the top shows; once scrolled, the person knows.
- `if unanswered` reads `don't send` (its 5 minutes are in the help). The guard's session override reads `on · this session only`; the help says what the settings say.
- Footers are short enough for a docked pane (~48 columns at a 120-column fullscreen terminal).

### Focus and keys (UX4, FEATURE 11)

- **`ui.key`** (matcher `{ component: 'Pane', requestId: 'cachebeat-settings', key: [...] }`, literals so validate doesn't flag Enter) takes ←, →, ↑, ↓ and 1–7. Pure reading in `paneKey()` (paneController.tsx), tested; the kit raises no `ui.key` on a pane and its `$.ui.scroll` is the plugin's, so neither path can be driven there.
- **↑↓ arrive as focus-ring moves**, not `ui.scroll` (live: ↓ on the tab bar moved to the next tab through `ui.focus`). So ↑↓ are taken in `ui.key` too: on the bar ↓ goes into the tab, ↑ stays; in a tab ↑ from the first element climbs to the bar; past the last, the key goes on and the window scrolls.
- ←→ show the tab beside from the bar or a tab (landing on its first element); in a list ← goes back, → does nothing. A field (`custom`, a hex) keeps every key.
- Digits: passed to the hotkeys while the prompt is empty (`$.prompt.read()`), else inserted into the prompt (`$.prompt.fill({ mode: 'insert' })`).
- **Focus:** the Pane props carry `isFocused`; the footer says `click a tab or /cachebeat settings to use the menu` while it's false. A tab press then reopens the pane with `focus: true` first. Claude Code grants focus only over an empty prompt ("text in the composer … refuse it"), so with text in the box the click shows the tab without the keys. Not checked live (tmux sends no clicks here).
- **Status has actions**: Turn on/off, keep warm 30m/1h/2h/4h, Beat now (`STATUS_ACTIONS`). Beat now left the Beating tab; Reset all stands alone there.
- **Names:** `Stop when idle for` (hours) and `Beat after idle` (minutes), each help naming the other; `If cache goes cold` (`wait for your next message` / `stop beating`); `Settings for: All folders (global) / This folder (local)`.
- **Motion:** no group row (a sub-page would be a new pane concept). `Reduce motion` (Heart tab, first) hides Animate, Effect, Speed, Timing and the line's heart on both tabs.

### Grammar (UX5, user's decisions)

- `status` = bare; `help` multi-line, one example per command, every line under 76 cells (Claude Code indents the reply 5 and prefixes `cachebeat: `). Unknown words are named: `didn't understand "foo"`. Answers echo the words: `2h → this session: …` (errors aren't echoed; they name the word).
- `until <time>`: strict `parseClock` (5pm, 5:30pm, 5:30 pm, 17:30; 12am midnight, 12pm noon; refuses 5, 5:7, 25:00, 13pm, tomorrow), `nextClock` via local `Date.setHours` (past today: tomorrow, DST-safe), 5m–48h. No other aliases.
- `global|local <minutes>` sets only the interval (`setSettings`, which reschedules a beating session).
- The `set` tool takes `global`/`local` (schema entries without a shape, parsed as `settings`/`folder`) and `session.keepAliveUntil`. The clock lives in a `tool.call` hook in guard.ts, registered before toolHandlers.ts's (first registered is outermost), which rewrites it to `keepAliveMinutes` rounded up, so the deadline reads as asked.

### Copy (UX6, UX7)

- "next message" in every string this pass owns; `×0` hidden; "lifetime" on Status; Status's warm row; the cloud note in full once a session (atom `cloudNoted`), then one line.
- **Claude Code 2.1.340 prefixes every plugin log line and command reply with the plugin's name** (`∷ cachebeat: …`, `⎿ cachebeat: …`). So "cachebeat on every log line" is already true, and a line that starts with `cachebeat:` itself reads twice: see "Owed by the engine files".
- `Reduce motion`: ♥ armed, ♡ waiting (first message, a request on its way), ◌ paused or skipping, × stopped (off with beats this session). The `×` shows only under Reduce motion; otherwise off draws no heart, as before.
- **Narrow terminals:** the hint line's heart plays one cell under `narrowAt(variant)` = 80 (the hint's room) + widest frame + 4: 89 columns for Classic, 99 for the line animations. Read from `e.viewport.columns`. Live: `· ♥` at 60 columns, Classic at 100.

## Owed by the engine files (not this pass's to edit)

**Done in the final pass (2026-12-09):** every item below. The beat line reads `♥ kept warm · 90k read, 0 written` in the log, the toast and `/cachebeat now`'s reply; out of reach reads `this chat's cache was just rewritten by Claude Code, so a beat can't reach it yet` (`; beats start after your next message` when on); lifetime-moved intervals go through `announce`. The `cachebeat:` kept: toasts (the bar version draws no name, per `ui.toast`'s declaration), the guard's drop text (after Claude Code's `Prompt dropped by a hook:`, no name), the guard's question, and the `set` tool's deny (to Claude). `fault` now logs once: a transcript line goes to the debug log by itself (`ui.log`'s declaration).

- `scheduler.ts` `pause()`, `beat.ts`: `beats wait for your next turn: …` → `next message` (seen live after `/model`). `toolHandlers.ts` `nextBeat`: `after the next turn`.
- Lines that say `cachebeat:` themselves now read `cachebeat: cachebeat: …` (`records.ts` store line, `alerts.ts` `fireAndForget` to the transcript and `fault`, `scheduler.ts` check failure).
- The beat's own words: log `♥ cache renewed (23,575 read, 0 written)`, toast `cache kept warm · 24k read`, turn line `kept warm ×N`. One vocabulary: `♥ kept warm · 24k read, 0 written` (tokens via `tokens()`) for both.
- `/cachebeat now` after the first turn: `beats wait for your next turn: Claude Code cached this conversation anew, out of a beat's reach` → e.g. `no beat: your last message re-cached the conversation where a beat can't reach it; beats start after your next message`.
- UX6: the lifetime change (`readTtl` "the cache now lasts 5 minutes: beats come every 4m") is told by Notices and stops by On stop; both default to log, so they show alike. To make an interval change as visible as a stop when someone set Notices off, it could go through `announce`.

## Live check (2.1.340, tmux, Haiku, isolated `CLAUDE_CONFIG_DIR`, 2026-12-09)

Captures in the session's scratchpad (`ux/cap-*.txt`). At 100/120 columns (inline, then docked at 120), 60 and 160 (docked):

- First-run line at 60, 100, 160. Help, `foo`, `until 5`, `until 11:30pm`, `global 30` answers as designed.
- Status, Stats, Limits fit without wrapping at all three widths; Stats drops to 3 columns docked at 160, 2 at 60; `↓ more` shows where the page outran the window.
- ←→, ↓ in and ↑ out, digits into the prompt, the unfocused footer.
- Cooling hint at T−2m on a five-minute cache (`FORCE_PROMPT_CACHING_5M=1`).
- The guard's question, Don't send, typed text back in the box, Send and keep warm, the away line, `/model` with no second question.
- The narrow heart at 60, Reduce motion's `♥`.
- Not checked live: a click on a tab (refocus), desktop.

## Known limitations (left as they are)

- The away line says what beats kept warm even when the cache has gone cold since (beats stopped after idle, a sleep); the guard's question then says it's cold. Both are true, together odd.
- First-run detection prunes first, so a user whose records are all older than 30 days sees the first-run line again.

## Gotchas found

- `validate` (and so `plugin test`) refuses `const say = cond ? announce : tell; say($, …)`: `$` may only be passed to a function declared at the top of a file or imported, never to one chosen at run time. Use an `if`.
- The `state` tool's description was at exactly 4096 characters: any wording added there has to be paid for in the same text (`tests/tools.test.tsx`).

- A module can't `on()` an event twice without a matcher, across files (`session.start`, `turn.*`, `classic.PostModelSwitch` are lifecycle.ts's). A matcher (`{ isInteractive: true }`) makes a second one legal.
- Hooks registered first are outermost (`register.tsx`'s order: lifecycle, guard, command, tool, render, pane).
- The kit raises no `ui.key` on a pane; `prompt.read` can't be hooked after the test's first `$` call.
- A `--plugin-dir` session hot-reloads on every save: module timers (the cooling hint's) are lost, and the next `session.start` re-arms them.
- A `set` call that saves `settings` and then fails on `folders` answers with both: what failed, `Saved for all folders: …`, and "Nothing else was changed" (the session's own fields aren't applied on a refusal). `changeSettings` writes all folders first, so only that part can be saved when the folder's fails; `SettingsError.saved` carries it, and the tool calls `syncSettings` so the saved part is drawn and times the next beat. The kit's `fillStore` refuses every write and `refuseOnce` only the first, which `patchKey`'s prune-and-retry survives; `refuseKey(key)` refuses one key's writes until let through.
- On a narrow terminal the one-cell heart plays the beat only with Animate on; otherwise it is `stateGlyph` (♥ armed, ♡ waiting, ◌ paused), the glyph Reduce motion draws.

## The live test's fixes (2026-12-10)

The live test of 0.12.0 (16 tmux sessions on 2.1.341, Haiku; its report and captures in that session's scratchpad, `live2/cap/`) found five things. Each fix and why; the evidence is in [mods-gotchas.md](mods-gotchas.md).

1. **The first beat after a conversation's first turn was always out of reach** (7 of 7, both lifetimes), while the turn line promised `next beat in 50m`. A plain first turn (one request, text alone, no thinking or tool) is reliably out of reach: 16 of 16 with 0.9.0's sessions, and the live recheck's second turn read 16,690 / wrote 4,617. **Decided:** no beat for it. `turn.complete` pauses with `FIRST_TURN`; the turn line reads `♡ beats start after your next message`, Status `beats start after your next message`, `/cachebeat now` says why it sent none, the heart is ♡ (waiting), the cooling hint stays quiet. A first turn that thought or called tools keeps its beat, and the out-of-reach check (`classifyBeat`) stays the fallback for it, for a resumed conversation's first turn here and for one after a compaction. README: Quick start, What it sends, the turn line, Good to know. **Live:** `say hi`, `/cachebeat on`, five-minute cache: no request in 6 minutes, the line and Status as above; after a second message `♡ next beat in 4m`, and the beats read all 21k, wrote 0.
2. **The pane lost the keys.** Claude Code's own dialogs and survey take them and don't give them back (reproduced with a permission prompt; control run without the fix stayed unfocused). **Fixed:** the pane notes a cover (`isPromptCovered`) over a pane without the keys (taken by the dialog, held at its open, or lost to typing earlier: the final check's miss, gotchas, "The pane's keys"), and asks once when it's gone (granted only over an empty prompt); the footer says `the menu takes the keys back after the dialog` meanwhile. f1's and f4's losses with no dialog weren't reproduced (9 tries) and no cachebeat event came between: nothing of ours moves the keys; the footer was right.
3. **Times rounded up** (`cold for 2m` at 1m22s, `warm, 5m left` at 4m06s). **Decided:** `floored` (settings.ts) for every time gone by or left before something lapses: cold for, last read … ago, warm … left, likely warm for … more, the cooling hint's `goes cold in`; under a minute reads `under 1m`. **Changed after the final check:** the keep-alive time left (the turn line, `/cachebeat`'s answer, the Status row, the `state` tool's `keepAliveMinutesLeft`) and the echo's `(2h)` round up like the next beat, since it is a deadline counted down to, not warmth: floored, `/cachebeat 10m` echoed `(10m)` and the turn line read `9m left` seconds later, which no rounding of an instant could avoid. Now it reads `10m left` until 9m is left, and the last minute reads `1m left` (not `under 1m`) until `time's up`. The cache's own times stay floored. **Kept rounding up (`fmt`):** the time to the next beat, which counts down to the beat itself (`due now` as it comes, the interval itself right after a turn: floored, a 50m interval would read `49m` at once), and lengths set in whole minutes (intervals, lifetimes, the guard's 5 minutes), where both agree. The Status page's ages already floored (`span`); `keepAliveMinutesLeft` was floored too, so the tool and the page now agree.
4. **A beat's reply was 60–108 output tokens:** its thinking. Measured four prompts live (gotchas, "A beat's reply"); the kept one, `Your whole reply is "." (one period), at once: no task, no tool, no reasoning.`, answered without thinking in 6 of 10 (the old one in none), mean ~40 tokens against ~100 in that one conversation. **The final check's same-day A/B (20 beats each) found 105 to 85 output tokens on average, about 19% fewer, and no beat replied `.` alone: the prompt trims the reply, it doesn't reduce it to a few tokens.** Effort left alone. The `[cachebeat]` tag and "not a message from the user" stay. README: it asks for a one-character reply, the model may answer with a few dozen to a hundred tokens (about 85 on average), its thinking included, and they count toward usage (Stats counts them).
5. **After `/clear` the heart was gone until the first message:** the drawn state is the session id's, and `/clear` changes it. `classic.SessionStart` (clear) draws it again (`publish`, `schedule`). **Live:** ♡ right after `/clear`.

Tests: the first turn (plain, thought, a tool, resumed and compacted, off then on), the heart after a /clear whose hand-over drawing is lost, the pane's keys after a cover and under one at its open (and not after typing), `floored`, a cold age and a warm time left at 1m22s and 4m06s; each fails with its fix undone. 518 pass; `tsc` (7.0.2) clean; `claude plugin validate .` passes (its one warning is this CLAUDE.md, dev-only).

## The release check's nits, fixed for 0.12.1 (2026-12-10)

The final live check of 0.12.0 (2.1.340/2.1.341, Haiku, 5m and 1h caches) left five small things. Each fix, and the live recheck (tmux, 120 columns, `FORCE_PROMPT_CACHING_5M=1`, the working tree as the plugin dir).

1. **The menu's footer after a dialog.** The request typed into the prompt with the menu open took the keys from the pane before the permission prompt came, so the first fix (which asked back only for a pane that held the keys at the dialog) never asked, while the footer said it would. Host side, `PaneOpenArgs.focus` is "a request, not a grant": granted only over an empty composer. The request was submitted, so the composer is empty when the dialog goes, and asking is right; if the person types on, it's refused and the footer reads `click a tab …`. Now any pane without the keys under a cover asks once when it goes. **Live:** typed request, permission prompt (footer `the menu takes the keys back after the dialog`), Yes, and within a second `←→ tabs · ↓ in · …`, and `3` opened Beating. Gotchas, "The pane's keys".
   **A hot reload while the menu is open drops `rt.isPaneOpen`**, so no ask follows: reopen the menu after saving a file before checking this live (the first try was invalid for that).
2. **`/cachebeat 10m` echoed `(10m)`, then the turn line read `9m left`.** Both were floored, and a floor of an instant can't survive a second. **Decided:** the keep-alive time left rounds up (`fmt`), like the time to the next beat: it is a deadline counted down to (the clock time is said beside it), not warmth, so `10m left` holds until 9m is left and the last minute reads `1m left` until `time's up`. Floored would need a grace the user can't see. The turn line, `/cachebeat`'s answer, the echo's `(10m)`, the Status row and the `state` tool's `keepAliveMinutesLeft` all say it alike. The cache's own times (`warm, 4m left`, `cold for`, `goes cold in`, last read) stay floored. **Live:** echo `(10m)`, the line `10m left` seconds later, then `9m left` a minute on.
3. **README against behaviour.** The cooling hint's first reading is `4m` on an hour's cache and `1m` on a five-minute one's (the timer fires a moment after the lead, and the time is floored, so it never says more than there is; a 120-second lead reading `2m` would need rounding up): README now says that, rather than "2". The away line prints above the person's message, because `prompt.submit` tells it before the message is passed on; "followed by" was wrong, and the README says "a line above your first message". Moving it after the message would put it behind the guard's question and a slow `next(e)`, for no gain.
4. **The Status page's Beating row was cut at 120 columns** (the pane is 48 wide there, the label takes 14, a value 34, with an ellipsis): `on · every 4m idle (auto) · next i…` hid the next beat, the part that matters. **Fixed:** the row reads `on · next in 4m · 10m left · every 4m (auto)`, "idle" dropped and the interval last, so a cut falls on the interval's source; the pauses and skips come first too. `status.test.tsx` has the 34 cells (`STATUS_LABEL` is exported for it). An hour's cache, `on · next in 38m · every 50m (auto)`, is 35 and loses its last character. **Live:** `on · next in 4m · 10m left · every…`.
5. **The beat's reply.** Notes said the shorter prompt cut replies to a few tokens (gotchas, "A beat's reply"; item 4 above). The same-day A/B, 20 beats each: 105 to 85 output tokens on average, 48 beats in all with a least of 53 and none a lone `.`. Corrected there; README says about 85 on average.
