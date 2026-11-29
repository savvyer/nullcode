# AGENTS.md

[todo.md](todo.md) lists deferred features: do not implement them unprompted. `src/main/pi/` and `src/renderer/` have their own AGENTS.md.

## Rules

- **Toolchain.** Use the installed Node (`.nvmrc`) and pnpm (`packageManager`); never install another Node or package manager. The Node version is the one inside Electron: an Electron update changes `.nvmrc`, `engines.node` and `node-version` in `build.yml` to it (`scripts/node-version.mjs` checks them).
- **Dependencies.** Exact versions only, no git or URL sources. Never loosen `minimumReleaseAge` or add exclusions without asking. Add a dependency only when it deletes real code. Update pi and Electron by hand, on every pi update re-check its network calls (src/main/pi/pi-rpc.md §12), and on every Electron update the Linux package dependencies (`LINUX_LIBS` in scripts/installers.mjs).
- **pi isolation.** Every pi run, including tests and one-off `--help`, gets `PI_CODING_AGENT_DIR` and `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0`; tests also get a temp `HOME`. Never touch `~/.pi`.
- **Keys.** No API key is available to agents; never ask for one. Keys reach pi only as environment variables, never through a file or argv.
- **Security.** Do not weaken the window's security settings or CSP; new capabilities go through the bridge, which validates every argument.
- **Cross-platform.** The code runs on macOS, Windows and Linux, but `pnpm gate` runs only on the machine at hand, so write it to be right everywhere rather than tested there:
  - Paths: build them with `path.join`/`path.resolve`; compare them only with `samePath`, `pathKey` or `isPathInside` (src/main/fs-util.ts), never with `===`, `startsWith` or a regex, since pi, git, dialogs and the `/`-joined helpers of src/shared report the same path with different separators and drive-letter case. In tests, build expected paths the same way, never as literals like `'/a/b'`. The renderer has no `path` module: it compares only strings the main process produced from the same source.
  - Code about another platform's paths (a macOS bundle, a Windows install) uses `path.posix` or `path.win32` explicitly, and so do its tests.
  - Line endings and file modes are per platform: a test that reads back what a tool (git, an installer) wrote either keeps that tool from converting it or compares text with line endings normalized.
  - External programs in tests read no machine config: test/setup.ts gives git an empty system and global config; isolate any new one the same way.
- **Code.** Erasable TypeScript only (no enums, namespaces, parameter properties), so Node runs tests without a compiler. Tests use `node:test` only. Comments state contracts and non-obvious reasons, not narration.
- **Docs.** Update README, the AGENTS.md files and pi-rpc.md together with the code they describe.
- **Gate.** `pnpm gate` must pass before a push (CI runs it too); for packaging changes also `pnpm package` and the packaged app's smoke. Report only checks you actually ran.

## Git

- Conventional commits (`feat:`, `fix:`, `chore:`, `refactor:`, `docs:`, `test:`); branches `feat/…`, `fix/…`, `chore/…`; PR titles in the same format.
- No co-author trailer unless the user asks. No links to agent sessions in commits or PRs.
- Open a PR as a draft; CI skips drafts. Mark it ready when the work is done; merge only when every check is green.
- A release bumps `version` in package.json (semver, own numbering, not pi's) and pushes the tag `v<version>`; CI publishes it.
- Never `--no-verify`, `--force`, `--no-gpg-sign` or `git reset --hard` without an explicit instruction.

`CLAUDE.md` next to each AGENTS.md is a symlink to it; edit `AGENTS.md`.
