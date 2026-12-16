# AGENTS.md

[todo.md](todo.md) lists deferred features: do not implement them unprompted. `src/main/pi/` and `src/renderer/` have their own AGENTS.md.

## Rules

- **Toolchain.** Use the installed Node (`.nvmrc`) and pnpm (`packageManager`); never install another Node or package manager. The Node version is the one inside Electron: an Electron update changes `.nvmrc`, `engines.node` and `node-version` in `build.yml` to it (`scripts/node-version.mjs` checks them).
- **Dependencies.** Exact versions only, no git or URL sources. Never loosen `minimumReleaseAge` or add exclusions without asking. Add a dependency only when it deletes real code. Update pi and Electron by hand (pi-ai, which the renderer bundles, at pi's version), on every pi update re-check src/main/pi/AGENTS.md, and on every Electron update re-check the Linux package dependencies (`LINUX_LIBS` in scripts/installers.mjs) and that Docker Hub has `node:<Electron's Node>-bookworm-slim` (src/main/sandbox/image.ts).
- **pi isolation.** Every pi run, including tests and one-off `--help`, gets `PI_CODING_AGENT_DIR` and `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`; tests also get a temp `HOME`. Never touch `~/.pi`.
- **Keys.** No API key is available to agents; never ask for one. Keys reach pi only as environment variables, never through a file or argv.
- **Security.** Do not weaken the window's security settings or CSP; new capabilities go through the bridge, which validates every argument.
- **Cross-platform.** The gate runs only on the machine at hand; the code must also be right on the other platforms:
  - Compare paths only with `samePath`, `pathKey` or `isPathInside` (src/main/fs-util.ts), never with `===`, `startsWith` or a regex; in tests, build expected paths with `path.join`/`path.resolve`, not as literals. Code about another platform's paths uses `path.posix` or `path.win32`, its tests too. The renderer has no `path`: it compares only strings the main process produced from the same source.
  - A test that reads back what a tool (git, an installer) wrote keeps the tool from converting line endings or compares normalized text.
  - External programs in tests read no machine config: test/helpers/git.ts does it for git; isolate a new one the same way.
- **Code.** Erasable TypeScript only, so Node runs tests without a compiler. Tests use `node:test` only. A comment answers "why": a reason or constraint the code cannot show, written at the place it applies to. Never restate what names, types or the code already say; delete such comments on sight.
- **Docs.** AGENTS.md files hold only rules and facts that cannot be read from the code and apply to more than one place; no overviews. Update them and README together with the code they describe.
- **Gate.** `pnpm gate` must pass before a push (CI runs it too); for sandbox changes also, with Docker running, `node scripts/e2e.ts --scenario sandbox` (test/sandbox.test.ts skips its container test without Docker); for packaging changes also `node scripts/package.mjs --test` and that package's smoke (a release build has no smoke mode). Report only checks you actually ran.

## Git

- Conventional commits (`feat:`, `fix:`, `chore:`, `refactor:`, `docs:`, `test:`); branches `feat/…`, `fix/…`, `chore/…`; PR titles in the same format.
- No co-author trailer unless the user asks. No links to agent sessions in commits or PRs.
- Open a PR as a draft; CI skips drafts. Mark it ready when the work is done; merge only when every check is green.
- A release bumps `version` in package.json (semver, own numbering, not pi's) and pushes the tag `v<version>`; CI publishes it.
- Never `--no-verify`, `--force`, `--no-gpg-sign` or `git reset --hard` without an explicit instruction.

`CLAUDE.md` next to each AGENTS.md is a symlink to it; edit `AGENTS.md`.
