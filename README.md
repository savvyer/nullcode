# nullcode

A desktop coding agent: an Electron app with a Preact UI on top of the [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), which runs as a child process in RPC mode (`pi --mode rpc`, one process per open session). It works in project folders (reads and edits files, runs commands) or as a plain chat without files or commands ("Just chat"; it keeps the web tools), with sessions grouped by project (a dot marks a session whose reply arrived while it was not shown; the model names each session after its first message), branches, a changes panel with revert, "@" files and chats in context, slash commands, skills, code mode, subagents, web search and page reading (through Exa), a built-in browser the agent drives with `browser_*` tools and you see in the Browser panel (tabs per session, device and network emulation, request mocks, picking an element of the page to send to the agent with ⇧⌘S), the agent's task list above the input, a git worktree per session (the Worktree checkbox under the input; automatic when the project folder is not on its default branch) and for subagents that edit files, context compaction and a Russian and English UI. The model provider is OpenCode Go. No telemetry and no background requests (the session title is one extra request to the session's own model, made with its first message). Status: first version; deferred features are listed in [todo.md](todo.md).

## Development

Requirements: Node 24 (`>=24.9`) and pnpm 12. On Windows the agent's shell is Git Bash: install [Git for Windows](https://git-scm.com/download/win); without it the app shows a notice with a button that opens that page.

```sh
pnpm install          # exact versions, 3-day minimum release age, no dependency build scripts
pnpm fetch-tools      # fd and rg for this platform into resources/bin/ (pinned versions, SHA256-checked); --all for every target
pnpm dev              # esbuild watch + Electron; renderer edits reload the window, main/preload edits restart it
                      # (on macOS both dev and start run a copy of Electron.app named nullcode in dist/dev/, so the menu bar and Cmd+Tab say nullcode;
                      #  it is signed with NULLCODE_SIGN_IDENTITY when set, else ad-hoc, which makes the Keychain ask again after each rebuild of the copy)
pnpm start            # build once and launch
pnpm build            # bundle into out/
pnpm typecheck        # tsc --noEmit (main/preload/shared/tests/scripts, then renderer)
pnpm test             # node --test over test/**/*.test.ts (includes the real pi against a local fake model server)
NULLCODE_SMOKE=1 pnpm start   # open the window, check CSP, the rendered UI, real bridge calls, pi start, clipboard; exit 0/1
pnpm e2e              # drive the real app end to end (see below)
pnpm gate             # everything above in order (Node versions, build, typecheck, test, smoke, e2e); CI runs it too
pnpm mock             # the renderer in a normal browser at http://localhost:8766 with a mock bridge (no Electron, no pi)
node scripts/icons.mjs  # macOS: render resources/icon/icon.svg (+ icon-small.svg for 16–32 px) into the committed icon.icns, icon.ico, icon.png
pnpm record-mock      # re-record the mock's pi session (src/renderer/mock/recorded-session.json) against a local fake model server
```

The first Electron launch downloads the Electron binary into `node_modules/electron/dist` (the `electron` package verifies it against its bundled checksums).

### End-to-end run

`pnpm e2e` (scripts/e2e.ts) launches the real app with a temporary profile and project (the folder dialog answers with that project) and lets it drive its own window, kept minimized like the smoke run's (src/main/e2e.ts): typing into the composer, clicking buttons, a real mouse click on "Копировать", and checks on the UI, the files and the clipboard. Scenarios: `keyless` (no key: session from the sidebar, first-run key card, settings incl. the idle setting and the theme and language switches, changes panel, search), `turn` (a dummy key and a model that the seeded catalog cache points at a local fake OpenAI server: a real pi turn with write and edit, tool cards, context meter, copy, changes panel and revert, branches, search, the group + button, a turn of `browser_*` calls against a page of the fake server with the Browser panel opening on the agent's tab, a real click in that page while picking (CDP input on Windows, where Electron input to the minimized window's tab picked nothing in CI) that puts the element into the composer and the sent message, rename and delete from the session and group menus) and `real` (only with `OPENCODE_API_KEY` in the environment: one short OpenCode Go turn). `--scenario <name>` picks one; `--app <executable>` runs a packaged app instead of the checkout.

### Browser mock mode

`pnpm mock` bundles the real renderer with a mock `window.nullcode` (src/renderer/mock/bridge.ts) into `out-mock/` in watch mode and serves it on http://localhost:8766 with the app's Content Security Policy (reload after edits). The mock holds demo sessions (projects, a branch chain four levels deep, a session with subagents, a task list and browser tabs with a page dialog and a request mock (picking an element there "picks" a demo one), a session in its own worktree, a folderless chat; `notes` is a repository on main, `website` one on another branch, so its new sessions get a worktree without the checkbox) and replays a recorded pi turn (thinking, bash, read, write, edit, Markdown answer) for every prompt, with streaming delays. URL switches: `?nokey` (first-run state), `?empty` (no sessions), `?lang=en`, `?nobash` (Windows without Git Bash), `?offline` (outdated model list, failing update check), `?uptodate` (the update check finds nothing newer), `?conflict` (revert reports a conflict), `?speed=2`. Words in a prompt: `fail` (provider error), `crash` (pi exits), `dialog` (an extension asks first). The `website` demo project has a `.pi/` folder and asks for trust.

## Packages

```sh
pnpm package                                  # this machine's target
node scripts/package.mjs --target linux-x64   # or --all
```

Releases: nullcode has its own semantic version in package.json (pi's and Electron's versions are listed in Settings). Pushing the tag `v<version>` runs CI for every target and publishes the packages as a GitHub release.

Updates: Settings → General → "Check for updates" asks GitHub for the latest release (`api.github.com/repos/savvyer/nullcode/releases/latest`, drafts and prereleases excluded) and, when it is newer, names this platform's release files and opens the release page. The app never checks on its own and downloads or installs nothing: install the new version over the old one (see below). Sessions, keys and settings live in the data folder and stay.

scripts/package.mjs uses no packaging dependency: it takes the Electron release zip of the installed version (verified against `node_modules/electron/checksums.json`; downloaded from GitHub once into `dist/cache/` unless Electron's own download cache has it), renames it to nullcode as Electron's rebranding guide describes, and adds `resources/app/` (the build, a minimal package.json and the production dependencies installed from the lockfile with the same overrides, as a flat folder without asar) and `resources/bin/<target>/` (fd and rg). The macOS bundle gets `resources/icon/icon.icns`; on Linux and Windows the window takes `out/icon.png` at runtime. On a Windows host (CI) `nullcode.exe` also gets `icon.ico` and nullcode's version strings through Electron's rcedit (pinned by SHA256, cached in `dist/cache/`); a win32 package built on another host keeps Electron's. scripts/installers.mjs then makes the release files listed in src/shared/release.ts with the host's tools (each one only where its tool exists; the others are skipped with a warning, or fail the run with `--strict`, as on CI). Output in `dist/`: the unpacked app `nullcode-<version>-<target>/` and:

| Target | Release files | Notes |
|---|---|---|
| macOS arm64 | `nullcode-<version>-mac-arm64.dmg` | Open it and drag nullcode to Applications; to update, drag the new one over it. Made with `hdiutil` on macOS only. The app is ad-hoc signed (`codesign --sign -`), not notarized: macOS asks for confirmation on first open (right-click → Open, or remove the quarantine attribute). Set `NULLCODE_SIGN_IDENTITY` to a code signing certificate (a self-signed one works) so the Keychain keeps "Always Allow" across rebuilds; CI signs with the same certificate from the `MACOS_CERT_P12` (base64 .p12) and `MACOS_CERT_PASSWORD` secrets. |
| Windows x64 | `nullcode-<version>-win-x64.exe` | Installer (Inno Setup 6, preinstalled on GitHub's Windows runners; built on Windows only): installs for the current user into `%LOCALAPPDATA%\Programs\nullcode` without administrator rights, with a Start menu shortcut and an uninstaller in Settings → Apps; running a newer one updates in place. Unsigned: SmartScreen warns. Needs Git for Windows. |
| Linux x64, arm64 | `nullcode-<version>-linux-<arch>.deb`, `.rpm` | `sudo apt install ./nullcode-….deb` or `sudo dnf install ./nullcode-….rpm`: the app in `/opt/nullcode`, `nullcode` on PATH, a menu entry, and `chrome-sandbox` setuid root, which Chromium's sandbox needs where unprivileged user namespaces are restricted (Ubuntu 24.04). Built on Linux with `dpkg-deb` and `rpmbuild`. |
| Linux x64, arm64 | `nullcode-<version>-linux-<arch>.tar.gz` | Other distributions: unpack and run `./nullcode`; where user namespaces are restricted, give the sandbox helper its setuid bit: `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`. |

A packaged app passes the same checks as the checkout: `NULLCODE_SMOKE=1 <executable>` and `node scripts/e2e.ts --app <executable>`. [.github/workflows/build.yml](.github/workflows/build.yml) does this on every target for ready (non-draft) pull requests into main, tags `v*` and manual runs: frozen install, fetch-tools, `pnpm gate`, package, smoke and e2e of the packaged app, then each release file installed as a user would (the .dmg mounted, the .deb installed, the .exe run silently), its app smoke-tested and removed, the .rpm's setuid sandbox checked, and the release files uploaded.

## Data

Everything lives in Electron's userData folder: macOS `~/Library/Application Support/nullcode`, Windows `%APPDATA%\nullcode`, Linux `~/.config/nullcode` (`$XDG_CONFIG_HOME/nullcode`). It is not configurable (`NULLCODE_USER_DATA` overrides it for development and tests). Contents: `settings.json` (app settings), `secrets.json` (encrypted API keys), `catalog.json` (cached OpenCode model list), `window.json` (window size and position of the last launch; the first launch opens maximized), `sessions/` (every session, flat: its transcript `<time>_<id>.jsonl` and its data folder `<id>/` with the task list, subagent transcripts, old file contents for revert and screenshots on their way to the agent (`browser/`, deleted once read); deleting a session removes both, and a project's `.pi/settings.json` cannot move them elsewhere), `justchats/` (empty working folders of "Just chat" sessions, shared by a chat's branches), `worktrees/` (git worktrees `<name>/` of sessions and of subagents started with `worktree: true`, on branches `nullcode/<name>`, made from the repository's default branch, and `<name>.json` naming the repository; deleting the last session of a worktree removes it and its branch in any state, uncommitted work included, since what should stay is merged or pushed from the session; at startup the same happens to worktrees no session uses) and `pi/` (pi's agent dir: its settings.json and models.json). Settings → General → "Show the data folder" opens it.

Each open session runs its own pi process (about 45 MB). An idle process stops after the time set in Settings → General ("Stop idle pi after": 5, 15 (default), 30, 60 minutes or never) and starts again from its session file on the next action; a running turn is never stopped.

## Keys

Settings → Providers stores one API key per provider: OpenCode (`OPENCODE_API_KEY`, one account key for the OpenCode Go subscription and pay-per-request OpenCode Zen; models priced 0 are marked free, though OpenCode currently serves them only to its own app), Kimi Code (`KIMI_API_KEY`), Z.ai Coding Plan (`ZAI_API_KEY`), Anthropic (`ANTHROPIC_API_KEY`, a Console API key), OpenRouter (`OPENROUTER_API_KEY`) and Hugging Face (`HF_TOKEN`). The model picker under the composer groups the models of providers with a key and searches them by name; a Favorites group on top lists the models used most over the last 30 days (counted per message sent, kept in the app's local storage, hidden while nothing was used); OpenCode Go's list is fetched from OpenCode, the others come with pi. Keys are encrypted with Electron safeStorage (macOS Keychain, Windows DPAPI, Linux libsecret or KWallet; with Linux's `basic_text` fallback the UI warns that the key is almost plain text) and only the encrypted blob is written to `secrets.json`. The key is decrypted in the main process only and handed to pi as the provider's environment variable when a pi process starts. nullcode's pi extension then moves it into pi's memory and deletes the variable, so commands the agent runs (npm scripts, tests, their dependencies) do not inherit it; it is never written to pi's `auth.json`, never put on a command line, and the UI sees only its last 4 characters. Keys come only from this store: key variables set in the app's own environment are not passed to pi. Saving or removing a key restarts the pi processes.

## Privacy

nullcode aims for privacy: no telemetry, no analytics and no background requests. The app itself makes two requests: OpenCode Go's model list at start and on refresh, and the update check, only when its button is pressed. The agent's `web_search` and `web_fetch` tools (Settings → Agent → Web, on by default) send the model's queries and page URLs to Exa (`mcp.exa.ai`, no key, Exa's free rate limit), only when the model calls them; Exa fetches the pages, nothing is fetched from your machine, and URLs of local or private hosts are refused.

The built-in browser is different: its pages load from your machine like in any browser, only when the agent calls a `browser_*` tool (Settings → Browser → Agent tools, on by default, project sessions; switching the Built-in browser feature off turns them off) or you open an address in the Browser panel. It opens only http and https. Its profile is separate from your browsers and from the app, kept in memory and gone when nullcode quits; Settings → Browser and the panel's "…" menu clear it earlier. Pages get no permissions (camera, location, notifications), downloads are refused, and popups open as tabs. The agent's `browser_cookies` and `browser_evaluate` reach everything a page stores there.

## Docs

- [AGENTS.md](AGENTS.md): working rules for contributors and coding agents.
- [src/main/pi/pi-rpc.md](src/main/pi/pi-rpc.md): how nullcode drives pi (RPC commands, events, sessions, models, settings, extensions, network).
- [todo.md](todo.md): features deferred past the first version (MCP, sandbox, subscriptions, project memory).

## License

MIT, see [LICENSE](LICENSE).
