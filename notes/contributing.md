# Contributing to cachebeat

Ideas, bug reports and pull requests are all welcome: a new heart animation, a setting you'd find useful, or a fix. Open an issue to talk something through, or send a PR straight away.

## The branches

- **`main`** is the plugin exactly as users install it. Pull requests for the plugin go here.
- **`dev`**, the branch you're reading now, is `main` plus what doesn't ship: these notes, and the scripts that record the demo and draw the logo. Pull requests for those go here.

## Working on it

Clone the repo and start Claude Code with it loaded:

```sh
git clone https://github.com/404Mayank/cachebeat.git
cd cachebeat
claude --plugin-dir .
```

Your edits to the hooks reload in the running session. Changes to the tools' descriptions show only in a new session.

Before sending a change:

```sh
claude plugin validate --strict .   # checks the plugin the way Claude Code loads it; on `dev` it flags CLAUDE.md, which is expected
claude plugin test .                # runs the test suite
npx -p typescript tsc -p .          # type-checks, once Claude Code has loaded the plugin
```

`notes/check.sh <branch>` runs the tests and the strict validation on a fresh clone of a committed branch, leaving `CLAUDE.md` and `notes/` out, so it passes on `dev` too. Only the Claude Code you have installed is tested: each release requires the version current when it's made.

## Where things are

[architecture.md](architecture.md) maps every module (`hooks/register.tsx` only wires hooks; the engine, the replies and tools, and the drawing each live in their own files), the runtime state they share in `rt`, and how a beat and the cold guard flow through them. Tests live in `tests/`, one file per area, with the shared mocks in `tests/harness.tsx`. `assets/demo.py` and `assets/demo.tape` record and render the README's demo GIF; see [plan-demo-gif.md](plan-demo-gif.md).

Two of `claude plugin validate`'s checks shape how the code is written: a helper that takes `$` from another file is a function declaration (never an arrow or a `const` function), and an atom is declared in the file that reads or writes it.

### Type-check as CI does

CI checks the types with the declarations Claude Code writes for its own version, and a pinned TypeScript (see `.github/workflows/ci.yml`, step **Type-check**). To do the same locally:

```sh
# the plugin-authoring skill writes this version's declarations as it loads; no key is needed, and the request after fails
export TMPDIR="$(mktemp -d)"
ANTHROPIC_API_KEY=unused claude -p /plugin-authoring >/dev/null 2>&1 || true
mkdir -p .claude-plugin/types
cp "$(find "$TMPDIR" -path '*/bundled-skills/*/plugin-authoring/types/claude-code.d.ts')" .claude-plugin/types/claude-code.d.ts
npx -y -p typescript@7.0.2 tsc -p .
```

A session that loads the plugin writes the same declarations to `.claude-plugin/types/` too. That folder isn't committed. `tsconfig.json` checks `hooks/`, `tests/` and `types/`.

## The dev notes

[`notes/`](README.md) holds what took time to work out:
- how the branches and releases work
- why the tools are built as they are
- gotchas in mods and the test kit
- what the plugin directory flagged
