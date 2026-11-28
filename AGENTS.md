# AGENTS.md

[todo.md](todo.md) lists deferred features: do not implement them unprompted. `src/main/pi/` and `src/renderer/` have their own AGENTS.md.

## Rules

- **Toolchain.** Use the installed Node (`.nvmrc`) and pnpm (`packageManager`); never install another Node or package manager. The Node version is the one inside Electron: an Electron update changes `.nvmrc`, `engines.node` and `node-version` in `build.yml` to it (`scripts/node-version.mjs` checks them).
- **Dependencies.** Exact versions only, no git or URL sources. Never loosen `minimumReleaseAge` or add exclusions without asking. Add a dependency only when it deletes real code. Update pi and Electron by hand, and on every pi update re-check its network calls (src/main/pi/pi-rpc.md §12).
- **pi isolation.** Every pi run, including tests and one-off `--help`, gets `PI_CODING_AGENT_DIR` and `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0`; tests also get a temp `HOME`. Never touch `~/.pi`.
- **Keys.** No API key is available to agents; never ask for one. Keys reach pi only as environment variables, never through a file or argv.
- **Security.** Do not weaken the window's security settings or CSP; new capabilities go through the bridge, which validates every argument.
- **Code.** Erasable TypeScript only (no enums, namespaces, parameter properties), so Node runs tests without a compiler. Tests use `node:test` only. Comments state contracts and non-obvious reasons, not narration.
- **Docs.** Update README, the AGENTS.md files and pi-rpc.md together with the code they describe.
- **Gate.** `pnpm gate` must pass before a push (CI runs it too); for packaging changes also `pnpm package` and the packaged app's smoke. Report only checks you actually ran.

## Git

- Conventional commits (`feat:`, `fix:`, `chore:`, `refactor:`, `docs:`, `test:`); branches `feat/…`, `fix/…`, `chore/…`; PR titles in the same format.
- No co-author trailer unless the user asks. No links to agent sessions in commits or PRs.
- Open a PR as a draft; CI skips drafts. Mark it ready for review when the work is done: CI (`pnpm gate`, then package, smoke and e2e on every target) runs then and on every later push. Merge only when every check is green.
- A release bumps `version` in package.json (semver, own numbering, not pi's) and pushes the tag `v<version>`; CI publishes it.
- Never `--no-verify`, `--force`, `--no-gpg-sign` or `git reset --hard` without an explicit instruction.

`CLAUDE.md` next to each AGENTS.md is a symlink to it; edit `AGENTS.md`.
