# Contributing to cachebeat

This is the development workflow: how to run the tests, the type-check and the validation CI runs, and what a change needs before it ships. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps the code.

## What you need

- Claude Code, at the version the README's badge names or later: `claude --version`.
- Node.js 22, for `npx` and the type-check.

## Tests

From the repository's root:

```sh
claude plugin test .
```

It runs every `*.test.tsx` under the folder (they live in `tests/`), each file in a process of its own, against the engine itself, and takes about 20 seconds. All of them must pass. `tests/harness.tsx` holds `setup()`, which mocks the clock, the store, the session, the model and the question dialog beneath the plugin, and the fixtures the test files share. Put a new test in the file for its area, or in a new `tests/<area>.test.tsx`. A test changes only with the behaviour it tests; a refactor keeps them all as they are.

## Type-check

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

## Validate

```sh
claude plugin validate --strict .
claude plugin validate --strict .claude-plugin/marketplace.json
```

Besides the manifests, the first runs Claude Code's checks on the hooks module. Two of them shape how the code is written (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)): a helper that takes `$` from another file is a function declaration, and an atom is declared in the file that reads or writes it.

## Before a change ships

- The tests, the type-check and validation pass, as CI runs them on the oldest supported Claude Code and the latest.
- A change to what ships (`hooks/`, `types/`, `.claude-plugin/`) raises the version in `.claude-plugin/plugin.json`: Claude Code updates an installed plugin only when its version changes. CI's **Version bump** check says so on a pull request to `main`. Tests and docs don't ship.
- The README is the user's guide: change it when what a user sees or can do changes.
