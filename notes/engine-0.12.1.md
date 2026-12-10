# 0.12.1: a conversation moved by `←` or `/background`

0.12.0 keyed each conversation's record by session id, and [engine-0.12.0.md](engine-0.12.0.md) ("A backgrounded session") found no link to follow when the id changes. A probe on 2.1.340 and 2.1.341 (2026-12-10, the session scratch's `bgprobe/`: the probe mod in `probe/`, `events-*.jsonl`, `report.draft`, `cap/`) found what a mod can see. 0.12.1 builds on it.

## What the probe found

| Transition | New id? | `source` | Old process | `continued-in` in the old transcript | What `lasts: 'transcript'` state does |
| --- | --- | --- | --- | --- | --- |
| `←` (agents view) | yes | `fork` | stays alive as the agents view's host, mod loaded, **no event at all** | yes, naming the new id | restored before `session.start` |
| `/background` | yes | `fork` | ends (`session.end` 0.7 s before the new start) | yes | restored |
| `/fork` | yes | `fork` | keeps running | no | restored |
| `--fork-session` | yes | `fork` | n/a | no | restored |
| `--resume`, `--continue` | no | `resume` | ended | no | restored |
| `/clear` | yes | `clear` | same process | no | **not** restored |

- `←` and `/background` are moves, `/fork` and `--fork-session` copies, and nothing at the new session's start tells them apart (same `source`, no predecessor id in `session.start`, `classic.SessionStart`, `$.session.info()` or the environment; `CLAUDE_CODE_RESUME_SOURCE_ALIVE` names the parent for `/fork` only, 2.1.341).
- The **only** discriminator at start: Claude Code appends `{"type":"continued-in","timestamp":…,"sessionId":<old>,"continuedInSessionId":<new>}` to the **old** transcript, for `←` and `/background` only, 0.7–0.9 s before the new process starts. It is not the last row (a few short rows follow, more when the agents view is quit). It is never copied into the new transcript.
- The new transcript's rows all carry the new id; a `derived-from` row naming the old id appears, but only after the start (absent at `session.start`).
- Content matching (the 0.12.0 note's idea) was ruled out: two unrelated short chats had the same tail hash, and tails differ across a move now and then (a synthetic "No response requested." row, a re-run turn).
- `$.fs.list` and `$.fs.read` read sibling transcripts. They also read `daemon/roster.json` (mode 600, it holds auth tokens): cachebeat must never read it, nor anything but transcripts.

## The design

Three parts, in `hooks/moved.ts`, `hooks/records.ts` and `hooks/lifecycle.ts`.

1. **The conversation carries its session.** `carry()` (records.ts, from `save()`) writes `cachebeat.carried` with `$.state.set(ref, value, { lasts: 'transcript' })`: this session's id and the state a move needs (`Carried` in `types/index.d.ts`: on/off, keep-alive time, beats, guard, the cache's last read and request time, the lifetime, turns, the last turn's end and message, a pause, the warmed model). Only when it changes (`rt.lastCarried`): a stepping `schedule()` saves without changing it.
2. **Move or copy, at a new process's start** (`arrive()` in lifecycle.ts). With messages and no record of its own (a resume has one), the session reads what the conversation carries (`carriedFrom`). Carrying another id, it reads the end of that session's transcript (`movedFrom`): a `continued-in` naming this id is a move, and `takeOver()` (records.ts) puts the state in place; none is a copy, which starts as **New sessions start** says (`restoreConversation`, as before).
   - **The race**: a mark not written yet is looked for again every 0.5 s, four times (`RECHECK`, `RECHECKS`); the resume line waits for the answer, so a copy's line comes about 2 s in. A turn starting meanwhile ends the looking.
   - **`←` twice with no message between**: what the conversation carries joins its transcript once a turn, so C may start carrying A's id, not B's. `movedFrom` follows the marks: A's names B, B's names C. Up to four steps (`CHAIN`).
   - **Where the state comes from**: the predecessor's store record first (written at every change, so it has a keep-alive time set by a command or a beat's count since the last turn), else the carried copy (a record pruned or never written). Turns, the last message, a pause and the model come from the carried copy (the record doesn't hold them). The keep-alive time is checked against now, as a resume does.
   - **Beats wait for the first message in the new session** (`paused: MOVED`, or the pause the conversation carried). The first build beat at once from the carried last read; live, that beat answered `nothing-to-fork` and the session stopped (`stopped: nothing to keep warm`). The declarations say why (`ModelForkResult`): "the session holds no snapshot of this conversation's main thread that a fork may share. Until a turn has run to its end … again after a `/clear`, or a resume that starts the conversation afresh". A new process has no snapshot until its first turn, which is also why a resume pauses with `RESUMED`. The cache itself is shared across the move (the probe's child read 22,226 cached tokens on its first request), so the carried last read is right for the cold guard and the line, and the first message there reads a warm cache if it comes in time.
   - **The gap this leaves**: from `←` or `/background` until the next message in the new session, nothing beats. The old process could (it has the snapshot, and its prefix is the new one's until that message), but the brief was that it never beats a conversation that moved. If the user wants the gap closed: let the parked process go on beating until the new session's transcript shows a turn (read the new id's transcript end for a `user` row after the mark), then stand down. Not built.
   - **Stats**: the days stay in the predecessor's record; the new session writes its own record from the takeover (`keepAs(id)`, `keepRecord`), with the beat count carried.
3. **The parked process stands down** (`standsDown()` in moved.ts). It gets no event, so before each beat (`beat()`, after the claim) and before the keep-alive time's end (`wallCheck`), it reads its own transcript's last 64 KiB for a `continued-in` naming another id. Found: `rt.parked`, the timer cancelled, the heart hidden, one debug line, and `scheduleAs` arms nothing from then on. Its record is left as it was.
   - **`heldSince`** (`Saved`): when this process took the conversation's id (`session.start` of a new process, `/clear`, `/resume`). A mark older than it is another process's: `claude --resume A` after A moved to B must beat A, though A's transcript names B. Kept in the `saved` atom, so a reload keeps it.
   - **A message in the parked session** (`turn.start`) unparks it and moves `heldSince` to now: the conversation goes on there too, and only a later move stops it.

## API facts relied on (2.1.340 declarations, checked)

- `$.state.set(ref, value, { lasts: 'transcript' })`: `lasts` must be a literal at the call; the value comes back "ahead of `session.start` when a process starts, after `session.end` on a resume inside one", as a `state.set` the engine raises at a new version. "It joins once per turn, as the hooks left it, as a notice with no text (`session.append` hears it, named `state:kept`). At most 100,000 characters a value; 256 values and 400,000 characters a plugin." The last write decides. `/clear` starts without it. The model can read it in the transcript file, so it holds no secret.
- In the transcript it is a `system`/`informational` row with `content: ""` and `pluginRow: { plugin, name: 'state:kept', data: { key, value } }`. Live (2.1.341): a `/cachebeat 1h` typed between turns joined it at once (its own row, 0.2 s after the command), before the `←` that followed.
- `$.state.get(ref)`: `plugin` and `key` literal in source; a `const ref = { … } as const` declared in the file passes `validate`, which then lists `state kept: cachebeat.carried`.
- `$.fs.read(path, { offset, length })` reads a byte range (≤ 4 MiB a read); a range cutting a character gives U+FFFD at the edge, which only the first row can meet and it is dropped. `$.fs.stat(path).size` gives the length first.
- `$.model.fork` answers `{ isAnswered: false, reason: 'nothing-to-fork' }` in a process whose session has had no turn yet: no snapshot of the main thread to share. Seen live in both moved sessions at their first beat.
- `$.session.info().transcriptPath`: the session's own transcript; siblings share its folder and are named `<id>.jsonl`. An id from the transcript is checked to be a bare name (`/^[\w-]{1,64}$/`) before it becomes a path.

## Cost

- A copy or a move: one `$.state.get`, one store read, and one to five 64 KiB reads at the start. A resume: none of these but the store read it always made.
- Every beat: one `stat` and one read of at most 64 KiB of the own transcript.
- A turn: at most one carried row (a few hundred bytes) in the transcript; a `$.state.set` only when what is carried changed.

## Tests

`tests/moved.test.tsx`: a move (on, the keep-alive time left, the cache's last read carried, no beat before its first turn and beats after it, its own record, A's untouched), `/background` (the record over a stale carried copy), a move whose time ran out, a move with no record left (the carried pause), a copy (fresh, five reads and no more), a copy's resume line after the rechecks, the race (mark written at 0.7 s), `←` twice, a carried id that is a path, `--resume` reading no transcript, the carried writes (`lasts`, no repeats), the parked process (no beat, no timer, one debug line, only its own transcript read, only its end), the keep-alive end while parked, an old mark on a resumed conversation, a message unparking it, no transcript at all, and every read being a transcript. Each was mutation-checked: removing the check, the first-turn pause, the time filter, the unpark, the keep-alive check, the rechecks, the chain, the tail bound, the beat's check, the carry or its dedupe each fails a test.

The harness mocks `session.info` (`PROJECT/<id>.jsonl`), `fs.stat` and `fs.read` over `files` (ASCII, so a character is a byte), and the restored carried value through a `state.get` hook with a matcher (`{ plugin: 'cachebeat', key: 'carried' }`): a test kit `on` without a matcher may register an event once only, and several test files hook `state.get` or `state.set` themselves.

## Live check (2.1.341, 2026-12-10)

Installed 2.1.341, an isolated `CLAUDE_CONFIG_DIR` per run, `env -u CLAUDE_CODE_REMOTE`, `FORCE_PROMPT_CACHING_5M=1` (beats every 4m), the smallest model, `--plugin-dir` on a scratch copy of the build (never the worktree: loading writes `.claude-plugin/types`), **On beat** set to log so each session's beats land in its own transcript. Captures, reports and debug logs in the session scratch's `v0121/` (`cap/`, `debug-cfg*.log`, `report.sh`, `t.sh`).

- **First run, first build** (`cfg`, `cfg2`): the move was seen at once by `←` and by `/background` (the line 1.8 s after the mark, no recheck needed), but the moved session's first beat answered `nothing-to-fork` and switched it off. Hence the first-turn pause above. The parked process stood down at its first beat time (`no beats here` in its debug log, no API request after the move). A `--fork-session` copy started off.
- **(a) `←`** (`cfg3`): two messages, `/cachebeat 1h`, `←` at 17:04:23. The moved session said `beats moved here with the conversation: on until 6:04 PM (59m left) · they resume after your next message · cache likely warm for 4m more`. After one message there (opened from the agents view), its beats came at 17:08:38 and 17:12:38, each `23k read, 0 written` (the carried rows don't break the cache). The parked process: one debug line at 17:08:15, its scheduled beat time, and no `[API REQUEST]` in its debug log from the move to the end (9 minutes); still alive (`ps`). `cap/report-a-left.txt`.
- **(b) copies**: `/fork` (`cfg5`) made a background copy that reads `off` (`/cachebeat` there), while the original beat twice (`21k read, 0 written`); `--fork-session` (`cfg`) started `off`.
- **(c) `/background`** (`cfg4`): the same line; after a message (`claude attach`), beats at 17:09:34 and 17:13:35, `23k read, 0 written`; the old process had ended. `cap/report-c-background.txt`.
- **(d) `--resume`** of the session `/background` left (its transcript holds the mark): its record came back (`beats resume after your next message · cache cold for 4m`), the cold guard asked, and after Send it beat (`22k read, 0 written`): a mark older than the process doesn't stop it. `cap/report-d-resume.txt`.
- Each process the check started (sessions, daemons, pty hosts) was stopped after, and the tmux server killed.

## Upstream

anthropics/claude-code#99920 asks for `previous_session_id` on `session.start`/`SessionStart`, a `source` that tells a move from a copy, and an event in the process left behind. With those, `moved.ts` would shrink to reading one field.
