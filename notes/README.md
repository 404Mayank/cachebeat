# Dev notes

This is the `dev` branch: `main` plus what the plugin doesn't ship.

## Branches and releases

### What goes where

| | `main` | `dev` |
| --- | --- | --- |
| What it is | The plugin, exactly as users get it | `main` plus the tools and notes behind it |
| Holds | `.claude-plugin/`, `hooks/`, `types/`, `tests/`, `tsconfig.json`, `README.md`, `LICENSE`, CI, and the images the README and manifest show (`assets/demo.gif`, `assets/logo/*.svg`/`.png`) | Everything on `main`, plus `CLAUDE.md`, `notes/`, `assets/demo.py` and `assets/demo.tape` (the demo recording), and `assets/logo/src/` with `assets/logo/README.md` (the logo build) |
| Who reads it | Users and their agents, the marketplace | Us |

The plugin folder is the repo root, so anything on `main` ships to every user. If a file isn't needed to run, show or describe the plugin, it goes on `dev`.

Every README on `main` is for users and their agents: what cachebeat does, how to use it, what it sends and costs. Justifications, design notes, contributor workflow, build steps and gotchas go here in `notes/`. So do comments in shipped files that name dev-only files.

### Day to day

- **Everything is built on `dev`:** plugin changes (code, tests, README, manifest), notes, and the demo and logo scripts. Commit plugin files and notes separately, so each commit is one or the other.
- **Plugin files reach `main` only through a release branch and a PR** (see "Releasing, step by step"). The release branch takes just the plugin's files from `dev`, never the merge.
- **The plugin's files** are what `main` holds: `.claude-plugin/`, `hooks/`, `types/`, `tests/` and `tsconfig.json` (CI runs and type-checks them), `README.md`, `LICENSE`, `.github/`, and the shipped images (`assets/demo.gif`, `assets/logo/*.svg`/`.png`). Everything else on `dev` stays there.
- **After `main` moves,** bring `dev` up to date: `git switch dev && git merge main`. The release commit holds the same files `dev` already has, so the merge is clean. The scripts were added on `dev` after `main` dropped them, so the merge leaves them alone.
- **A release cut from an older commit doesn't merge back cleanly.** When `dev` already holds later work, the release branch takes its files from the commit that ends the released step (0.9.3 took step 1's), and later steps have rewritten those lines on `dev`. Merging `main` back then conflicts. `dev` already has everything the release has, so keep `dev`'s side of each plugin file and keep the released `version`. Check `git log dev..origin/main` first, so nothing else on `main` is dropped.
- **Keep a file on one branch or the same on both, never in two versions.** A file that differs between the branches (as `assets/logo/README.md` once did) conflicts on every merge that touches it.
- **A dev-only file that `main` deleted** is now only on `dev`. Merges leave it alone, because `main`'s deletion is already merged in.
- **Never merge `dev` into `main`.** That would ship the scripts and these notes.
- **`claude plugin validate --strict .` fails on `dev`,** for `CLAUDE.md` at the plugin root ("not loaded as project context"). That's expected: run the strict validation on the release branch, which has no `CLAUDE.md`. `plugin test` and `tsc` run fine on `dev`.

### When to ship

- **The floor is the installed Claude Code at each release** (the user, 2026-11-25: cachebeat no longer supports or tests old versions). A release raises the README's badge and Requirements line to `claude --version`; CI's floor job reads the badge. Work is checked on the installed version only. Before that, the floor stayed at 2.1.287 from 0.7.0 to 0.10.0, and steps were checked on several old engines.
- **A release is a version bump.** Every push to `main` runs CI, which validates on the floor (the version in the README's badge) and the latest version and runs the tests. CI only releases when `version` in `.claude-plugin/plugin.json` names a version that isn't released yet.
- **Bump `version` for every change users should get:**
  - patch (`0.6.1`) for fixes and small changes
  - minor (`0.7.0`) for a new feature
- **Every push to `main` needs a bump, README-only ones included.** Without a new `version`, `claude plugin update` says it's already at the latest version and users keep the old copy. Push README fixes together with the next release, or bump the patch for them.
- **Push `main` only when the change is ready for users.** With auto-update on, they get it without asking. Push `dev` whenever you like: nothing reads it.

### Releasing, step by step

1. On `dev`, bump `version` in `.claude-plugin/plugin.json`, raise the floor in README.md (the badge and the Requirements line) to `claude --version`, and check `plugin test` and `tsc` pass.
2. Cut the release branch off `main`, and take the plugin's files from `dev`:

   ```sh
   git switch -c v<version> main
   git checkout dev -- .claude-plugin hooks types tests tsconfig.json README.md LICENSE .github
   git diff --name-only --cached main   # plugin files only: no notes/, CLAUDE.md, demo or logo sources
   ```

   `git checkout` adds and changes files but never deletes one `dev` dropped: remove those by hand (`git rm`). 0.12.0 must: `main` still has `hooks/cachebeat.test.tsx`, which the refactor split into `tests/`, and the old file no longer runs against the new modules. Compare with `git diff --name-only --diff-filter=D main dev -- hooks types tests .claude-plugin`.

   Add any shipped image that changed (`assets/demo.gif`, `assets/logo/*.svg`/`.png`) the same way.
3. Check it on the branch:

   ```sh
   claude plugin test .
   npx -p typescript tsc -p .
   claude plugin validate --strict .
   ```

4. Commit with the version first in the message (`cachebeat 0.8.0: …`), push the branch, and open a PR into `main`. CI runs on it, on the floor and the latest version, without releasing.
5. Once CI passes, fast-forward `main` to the branch (`git switch main && git merge --ff-only v<version> && git push origin main`). GitHub marks the PR merged.
6. CI tags `v<version>` and creates the GitHub release with generated notes. Put a short summary and any changed defaults or removed settings on top with `gh release edit`.
7. Bring `dev` up to date (`git switch dev && git merge main`), push it, and delete the local release branch.

### Changing a default, or a setting's name

- **The store keeps only what differs from the defaults** (`changed()` in `settings.ts`). So on an update:
  - someone who never touched a setting gets its new default
  - someone who picked another value keeps theirs
- **Someone who explicitly picked the old default had nothing saved.** They move to the new default too, and nothing in the store tells them apart. Avoiding that would take versioning the store. 0.7.0 moved lub-dub timing, tokens kept, and stopping at 90% usage this way.
- **Renamed or removed keys:** `normalize()` drops keys it doesn't know and replaces invalid values with the defaults, so an old store never breaks a new version. A renamed key loses its value unless `normalize()` carries it across.
- **0.7.0 split one look into two.** `color`, `customColor`, `effect`, `animate`, `speed` and `timing` became `heart*` and `line*` (`heartHex` and `lineHex` for the custom color). `normalize()` copies an old key into both parts unless a part already has its own, then drops it.
- **Say a changed default in the release notes,** especially one that changes behavior, like stopping at 90% instead of 100%.

### How 0.7.0 went out, as a pattern

1. The work went on a branch (`v0.7`), pushed, with a PR into `main`. CI runs on the PR, on 2.1.287 and the latest version, without releasing.
2. Once both legs passed, `main` was fast-forwarded to the branch and pushed (`git merge --ff-only`). That kept the commits the same, so `dev`'s history lines up. GitHub marks the PR merged.
3. CI on `main` tagged `v<version>` and made the release with generated notes.
4. The notes were edited with `gh release edit` to put a short summary and any changed defaults on top.
5. `main` was merged into `dev`, and the release branch deleted. GitHub deletes it on the remote by itself once the PR shows as merged, so only the local branch is left to delete.

0.7.1 went out the same way from a cloud session (branch `v0.7.1`, [PR #2](https://github.com/404Mayank/cachebeat/pull/2)). Its fix was merged into `dev` before `main`, which is fine: the branch came off `main`, so `dev` gains no file `main` lacks. Its release notes are still the generated ones.

0.7.2 and 0.7.3 followed the same way ([PR #3](https://github.com/404Mayank/cachebeat/pull/3), [PR #4](https://github.com/404Mayank/cachebeat/pull/4)), each after Re-validate still blocked the one before. Next time, validate the release branch before it's released: enter `404Mayank/cachebeat@<branch>` in the portal's Repository field, and merge into `main` only once it passes.

0.7.4 went out that way ([PR #5](https://github.com/404Mayank/cachebeat/pull/5)). The `v0.7.4` branch was validated first, which cleared the block, then fast-forwarded into `main`. 0.7.5 ([PR #6](https://github.com/404Mayank/cachebeat/pull/6)) changed only `plugin.json`, so it went straight to `main`, which the submission validates anyway.

0.8.0 was the first built on `dev` and shipped by the new steps ([PR #7](https://github.com/404Mayank/cachebeat/pull/7)). The release branch took the plugin files from `dev` with `git checkout dev -- …`. A fix after review went in as a second commit on the same branch, and `main` was fast-forwarded to it. `main` merged back into `dev` cleanly, since the files matched. 0.8.1 ([PR #8](https://github.com/404Mayank/cachebeat/pull/8)) went out the same way: only the manifest and new logo files, with the logo build changes kept on `dev`.

0.8.2 (tagged beats, `/rewind`) got as far as [PR #9](https://github.com/404Mayank/cachebeat/pull/9), then was closed unshipped: the rest of 0.9.0 was ready soon after, so [PR #10](https://github.com/404Mayank/cachebeat/pull/10) carries it all. For a release that bundles work done on several branches, `dev` is fast-forwarded to the finished branch first, then the release branch takes the plugin files from `dev` as usual. 0.9.0 went out that way ([PR #10](https://github.com/404Mayank/cachebeat/pull/10)). It had two code reviews and an independent mutation check of every fix, and `main` was pushed as a fast-forward (`git push origin v0.9.0:main`). 0.9.1 ([PR #11](https://github.com/404Mayank/cachebeat/pull/11)) followed the same way. 0.9.2 ([PR #12](https://github.com/404Mayank/cachebeat/pull/12)) fixed the directory's block on 0.9.1. It was validated in the portal (`404Mayank/cachebeat@v0.9.2`) and passed CI before `main` was fast-forwarded to it. A cloud session's auto mode refused the push to `main` as a merge without review, even when asked. It went through once auto mode was off and the push was approved at its prompt.

0.9.3 ([PR #13](https://github.com/404Mayank/cachebeat/pull/13)) was step 1 of 0.10.0, cut from its own merge commit because `dev` already held later work. Three fixes were carried onto it from `dev` before release: the request-start fix, the 2.1.329 test fix with 2b's type fix, and the retry fix. It shipped on 2026-11-23 after the live sleep check (P1) passed. Merging `main` back conflicted in five plugin files, as expected: every plugin file took `dev`'s side, with `version` set to 0.9.3.

0.10.0 ([PR #14](https://github.com/404Mayank/cachebeat/pull/14)) shipped on 2026-11-26. Its branch was cut on 2026-11-23, then refreshed with a second commit, taking `dev`'s plugin files and the new GIF after a second round of changes. CI ran on the new floor (2.1.332, the first release under "the floor is the installed Claude Code"), and `main` was fast-forwarded (`git push origin v0.10.0:main`). Merging `main` back into `dev` was clean, since the plugin files matched.

### Where a release goes

- **GitHub:** the `v<version>` tag and release, created by CI.
- **Our own marketplace** (`claude plugin marketplace add 404Mayank/cachebeat`): users get the new version with `claude plugin update cachebeat@cachebeat`, or by themselves with auto-update on. If `version` didn't change, the update says it's already at the latest version and they keep the old copy.
- **Not Anthropic's plugin directory.** It lists verified organizations only, so cachebeat isn't submitted (decided 2026-11-14). The portal checks in the release history above are from before that. See [directory.md](directory.md).
- **Claude Code sessions** pick up a new version only after a restart. Tool text in particular stays as first registered until a new session (see [mods-gotchas.md](mods-gotchas.md)).

## The notes

| File | What's in it |
| --- | --- |
| [contributing.md](contributing.md) | Working on cachebeat: loading it, the checks, and where things are |
| [architecture.md](architecture.md) | The module map, the runtime state `rt`, and how a beat and the cold guard flow through the code |
| [claude-tools.md](claude-tools.md) | The two tools Claude calls: how they're built, and why each choice was made |
| [mods-gotchas.md](mods-gotchas.md) | Things about mods, the engine and the test kit that took time to find out |
| [directory.md](directory.md) | The plugin directory, dropped on 2026-11-14 (verified organizations only): what its validation flagged, kept as a record |
| [directory-report-0.7.0.md](directory-report-0.7.0.md) | The full reading of the directory's 0.7.0 validation: each finding, the lines behind it, and how to fix it |
| [plan-0.8.0.md](plan-0.8.0.md) | 0.8.0: where settings apply (this session, this folder, all folders), as built, and the design it replaced |
| [handoff.md](handoff.md) | Where 0.12.0 stands (built on a worktree branch, not shipped), what to raise with the user, what 0.10.0 left open, and how the fleet is run: start here |
| [plan-demo-gif.md](plan-demo-gif.md) | The README's demo GIF: the storyboard, the look, how `assets/demo.py` and `assets/demo.tape` record and render it, and each check and take's results |
| [check.sh](check.sh) | `notes/check.sh <branch>`: a fresh clone of the branch, the suite on the installed `claude`, and `validate --strict` on the release files only |
| [plan-0.10.0.md](plan-0.10.0.md) | 0.10.0, built: cache state and the sleep fix, dollars (built, then removed), `/cachebeat <time>` as a keep-alive, resume, the cold guard, the Status and Stats pages; what the API says for certain, the live checks still owed, and the steps in order |
| [engine-0.12.0.md](engine-0.12.0.md) | The 0.12.0 engine pass: the cache's lifetime from the evidence, misses, retries, the store (pruning, compare-and-set settings), Stats costs, resume, Claude Code's cache figures, and what the API doesn't say about a backgrounded session |
| [engine-0.12.1.md](engine-0.12.1.md) | 0.12.1: a conversation moved by `←` or `/background` keeps its state, a copy (`/fork`, `--fork-session`) starts fresh, and the process a move leaves behind stops beating: the probe's evidence, the design, the API facts, the tests and the live check |
| [plan-0.12.0.md](plan-0.12.0.md) | The 0.12.0 UX pass: first contact (first-run line, cooling hint, away line), the cold guard's question, the menu's keys and layout, the command grammar (`help`, `until`), Reduce motion; what the 2.1.340 API allows, the live check, and the copy owed by the engine files |

Add to them whenever something takes a while to work out.
