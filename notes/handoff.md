# Handoff: 0.13.1 shipped (2026-12-25)

> Temporary handoff for the next agent: what's open and how the work is run. Not project documentation. Rewrite it at the next wrap-up, and delete it once the open items are done or moved.

**Start here.** Raise the "Open, for the user" lists with the user before anything else.
- [plan-0.12.0.md](plan-0.12.0.md) holds the 0.12.0 UX pass (first contact, the guard's question, the menu's keys and layout, the command grammar, Reduce motion); [engine-0.12.0.md](engine-0.12.0.md) the engine pass.
- [plan-0.10.0.md](plan-0.10.0.md) holds 0.10.0's design and every decision; [plan-demo-gif.md](plan-demo-gif.md) the demo GIF's.
- [mods-gotchas.md](mods-gotchas.md) holds what took time to find out.
- [README.md](README.md) covers branches and releases.

## 0.13.1 shipped (2026-12-25): sessions that share a name

- **Released:** [PR #27](https://github.com/404Mayank/cachebeat/pull/27), three commits off `main` (`632cc16` built it, `e8509b4` fixed its review's findings, `3bb2733` is README only). `main` fast-forwarded to `3bb2733`, CI tagged `cachebeat--v0.13.1` (833 tests on 2.1.357 and latest), then `main` merged into `dev`. Release notes are CI's generated ones. Floor unchanged (2.1.357).
- **What:** an agent's message to one of several sessions of a name (`api [2d6352]`) went with no check, even on never send. How it is guarded now, and the user's rule for a ref nobody recorded, are in [architecture.md](architecture.md), "The cold guard between sessions", 2; what was found is in [mods-gotchas.md](mods-gotchas.md), "Messages between sessions".
- **Checked:** 833 tests, each new condition mutation-checked, `tsc`, and live in tmux on 2.1.358 with Haiku and `FORCE_PROMPT_CACHING_5M=1`, 0.13.0 as the control: recorded and unrecorded refs, ask and never send, one of the two warm, two terminals, one of them killed, `/clear`, `/resume`, a hook that refuses `ListAgents`. The plan and the diff each had an Opus critique.
- **Files can't be checked live on 2.1.358:** no session is offered SendFile, `--tools SendFile` included, and a plugin's `$.tool.call` answers `no tool named "SendFile" in this session`. Only the unit tests cover the guard on files. Try again when Claude Code offers the tool.
- **Not checked live, the user's call (2026-12-25):** "leave it out and mention it in the README", on a message to a cloud session. A session on another computer wasn't checked either. The unit tests cover both. To check: a small cloud session of the same name as two cold local ones, one message to its ref, then archive it.
- **Known, not fixed:** with exactly one session of the name here, a message to the `[ref]` of one in the cloud or on another computer is judged as the local one's, so it can be held (`aimed` checks `ListAgents`' rows only where several are found here). The README's Limits says so.
- **Not settled:** whether an enable or a worker respawn that keeps the module's state drops its timers. If so, `learnRef`'s retries end there, and the session goes without its ref.
- **README, the user's rule for it (2026-12-25):** keep it short, and no line saying that shared names go unchecked.
- **Open:** [PR #26](https://github.com/404Mayank/cachebeat/pull/26) (README gaps of 0.13.0) is cut from `8b49c20`, so it needs `main` merged in, and a version bump to reach users.

## 0.13.0 shipped (2026-12-24): the cold guard for messages between sessions

- **Released:** [PR #25](https://github.com/404Mayank/cachebeat/pull/25), `main` fast-forwarded to `8b49c20`, CI tagged `cachebeat--v0.13.0` (781 tests on 2.1.357 and latest). `dev` fast-forwarded to `dev-0.13.0`, then `main` merged in. Release notes are CI's generated ones. Not rerun with real models: the last wording pass (the card's texts, `tellTheUser`, the two chat sizes).
- **What:** `session.send` in the sending session asks (default), leaves it to the agent, never sends or always sends, when the receiver's cache is cold. How it flows is in [architecture.md](architecture.md), "The cold guard between sessions"; what the probes found is in [mods-gotchas.md](mods-gotchas.md), "Messages between sessions". The user settled the design and every agent-facing text ("Yes, build it"). Agent texts are statements, never "I", with session names in double quotes and square brackets only for `[cachebeat]` and `[send cold]`.
- **Checked:** 781 tests, the new code mutation-checked, `tsc`, and live in tmux on 2.1.358 against a stand-in API: every setting, each answer, both fallbacks and send, Claude Code's auto-continue, `claude -p`, subagents, a question hidden behind the model's own, replies after five minutes (to an idle and to a busy session), a killed receiver (and one killed and resumed), `/resume` within a session, a runtime folder whose path the envelope encodes. Three rounds of Opus review and a re-review of the fixes after each; their points are fixed but for those below.
- **Tried with real models** (Opus, Sonnet, Haiku) on the user's laptop, the card included (`11f18e3`, nine checks). From that run: the card's words were redone (from what to what, by the menu's names), the tool tells `coldGuardTokens` ("chats from") from `skipSmallTokens`, and what Claude must pass on when it turns Cold guard off comes first in the answer, as `tellTheUser`.
- **Floor:** 2.1.357, as 0.12.5's. It was built on 2.1.358, but uses nothing new in it: CI, a held message and every Allow card pass on 2.1.357.
- **Not checked live:** the desktop app, Remote Control (`ui.render` is what starts a question's wait: where it isn't raised, the question is given up after 10 minutes, unsent; with no surface at all the wait starts at once), and SendFile, which these sessions weren't offered.
- **Open, for the user:**
  - Five agent texts have words the user hasn't seen: a later message after an unanswered question, a later one after Don't send any this turn, no one to ask, the question couldn't be shown, and a model change in place of a cold cache.
  - Scheduled `claude -p` runs now have their messages to cold sessions blocked by default, as no one can answer.
- **Decided by the user, 2026-12-24:** first "only I can" let agents' messages through; then, after trying it on their laptop with real models, "Add the card + fixes": Claude may change every setting of the guard between sessions, and what loosens it needs their Allow on a card (architecture.md, "The cold guard between sessions", 6 and 7). The fixes: always send says what it cost, and the menu keeps the rows that still count for agents' messages.
- **Left, from the reviews:** a receiver whose module reloads mid-turn reads as idle until its turn ends (Claude Code's own `busy` can't stand in for it: it is also set while only a background agent works); Don't send is tied to the session, not its name; no unit test aborts a turn with a question open, or reaches the `claude -p` path (both seen live); a `/cd` while idle keeps the old folder's settings for senders until the next turn; a record over 30 days old is ignored, so its session is not guarded.
- **Not in it, by design:** "send later" (its idea is with the user), an agent waking its own older subagents, senders without cachebeat.

## 0.12.5 shipped (2026-12-24): two bugs from the live test of 0.12.4

- **Released:** [PR #24](https://github.com/404Mayank/cachebeat/pull/24), `main` fast-forwarded to `4a3f5b5`, CI tagged `cachebeat--v0.12.5` (606 tests on 2.1.357 and latest). Built on `dev-0.12.5`; `dev` fast-forwarded to it, then `main` merged in. Release notes are CI's generated ones. Floor unchanged (2.1.357).
- **What:** a used-up limit whose reset comes back a few seconds later across a minute is the same limit (`isSameLimit`, 60 s), and is said again in a new conversation; a beat answered after its next came due holds the next to an interval after the answer (`lateAnswerAt`), capped so a retry fits before the cache's end counted from the send; a 429, 529, server error or 5xx back after more than a minute waits at once ("after more than a minute of tries"). Live findings in [mods-gotchas.md](mods-gotchas.md), "Usage limits".
- **Checked:** the suite (each fix mutation-checked), `tsc`, `validate --strict` on the release files, and live in tmux against a local stand-in API, run three times (on the dev branch, after the review fixes, on the release commit). The tests now run in the cloud session with `env -i` and an isolated `CLAUDE_CONFIG_DIR`. Four Opus review rounds; two designs for the double beat were dropped (the notes say why).
- **Open, for the user:**
  - After a slow failure on a one-hour cache, beats wait with most of the hour left; one deferred retry of ours before the lapse would usually save the cache.
  - A beat answered just before its next is due (59 s at a 1m interval) still brings that one a second later.
  - The "N times in a row" line names only the last failure when failures mix (pre-existing).
  - While Claude Code holds a fork for minutes, the turn line and Status say "next beat due now" (pre-existing; a "beat on its way" state would fix it).
  - A single slow failure that Claude Code never retried also waits at once; it can't be told apart.

## 0.12.4 shipped (2026-12-23): the review of 0.12.3

- **Released:** [PR #23](https://github.com/404Mayank/cachebeat/pull/23), `main` fast-forwarded to `c22ed36`, CI tagged `cachebeat--v0.12.4` (589 tests on 2.1.357 and latest). `dev` fast-forwarded to `dev-0.12.4`, then `main` merged in. Release notes are CI's generated ones.
- **What:** the three findings of the review of PR #22: a 429 with no usage window at 100% is retried as `overloaded` is, then waits; the say-once check compares the limit's kind and reset, not its text; the Status Usage row reads `beats stop at 90%, wait at 100%`. Floor raised to 2.1.357 (the cloud session's `claude --version`).
- **Checked:** `tsc` 7.0.2 against 2.1.353's declarations (the only ones at hand): only the three `e.questions` errors those older declarations give on `dev` too. `claude plugin test` couldn't run in the cloud session (hooks modules are off there by policy), so the suite is CI's on the PR.
- **Review (3 parallel reviewers, 2026-12-23):** no high findings. Fixed: a 429 on a five-minute cache had one retry, then took the overloaded path's lapse, which under If cache goes cold = stop stopped beating (now waits, `LIMITED`); `/cachebeat now` while paused said "retrying in a minute" with no retry coming (now keeps the pause); the line said "4 times in a row" when the tries mixed failures (now "after 3 retries"); a second run of 429s paused silently (the rate-limit hold now has no say-once key); `limitKey` compares the reset to the minute; `/clear` resets `retries` and `lastFailure`. The Usage row is shortened to `stop 90%, wait 100%` (the user's pick); it is still cut at a 120-column terminal (34 cells).
- **Left, from the review:** whether Claude Code retries a fork's 429 itself (the declarations don't say; for API keys it may, multiplying requests); retries come exactly a minute on, with no jitter; a 429 whose figures read past the cutoff but under 100% stops at the retry's check (intended); `overloaded`'s own "4 times in a row" still miscounts mixed failures (pre-existing).

## 0.12.3 shipped (2026-12-24)

- **Released:** [PR #22](https://github.com/404Mayank/cachebeat/pull/22), `main` fast-forwarded to `54757c8`, CI tagged `cachebeat--v0.12.3`. `main` merged back into `dev`.
- **What:** a used-up usage limit, or a rate-limited beat, makes beats wait instead of turning beating off for good ([mods-gotchas.md](mods-gotchas.md), "Usage limits"). Floor raised to Claude Code 2.1.355.
- **Checked:** the suite, types, a mutation of each fix, and live in tmux against a local stand-in for the API, with 0.12.2 as the control. Not checked against a real limit running out.
- **Open, for the user:** a beat at the limit's reset, when that falls before the cache lapses. It would save the cache in that case alone (10 minutes of each hour on auto).
- **Tests that fail on a busy machine, not from this change:** two that step through 3 minutes of animation frames pass 5s under load (`the beat line goes after a blank line…`, `by default the beat line keeps a blank line…`; both pass run alone).

## 0.12.1 shipped (2026-12-12)

- **Released:** [PR #20](https://github.com/404Mayank/cachebeat/pull/20), `main` fast-forwarded to `c59f874`, CI tagged `v0.12.1`. Floor raised to Claude Code 2.1.346. `main` merged back into `dev`.
- **Release commits:** `86069ca` (the move/copy work and the 0.12.0 nits), `92e9a08` (the release test's four fixes: mid-turn ←, one process per conversation, the hand-off's end and 2h cap, the chain's cold guard), `c59f874` (the `/background` arrival line, footer width test).
- **Tested on the exact commits:** move suite 11/11, full regression with both 1h flows and the 2h cap live (`92e9a08`); targeted ←, `/background`, killed-session and `/fork` checks 4/4 plus CI (`c59f874`). No open bugs.
- **Not testable here:** the desktop app, Remote Control, a mouse click on a tab. The 60-column footer is blank under a dialog because Claude Code hides an inline pane while a dialog is up; nothing for cachebeat to change.
- **Still a gap, by Claude Code's design:** after `/background` the old process exits, so nothing keeps the cache warm until the moved session's first message (a moved process can't fork before its first turn; `session.waitUntil` is headless-only). The arrival line says by when to send a message, and the README recommends `←`. Upstream: anthropics/claude-code#99920.
- **How the release test was run, for next time:** testers' own context cache lasts 5 minutes, so they wait on ONE background command (an until-loop on the debug log with a deadline), never repeated sleeps; that and the account's 5-hour limit decided the pace. Seed Stop at usage 100 in test configs so the limit can't stop a test beat.
- **Release notes:** this session type can't edit releases; the text is drafted in the session's scratch `relnotes-0.12.1.md` and was given to the user to paste.

## 0.12.0 shipped (2026-12-10)

- **Released:** [PR #19](https://github.com/404Mayank/cachebeat/pull/19), `main` fast-forwarded to `4d133c1` (`git push origin <sha>:main`), CI tagged `v0.12.0` and made the release. `main` merged back into `dev`.
- **The release branch's first commit missed files:** `git checkout dev -- …` then a `git stash`/`pop` left half the files unstaged, and the commit took only the staged ones (version, README, manifests, CI, types and tsconfig missing; CI failed on version and floor). Fixed by a second commit. Before committing a release branch, `git status --short` must be empty of unstaged plugin files.
- **Release notes:** this session type can't edit releases (403); the summary below must be pasted into the release by hand (`gh release edit v0.12.0`).
- **Final live check on `4d133c1`** (two runs, 5m and 1h caches, 2.1.340): every flow passed. Low nits for 0.12.1:
  - (Fixed on the branch after the release, [plan-0.12.0.md](plan-0.12.0.md), "The release check's nits": the footer after a dialog, `10m` then `9m left`, the README's cooling hint and away line, the Beating row at 120 columns, and the notes on a beat's reply. Not released: ships with 0.12.1.) Listed as found:
  - After a dialog, the pane's footer says it takes the keys back, but when the request was typed with the menu open it doesn't (footer then right, digits go to the prompt).
  - The shorter beat prompt cut replies about 19% (105 to 85 output tokens, 20 beats each), not to a few tokens: no beat replied `.` alone. Correct any note that says otherwise.
  - `10m` echoes `(10m)` and the turn line then reads `9m left`; the 5m cooling hint first reads `1m` (README says 2); the away line prints above the message (README: "followed by"); the Status Beating row is cut at 120 columns.

## 0.12.1: a session moved by `←` or `/background` (built, not shipped)

- **Where:** a worktree branch off `ccr-c54d07c3-7w0vy4` (the plugin commits `cachebeat 0.12.1: …`, the notes `dev notes: …`). `version` is still 0.12.0: bump it at release step 1.
- **What:** [engine-0.12.1.md](engine-0.12.1.md). The conversation carries its session id and state in its transcript (`$.state`, `lasts: 'transcript'`); a new session with no record reads the transcript end of the session it came from: `continued-in` naming it is a move (state taken over, beats after its first message), none a copy (fresh, rechecked for 2 s). The process `←` leaves behind reads its own transcript end before a beat and stops for good. Only transcripts are read, never `roster.json`.
- **Checked:** tests (537), `tsc` 7.0.2, `validate` (`--strict` flags only `CLAUDE.md`); live on 2.1.341: `←`, `/background`, `/fork`, `--fork-session`, `--resume` (engine-0.12.1.md, "Live check").
- **Open, for the user:**
  - **The gap after a move:** Claude Code forks nothing in a process before its first turn, so from `←`/`/background` until a message in the new session nothing beats (README says to send one before the cache goes cold). The parked process could beat until the new session has a turn; the brief said it never beats a moved conversation, so it isn't built. Worth building?
  - Upstream: anthropics/claude-code#99920 asks for `previous_session_id`; the user may add a confirmation comment.

## 0.12.0 work (2026-12-10)

- **Where:** `ccr-c54d07c3-7w0vy4` (refactor, engine pass, UX pass, final pass), pushed. Not on `dev` yet. Release step 1 is done: `version` 0.12.0, the README's badge and Requirements line at 2.1.340. Tests (506), `tsc` (7.0.2) and `validate` pass; `--strict` flags only `CLAUDE.md`.
- **Next:** fast-forward `dev` to the branch, then release steps 2 onward. Step 2 now takes `tests` and `tsconfig.json` too, and must `git rm hooks/cachebeat.test.tsx` (README.md, "Releasing, step by step").
- **Final pass (2026-12-09/10):** the engine copy the UX pass owed (plan-0.12.0.md, "Owed by the engine files"), and an independent review of the 0.12.0 diff. Review fix: the away line was keyed by the beat count alone, so after `/clear` a new conversation reaching the count the last one said stayed silent; now keyed by conversation and count (test in firstrun.test.tsx).
- **Review, left as they are (raise if wanted)** (the `set` refusal's "Nothing was changed" and the narrow heart's `♡` with Animate off were fixed after, with tests; plan-0.12.0.md, "Gotchas found"):
  - The away line says what beats kept warm even when the cache went cold since (beats stopped after idle, a sleep); the guard's question then says it's cold. Both true, together odd.
  - `/cachebeat` typed mid-turn still toasts `cachebeat: …`: the floating toast draws under the name, the bar's doesn't.
  - First-run detection prunes first: a user whose only records are over 30 days old sees the first-run line.
- **Open, for the user:**
  - A live countdown above the guard's question is possible (`ui.render` on `AskUserQuestion`); the question says the clock time instead. Worth building?
  - Text typed under the question replaces nothing: it goes into the prompt under the message. Alternative: replace the message with it.
  - The cooling hint shows once a session; once per conversation, or never again after `/cachebeat on` has been used once, are alternatives.
  - Not checked live: a click on a tab refocusing the pane, the desktop app's pane with the new Status buttons and footers, and the final pass's copy.

### Release notes, for `gh release edit` (draft)

> **cachebeat 0.12.0** needs Claude Code 2.1.340 or later. Beats now follow how long your cache actually lasts, never come more often because of a miss, and say plainly why they wait. New: `/cachebeat until 5pm`, `/cachebeat help`, a first-run line, a hint before the cache goes cold while beating is off, Reduce motion, and a keyboard-driven menu.
>
> **Changed defaults and new settings**
> - New: **Reduce motion** (Heart tab, off) holds the heart and the turn line still, the heart a glyph for its state.
> - New: **Cooling hint** (Alerts, on): with beating off, on a chat the cold guard would ask about, the turn line says once a session when the cache goes cold in a few minutes.
> - **On stop** now also tells when auto's interval changes because the cache's lifetime did (before: **Notices**).
>
> **Renamed** (the settings' keys and saved values are unchanged): Stop after idle → **Stop when idle for**; Cache gone cold → **If cache goes cold** (`wait for your next message` / `stop beating`); **Settings for** now reads All folders (global) / This folder (local).
>
> **Behaviour you may notice**
> - Two beats in a row that miss an hour's cache no longer switch to beating every 4 minutes: the first goes on, the second waits for your next message. Beats follow a real change in how long the cache lasts (usage credits, a setting, Claude Code's report) and say so.
> - `/cachebeat global <minutes>` (and `local`) only sets the interval: a session that is off stays off.
> - New commands: `/cachebeat help`, `status`, `until <time>`; answers start with what they understood. The `set` tool takes `keepAliveUntil` and `global`/`local`.
> - The cold guard: when Claude Code already asked at a `/model` switch, it doesn't ask again; a new answer, Send and keep warm, while beating is off; it says the clock time it acts at, and the cause of the last miss.
> - A beat's line reads `♥ kept warm · 90k read, 0 written`; coming back after beats, your first message hears what they kept warm.
> - The menu: ←→ between tabs, ↑↓ in and out, digits as hotkeys, actions on Status (on/off, keep warm, beat now).
> - Settings saved from two sessions at once no longer lose one; a save the store refuses is said.

# Earlier: 0.10.0 shipped (2026-11-26)

## Where things are

| | State |
| --- | --- |
| `main` / `origin/main` | 0.10.0, shipped 2026-11-26 ([PR #14](https://github.com/404Mayank/cachebeat/pull/14)); CI tags and releases it. |
| `dev` / `origin/dev` | `main` merged back in; the plugin files match `main`. |
| `long-turn`, `v0.8.2`, `worktree-agent-…` | Older branches, not from this work. Leave them. |

## Open, for the user

- **Owed live checks, which need the user's devices:**
  - **G4: done 2026-12-01** (mods-gotchas, "G4 and G5, live"): the question reaches web and phone and is answered there, but they never show cachebeat's `not sent` line. The user decided 2026-12-01 to guard `bridge`, and it's done: `ASKED_ORIGINS` is `['composer', 'bridge']`, and the README says the phone and web don't show `not sent`.
  - **G5: done 2026-12-01:** the desktop app draws the question; Send, Don't send, Skip and the 5m close all work, and it shows the drop text.
  - **P6:** does dropping a skill's prompt undo its `command.run`?
  - **Resume (step 4):** that a resumed conversation's first turn reads a cache that beats kept warm. It needs a wait of over an hour. The resume line's "likely warm" and Claude Code's own `prompt_cache_likely_expired` both assume it does.
- **Is 5 minutes right for closing an unanswered cold question?** Decided 2026-11-23 against the user's first answer ("stays open"): an open question holds every queued message, peer messages included, so it could stall the fleet for hours. Unanswered, the message isn't sent and stays in the composer. The alternatives were: keep it open and only document it, make a timed send the default, or close it when another message is queued (no API for that).
- **The Status and Stats choices** (plan, item 5, "What steps 6 and 7 wait on") were taken by the orchestrator, except the Size row, which the user changed on 2026-11-25. The user may still want to tweak any of them.
- **A progress bar filling toward the next beat** (in the turn line, recommended; or a row above the prompt; or the hint row) was discussed on 2026-11-26 and deferred by the user.
- **Unverified on a real surface (step 6):** Status draws before the pane's `Input` check, so a surface without Input still shows it, assuming it has `Button`. The desktop app hasn't been looked at for Status.
- **Probe `session:<id>` records** from the live checks are in the plugin store; they're pruned 30 days after their last write. The session files the GIF and the live tests left were deleted by the user on 2026-11-26.

## Findings worth knowing before you touch anything

All are recorded in full in mods-gotchas.md or the plan; this is the index.

- **The cache's lifetime counts from a request's start.** Anthropic's docs say so, and one trial with a control confirmed it on the forced five-minute cache (mods-gotchas, "The lifetime counts from a request's start": the table, and how to script such a trial with `claude -p`). Not checked: the one-hour cache, an interactive session.
- **A command typed mid-turn runs at once, but its reply is drawn only when the turn ends** (3 of 3 runs, 2.1.322), against what the declarations say. A `$.ui.toast` and a `$.ui.log` from `command.run` both draw at once. The engine draws `PromptHint` while working, with props `{ isDraft, isWorking, hint }`. (mods-gotchas, "A command typed mid-turn")
- **Retired 2026-11-25 (the floor is now the installed version):** 2.1.287 runs locally without approving npm's install script: `npm install @anthropic-ai/claude-code@2.1.287` in a scratch folder, then run `node_modules/@anthropic-ai/claude-code-linux-x64/claude plugin test <a copy of the repo>` (`git archive HEAD | tar -x -C <scratch>`). Run every step's suite there before merging. (mods-gotchas, "Old versions")
- **Which coding rules still bind** (plan, "For every step, these bite", revised after a probe on 2.1.287 and 2.1.322 under `plugin validate` and `plugin test`; none of it ran in a live session):
  - Still binding: a function handed `$` is declared at the top of the file (current `validate` checks it). Retired with the 2.1.287 floor (2026-11-25): its name used nowhere else in the file.
  - Directory-only, no longer binding: cast constants in `$` calls, non-literal matchers, non-plain `$` calls, and naming something `h` or `Fragment`. New code may use these shapes; existing code isn't rewritten.
- **Two hooks on one event with the same matcher are accepted on 2.1.287** (the test kit; a live load wasn't tried). Step 3b registers `command.run` twice.
- **Known and accepted, from the request-start review:**
  - A turn whose requests cachebeat didn't see (a reload mid-turn) that ran longer than the cache's lifetime is stamped at its start (`now - e.durationMs`) and read as cold. On the five-minute cache with **Cache gone cold** set to stop, that switches cachebeat off. A later fix could let `turn.step` adopt a main-loop step seen while `!busy && !beating`.
  - A last request answered with `usage: null` stamps nothing: `lastWarm` stays at the previous request, the safe side. Left on purpose.
  - **Fixed in `step-race` (2026-11-23): `beat()` claims `beatClaimed` at entry,** before its first await, and lets go at the fork's answer (before the answered branches schedule, as the retry fix needs) or at any earlier exit, a throw included (try/finally). Found 2026-11-23 porting to 0.9.3: `beat()` checked `if (beating)` before several awaits (`$.session.usage`, `isRewound`, `$.session.model`, the clock) but set `beating` only after them, so a timer beat and a `/cachebeat now` entering together both forked. On 0.9.3 too: the fix isn't carried there. `beating` itself is unchanged, since `turn.complete`, `turn.start` and the settings changes read it as "a fork is on its way"; see mods-gotchas, "A beat's claim".
- **cache-tax** ([karanb192/cache-tax](https://github.com/karanb192/cache-tax), MIT, read at 2.4.2) is a mod the Stats page draws ideas from; the page is not named after it (the user, 2026-11-23). What it does that cachebeat could borrow, and what was taken, is in the plan, "From cache-tax" and "Decided from it". Credit it in the README only if what's taken is substantial (the user).
- **The README doesn't offer asking Claude whether the cache is warm** (the user, 2026-11-26): asking sends a request that re-caches the conversation, so the answer is always warm. Status and the turn line show it without a request. A live test found Haiku doesn't search for the deferred `state` tool on such a question, while Sonnet does.
- **The idle cost rise** (+$0.002 with nothing running, step 2's live check) touches no figure now. Leave it unless testing shows it again (the user).

## How the work is run

The user's preferences are in the orchestrator's memory (`agent-fleet`, `one-change-at-a-time`, `no-plugin-directory`, `dev-branch-notes`, `readme-user-facing`).

- **The main session orchestrates and decides.** The user said "you are orchestrating so take decisions as per your understanding". It records each decision, and anything the user should see, in "Open, for the user" above. It doesn't ship without the user.
- **The fleet is peer sessions** named `cachebeat<Model><Effort><NN>`, spawned by the `clear` session with `--model` and `--effort` on the command line, and reached with SendMessage. `clear` also clears, renames, retunes, closes and reports context fill and account usage.
  - **Effort by job** (the user's experience):
    - high: reviews and planning
    - medium: coding
    - low: work with a clear path
    - xhigh: only when stuck
  - **Model by job:**
    - Opus medium: the harder builds
    - Sonnet high: builds with a detailed plan, and grunt work such as GIF timing
    - Opus high: reviews, design and storyboards
  - **One-offs** use a fresh subagent or a self-fork, which cache for 5m. **Sessions** are for work whose context carries forward, at 1h.
- **Context:** clear a session once its work is merged and in the notes. Clear a cold-cache session rather than re-reading it, and keep a warm one while its context is still needed. About 300k tokens is the user's rough mark.
- **Usage:** watch the 5-hour window through `clear`. On 2026-11-23 the work paused at 87% and resumed after the reset, using a one-shot cron.
- **Each step:**
  1. Build in its own worktree (`git worktree add ../cachebeat-<step> -b step-<name> dev`, then copy `.claude-plugin/types` in).
  2. Every change gets a test that fails without it, and builders mutation-check.
  3. Run check.sh on a fresh clone. It runs the tests and `validate --strict` (the release files only) on the installed `claude`. Since 2026-11-25 the floor is the installed version and no old engines are tested (the user); before that, check.sh ran 2.1.287, 2.1.322, 2.1.329 and 2.1.330. It is [check.sh](check.sh) (`notes/check.sh <branch>`, from anywhere in the repo): a fresh clone of the branch, `claude plugin test` failing unless `^ 0 fail`, and `validate --strict` on `.claude-plugin hooks types README.md LICENSE .github` and the marketplace.
  4. Run `tsc`.
  5. Have it reviewed: findings ranked, with file:line, a sequence of events and a fix.
  6. Fix, re-review by diff range, then merge `--no-ff`.
- **Commits:** plugin files and notes go in separate commits, with no attribution lines. Name them `cachebeat 0.10.0 (<step>): …` and `dev notes: …`.

## The fleet

On 2026-11-23 `clear` closed every session. In the 2026-11-25/26 round, `clear` spawned `cachebeatOpusHigh01` (the GIF's director), `cachebeatOpusMedium01` (changes 1–5) and `cachebeatSonnetHigh01` (the GIF's builder). Reviews were fresh Opus subagents. The two builders are closed. The names repeat across rounds, and ListAgents also shows old offline Remote Control rows with the same names, so address sessions by their live refs.

**`clear` can interrupt a busy session:** on 2026-11-26 it sent the GIF builder an Escape while reading its status, which stopped a running render. Ask `clear` to read status lines only, and never send keys to a busy session.

## Traps

- **Two installed copies of cachebeat, and `--settings` must name both** (found 2026-11-23, step 5). The account also has a synced copy (`~/.claude/plugins/synced/…/cachebeat`, loaded as `cachebeat@synced`), so `"cachebeat@cachebeat": false` alone leaves it running. In a probe that loads no copy of ours, pass `--settings '{"enabledPlugins":{"cachebeat@cachebeat":false,"cachebeat@synced":false}}'`, and check the debug log for "hooks module cachebeat@". A `--plugin-dir` copy shadows both. The G1–G3 probe ran with the synced copy loaded; its probe hooks weren't affected.
- **`/model` in any session saves that model as the user's default** (`model` in ~/.claude/settings.json; the notice says so). On 2026-11-26 a live test's `/model sonnet` and `/model haiku` left the user's default on haiku. Launch test sessions with `--model`, and tell the user if a test changes it.
- **Retuning a session with `/effort` also saves that effort as the user's default for its model** (`modelSettings` in ~/.claude/settings.json). Found 2026-11-23, when `claude-opus-5-5` was saved as medium. Spawn sessions with `--effort` on the command line, and tell the user when a retune changes their default.
- **Chain a merge's follow-ups only after it succeeds.** On 2026-11-14 a `git merge` that conflicted in the plan was followed in the same command by tests, a push, and a worktree removal, which all ran. Nothing was lost (the branch still held the commits), but the suite's result was for the wrong tree. Merge first, look, then run the rest.
- **Two sessions editing the same notes file conflict at merge.** The orchestrator and a builder both edited the plan's "Still open". While a builder's branch is open, leave the files it was told to edit, or expect to resolve by hand.
- **Loading the plugin from a folder regenerates its `.claude-plugin/types`** for the engine that loaded it. Never `--plugin-dir` a step's worktree: probe from a scratch copy.
- **A live check must not touch user settings.** No `/model`, no `/effort`, and sandbox cachebeat's store: a mod answering cachebeat's `store.*` ops from memory, loaded before it (as on 2026-11-26), so settings changed in the test never reach the user's store. To keep the installed cachebeat out of a test session: `--settings '{"enabledPlugins":{"cachebeat@cachebeat":false,"cachebeat@synced":false}}'`.
- **A beat right after a conversation's first turn pauses** ("out of a beat's reach"). Every live test needs two turns before it means anything.
- **`claude -p` waits 3 seconds for stdin** unless given `< /dev/null`, and its `--output-format json` is an array: the entry with `type: "result"` holds `usage`.
- **Check `origin/main` and `origin/dev` before cutting a release.** Cloud sessions release and push notes too; a version number was nearly reused.
- **The release branch takes plugin files from a specific commit when `dev` holds later work:** branch from that commit, merge `origin/main` into it, then `git checkout <it> -- .claude-plugin hooks types README.md LICENSE .github` on the release branch.
- **`tsc -p .` in a fresh worktree has no `.claude-plugin/types`** (it's git-ignored and written only when Claude Code loads the plugin). Found 2026-11-23, step 9. Without those types, `tsconfig.json`'s `extends` finds nothing, so `tsc` falls back to its defaults: it fails, and it writes a `.js` beside every hook. Copy the types from the main checkout first (`cp -r ../cachebeat/.claude-plugin/types .claude-plugin/`), and never `--plugin-dir` the worktree.
- **`claude plugin validate --strict .` fails on `dev`** for `CLAUDE.md` at the plugin root. Expected: run it on the release branch.

## Docs to update when things land

- mods-gotchas.md, "0.10.0 probes": add G4, G5 and P6 when they're run.
- notes/README.md, "How 0.7.0 went out, as a pattern": a line for each release.
