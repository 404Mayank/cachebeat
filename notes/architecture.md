# cachebeat's architecture

cachebeat is a Claude Code mod: one hooks module, `hooks/register.tsx`, named in `hooks/hooks.json`. Claude Code loads it, calls `register(on)`, and from then on runs the hooks it registered. This page maps the modules behind it, the state they share, and how a beat and the cold guard flow through them. The README is the user's guide; this page is for whoever changes the code.

## Module map

`register.tsx` only wires hooks: it calls each area's registration function, and each of those registers that area's `on(...)` hooks.

| Module | What it holds |
| --- | --- |
| `register.tsx` | The entry: `lifecycleHooks`, `guardHooks`, `commandHooks`, `toolHooks`, `renderHooks`, `paneHooks`, in that order |
| **Engine** | |
| `runtime.ts` | `rt`, the one runtime state object (see below); `fresh` and `restored` for the saved state; `MIN`; the reasons beats pause for (`COLD`, `RESUMED`, …) and `MISSED` |
| `ttl.ts` | The cache's lifetime (`ttlOf`, `readTtl`), Claude Code's question auto-continue (`autoContinueMs`, `isCutShort`), and the interval that follows (`idle`, `lifetime`) |
| `warmth.ts` | What this session knows of its cache: `warmFrom`, `markWarm`, `cacheFacts`, `cacheNow`, the chat's size, `coldText` |
| `records.ts` | Each conversation's record in the store (`keepRecord`, `restoreConversation`, the resume hint, `pruneRecords`), which conversation each session's ref means (`keepRef`, `idOf`), `save`, and the Stats counts (`countDay`, `countKept`, `statsFacts`) |
| `config.ts` | The settings: `load` from the store, `publish` to the drawings, `changeSettings`, `setSettings`, `syncSettings`, the custom values |
| `moved.ts` | A conversation that went on in another session: what it carries (`carriedFrom`), the `continued-in` marks in a transcript's end (`marksIn`, `transcriptEnd`), whether a new session was moved here (`movedFrom`), the process ← left behind beating on until a turn runs where the conversation went, then standing down (`standsDown`, `whereNow`, `answeredSince`, `unpark`), and the moved session reading its beats (`warmedBehind`); see [engine-0.12.1.md](engine-0.12.1.md) |
| `scheduler.ts` | When the next beat comes: `schedule`, `armStep`, `wallCheck`, `checkSafely`, the keep-alive time's end (`endKeep`), `pause`, `stop`, `resumeIfWarmed`; `IDLE`, `RETRY`, `STEP`, `MAX_TTL` |
| `beat.ts` | One beat: `beat` (the claim), its checks, the fork, and `classifyBeat` / `missOutcome`, the pure reading of its answer; `/rewind` detection (`tailOf`, `isRewound`) |
| `guard.ts` | The cold guard: `prompt.submit` and the `AskUserQuestion` hook, `askCold`, `coldOutcome`, `noteColdSend` |
| `peers.ts` | What sessions tell each other of their caches: `notePeer` works out this one's for its record, `coldReceiver` finds the session an agent's message is for and judges its cache by its record (`coldAt`, `coldView`), `aimed` tells which of several sessions of one name a `[ref]` means, `learnRef` finds this session's own ref, `isTo` and `senderOf` read a recipient and an envelope |
| `asks.ts` | A question of the guard between sessions, on a message or a setting: `holdQuestion` asks, times it from when it is drawn, and says what came; `passOn` begins or closes those behind it |
| `loosen.ts` | What of a `set` call loosens the guard on agents' messages (`looserOf`), and the card that asks the person to allow it (`askLoosen`) |
| `coldsend.ts` | The cold guard for messages between sessions, on the side that sends: the `session.send` hook, the question (`askPerson`), what the person's answers settle (`settled`), and what the agent reads (`notSent`) |
| `lifecycle.ts` | `session.start`, `/clear`, `/resume`, `classic.SessionStart`, `/model`, compaction, and the main turn's `turn.start`, `turn.step`, `turn.complete` |
| `alerts.ts` | `tell`, `announce`, `logs`, `toasts` as the Alerts settings say; `fault` for an action the person asked for that failed; `fireAndForget` |
| **Replies and tools** | |
| `text.ts` | Words more than one part says alike: `clockText`, `keepLeft`, `untilNext`, `firstOrNext`, `intervalFrom`, `PATH` |
| `commands.ts` | `/cachebeat` and its words (`turnOn`, `scoped`, `guardCommand`), and the line each answers with |
| `toolHandlers.ts` | The `state` and `set` tools' answers (`stateOf`, `sessionOf`, `cacheOf`, `contextOf`, `answerSet`), and `factsOf`, the Status page's figures |
| `tools.ts` | The tools' specs and the reading of their input (`parseOnly`, `parseSet`), and their transcript summaries |
| **Drawing** | |
| `view.ts` | What the drawings read, without drawing: the turn line's text (`refreshLine`), the heart's pulse (`setPulse`), and the animation tickers |
| `render.tsx` | The tool rows in the transcript, the turn line under the latest turn, the heart on the hint row, the desktop's band |
| `paneController.tsx` | The settings pane as the session runs it: `openSettings`, focus and pages (`focusOn`, `goTo`), each action, the `ui.focus`, `ui.scroll` and `ui.close` hooks |
| `pane.tsx` | The pane's drawing, pure: `settingsPane`, `statusText`, `paint`, `cut` |
| **Pure helpers** | |
| `settings.ts` | The settings' defaults, rows and tabs, readers (`parseMinutes`, …), formatters (`fmt` for the time to the next beat, `floored` for a time gone by or left, `tokens`, `plural`, `shown`), looks and effects |
| `cache.ts` | `viewOf`: warm, cold or unknown, from the facts. The one place that judges it |
| `animations.ts` | The heart's animations and their frames |
| `stats.ts`, `status.ts` | The Stats and Status pages' counts and rows |
| `prices.ts` | Cache prices per model, as ratios to an input token |

The engine modules import no drawing module except `view.ts`, and `commands.ts` imports `paneController.tsx` only to open the pane. Two pairs import each other, which ES modules allow since neither uses the other while it loads: `scheduler.ts` and `beat.ts` (a step that comes due beats; a beat schedules the next), and `commands.ts` and `paneController.tsx` (the command opens the pane; the pane's This session row turns beating on as the command does).

Two rules of Claude Code's own check on a hooks module (`claude plugin validate`) shape the code:

- **`$` crosses a file only into a function declaration.** A helper that takes `$` and is called from another file is `function name($, …) { … }`, never `const name = ($, …) => …`.
- **An atom is read where it is declared.** `read($, x)` and `update($, x, …)` need `x` to be an `atom(...)` const of the same file, so each module that reads or writes the drawn state declares the atoms it uses, the same plugin, key and initial everywhere.

## Runtime state

All the module's mutable state is one object, `rt` in `runtime.ts`, made by `newRuntime()`. Every module imports it and reads or writes its fields: `rt.s`, `rt.cfg`, `rt.busy`, `rt.timer`, and so on, each with a comment on what it holds.

- **`rt.s`** (type `Saved`) is what survives a reload: it is written to the `saved` atom by `save()` and read back at `session.start`. Part of it (on or off, the keep-alive time, the beat count, the cold guard, the Stats days, the cache's last read) is also the conversation's record in the store, by its id, for 30 days.
- **What the conversation carries** (`cachebeat.carried`, written by `carry()` in `records.ts` with `lasts: 'transcript'`) is its session's id and part of `rt.s`, kept in its transcript: the session `←` or `/background` continues it in finds the session it came from by it (`moved.ts`).
- **The settings** are `rt.cfg` (as they apply here), `rt.global` (for all folders) and `rt.own` (this folder's own), read by `config.ts`'s `load` from the store, since another session may change them.
- **The rest** is this load's own: the turn in progress, the timer and its call number (`rt.scheduling`), the beat's claim, the pane, the animation tickers.
- **`rt.handedTo`** is the move this process read in its own transcript, to a session where no turn has run yet: it beats on for it. **`rt.parked`** is that session once a turn has run there (or beats are off there): this process beats no more (`scheduleAs` arms nothing). **`rt.s.leftFrom`**, in the moved session until its first turn, names the sessions it came from, whose records hold the beats sent for it.
- **Resets** are declarative: `reset(ON_START)` at each `session.start` (a reload or a worker respawn may keep the module's state), and `reset(ON_NEW_CONVERSATION)` after `/clear` or `/resume`.

What the drawings read is not in `rt` but in atoms (`cachebeat.pulse`, `cachebeat.line`, `cachebeat.settings`, …, listed in `types/index.d.ts`), so a change to one redraws what reads it.

`fireAndForget($, promise, label?, to?)` in `alerts.ts` is the one way to leave a promise running with nothing awaiting it (a timer's callback, a redraw, a pane action): a failure is logged, to the debug log by default, or to the transcript for the jobs that always said theirs.

## A beat, from timer to answer

1. **Something moves the cache's count**: a turn's request is answered (`turn.step` in `lifecycle.ts` calls `markWarm` with when it was sent), a turn ends, a setting changes, `/cachebeat on`. Each calls `schedule()`.
2. **`schedule()`** (`scheduler.ts`) cancels the timer, works out whether beats wait (off, a request on its way, a small chat, a pause such as `/model` or a cold cache) or are armed, sets `rt.s.nextAt` to the last read plus `idle()`, sets the heart's pulse, saves, and redraws the line. Each call takes a new call number; one still awaiting when a newer starts leaves the timer to it.
3. **`armStep()`** waits at most `STEP` (a minute): a timer stops while the machine sleeps, so the deadline is the wall clock's. At each step `wallCheck()` (through `checkSafely()`, which retries a check that throws) ends the keep-alive time if it has come, beats if `nextAt` has come, or redraws and steps again.
4. **`beat()`** (`beat.ts`) takes the claim before its first await, so a timer's beat and `/cachebeat now` never both fork. Its checks: Stop after idle, a cache gone cold (`viewOf`), usage limits (`fullWindow`: a pause once one is used up, a stop from Stop at usage up to there), a small chat, a `/rewind`, a new model.
5. **The fork**: `$.model.fork` re-sends the conversation with cachebeat's own line, tagged `[cachebeat]`. The claim ends when it is answered.
6. **`classifyBeat(result, context)`** reads the answer, purely: set aside (the conversation changed), stop, limited (a 429: beats wait for the next answered turn), kept warm though it failed, refused, failing, retry, out of reach, a new model's cache written, not served, or renewed. `beatChecked` then acts on it: counts it for Stats, pauses, stops, retries a minute later, or schedules the next. A beat the cache didn't serve, idle, reads the lifetime again and is judged by `missOutcome`: a changed lifetime retimes beats; else one miss goes on and a second in a row pauses until the next turn ([engine-0.12.0.md](engine-0.12.0.md)). A failed beat's retry goes through `scheduleRetry`, no later than the cache would last.

## The cold guard, from message to send

1. **`prompt.submit`** (`guard.ts`) passes a message mid-turn. Between turns it syncs the settings, reads the lifetime, and asks `cacheNow()` (`warmth.ts`, judged by `viewOf`) whether the cache is cold, or may have lapsed with its lifetime unknown.
2. A cold send the guard doesn't ask about (it is off, the chat is under its size, the model changed with **after /model** off, or the message comes from where nobody can be asked) goes through, counted for Stats by `noteColdSend`.
3. **`askCold()`** counts the question, sets its own timer (the send-after wait, or the 5-minute ceiling under don't send) and asks with `$.ui.ask`. While it's open, `rt.asking` holds it: the `AskUserQuestion` hook knows the question by its text, closes it when the timer fires, and notes Claude Code's auto-continue closing it.
4. **`coldOutcome(answer, closed, wait)`** turns that into send, send unanswered, drop, drop unanswered or drop for a changed conversation. A drop returns `{ drop }` with the reason; a send says it was sent on a cold cache, and goes on with `next(e)`.

## The cold guard between sessions, from an agent's message to its answer

1. **Each session keeps `peer` in its record** (`notePeer`, called by `schedule()` between turns, and after `/model`): the cache's lifetime and end, the size, whether the model changed. `peerNow` adds whether a turn runs, the last read and the folder as the record is written, so a turn's start and end each write it.
2. **`session.send`** (`coldsend.ts`) lets a plugin's own sends through. Otherwise `coldReceiver()` turns the recipient into a session through Claude Code's `sessions/<pid>.json`, and that session's record into a `CacheView` with the same `viewOf` as everything else. Null means the message just goes. A session found cold is checked again after `ListAgents`, which drops the files of dead ones.
   - **A name several sessions share** is delivered only with a ref (`api [2d6352]`), and Claude Code's session files don't hold refs. So each session asks `ListAgents` for its own once it has something cached (`learnRef`: again after 30 s and 2 min if that fails, then a debug line) and keeps `ref:<ref>` with its conversation's id in the store, following `/clear` and `/resume`. The sender looks the ref up (`idOf`).
   - **A ref nobody recorded** (an older cachebeat there, or a session that couldn't learn it) could be any of them. The user's rule, 2026-12-25: "when the ref is unknown and every session with that name is cold, treat the message as one to a cold session", and "If any of them is warm or can't be judged, let it go." `ListAgents` must also list that name and ref as `interactive` or `bg`: any other type is in the cloud or on another computer, which can't be judged. The question and the agent's text then say how many sessions it could be (`Receiver.among`).
   - **What is settled about a guess is kept by `ref:<ref>`**, not by a session that may not be the one meant. One conversation open in two terminals is no guess, and is kept by its id. `coldReceiver` must look up and expire `rt.woken` under that key as well as each candidate's id: `isOvertaken` reads it with no age check, so a stale entry makes `guarded` loop forever.
   - **Not done, on purpose:** ruling a session out because its own ref is recorded. It would hold more than the user's rule does.
3. **`decide()`** goes by what the person has already settled (`rt.coldNo` for one session until they write here, `rt.coldTurn` for the turn, `rt.isColdUnanswered` after a question ran out), then by **Sending to a cold session**, then asks.
4. **The question** is `$.ui.ask` with its own timer, as the typed guard's is (`holdQuestion`, asks.ts), kept in `rt.held`. Claude Code draws one dialog at a time, so a question's timer starts when it is drawn (`arm`, from the `ui.render` hook on `AskUserQuestion` in `guard.ts`), and one never drawn is given up after 10 minutes, unsent; `passOn()` closes those an answer covers.
5. **It fails open until the cache is found cold, and closed from then on**: `judged` holds what the `.catch` needs to tell the two apart.
6. **Claude changes these settings through `set`, but only the person loosens them** (the user's call, 2026-12-24: "Add the card + fixes"). The rule for a card, also the user's: a setting needs one where changing it lets the agent loosen its own restriction. Those that limit cachebeat's beats (Stop at usage, Beat after idle and the like) don't. `looserOf` puts a call's guard settings over the settings now and compares each place they reach: a folder with none of its own, this folder, this session, and every other folder and session in the store with some of its own. What is looser in any of them is held back, judged with the rest of the call in place, and again without what was held, until the rest loosens nothing. The rest is saved at once; what was held goes on a card (`askLoosen`). On Allow the settings are read again: were the card's words no longer true, nothing is saved. A no holds for that same card, and silence for every card, until the person writes here (`heardFromPerson`). A `/cachebeat` command an agent runs asks nobody, so it can't change them, and its `local reset` keeps what would loosen.
7. **Claude turning Cold guard off covers typed messages alone**, so it needs no card. For all folders or a folder, `changeSettings(…, isPerson: false)` first keeps the person's value in the store key `guardTheirs` (null in a folder that had none), and a sender goes by `agentGuard()`: on where either is on. A value kept already is the person's, so Claude's next change leaves it. The person's own change of it there drops it, after the setting is saved: were that lost in between, Claude's value would pass for theirs. For a session, `rt.s.guard` is Claude's and `rt.s.mine.coldGuard` the person's.
8. **Always send looks the receiver up all the same**, to say what the wake cost (`tell`, by Notices). An error there lets the message go. Stats counts a cold send once, in the session that was woken.

## Tests and type-check

- **Tests**: `claude plugin test .` from the repository's root runs every `*.test.tsx` under it, each file in a process of its own, against the engine itself. They live in `tests/`, one file per area, with `tests/harness.tsx` holding `setup()`, which stands a mocked world (clock, store, session, model, the question dialog) beneath the plugin, and the shared fixtures. About 20 seconds.
- **Type-check**: CI's `Type-check` step. The plugin-authoring skill writes Claude Code's declarations (`claude-code.d.ts`) as it loads; copy them to `.claude-plugin/types/` (not committed) and run `tsc -p .` with the pinned TypeScript. See [contributing.md](contributing.md).
- **Validate**: `claude plugin validate --strict .`, as CI does, which also runs Claude Code's checks on the hooks module.
