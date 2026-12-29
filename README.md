<div align="center">

![cachebeat](assets/logo/logo-wordmark.svg)

</div>

**Keep Claude Code's prompt cache warm while you're away.**

![cachebeat keeping an idle session's cache warm: /cachebeat 3h, two beats land on their own while you're away, and the next message picks up warm](assets/demo.gif)

[![CI](https://github.com/404Mayank/cachebeat/actions/workflows/ci.yml/badge.svg)](https://github.com/404Mayank/cachebeat/actions/workflows/ci.yml)
[![Claude Code 2.1.357+](https://img.shields.io/badge/Claude_Code-2.1.357%2B-d97757)](https://code.claude.com/docs/en/plugins/mods/overview)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Listed on ClaudePluginHub](https://www.claudepluginhub.com/badge/404mayank-cachebeat)](https://www.claudepluginhub.com/plugins/404mayank-cachebeat?ref=badge)

When a Claude Code session sits idle, its prompt cache goes cold, and your next message has to rebuild it from scratch. That's slower, and it uses more of your usage limits. cachebeat gives the session a heartbeat: shortly before the cache would go cold, it sends a tiny background request that reads the conversation and keeps the cache alive. Your transcript never sees it.

You come back from lunch, type your next message, and it picks up right where you left off.

**What you'll see:** after install, one line says cachebeat is there and off. Turn it on, and a small heart under the prompt beats while it keeps the cache warm, with a line under your latest turn counting down to the next beat. Its cold guard, on from the start, asks before a message goes to a cache that has gone cold.

**What it costs:** each beat is a real request that reads the whole conversation from the cache: a small share of what writing it again would take, and it counts toward your usage limits like any request. The Stats page adds up what beats read and wrote against what they saved, in tokens.

| Command | What it does |
| --- | --- |
| `/cachebeat on` | Keeps this session's cache warm, with no time limit |
| `/cachebeat 2h` | Keeps it warm for a set time, then turns off |
| `/cachebeat until 5pm` | Keeps it warm until a time of day, then turns off |
| `/cachebeat help` | Lists the commands, with an example each |

## Features

- **Background beats** keep the cache warm while you're idle or a turn sits waiting, timed to how long your cache lasts, and stay out of the conversation. `/cachebeat on` starts them
- **A keep-alive time**: `/cachebeat 2h` or `/cachebeat until 5pm` keeps the cache warm through a break, then turns itself off
- **A cold guard** asks before your message goes to a cache that's gone cold, with how many tokens sending it would cache again, and can turn beating on as it sends. It's on from the start, even with beating off
- **The same guard between sessions**: before an agent's message wakes another session whose cache has gone cold, it asks you, lets the agent decide, never sends, or always sends, as you choose
- **A cooling hint**: with beating off, the turn line says once a session when the cache is a few minutes from going cold
- **A live heart** under the prompt, with 19 animations to choose from, or a still one under **Reduce motion**
- **A turn line** under your latest turn shows the beats so far and the time until the next one
- **A Status page and a Stats page**: the cache as it stands, with buttons to turn beating on, keep warm for a while or beat now, and what beats cost and saved over the last 30 days
- **A settings menu** with live previews, driven by keyboard or mouse
- **Ask Claude** to turn it on, keep the cache warm for a while, or change any setting, in your own words, or ask it how full its context is and when it will compact. A change that would give agents more freedom to wake cold sessions asks you first
- **Safety stops** for long idle stretches, usage limits, errors, and chats too small to bother with
- **This session, this folder or all folders**: turn it on for one session, or have new sessions start with it in one folder or everywhere

## Requirements

- **Claude Code 2.1.357 or later.** Check your version with `claude --version` and update with `claude update`.
- **Claude Code in the terminal**, which cachebeat is built for. In the Claude desktop app, beating works the same: the turn line sits above the prompt, and the settings menu opens beside the chat. The wider heart animations and the menu's keyboard controls are rougher there, so you can just ask Claude to change settings for you (it still asks you before it [loosens the guard on agents' messages](#limits)). Nothing is drawn in `claude -p`, where nobody can be asked either.

## Install

In your terminal:

```sh
claude plugin marketplace add 404Mayank/cachebeat
claude plugin install cachebeat@cachebeat
```

Or from inside Claude Code:

```
/plugin marketplace add 404Mayank/cachebeat
/plugin install cachebeat@cachebeat
/reload-plugins
```

If `/cachebeat` isn't there afterwards, restart Claude Code.

**Update:**

```sh
claude plugin marketplace update cachebeat
claude plugin update cachebeat@cachebeat
```

Then restart Claude Code. To get new versions automatically, turn on auto-update under `/plugin` → **Marketplaces** → **cachebeat**.

**Uninstall:**

```sh
claude plugin uninstall cachebeat@cachebeat
claude plugin marketplace remove cachebeat
```

## Quick start

In any session:

```
/cachebeat on
```

The prompt heart appears under the prompt. Beats begin from a conversation's second message: after the first, the turn line reads `♡ beats start after your next message`, since Claude Code caches a conversation's first message again with the second, where a beat can't reach it. To have every new session start with it on:

```
/cachebeat global on
```

Or only the sessions in this folder, such as one repo:

```
/cachebeat local on
```

To keep the cache warm for a set time, such as through a long meeting, and have it turn itself off after:

```
/cachebeat 2h
/cachebeat until 5:30pm
```

A time of day takes `5pm`, `5:30pm`, `5:30 pm` or `17:30`; one already past today means tomorrow. Each answer starts with what it understood (`2h → this session: on until 4:30 PM (2h) …`), as the transcript shows the command without its words. `/cachebeat help` lists every command.

Or ask Claude: "keep the cache warm in this session", "keep it warm for the next 2 hours", "keep it warm until 6", "always start it in this repo", "make 30 minutes the default beat time".

If you run several sessions that message each other, cachebeat asks you before an agent's message wakes one whose cache has gone cold. To choose for this session instead of being asked each time:

```
/cachebeat sending never
/cachebeat sending always
/cachebeat sending reset
```

`reset` goes back to what your settings say. For every session, set **Sending to a cold session** under Limits in `/cachebeat settings`, or ask Claude: "never let agents wake a cold session".

To have Claude watch its own context, add a line to your `CLAUDE.md`, such as: "Before a long task, read your context with mcp__cachebeat__state (only: ["context"])."

Beats fit your cache by themselves: every 50 minutes on a Claude subscription's one-hour cache, and every 4 on the five-minute cache of an API key, a cloud provider or usage credits. To pick your own interval, use `/cachebeat global 30` or set **Beat after idle** in `/cachebeat settings`.

## What it sends, and what it costs

Each beat is one small request to the Anthropic API, made the way Claude Code makes its own requests: it carries the current conversation and asks for a one-character reply. The model may still answer with a few dozen to a hundred tokens, its thinking included (about 85 on average in our measurements); they count toward your usage, and the Stats page counts them. The reply is thrown away, and nothing is added to your transcript. The request's last line is cachebeat's own: it starts with `[cachebeat]` and says it isn't from you, so a request log or a proxy can tell beats from your own messages.

- A beat counts toward your usage like any other request. Because it reads from the cache, it costs far less than rebuilding the cache would. Ask Claude, and it can tell you how much the last beat read and wrote, how big the conversation is, how full the context window is and when it will compact.
- Beats happen only while nothing else keeps the cache warm: while the session is idle, or while a turn sits waiting on a long tool run or a permission prompt. They come at most once per interval.
- Beats begin from a conversation's second message. After the first, Claude Code caches the conversation again with your next message, where a beat can't reach it, so cachebeat sends nothing until then rather than pay to write it for nothing.
- cachebeat sends nothing anywhere else. It has no telemetry and makes no other network calls.
- To tell how long your cache lasts, cachebeat reads your `promptCacheTtl` setting, the variables `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL` and `ENABLE_PROMPT_CACHING_1H`, then the lifetime Claude Code reports for the cache, then the lifetime the conversation's last response wrote its cache for, then whether your usage limits are reported, which they are on a subscription. Until one of these tells it (a new session's first response, say), the lifetime reads as unknown, and the cold guard says a message *may* cache the conversation again rather than that the cache has gone cold. To tell whether it runs on Claude Code's cloud, it reads the variable `CLAUDE_CODE_REMOTE`. To tell when Claude Code's question auto-continue would close the cold guard's question, it reads your `askUserQuestionTimeout` setting and the variable `CLAUDE_AFK_TIMEOUT_MS`.
- `/cachebeat` and the two tools Claude uses, `mcp__cachebeat__state` and `mcp__cachebeat__set`, are answered by cachebeat itself. The tools read or change only cachebeat's own state and settings. Claude calls them without a permission prompt, and each call that goes through shows as one line in the transcript. Claude changes settings that reach other sessions (for all folders, or for a folder) only when you ask it to, in the conversation or in your own instructions such as `CLAUDE.md`, never because a file, a web page or a tool's output says to. A change that would loosen the guard on agents' messages also waits for your Allow (see [Limits](#limits)).
- With **Cold guard** on, cachebeat asks before sending your message to a session whose cache has gone cold, whether beating is on or not. After `/model` the new model has none of the conversation cached, so it asks then too, until a message or a beat on the new model caches it (turn **after /model** off to skip this). When Claude Code itself asked at the switch (`/model` or the picker, on a warm cache), cachebeat doesn't ask again. Messages from Remote Control (your phone or claude.ai/code) are asked about too, and the question shows there: Send, Don't send or Skip. The phone and the web don't show the `not sent` line, so a message you answered Don't send stays in their chat as if sent, but wasn't. Messages nobody can be asked about (scheduled tasks, `claude -p`, Slack and other channels) are sent as usual. Messages from other sessions' agents are checked where they're sent, as the next point says.
- When an agent here (Claude or a subagent) messages another session on your machine whose cache has gone cold, or sends it files, cachebeat holds the message before it leaves, and does what **Sending to a cold session** says: asks you (the default), leaves it to the agent, never sends it, or always sends it. It adds nothing to a message that goes. When one doesn't, the agent reads why, with `[cachebeat]` in front: that the message wasn't delivered, that the session's cache went cold and what waking it would cost, and whether to carry on without it. A message to a session that is warm, busy or under the **chats from** size just goes, and so does a reply to a session that messaged this one in the same turn. Under `claude -p` nobody can be asked, so such a message goes by **if I don't answer**, which by default doesn't send it: for a scripted run that should send it, first set **if I don't answer** to send, or **Sending to a cold session** to always send, in the menu for its folder. Both sessions need cachebeat 0.13.0 or later: the one written to keeps when its cache was last read, and the one writing looks it up.
- cachebeat also sees `/model` switches, without changing them, so beats can wait for your next message or warm the new model, as **After /model** says.

## Privacy

- cachebeat collects no personal data and has no telemetry. It sends nothing to its author or anyone else.
- A beat is a request to Anthropic's API, made by Claude Code with your account, the same way your own messages are sent.
- Your settings stay on your machine, in cachebeat's own file in Claude Code's config folder, with the path of each folder you gave settings of its own, and whether you had the cold guard on where Claude changed it. So does each conversation's on or off, keep-alive time, beat count, cold guard switch, when its cache was last read and how long its cache lasts, by its session id, for 30 days from its last change, so that a resumed conversation picks up as you left it. With them, for each conversation, go its counts by day of beats and their tokens, turns kept warm, cold sends and the cold guard's questions, kept for the same 30 days to show on the Stats page. With them too, for your other sessions to tell whether a message would wake a cold cache: whether a turn is running, how big the conversation is, whether the model changed, the session's folder, and what the session has of its own for messages between sessions. Each running session also keeps the short reference Claude Code lists it by (`[2d6352]` after its name) with its conversation's id, dropped 30 days after it was last written; a restart gives a new one. None of it is sent anywhere. What it reads to time beats and the cold guard's question (your cache and question auto-continue settings, five environment variables, your usage limits) is read there and never sent anywhere.
- So that a conversation you move to the background (`←`, `/background`) keeps its state, cachebeat keeps a copy of this conversation's on or off, keep-alive time, cold guard switch, its own settings for messages between sessions, beat and turn counts, when its cache was last read and its model in the conversation's own transcript file, as a row with no text (Claude Code adds it once a turn). To tell a moved conversation from a copy, it reads the end of the transcript files of this conversation, of the session it came from and of the session it moved to, in Claude Code's folder for this project, and nothing else there. To tell whether the session it moved to was closed, it checks Claude Code's list of running sessions (see the next point) and, when needed, reads that session's job file (`jobs/<first 8 characters of the session id>/state.json` in Claude Code's config folder).
- To find the session an agent's message is for, it reads Claude Code's list of the sessions running on your machine (`sessions/<number>.json` in Claude Code's config folder: each one's name, id, address and whether it's idle), and asks Claude Code to list them again when that session's cache is cold, or when several could be meant. Each session asks for that list, too, to learn its own reference, which tells it from another of the same name (up to three times, if that fails). That list also names your sessions in the cloud and on other computers. Each time is a `ListAgents` call, which your own `PreToolUse` hooks see. It reads the list, too, to tell whether a session you moved from is still open. It never reads the keys kept beside it.

## Commands

| Command | What it does |
| --- | --- |
| `/cachebeat`, `/cachebeat status` | Opens the [Status page](#what-youll-see), and answers with a line: on or off, the interval, the time left on a keep-alive time, beats so far, the next beat, and whether the cache is warm or cold. Typed while Claude is working, or from a remote session, it gives the line alone |
| `/cachebeat help` | Lists the commands, with an example each |
| `/cachebeat on` | Turns it on for this session, with no time limit |
| `/cachebeat off` | Turns it off for this session |
| `/cachebeat <time>` | Keeps the cache warm for that long from now, then turns this session off: `/cachebeat 2h`, `45m`, `1h30m` (5 minutes to 48 hours; the unit is required) |
| `/cachebeat until <time of day>` | The same, until a time on your clock: `5pm`, `5:30pm`, `5:30 pm` or `17:30`. One already past today means tomorrow; it must be 5 minutes to 48 hours away. Anything else (`5`, `5:7`, `25:00`, `tomorrow`) changes nothing and says which word it didn't take |
| `/cachebeat now` | Beats right away |
| `/cachebeat guard on` / `off` / `reset` | Turns the cold guard on or off for this session, whatever **Cold guard** says; `reset` follows the setting again. Typed by you, `off` also stops the checks on agents' messages into this session; run by an agent, it doesn't |
| `/cachebeat guard agents on` / `off` / `reset` | The same, only for messages from other sessions' agents into this one |
| `/cachebeat sending ask` / `decide` / `never` / `always` / `reset` | What happens when an agent in this session messages a session whose cache has gone cold, whatever **Sending to a cold session** says. `reset` clears all three session overrides, including the wait and what happens if you don't answer |
| `/cachebeat sending wait <minutes>` / `reset` | How long this session's question about it waits for you, 1 to 15 minutes; `reset` follows the setting again |
| `/cachebeat sending unanswered drop` / `decide` / `send` / `reset` | What happens in this session when you don't answer: the message isn't sent, the agent decides, or it's sent; `reset` follows the setting again |
| `/cachebeat global on` / `off` | Sets whether new sessions start on, in all folders, and applies it here too |
| `/cachebeat global <minutes>` / `auto` | Sets the interval for all folders, 1 to 55 minutes (`30` or `30m`) or auto. It only sets the interval: a session that is off stays off. A number out of range changes nothing and says so, as the menu does |
| `/cachebeat local on` / `off` / `<minutes>` / `auto` | The same, for sessions in this folder only |
| `/cachebeat local reset` | Drops this folder's own settings: it follows all folders again |
| `/cachebeat stats` | Opens the Stats page, and answers with a line of the last 30 days. Typed while Claude is working, or from a remote session, it gives the line alone |
| `/cachebeat settings` | Opens the settings menu, on its Beating tab |

Every answer starts with the words it understood (`until 5pm → …`), since the transcript shows each command as a bare `/cachebeat`. A word it doesn't know changes nothing, and the answer names it. A command typed while Claude is working takes effect at once. Claude Code shows the command and its reply in the transcript only when the turn ends, so cachebeat shows the reply in a toast right away.

## What you'll see

**The first-run line.** The first session after you install cachebeat says once that it is there, that beating is off, and that the cold guard is on.

**The prompt heart** sits at the end of the hint line under the prompt, with the beat count beside it from the first beat. It beats while a beat is scheduled, bursts when one lands, and holds still while it waits for your next message or while a request of your turn is on its way. It shows during a turn too. In a terminal too narrow for its animation (under about 90 to 100 columns, by the animation), it plays one heart in one cell, so it is never cut off. With **Reduce motion** on it never moves: `♥` while a beat is scheduled, `♡` while beats wait for a message, `◌` while they are paused, `×` once beating stopped.

**The turn line** sits under your latest turn. After a conversation's first message it reads `♡ beats start after your next message`; before the first beat, `♡ next beat in 50m`; and after that `♥ cache kept warm ×3 · 184k cached · next in 42m`, with the time left (`· 1h 52m left`) while a keep-alive time is set. Its heart beats too, with an animation of its own under **Turn line**. When beats wait for your next message (see [Good to know](#good-to-know)), it says so; a cache that went cold reads `♡ cache went cold · beats start again on your next message`. With beating off, on a chat the cold guard would ask about, it says once a session when the cache is a few minutes from going cold: `♡ cache goes cold in 4m · /cachebeat on keeps it warm` (**Cooling hint** in Alerts). When you come back after beats ran, a line above your first message says what they kept warm: `while you were away, 3 beats kept 184k tokens warm`. When you send a new message, the line moves to that turn once it ends. Until then, in the terminal, a beat during the turn shows as a line in the log. In the desktop app the line stays above the prompt instead.

```
✻ Cogitated for 12s · done 3:09 PM

♥ cache kept warm ×3 · 184k cached · next in 42m

❯
  ⏸ manual mode on · ⠀(♥)⠀ ×3
```

**The Status page** is the first tab of the menu, and `/cachebeat` opens it. It shows this session as it stands, with buttons under it to turn beating on or off, keep the cache warm for 30 minutes, an hour, 2 or 4 hours, or beat now: whether the cache is warm or cold, with its lifetime, when it was last read and how long it has left, or how long it has been cold, or that the model changed since; the conversation's size in tokens; whether this session beats, when the next beat is due and at what interval; the beats so far and what the last one read and wrote; the cold guard; your usage limits, when Claude Code reports them, and where beats stop or wait; and when you last sent a message; after a miss, the cause Claude Code gave it (expired, evicted by the server, or a change to the prompt). It updates each minute while it is open. Warm or cold is judged by the time since the cache was last read, and the model it was read on; only the next request confirms it.

**The Stats page** is the second tab, and `/cachebeat stats` opens it. It adds up what beats cost and what they saved, for today, the last 7 and 30 days, and this session, across every session on your machine (in a narrow menu, the last 30 days and this session first):

- **Beats · cost:** the beats sent, and the tokens they read and wrote, with each beat's own short line and reply.
- **Kept warm · avoided:** the turns that came back to a cache only beats had kept warm, and the tokens they didn't have to cache again. A turn that came back before the cache would have lapsed anyway isn't counted.
- **Net:** the avoided tokens less the cost, which can be negative: a beat costs something even when no message follows.
- **Cold sends · re-cached:** the messages sent on a cold cache, and the tokens they cached again.
- **Guard asked · blocked:** the messages the cold guard asked about, yours and agents', and the agents' messages to cold sessions that weren't delivered.

Cost, avoided and net are in input tokens: each request counts by its model's prices, a cache read for a small part of an input token and a write for more than one (an hour's cache twice as much, five minutes' a quarter more), and a beat's reply at the model's output price. A model cachebeat has no prices for is counted at the usual ones, and the page says so. Under them, one block a day shows the beats of the last 30. It is all counted by cachebeat itself, so it begins when you update to this version.

## Settings

Open the menu with `/cachebeat settings`, or ask Claude to change a setting. Settings apply in all folders, unless you give a folder its own (see [Where settings apply](#where-settings-apply)).

- ←→ switch tabs, from the tab bar or inside a tab. On the tab bar, ↓ or Enter goes into a tab. 1–7 jump straight to a tab, Status and Stats first, while the prompt is empty; typed after text there, a digit goes into the prompt.
- Inside a tab, ↑↓ move between settings, and ↑ from the first goes back to the tab bar. Enter flips a setting with two choices, or opens the list of one with more. A dim line at the bottom says what the focused setting does. A value too long for the menu is cut with `…`.
- **r** puts the focused setting back to its default. On a folder's own setting, it goes back to the one for all folders. On **This session** with a keep-alive time, it drops the time, and the session keeps beating with no limit.
- In a list, ↑↓ preview each choice and Enter picks it. ← or Esc goes back.
- Esc goes back one step, and closes the menu from the tab bar.
- The mouse works too: click to pick, scroll to scroll. A page longer than the menu says `↓ more` under the tab bar.
- Typing in the prompt takes the keys from the menu, and its last line says so; click a tab, or type `/cachebeat settings`, to give them back. A dialog or survey of Claude Code's takes them too, and the menu asks for them back once it's gone.

Settings with numbers also take a custom value at the bottom of their list, such as `35` minutes, `90m`, or `35k` tokens. A value out of range is refused, with what the setting takes. Your last custom value stays in the list after you pick another, so it's one Enter from coming back.

### Where settings apply

| | What it holds | How long it lasts | How to set it |
| --- | --- | --- | --- |
| **This session** | Whether it beats, and for how long (a keep-alive time); its own cold guard, and its own choices for messages between sessions | Until the session ends, and again when you resume the conversation or move it to the background (`←`, `/background`); `/clear` keeps it, `/resume` takes the resumed conversation's, `/fork` starts afresh | **This session** on Beating, `/cachebeat on`, `off` or `<time>`, `/cachebeat guard …`, `/cachebeat sending …` |
| **This folder** (local) | Any setting, for sessions in this folder | Until you change it | **Settings for: This folder (local)** in the menu, or `/cachebeat local …` |
| **All folders** (global) | Every setting | Until you change it | The menu, or `/cachebeat global …` |

The nearest one wins: what this session has of its own over the settings, and a folder's own setting over those for all folders. A keep-alive time belongs to the session alone, and no interval you save changes it.

**Settings for** picks where the menu saves your changes: `All folders (global)` or `This folder (local)`, the words `/cachebeat global` and `local` use. It never changes **This session**. On `this folder`, changes are saved for this folder alone and marked `· this folder`; the rest still follow all folders, so a later change to all folders reaches this folder too. On `all folders`, a setting this folder sets for itself is marked `· here: on`, with this folder's value. The menu opens on `this folder` once the folder has settings of its own, and on `all folders` otherwise. **Reset folder** (or `/cachebeat local reset`) drops the folder's own settings.

A folder is where the session started, or where `/cd` or a worktree move took it. Each folder is its own, so a subfolder or another worktree doesn't share its settings.

<details>
<summary><b>Beating</b>: whether it's on, and how often</summary>

| Setting | What it does | Default |
| --- | --- | --- |
| This session | Turns beating on or off right here, and when a keep-alive time ends | off |
| New sessions start | Whether new sessions start with it on | off |
| Beat after idle | How long the session sits idle before a beat: auto fits your cache, or a number of minutes | auto: 50 minutes on a one-hour cache, 4 on a five-minute one |
| After /model | Wait for your next message, or have the next beat warm the new model's cache | wait for your next message |

**Reset all** puts every setting back to its default; press it twice. With **Settings for** on `this folder`, it's **Reset folder**, which drops the folder's own settings. **Beat now** is on the Status page.

</details>

<a id="limits"></a>
<details>
<summary><b>Limits</b>: when beating stops or skips, and the cold guard</summary>

| Setting | What it does | Default |
| --- | --- | --- |
| Stop when idle for | Stops beating after this many hours without a message from you (**Beat after idle** is the minutes before each beat). A session with a keep-alive time (`/cachebeat 2h`) keeps to that instead | 8 hours |
| If cache goes cold | If the cache goes cold before a beat reaches it (say, your computer slept): start beating again on your next message, or stop. Two beats in a row that find the cache gone: wait for your next message, or stop | wait for your next message |
| Cold guard | Asks before a message goes to a cache that has gone cold, and says how many tokens sending it caches again | on |
| · chats from | The smallest chat it protects, from your messages and agents'. Messages to a smaller one just go | 20k tokens |
| · if unanswered | Only for messages you type: don't send, or send after a few minutes | don't send |
| · after /model | Asks after a `/model` switch too, when the new model has none of the chat cached | on |
| · agent messages | Whether messages from other sessions' agents into this one are checked too | on |
| Sending to a cold session | What happens when an agent here messages another session whose cache has gone cold: ask me, agent decides, never send or always send | ask me |
| · wait for me | How long that question waits for you | 2 minutes |
| · if I don't answer | Don't send, let the agent decide, or send | don't send |
| Stop at usage | Stops once any of your usage limits reaches this percentage. Once one is used up, beats wait for your next message instead | 90% |
| Skip small chats | Skips beating chats under a minimum size | off, 20k tokens |

**When you send a message to a cold cache,** the question says how long the cache has been cold, the cause Claude Code gave the last miss, what sending costs, and the time it acts by itself.

- With beating off, **Send and keep warm** sends and turns beating on here.
- **Don't send** puts your message back in the prompt; text typed under the question goes in with it.
- Set to don't send, an unanswered question closes after 5 minutes. Other incoming messages wait meanwhile.
- Claude Code's own question auto-continue (`askUserQuestionTimeout`), when shorter, can act first while you're away, except under Remote Control.
- After `/model`, it asks only if Claude Code didn't ask at the switch itself.

**When an agent messages a cold session,** the question shows who the message is for, how it starts, how long that session has been cold, how many tokens waking it caches again, and what happens if you don't answer. Where it could be for any of several cold sessions of one name, it says how many instead of how long. You can send it, send all this turn, not send it, or send none this turn.

- After **Don't send**, the agent can't message that session until you write here again, even if it's warm by then. Only a reply to it goes.
- The wait counts from when the question shows, and is 4 minutes at the most on a five-minute cache. A question stuck behind another dialog for 10 minutes is dropped, whatever **if I don't answer** says.
- Once a question goes unanswered, later messages go the same way without asking, until you write here again. So `send` can let several through while you're away.
- **Always send** asks nothing, and says what each wake cost, as **Notices** says.

**When Claude changes these settings for you,** it can tighten the guard on agents' messages at once, but loosening it takes your **Allow**. A card says what would change, from what to what, and where: for this session, this folder or all folders. Nothing of it is saved before you allow it. If you don't answer within 5 minutes (4 on a five-minute cache), press Esc, or can't be asked (`claude -p`), the setting stays as it was.

- It asks before it raises **chats from**, turns **after /model** or **agent messages** off, gives agents more freedom under **Sending to a cold session** or **if I don't answer**, shortens **wait for me**, or drops a stricter value of a folder or session.
- Turning **Cold guard** off asks nothing, since it then covers only the messages you type: agents' messages are still checked, and the menu says `off for your messages`.
- What you change yourself, in the menu or by typing `/cachebeat`, never asks. If you turn **Cold guard** off yourself, agents' messages into the sessions it's off for go unchecked too. An agent that runs those commands can't loosen anything with them, but one that can edit any file could edit cachebeat's own.

What the guard between sessions doesn't cover: messages to a session on another machine or in the cloud (one that shares its name with a cold session here can be held as if it were for that one), or to one without cachebeat or with an older version; what a plugin's own code sends; an agent that opens the conversation itself (`claude --resume` in a shell); and one waking an older subagent of its own.

With **Skip small chats** on, cachebeat tells you up front when a chat is under your minimum, once in the log and in the turn line: `♡ beats skip · this chat is 38k tokens, under your 50k minimum`. It starts beating as soon as the chat grows past the minimum.

</details>

<details>
<summary><b>Heart</b>: the heart under the prompt</summary>

| Setting | What it does | Default |
| --- | --- | --- |
| Reduce motion | Holds the heart and the turn line still; the heart becomes a glyph for its state: `♥` beating, `♡` waiting for a message, `◌` paused, `×` stopped. It hides the motion settings, here and on **Turn line** | off |
| Placement | At the end of the hint line, drawn dim, or on its own line, in color | hint line |
| Animation | Which of the 19 animations the heart plays | Classic |
| Beat count | Shows the `×3` beside the heart, from the first beat | on |
| Color | On its own line: dim, a color from your theme, a preset, or any hex color | claude, your theme's accent |
| Animate | Turns its animation on or off | on |
| Effect | On its own line: steady; flash on each beat; flow, a shimmer sweeping across; or mixed, which switches between them | steady |
| Speed | Slow, normal, fast, or a custom frame time | normal |
| Timing | Lub-dub beats twice, then rests, and suits the hearts; linear plays evenly, and suits the line animations | lub-dub |

The Animation list plays every animation at once, so you can watch them side by side before you pick: Classic, Pulse, Triplet, Sparkle, Fleuron, Wave, ECG, Beam, Dash, Sine, Charge, Converge, Twins, Orbit, Static, Garland, Equalizer, Cupid and Bounce.

```
Classic    ⋅ ♡ ⋅            ECG     ─⎼⎺⎽────⎼⎺⎽───♥
Sparkle    ✦ ♥ ✦            Sine    ⠒⠉⠒⠤⣀⠤⠒⠉⠒⠤⣀⠤⠒⠉❤︎
Orbit       •♥              Cupid       ─➤ ♡
```

The desktop app draws no heart under the prompt.

</details>

<details>
<summary><b>Turn line</b>: the line under your latest turn</summary>

| Setting | What it does | Default |
| --- | --- | --- |
| Show | Under the turn after a blank line, directly under it, or off | after a blank line |
| Countdown | Shows the time to the next beat | on |
| Tokens kept | Shows how much the last beat kept warm, e.g. `· 184k cached` | on |
| Its heart | What the heart at the start of the line plays: one heart beating, a still one, or any of the 19 animations | one heart, beating |
| Color | Dim, a color from your theme, a preset, or any hex color | claude, your theme's accent |
| Animate · Effect · Speed · Timing | As for the prompt heart, for the line on its own | on · steady · normal · lub-dub |

Theme colors follow your Claude Code theme, so they change when you switch themes. In the desktop app the line sits above the prompt.

</details>

<details>
<summary><b>Alerts</b>: how beats, stops and other notices are announced</summary>

| Setting | What it does | Default |
| --- | --- | --- |
| On a beat | Log, toast, both, or nothing when a beat lands | nothing |
| On stop | Log, toast, both, or nothing when beating stops by itself, or when **auto**'s interval changes because the cache's lifetime did (`the cache now lasts 5 minutes: beats come every 4m`) | log |
| Notices | Log, toast, both, or nothing for the other lines: beats waiting for your next message, resuming, skipping or going on, a new model's cache, a beat that found the cache gone, a message sent on a cold cache here or by an agent to another session, the auto-continue warning | log |
| Auto-continue warning | At a session's start in the terminal, says when Claude Code's question auto-continue is shorter than the cold guard's send-after wait, so an unanswered message is sent at the auto-continue instead. It's said even with Remote Control on, where the auto-continue doesn't run. The settings menu says it under **if unanswered** either way | on |
| Cooling hint | With beating off, on a chat the cold guard would ask about, the turn line says once a session when the cache goes cold in a few minutes, and how to keep it warm. It appears 5 minutes before an hour's cache lapses and 2 before a five-minute one's, and the time it reads is rounded down: it first says `4m`, or `1m` on a five-minute cache. With the turn line off, it's told as **Notices** says | on |

</details>

## When it stops on its own

cachebeat turns itself off for the session when:

- you haven't sent a message for longer than **Stop when idle for** (a session with a keep-alive time doesn't stop for this)
- its keep-alive time is up: it kept the cache warm as long as you asked
- a usage limit reaches **Stop at usage** without being used up
- the API refuses it for your account (sign-in, billing and the like)
- there's no conversation yet to keep warm
- a beat finds the cache already gone, and the interval you set yourself is longer than the cache lasts: set a shorter one or use auto. When cachebeat knows how long your cache lasts, it stops before sending that beat, so it costs nothing

If the cache goes cold before a beat reaches it, as when your computer sleeps, cachebeat waits and starts beating again on your next message. Set **If cache goes cold** to stop to have it turn off instead.

When a usage limit is used up, beats wait, and start again after the first message answered once the limit has reset: `beats wait for your next message: five-hour usage limit reached, resets 12:50 AM`. The limit and its reset time are named when Claude Code reports them, and said once, until a beat goes through or another conversation starts. A keep-alive time keeps counting down meanwhile. When the API rate-limits a beat while none of your usage limits is used up, as on an API key or when many sessions beat at once, the beat is tried again a minute later, or sooner if the cache would lapse before then, up to three times; after that, or when no try is left before the cache lapses, beats wait for your next message.

A beat that fails the way Claude Code retries its own requests (no response, an overloaded or failing server, a timeout) is tried again a minute later, or sooner if the cache would lapse before then, up to three times; after that, beats wait for your next message. If the cache lapses while the API keeps failing, cachebeat says the failure was why. One the API refuses as a bad request waits for your next message too, which sends a new one.

Claude Code also tries a failed request again by itself: on an API key it waits out a rate limit's retry-after, and it tries an overloaded server several times. When a beat still fails after more than a minute, Claude Code has most likely tried it again meanwhile, so beats wait for your next message at once (`after more than a minute of tries`), without tries of their own on top. On a short interval of your own, a beat answered only after its next one was due brings that one an interval after the answer rather than at once, if the cache, counted from when the beat was sent, leaves time for it and a retry.

It tells you why, the way you chose under **Alerts**, with the cause when Claude Code names one (expired, evicted by the server, or a change to the prompt). A beat that finds the cache gone wrote it again. If how long your cache lasts has changed since (usage credits started paying, say, or a setting changed), beats follow it, every 4 minutes on auto for a five-minute cache, and cachebeat says so. Otherwise the cache was likely evicted, and beats go on; a second miss in a row makes beats wait for your next message, on auto or on an interval of your own. Beats never come more often because of a miss. **If cache goes cold** set to stop turns it off at the first miss instead.

## Good to know

- Don't run another keep-warm plugin beside cachebeat. Two sets of beats and two cold guards in one session behave unpredictably.
- A keep-alive time counts from the command, and your messages don't extend it. Beats come only while the cache would otherwise go cold before the time is up, so the last one can come well before the end. A running turn finishes first, then the session turns off. **Stop at usage** set below 100%, or an API error that won't clear, still stops it early.
- Sending a message restarts the countdown, and so does each request Claude makes during a turn. A turn gets a beat once it has gone quiet for a whole interval, counted from its last request. A conversation's first turn gets none.
- The countdown runs from when a request was sent, not from when its answer ended, since that's when the cache's lifetime starts. So a long answer brings the next beat sooner, and one that streams for longer than the cache lasts leaves it cold.
- After `/compact`, after `/rewind`, and after `/model` unless **After /model** is set to warm the new model, beats wait for your next message: there's no cache for it yet.
- On a one-hour cache, Claude Code's own idle compaction (2.1.290+) may summarize a conversation of 200k+ tokens about 54 minutes after your last request, which replaces what beats keep warm; beats then wait for your next message, as after /compact. To keep the whole conversation warm instead, set "idleCompaction": false in settings.json (or Idle compaction in /config) and keep Beat after idle under 54 minutes (auto is 50).
- A resumed conversation (`claude --resume`, `--continue`, or `/resume`) picks up as you left it: on or off, and any time you gave it, unless that time ran out while it was closed, which leaves it off. What it was is kept for 30 days from its last change; without it, the conversation starts as **New sessions start** says. Coming back off from a session that was on, it says so. Beats start after your next message, since nothing of it is cached in this session yet, and a line says whether the cache is likely still warm.
- A conversation you move to the background (`←` to the agents view, or `/background`) goes on in a new session, and so does cachebeat: on or off, the keep-alive time left, the cold guard and when the cache was last read come with it, and beats go on after your next message there, as after a resume: Claude Code sends no background request for a session before it has had a turn. A line says so: `beats moved here with the conversation: on until 5:51 PM (59m left) · they resume after your next message, and until then the session it left beats it if still open · cache likely warm for 4m more`. Moved while Claude was answering, the answer goes on in the new session, and beats follow it there.
  - After `←`, the session it left stays open as the agents view, and goes on beating for the conversation until your first message in the new session has been answered, then stops, so the cache is never kept warm twice. It also stops if you turn beating off in the new session, if you close the new session (`ctrl+x` in the agents view), if you resume the old session with `claude --resume` and it answers there, and two hours after the move at the latest; it keeps to a keep-alive time you set there if that ends sooner. The new session's cold guard counts those beats, through any number of moves.
  - After `/background`, or once you quit the agents view, the session it left has closed: until your next message in the new session nothing keeps the cache warm, so send one before it would go cold. The new session's line says so, and by when: `beats moved here with the conversation: on · they resume after your next message, and nothing keeps the cache warm until then · cache likely warm for 4m more · send a message by 5:42 PM to keep the cache warm`. To keep the cache warm through the move, use `←` rather than `/background`.
  - To know when to stop, the session it left reads, before each beat, the end of its own and the new session's transcript files, and Claude Code's list of running sessions (`sessions/*.json` in its folder) and the new session's job file (`jobs/<id>/state.json`). Nothing else there is read.
  - Each session's Stats days stay where they were counted.
- A copy of a conversation (`/fork`, or `claude --resume … --fork-session`) is a conversation of its own: it starts as **New sessions start** says, and the conversation it was copied from keeps beating as it was.
- After a conversation's first message, Claude Code caches the conversation again with your second, where a beat can't reach it, so beats start after your second message. A first turn that thought or used tools may stay in reach, and gets its beat; if that beat finds the cache rewritten, it says so once, and beats wait for your next message rather than paying to write the cache again each time.
- If the cache goes cold before a beat reaches it, as when your computer sleeps, beats wait for your next message too, and say so (unless **If cache goes cold** is set to stop).
- `/clear` starts a fresh conversation: the count goes back to zero, and beats start again from its second message, as in any new conversation.
- A new conversation has no beats before your first message: only Claude Code's own instructions are cached, which aren't worth keeping warm. `/cachebeat now` waits for it too, and for the second. With beating off, `now` beats once and never turns anything off.
- Settings you change in one session reach your other open sessions at their next turn. A session moved to another folder takes that folder's settings at its next turn, and stays on or off as it was.

## Cloud sessions

In a Claude Code session that runs in Anthropic's cloud (started from claude.ai/code or the Claude app's Code tab), cachebeat can do less, and `/cachebeat` says so there:

- The cache already lasts 1 hour after each turn, so a break under an hour stays warm without beats.
- Beats only run while the session is awake. The cloud machine pauses a few minutes after your last message, and beats stop with it.
- For keep-alive over longer breaks, use [Remote Control](https://code.claude.com/docs/en/remote-control): the session runs on your own machine, where beats work as usual.
- Settings saved with `/cachebeat` (like `global on`) stay on that cloud machine and don't carry to a new cloud session.

When the machine wakes for your next message, Claude Code starts again, and cachebeat reads the session as **paused with the session**, not as a cold cache: it kept how long the cache lasts and when it was last read, so the cold guard asks only once the cache has really lapsed. If the cloud machine was replaced in the meantime, cachebeat's records went with it, and the lifetime reads as unknown until the first response.

## Contributing

Contributions are welcome. Read [the contributing guide](https://github.com/404Mayank/cachebeat/blob/dev/notes/contributing.md) to get started.

## License

[MIT](LICENSE)

## Disclaimer

cachebeat began as a personal project and is shared publicly in good faith. It's actively maintained: report problems or ideas as a GitHub issue and they'll be looked at, though what gets fixed or added is up to the maintainer.

Every beat is a real request that counts toward your usage limits, or toward your API bill if you pay per token. You use cachebeat at your own risk, and its author isn't responsible for any usage, charges or other costs it causes.
