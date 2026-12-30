# nullcode

A desktop coding agent: an Electron app with a Preact UI on top of the [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), which runs in its own process (`pi --mode rpc` in an Electron utility process, one per open session). It works in project folders or without one, in an empty folder of the session's own, with any of the providers listed under [Keys](#keys). No telemetry and no background requests ([Privacy](#privacy)). Deferred features are listed in [todo.md](todo.md).

## Development

Requirements: Node 24 (`>=24.9`) and pnpm 12. On Windows the agent's shell is Git Bash: install [Git for Windows](https://git-scm.com/download/win); without it the app shows a notice with a button that opens that page.

```sh
pnpm install          # exact versions, 3-day minimum release age, no dependency build scripts
pnpm fetch-tools      # fd and rg for this platform into resources/bin/ and the voice input model (40 MB) into resources/speech/ (pinned versions, SHA256-checked); --all for every target
pnpm dev              # esbuild watch + Electron; renderer edits reload the window, main/preload edits restart it
                      # (on macOS both dev and start run a copy of Electron.app named nullcode in dist/dev/, so the menu bar and Cmd+Tab say nullcode;
                      #  it is signed with NULLCODE_SIGN_IDENTITY when set, else ad-hoc, which makes the Keychain ask again after each rebuild of the copy)
pnpm start            # build once and launch
pnpm build            # bundle a release build into out/; --test for a test build (adds the smoke and e2e modes)
pnpm typecheck        # tsc --noEmit (main/preload/shared/tests/scripts, then renderer)
pnpm test             # node --test over test/**/*.test.ts (includes the real pi against a local fake model server)
node scripts/build.mjs --test && NULLCODE_SMOKE=1 pnpm exec electron .   # test build: open the window, check CSP, the rendered UI, real bridge calls, pi start, clipboard; exit 0/1
pnpm e2e              # drive the real app end to end (see below)
node scripts/e2e.ts --scenario sandbox   # the sandbox in the real app; needs Docker, so it is not part of the gate
pnpm gate             # everything above in order (Node versions, test build, typecheck, test, smoke, e2e); CI runs it too
pnpm mock             # the renderer in a normal browser at http://localhost:8766 with a mock bridge (no Electron, no pi)
node scripts/icons.mjs  # macOS: render resources/icon/icon.svg (+ icon-small.svg for 16–32 px) into the committed icon.icns, icon.ico, icon.png
pnpm record-mock      # re-record the mock's pi session (src/renderer/mock/recorded-session.json) against a local fake model server
```

The first Electron launch downloads the Electron binary into `node_modules/electron/dist` (the `electron` package verifies it against its bundled checksums).

Smoke and e2e run only in a test build: its main process starts from test/app/main.ts, which adds those modes to the app (src/main/app.ts); a release build starts from src/main/index.ts and holds none of their code. `pnpm e2e` builds one, launches it with a temporary profile and lets it drive its own window (scripts/e2e.ts, test/app/e2e.ts). `--scenario <name>` picks one scenario; `--app <executable>` runs a packaged test build instead of the checkout. The `real` scenario runs only with `OPENCODE_API_KEY` in the environment.

`NULLCODE_BACKGROUND=1` keeps the app's window off the screen (the smoke and e2e runs do the same), for driving it over `--remote-debugging-port`.

`pnpm mock` serves the renderer with demo data and a recorded pi turn; its URL switches are listed at the top of src/renderer/mock/bridge.ts.

## Packages

```sh
pnpm package                                  # this machine's target
node scripts/package.mjs --target linux-x64   # or --all
```

Releases: nullcode has its own semantic version in package.json (pi's and Electron's versions are listed in Settings). Pushing the tag `v<version>` runs CI for every target and publishes the packages as a GitHub release.

Updates: Settings → General → "Check for updates" asks GitHub for the latest release (`api.github.com/repos/savvyer/nullcode/releases/latest`, drafts and prereleases excluded) and, when it is newer, names this platform's release files and opens the release page. The app never checks on its own and downloads or installs nothing: install the new version over the old one (see below). Sessions, keys and settings live in the data folder and stay.

`pnpm package` writes the unpacked app `dist/nullcode-<version>-<target>/` and the release files below. The app is `resources/app.asar`: the build output and only the files of pi's packages that pi loads. Electron's fuses are set: the executable cannot run as plain Node (RunAsNode), ignores `NODE_OPTIONS` and `--inspect`, encrypts cookies and loads the app only from app.asar; on macOS it also checks the archive against the hash in Info.plist at start. Each release file is made only where its host tool exists; `--strict` (CI) fails instead of skipping.

| Target | Release files | Notes |
|---|---|---|
| macOS arm64 | `nullcode-<version>-mac-arm64.dmg` | Open it and drag nullcode to Applications; to update, drag the new one over it. Made with `hdiutil` on macOS only. The app is ad-hoc signed (`codesign --sign -`), not notarized: macOS asks for confirmation on first open (right-click → Open, or remove the quarantine attribute). Set `NULLCODE_SIGN_IDENTITY` to a code signing certificate (a self-signed one works) so the Keychain keeps "Always Allow" across rebuilds; CI signs with the same certificate from the `MACOS_CERT_P12` (base64 .p12) and `MACOS_CERT_PASSWORD` secrets. |
| Windows x64 | `nullcode-<version>-win-x64.exe` | Installer (Inno Setup 6, preinstalled on GitHub's Windows runners; built on Windows only): installs for the current user into `%LOCALAPPDATA%\Programs\nullcode` without administrator rights, with a Start menu shortcut and an uninstaller in Settings → Apps; running a newer one updates in place. Unsigned: SmartScreen warns. Needs Git for Windows. |
| Linux x64, arm64 | `nullcode-<version>-linux-<arch>.deb`, `.rpm` | `sudo apt install ./nullcode-….deb` or `sudo dnf install ./nullcode-….rpm`: the app in `/opt/nullcode`, `nullcode` on PATH, a menu entry, and `chrome-sandbox` setuid root, which Chromium's sandbox needs where unprivileged user namespaces are restricted (Ubuntu 24.04). Built on Linux with `dpkg-deb` and `rpmbuild`. |
| Linux x64, arm64 | `nullcode-<version>-linux-<arch>.tar.gz` | Other distributions: unpack and run `./nullcode`; where user namespaces are restricted, give the sandbox helper its setuid bit: `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`. |

`--test` packages a test build into `dist/test/` instead: the same package, fuses and signature, plus the smoke and e2e modes. It passes the same checks as the checkout: `NULLCODE_SMOKE=1 <executable>` and `node scripts/e2e.ts --app <executable>`. CI ([build.yml](.github/workflows/build.yml)) runs them on every target for ready pull requests into main and for tags `v*`, on the test build and its installed release files, then packages the release build and publishes that one.

## Data

Everything lives in Electron's userData folder: macOS `~/Library/Application Support/nullcode`, Windows `%APPDATA%\nullcode`, Linux `~/.config/nullcode` (`$XDG_CONFIG_HOME/nullcode`). It is not configurable (`NULLCODE_USER_DATA` overrides it for development and tests). Contents: `settings.json` (app settings), `secrets.json` (encrypted API keys), `catalog.json` (cached OpenCode model list), `providers.json` (added providers with their last model lists), `mcp.json` (MCP servers, their `env` and `headers` values encrypted like the keys), `branches.json` (the parent of a branch whose session file does not name it), `window.json` (window size and position of the last launch; the first launch opens maximized), `sessions/` (every session, flat: its transcript `<time>_<id>.jsonl` and its data folder `<id>/` with the task list, subagent transcripts, the output of background processes, old file contents for revert and screenshots on their way to the agent (`browser/`, deleted once read); deleting a session removes both, and a project's `.pi/settings.json` cannot move them elsewhere), `nofolder/` (the empty working folders of sessions without a project folder, shared by a session's branches and deleted with its last one; those of 0.7 and older stay in `justchats/`), `worktrees/` (git worktrees `<name>/` of sessions and of subagents started with `worktree: true`, on branches `nullcode/<name>`, made from the repository's default branch, and `<name>.worktree` naming the repository; deleting the last session of a worktree removes it and its branch in any state, uncommitted work included, and the question before the deletion names what would be lost; at startup the same happens to worktrees no session uses), `sandboxes/` (one folder per sandboxed project, with `sessions/`, `worktrees/` and `pi/` of its own), `sandbox-runtime/` (pi as files for the containers) and `pi/` (pi's agent dir: its settings.json, models.json and `nullcode-providers.json`, the added providers as pi gets them). Settings → General → "Show the data folder" opens it.

Each open session runs its own pi process (about 45 MB). An idle process stops after the time set in Settings → General ("Stop idle pi after": 5, 15 (default), 30, 60 minutes or never) and starts again from its session file on the next action; a running turn is never stopped. While any agent works (a turn, a subagent, a compaction) the app keeps the computer from going to sleep; the display may still turn off, and closing a laptop's lid still puts it to sleep.

## Voice input

The microphone button beside Send, or the right ⌘ (the right Ctrl on Windows and Linux), writes what you say into the message at the caret, while you speak; Send, Esc, the button or the key again end the recording (or hold the key while you speak), and editing the message keeps the text as it is. Speech is recognized on your computer by [tinyasr](https://github.com/dkaraush/tinyasr) (Apache 2.0, bundled with its English, Russian and Ukrainian model and [Silero VAD](https://github.com/snakers4/silero-vad), MIT): nothing is downloaded or sent, and the recording is never saved. Every sentence is told to be English or Russian on its own, so you can switch between them after a short pause; Ukrainian, which short Russian phrases are easily taken for, has to be set in Settings → General → Voice input, where one language can be fixed. The microphone (the system's default unless one is chosen, and whenever that one is not connected) and the key are set there too: ⌘ or ⌥ on its own, or a shortcut. A recording lasts up to 5 minutes. The model runs in a process of its own (about 300 MB), which ends 5 minutes after the last recording.

## Sandbox

With the Sandbox button under the composer, set before the first message, a session's pi and everything it runs work in a Linux container instead of on your machine. It needs [Docker](https://docs.docker.com/get-started/get-docker/) with Linux containers (Docker Desktop, OrbStack or Docker Engine, not in rootless mode) installed and running; the first session builds the image (Debian with Node, git, gh, ripgrep, fd and Python; about 600 MB), which takes a few minutes.

- **One container per project**, shared by its sandboxed sessions; sessions without a folder share one. What the agent installs (`sudo apt-get install`, global npm packages) stays in it. It stops soon after the last pi in it. A click on the Sandbox mark resets it: the container goes with everything installed, chats and files stay.
- **What it sees**: the project folder (its whole repository), read and write, its own chats and worktrees, and a read-only copy of the app's skills, `AGENTS.md` and model list. These folders are recorded when the sandbox first starts: when the project's git data later names others (you moved the repository, or an agent changed `.git`), the sandbox does not start until you allow them by resetting it. Not the rest of your disk, your environment variables, your ssh keys, or the chats of sessions outside the sandbox. A folder that holds your home folder cannot be sandboxed.
- **Worktree** is turned on together with it (and off again with it, if it was off before), because `node_modules` installed in Linux does not work on macOS or Windows; turn it off to work in the project folder itself. The app makes and removes these worktrees with git inside the container, so your hooks run there and need their programs there; a worktree deleted while Docker is off loses its branch at a later start of the app. On Windows such a worktree works with git only inside the sandbox; its branch is in your repository as usual.
- **GitHub**: off by default. Settings → Agent → Sandbox gives sandboxed agents the token of your `gh` login, with everything it allows; git then reaches GitHub over https. Commits carry your name from the global git config.
- **localhost**: a server the agent starts opens at the same `localhost` port in the built-in browser and, from then on, in your own, unless another program has the port. Servers on your machine (llama.cpp, Ollama) are reachable from the container.

An agent in it cannot use the app to reach your other files, but it is no defence against everything: the project folder stays writable, its `.git` included, so hooks and scripts an agent changed there run on your machine when you, your editor or a session without the sandbox use git or start them. The network is open (on Linux the container shares your machine's, with every local server), and MCP servers started by a command run inside the container, so their programs must be installed there. Removing the app leaves its containers: `docker ps -a --filter label=nullcode.data`.

## Keys

Settings → Providers stores one API key per provider, for every provider pi supports with an API key alone (OpenCode, Anthropic, OpenAI, Google Gemini and Vertex AI, OpenRouter, Hugging Face, xAI, DeepSeek, Mistral, Groq, Together, Fireworks and more): the connected ones on top, the rest as a list searched by provider name, id or model name. A key shared by several providers is entered once (`OPENCODE_API_KEY` serves the OpenCode Go subscription and pay-per-request OpenCode Zen; models priced 0 are marked free, though OpenCode currently serves them only to its own app). pi's providers that need a subscription sign-in, settings beside the key (Azure, Cloudflare) or cloud credentials (Amazon Bedrock) are named in the search but not offered yet. The model picker under the composer groups the models of providers with a key and searches them by name; a Favorites group on top lists the models used most over the last 30 days (counted per message sent, kept in the app's local storage, hidden while nothing was used); OpenCode Go's list is fetched from OpenCode, the others come with pi. Keys are encrypted with Electron safeStorage (macOS Keychain, Windows DPAPI, Linux libsecret or KWallet; with Linux's `basic_text` fallback the UI warns that the key is almost plain text) and only the encrypted blob is written to `secrets.json`. The key is decrypted in the main process only and handed to pi in a variable of nullcode's own (`NULLCODE_KEY_<provider>`) when a pi process starts. nullcode's pi extension then moves it into pi's memory and deletes the variable, so commands the agent runs (npm scripts, tests, their dependencies) do not inherit it; it is never written to pi's `auth.json`, never put on a command line, and the UI sees only its last 4 characters. Keys come only from this store: every variable pi reads a key from (`OPENAI_API_KEY`, `HF_TOKEN`, … for all of pi's providers) is dropped from what pi and the agent's commands inherit from the app's environment; cloud credentials such as AWS profiles are not keys and pass. Connecting a provider makes its model the default for new sessions when the current default's provider is not connected. When a message fails for a missing key, its Connect button opens that provider's form. Saving or removing a key restarts the pi processes.

Settings → Providers also adds providers without a fixed list, a key optional for each:
- **llama.cpp**: the address of a server in router mode (default `http://127.0.0.1:9931`, pi's own default) and a key. This is pi's built-in llama.cpp provider: the models, their context, image support and thinking levels are what pi reads from the server, which it reads only from a loaded model and then remembers: choosing a model whose levels are unknown in the model picker loads it in the router (as the first message would with the router's autoload), and its levels appear once it runs. A server started with a single model is not one it reads: add it as OpenAI Compatible.
- **OpenAI Compatible**: a name, the API root (`…/v1`) and a key; "Add a provider" adds one more (Ollama, LM Studio, vLLM, Venice, RunPod, …). The models come from its `/models` list, which some servers fill beyond ids (`context_length`, vLLM's `max_model_len`, Venice's `model_spec`). Everything else is pi's own model config, written as JSON under "Model settings": `compat` for every model and `models` by id (`contextWindow`, `maxTokens`, `reasoning`, `thinkingLevelMap`, `input`, `compat`, `samplingParams`, …); a field there wins over the list, and a model the list lacks is added. The editor highlights and formats the JSON, points at syntax errors and offers a template; the server's models are buttons above it that add or remove a model, a short hint stands beside each known field, and the line under the pointer or caret is explained below the editor (when to change that field). The app checks the fields before saving.

Settings → MCP adds MCP servers by importing JSON: an `mcpServers` block as servers document it for Claude Desktop, Claude Code or Cursor (VS Code's `servers` too), stdio (`command`, `args`, `env`, `cwd`) or streamable HTTP (`url`, `headers`). Every `env` and `headers` value is treated as a secret: encrypted like the keys, shown only by name, and handed to pi in its environment, where nullcode's extension removes it before any tool runs, so only the server gets it. Values keep pi's syntax (`${VAR}`, a leading `!command`); `${env:VAR}` is converted to it, and comments and trailing commas in the JSON are accepted. The servers run in every session through pi's built-in MCP extension, which also reads a trusted project's `.pi/mcp.json`. The model reaches their tools from codemode scripts, as it does every tool beyond reading, writing, editing files and running commands. Sign-in through OAuth is not supported yet. Changes restart the pi processes.

Their lists are fetched when one is saved and with OpenCode Go's list; nullcode's pi extension registers them with pi (without a key, pi gets the placeholder `local`). Removing one also removes its key.

## Privacy

nullcode aims for privacy: no telemetry, no analytics and no background requests. Voice input works offline ([Voice input](#voice-input)). The app itself makes these requests: OpenCode Go's model list at start and on refresh, the model lists of the providers you added (the same times, and when one is saved; llama.cpp's also when the model picker opens, and a load request when a model whose levels are unknown is chosen there), the update check, only when its button is pressed, and, for the first sandboxed session, the build of its image, for which Docker downloads Node's image from Docker Hub and packages from Debian. The agent's `web_search` and `web_fetch` tools (Settings → Agent → Web, on by default) send the model's queries and page URLs to Exa (`mcp.exa.ai`, no key, Exa's free rate limit), only when the model calls them; Exa fetches the pages, nothing is fetched from your machine, and URLs of local or private hosts are refused. MCP servers you add are started or contacted by every pi process, and when Settings → MCP checks one (its Check button, an import, turning it on, opening the page after a session said the server does not work).

The built-in browser is different: its pages load from your machine like in any browser, only when the agent calls the `browser` tool (Settings → Browser → Agent tools, on by default, project sessions) or you open an address in a browser tab of the right panel. It opens only http and https. Its profile is separate from your browsers and from the app, kept in memory and gone when nullcode quits; Settings → Browser and the tab's "…" menu clear it earlier. Pages get no permissions (camera, microphone, location, notifications), downloads are refused, and popups open as tabs. The agent's `cookies` and `evaluate` actions reach everything a page stores there.

## Docs

- [AGENTS.md](AGENTS.md): working rules for contributors and coding agents.
- [src/main/pi/AGENTS.md](src/main/pi/AGENTS.md): how pi behaves where its own docs do not say.
- [todo.md](todo.md): features deferred past the first version (MCP sign-in, sandbox, subscriptions, project memory).

## License

MIT, see [LICENSE](LICENSE).
