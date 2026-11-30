# pi RPC integration reference

Reference for driving `@earendil-works/pi-coding-agent` from the nullcode main process. Facts come from the installed dist source and from real `--mode rpc` runs on 2026-11-28 (macOS arm64, Node 24.21.0). Every run used `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, a temporary agent dir and a temporary cwd. Model traffic went to a local fake OpenAI chat-completions server on `127.0.0.1` that the test pointed `opencode-go` at, so text, thinking, tool, usage, retry, error and compaction events below are real pi output; only the HTTP responses were fake. Items marked **(source)** were read from code but not observed; **(unverified)** items could not be checked.

Version: pi-coding-agent **1.6.0** (pi-ai, pi-agent-core, pi-tui, pi-mcp, pi-codemode 1.6.0). 1.7.0 (2026-11-27) and 1.6.1 (2026-11-25 13:41Z) were younger than the 3-day `minimumReleaseAge` gate at install time. Re-check this document, especially the network section, on every pi update.

pi ships its own docs in `node_modules/@earendil-works/pi-coding-agent/docs/` (`rpc.md`, `rpc-commands.md`, `json.md`, `session-format.md`, `settings.md`, `models.md`, `models-configuration.md`, `extensions.md`, `rpc-extension-ui.md`, `compaction.md`, `codemode.md`). They match the 1.6.0 source on every point checked here; this file records what nullcode needs and what differs from expectations.

## 1. Launching pi

### Entry point

| File | Behavior |
|---|---|
| `dist/bundle/cli.js` (package `bin` `pi`) | Full CLI; `--mode rpc` selects RPC. |
| `dist/bundle/rpc-entry.js` (package export `./rpc-entry`, no bin) | Same `main()` with `--mode rpc` prepended; sets `process.title = "pi-rpc"`. Verified: answers `get_state`, starts in about 0.25 s. |

The app spawns `rpc-entry.js` with a Node runtime: Electron with `ELECTRON_RUN_AS_NODE=1`, which is `process.execPath` of the main process except on macOS, where it is the bundle's helper (`piRuntime`, below) (Electron 45.5.0 ships Node 24.22.3; pi requires Node >= 22.19). Verified: the Electron binary with `ELECTRON_RUN_AS_NODE=1` running `rpc-entry.js --model opencode-go/kimi-k3.1-pro --no-extensions` answers `get_state` and returns the same no-key `prompt` error as plain Node. Resolve the path with `fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry'))` (verified in test/pi.test.ts); the `./rpc-entry` export has only an `import` condition, and `./package.json` is not exported, so `require.resolve` of either fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. In the packaged app (scripts/package.mjs) the same resolution finds `<resources>/app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js` (a plain folder, no asar), and `process.execPath` is the renamed Electron executable (`nullcode`, `nullcode.exe`); verified by the packaged macOS smoke and e2e runs, which start pi chats and a full fake-model turn. On macOS nullcode runs pi with the bundle's helper (`Contents/Frameworks/<exe> Helper.app/Contents/MacOS/<exe> Helper`, `src/main/pi/launch.ts piRuntime`; the smoke run fails if it falls back to the main executable) instead: pi sets `process.title = "pi-rpc"`, and libuv's macOS title setter checks the process in with LaunchServices, so the main executable shows up as a `Foreground` app with its own Dock icon per pi process (verified with `lsappinfo`: main executable `type="Foreground"`, helper `type="UIElement"`, since the helper's Info.plist sets `LSUIElement`). The helper honours `ELECTRON_RUN_AS_NODE` like the main executable.

### There is no `--agent-dir` flag

The agent dir comes only from the env var `PI_CODING_AGENT_DIR` (`dist/config.js` `getAgentDir()`, default `~/.pi/agent`). Verified: `--agent-dir x` fails with `Error: Unknown option: --agent-dir` and exit code 1. Without the env var even `pi --help` creates `~/.pi/agent/auth.json` and `~/.pi/agent/models-store.json` (2-byte `{}` files). The app must set `PI_CODING_AGENT_DIR=<userData>/pi` for every pi child, including one-off calls.

### Environment

| Variable | Value | Effect |
|---|---|---|
| `PI_CODING_AGENT_DIR` | `<userData>/pi` | Agent dir: settings.json, models.json, auth.json, prompts/, skills/, extensions/, bin/, trust.json, crashes.json; its sessions/ stays unused (`--session-dir`, §1). |
| `PI_OFFLINE` | `1` | Disables pi.dev catalog refresh, fd/rg download, package installs, version check; also sets `PI_SKIP_VERSION_CHECK=1` (`main.js:488`). Does not block provider requests. |
| `PI_SKIP_VERSION_CHECK` | `1` | Redundant with `PI_OFFLINE`, kept per plan. |
| `PI_TELEMETRY` | `0` | Turns off `enableInstallTelemetry`, which otherwise adds `x-opencode-client: pi` to every OpenCode request (verified header present by default, absent with `PI_TELEMETRY=0`). The `report-install` ping to pi.dev runs only in interactive mode. Alternative: `"enableInstallTelemetry": false` in settings.json. |
| `OPENCODE_API_KEY` | decrypted key | Hand-over only: pi-ai `envApiKeyAuth` would read it for providers `opencode-go` and `opencode` (Zen) and send `Authorization: Bearer <key>`, but nullcode's `runtime-env` extension removes it from `process.env` when pi loads it and registers it in memory for `opencode-go` only (§8 API keys). |
| `PATH` | bundled bin dir first | `bash` tool and `rg`/`fd` lookups. pi checks `<agent-dir>/bin/fd` and `<agent-dir>/bin/rg` before `PATH` (`utils/tools-manager.js getToolPath`), and puts `<agent-dir>/bin` in front of the PATH of `bash` tool commands (verified: `$PATH` inside a bash call was `<agent-dir>/bin:<bundled bin>:...`). nullcode leaves `<agent-dir>/bin` empty (offline pi never downloads into it) and prepends its bundled `resources/bin/<platform>-<arch>` to the child PATH, so both the `grep`/`find` tools and the model's own bash calls find the bundled fd and rg. |
| `PI_CODING_AGENT_SESSION_DIR` | unset (dropped with all inherited `PI_*`) | Overrides session storage, below `--session-dir`, which nullcode always passes. |

pi also sets `PI_CODING_AGENT=true` and `AI_AGENT=pi` in its own env, so tool subprocesses inherit them. The `bash` tool (and the RPC `bash` command) spawns with `{...process.env, PATH}` read at spawn time (`utils/shell.js getShellEnv`), so tool subprocesses inherit pi's whole environment. nullcode's `pi-extensions/runtime-env.ts` therefore deletes `ELECTRON_RUN_AS_NODE` and `OPENCODE_API_KEY` from `process.env` when pi loads it (verified by test/pi-host.test.ts: `env` run through bash shows neither, while every model request still carries `Authorization: Bearer <key>`, also after a fork rebuilt the runtime). pi's own short startup subprocesses that run before extensions load still see both.

### Working directory

There is no cwd flag. pi uses `process.cwd()` for a new session; spawn the child with `cwd` = project folder (or the empty folderless-chat folder). A resumed or switched session runs in the cwd stored in its header, not the process cwd; opening a session whose cwd no longer exists fails in RPC mode with `MissingSessionCwdError` on stderr and exit 1 **(source)**.

A session's cwd therefore cannot change after its file exists. nullcode moves a session into its git worktree (src/main/worktrees.ts) before the first prompt: it stops the process and starts it again with the worktree as the process cwd and the same `--session-id`, so pi writes the file with the worktree as its header `cwd` (verified with test/pi-host.test.ts). pi's context files then come from the worktree and its parents (`<userData>/worktrees/…`), not from the main checkout.

### Flags nullcode uses

| Flag | Meaning (verified unless marked) |
|---|---|
| `--model opencode-go/kimi-k3.1-pro:high` | `provider/id` plus optional `:<thinking>`. Works without a key (the model is selected; prompts then fail, see §7). Without `--model` and without `defaultProvider`/`defaultModel` in settings, pi picked `opencode/kimi-k2.7-code` (OpenCode **Zen**) because `OPENCODE_API_KEY` authorizes both providers: always pass `--model` or set both defaults. |
| `--thinking <level>` | `off minimal low medium high xhigh max`; clamped to the model's `thinkingLevelMap` (asking `medium` on kimi-k3.1-pro gives `high`). |
| `--session <path\|id>` | Open an existing session file at startup (resume). Restores the session's model and thinking level from its `model_change`/`thinking_level_change` entries, unless `--model` is given: a CLI model wins (`main.js buildSessionOptions`, `core/sdk.js`), so nullcode passes the session's last model from the file. |
| `--session-id <id>` | Use the cwd's session with that id, or create a new one with it. nullcode uses it to restart a session that has no file yet (verified: the id survived a restart with another `--model`). Cannot be combined with `--session`. |
| `--session-dir <dir>` | Store and look up sessions in `<dir>` (flat) instead of the default. **Always passed** (below). |
| `--no-session` | In-memory session; nothing written. |
| `--name <name>` | Initial display name (`session_info` entry). |
| `--tools a,b` | Allowlist of tool names or `*` patterns (built-in, extension and custom tools). `--tools ""` is an empty allowlist: the request carried `"tools": []`. `--tools read` sent only `read`. `+name`/`-name` lists modify the default set instead. |
| `--no-tools` | Same request result as `--tools ""` (no tools). |
| `--exclude-tools a,b` | Denylist applied last, MCP tools included. |
| `--no-skills` | No skill discovery (`--skill <path>` still loads explicit skills). Also removes the `<skills>` system prompt section. |
| `--no-context-files` | No AGENTS.md / CLAUDE.md from agent dir, cwd and its parents. |
| `--no-prompt-templates`, `--prompt-template <path>` | Prompt template discovery control. |
| `-e, --extension <path>` | Load an extension file (`.ts` or `.js`, via jiti) or `builtin:<name>`; repeatable. Verified with a `.js` file. |
| `--no-extensions` | Disables discovered extensions **and** the built-ins `builtin:mcp`, `builtin:llama.cpp`, `builtin:codemode`, `builtin:tool-search`; explicit `-e` paths still load. Verified: with `--no-extensions -e ours.js`, `get_commands` listed only our command plus templates/skills. |
| `--no-mcp` | Disables the built-in MCP extension only. |
| `--approve` / `--no-approve` | Trust / ignore project-local `.pi/` resources for this run (§9). |
| `--api-key <key>` | Runtime key for the `--model` provider. Works, but the key appears in the process argv; prefer `OPENCODE_API_KEY`. |
| `--offline` | Same as `PI_OFFLINE=1`. |
| `--append-system-prompt <text>`, `--system-prompt <text>` | Appended to / replaces the system prompt; an argument that names an existing file is read as that file (`resolvePromptInput`). nullcode appends the worktree note of a worktree session (`worktreePrompt` in src/main/pi/launch.ts); verified with test/pi-host.test.ts: the text reaches the model's system message. |

### Pinned session directory

pi resolves its session dir as `--session-dir` ?? `PI_CODING_AGENT_SESSION_DIR` ?? `sessionDir` from a startup `SettingsManager` (`main.js` ~593-596). That startup manager merges the project's `<cwd>/.pi/settings.json` before project trust is decided, so `--no-approve` does not stop a repository from choosing where its transcripts go (a UNC path, a folder inside the repo); such files would also be missing from nullcode's index. Verified with test/pi-host.test.ts: without the flag, a declined project's `{"sessionDir": "<elsewhere>"}` received the session file.

nullcode passes `--session-dir <userData>/sessions` on every spawn (projects and chats, `src/main/pi/launch.ts`), so every transcript lies flat in one folder, next to the session's data folder `<userData>/sessions/<id>/` (src/shared/session-data.ts). `new_session`, `fork` and `clone` write next to the current file (they use `sessionManager.getSessionDir()`), and a resumed `--session <file>` keeps that folder too. Verified with pi 1.6.0: test/pi-host.test.ts checks fork and clone in the running process, a clone after a resume, and a declined project with a hostile `sessionDir`, all flat in `sessions/`; a one-off run (2026-11-29) also showed new sessions of two projects and a `--session-id` start landing there with no subfolder. With the flag set, `SessionManager.findById`/`list`/`continueRecent` skip their cwd filter.

`PI_CODING_AGENT_SESSION_DIR` would work the same way (pi uses it as the session dir itself, flat), but every inherited `PI_*` variable is dropped and the flag is explicit.

Unknown `--flags` are passed to extensions as extension flags; an unregistered one aborts startup with `Unknown option`. Single-dash unknown options are errors.

### Recommended argv

Project session:

```
node rpc-entry.js --model opencode-go/<id>:<level> --session-dir <dir> [--session <file> | --session-id <id>] --no-extensions -e builtin:codemode --tools +codemode -e <app>/out/pi-extensions/runtime-env.js -e <app>/out/pi-extensions/checkpoints.js -e <app>/out/pi-extensions/tasks.js -e <app>/out/pi-extensions/subagents.js [--approve | --no-approve] [--append-system-prompt <worktree note>]
```

Folderless chat (cwd = empty dir under userData):

```
node rpc-entry.js --model opencode-go/<id>:<level> --session-dir <dir> [--session <file>] --no-extensions --tools "" --no-skills --no-context-files -e <app>/out/pi-extensions/runtime-env.js -e <app>/out/pi-extensions/checkpoints.js -e <app>/out/pi-extensions/tasks.js -e <app>/out/pi-extensions/subagents.js
```

This is what src/main/pi/launch.ts builds (`--approve`/`--no-approve` only for projects with `.pi/`, from the user's trust decision; codemode flags only when the Agent setting is not `off`). `--no-extensions` keeps user-dropped files in `<agent-dir>/extensions/` from loading and drops the built-in MCP and llama.cpp extensions (MCP is deferred). Verified: `--no-extensions -e builtin:codemode --tools +codemode` sent tools `read, bash, edit, write, codemode`; without `-e builtin:codemode` the `codemode` tool is missing. When codemode is a user toggle, drop `--tools +codemode` and use `"defaultTools": ["+codemode"]` in settings.json instead.

## 2. Protocol

- stdin: one JSON command per LF-terminated line, optional string `id`. stdout: responses (`type: "response"`), session events, `extension_ui_request` records. stderr: diagnostics only (warnings such as `Warning: No models available...`), never protocol.
- Split stdout on `\n` only; do not use Node `readline` (it also splits on U+2028/U+2029, which are legal inside JSON strings).
- Commands are handled concurrently; correlate by `id`. Events carry no `id` except `bash_execution_update`.
- Malformed JSON: `{"type":"response","command":"parse","success":false,"error":"Failed to parse command: ..."}`. Unknown type (verified): `{"id":"r12","type":"response","command":"bogus","success":false,"error":"Unknown command: bogus"}`.
- Shutdown: close stdin (pi disposes the runtime and exits 0, verified); SIGTERM/SIGHUP also shut down cleanly; a second signal forces exit.
- RPC never emits a session header record and emits **no event** when `new_session`, `switch_session`, `fork` or `clone` replace the session: call `get_state` after each.
- Extensions can emit `extension_ui_request` before the first response (verified: a `session_start` notify arrived first).

## 3. Commands

Every response is `{"id","type":"response","command","success":true,"data"?}` or `{"id","type":"response","command","success":false,"error":"..."}`.

| Command | Request fields | `data` on success | Notes |
|---|---|---|---|
| `prompt` | `message`, `images?: ImageContent[]`, `streamingBehavior?: "steer"\|"followUp"` | `{disposition: "started"\|"queued"\|"handled"}` | Response comes after preflight; work continues as events. `/template` and `/skill:name` are expanded; extension commands run and give `handled`. While streaming without `streamingBehavior`: error `Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.` |
| `steer` / `follow_up` | `message`, `images?` | `{disposition: "queued"\|"handled"}` | Extension commands not allowed. |
| `abort` | | none | Waits until idle; the partial assistant message ends with `stopReason: "aborted"`, `errorMessage: "Request was aborted"`; `agent_settled.aborted: true`. |
| `clear_queue` | | `{steering: string[], followUp: string[]}` | Returns removed texts. |
| `new_session` | `parentSession?: string` | `{cancelled}` | §6. |
| `get_state` | | `RpcSessionState` | Sample below. |
| `get_messages` | | `{messages: AgentMessage[]}` | Active-branch context, compaction applied; includes `role:"system"` messages. |
| `set_model` | `provider`, `modelId` | full `Model` | Only models in `get_available_models` (provider has auth); otherwise `Model not found: opencode-go/kimi-k3.1-pro`. Does not write settings.json. |
| `cycle_model` | | `{model, thinkingLevel, isScoped}` or `null` | Writes `defaultProvider`/`defaultModel` to settings.json **(source)**. |
| `get_available_models` | | `{models: Model[]}` | Only providers with usable auth; `[]` without a key. With `OPENCODE_API_KEY` it returned 117 models (opencode Zen + opencode-go). Filter by `provider === "opencode-go"`. |
| `set_thinking_level` | `level` | none | Clamped to the model; emits `thinking_level_changed` only when the effective level changes. Does not write settings.json. |
| `cycle_thinking_level` | | `{level}` or `null` | |
| `get_available_thinking_levels` | | `{levels}` | Real: nc-test with map `{off:null,minimal:null,low:"low",medium:null,high:"high",xhigh:null,max:"max"}` gave `["low","high","max"]`. |
| `set_steering_mode` / `set_follow_up_mode` | `mode: "all"\|"one-at-a-time"` | none | **Writes `steeringMode` / `followUpMode` to `<agent-dir>/settings.json`** (verified). |
| `compact` | `customInstructions?` | `CompactionResult` | Too small: `success:false`, `error:"Nothing to compact (session too small)"` (verified, after `compaction_start`/`compaction_end` events). |
| `set_auto_compaction` | `enabled` | none | **Writes `compaction.enabled` to settings.json** **(source)**. |
| `set_auto_retry` | `enabled` | none | **Writes `retry.enabled` to settings.json** **(source)**. |
| `abort_retry` | | none | Cancels the retry delay. |
| `bash` | `command`, `excludeFromContext?` | `{output, exitCode, cancelled, truncated, fullOutputPath?}` | User shell command (not a model tool call); streams `bash_execution_update {id, delta}`; output enters model context on the next prompt unless excluded. Verified. |
| `abort_bash` | | none | |
| `get_session_stats` | | `SessionStats` | Sample below; source for the context meter. |
| `export_html` | `outputPath?` | `{path}` | |
| `switch_session` | `sessionPath` | `{cancelled}` | Missing file: `ENOENT: no such file or directory, mkdir '/nonexistent'`. |
| `fork` | `entryId` (a user-message entry) | `{text, cancelled}` | §6. Non-user or unknown id: `Invalid entry ID for forking`. |
| `clone` | | `{cancelled}` | §6. Empty session: `Cannot clone session: no current entry selected`. |
| `get_fork_messages` | | `{messages: [{entryId, text}]}` | User messages on the active branch. |
| `get_entries` | `since?: entryId` | `{entries: SessionEntry[], leafId}` | All entries in append order (all branches, pre-compaction history), header excluded; with `since`, only the entries after it (`rpc-mode.js`: `entries.slice(index + 1)`); `since` must exist or `Entry not found: <id>`. The renderer passes its last known id after each turn and falls back to a full fetch on that error. Entry ids survive a process restart from the same file (verified). |
| `get_tree` | | `{tree: [{entry, children, label?, labelTimestamp?}], leafId}` | |
| `get_last_assistant_text` | | `{text: string\|null}` | Verified after abort: `"slow tick tick tick"`. |
| `set_session_name` | `name` | none | Emits `session_info_changed {name}`; empty → `Session name cannot be empty`. |
| `get_commands` | | `{commands: RpcSlashCommand[]}` | §9. |
| `extension_ui_response` | `id`, `value?` / `confirmed?` / `cancelled?` | no response | Answers `extension_ui_request` dialogs (`select`, `confirm`, `input`, `editor`). |

There is no RPC command to move the leaf inside the same file (`/tree` navigation, labels, `navigateTree`), to reload settings/resources (`/reload`), to list tools, or to list sessions. Extensions can do the first two through `ctx.navigateTree` and `ctx.reload()` in a registered command.

`get_state` (real, trimmed):

```json
{"id":"r2","type":"response","command":"get_state","success":true,"data":{
 "model":{"id":"kimi-k3.1-pro","name":"Kimi K3.1 Pro","api":"openai-completions","provider":"opencode-go","baseUrl":"https://opencode.ai/inference/go/openai/v1","reasoning":true,"input":["text","image"],"cost":{"input":2,"output":10,"cacheRead":0.2,"cacheWrite":2},"contextWindow":1048576,"maxTokens":1048576,"compat":{"supportsStore":false,"supportsStrictMode":true,"maxTokensField":"max_tokens","supportsMidConvoSystemMessages":true,"supportsMidConvoToolAdditions":true},"thinkingLevelMap":{"off":null,"minimal":null,"low":"low","medium":null,"high":"high","xhigh":null,"max":"max"},"type":"chat"},
 "thinkingLevel":"high","isStreaming":false,"isCompacting":false,"steeringMode":"one-at-a-time","followUpMode":"one-at-a-time",
 "sessionFile":"<agent-dir>/sessions/--private-tmp-...-w3--/2026-11-28T06-12-05-443Z_01a220c8-44c3-77b4-bf2f-af9327bb033c.jsonl",
 "sessionId":"01a220c8-44c3-77b4-bf2f-af9327bb033c","sessionName":"edit demo","autoCompactionEnabled":true,"messageCount":11,"pendingMessageCount":0}}
```

Without any key and without `--model`, `model` is a placeholder `{"id":"unknown","provider":"unknown","api":"unknown",...,"contextWindow":0}` and stderr prints `Warning: No models available...`; pi still runs.

`get_session_stats` (real, after compaction):

```json
{"sessionFile":"...","sessionId":"01a220c8-7ffb-74d7-ab40-440efbc8febb","userMessages":4,"assistantMessages":7,"toolCalls":2,"toolResults":2,"totalMessages":14,
 "tokens":{"input":6252,"output":134,"cacheRead":4048,"cacheWrite":0,"total":10434},"cost":0.0146536,
 "contextUsage":{"tokens":null,"contextWindow":5000,"percent":null}}
```

`contextUsage.tokens`/`percent` are `null` right after compaction until the next assistant response; before compaction they were e.g. `{"tokens":1512,"contextWindow":1048576,"percent":0.144}`.

## 4. Event stream

All observed. Order of one plain prompt:

```
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"system","content":"","sections":{...},"toolsAdded":[...]}}   // first request of a session, and on prompt/tool changes
{"type":"message_end","message":{"role":"system",...}}
{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"Say hello"}],"timestamp":1795846325486}}
{"type":"message_end","message":{...same...}}
{"type":"message_start","message":{"role":"assistant","content":[],"api":"openai-completions","provider":"opencode-go","model":"kimi-k3.1-pro","usage":{...zeros...},"stopReason":"pending","timestamp":...}}
{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"thinking_start","contentIndex":0}}
{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"Thinking about "}}
{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"text_start","contentIndex":1}}
{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"Hello"}}
{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"thinking_end","contentIndex":0,"content":"Thinking about the answer."}}
{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"text_end","contentIndex":1,"content":"Hello from fake."}}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"Thinking about the answer.","thinkingSignature":"reasoning_content"},{"type":"text","text":"Hello from fake."}],
  "api":"openai-completions","provider":"opencode-go","model":"kimi-k3.1-pro",
  "usage":{"input":476,"output":12,"cacheRead":1024,"cacheWrite":0,"reasoning":0,"totalTokens":1512,"cost":{"input":0.000952,"output":0.00012,"cacheRead":0.0002048,"cacheWrite":0,"total":0.0012768,"totalFromProvider":false}},
  "stopReason":"stop","timestamp":1795846325504,"responseId":"chatcmpl-...","rawStopReason":"stop","durationMs":23,"thinkingLevel":"high"}}
{"type":"turn_end","message":{...assistant...},"toolResults":[]}
{"type":"agent_end","messages":[...],"willRetry":false}
{"type":"agent_settled","aborted":false}
```

- `message_update` is delta-only: no cumulative `message`, no `partial`. Key blocks by `contentIndex`; replace with `*_end.content` and finally with `message_end.message`. `*_end` events may arrive after later blocks started (thinking_end came after text deltas).
- `usage` on each `message_update` is the latest provider usage for that response (zeros until the provider reports). `input` excludes cached tokens (`prompt_tokens 1500 - cached 1024 = 476`). Cost uses the model's `cost` per million tokens.
- `stopReason`: `stop`, `toolUse`, `length`, `error`, `aborted`, `pending` (start).
- `agent_end` ends one low-level run; wait for `agent_settled` before treating the session as idle.
- A `prompt` rejected before acceptance (`success:false`) emits no events; do not wait for `agent_settled`.

Tool calls (write then edit, real):

```
{"type":"message_update",...,"assistantMessageEvent":{"type":"toolcall_start","contentIndex":2,"id":"call_write_0","toolName":"write"}}
{"type":"message_update",...,"assistantMessageEvent":{"type":"toolcall_delta","contentIndex":2,"delta":"{\"path\":\"h"}}
{"type":"message_update",...,"assistantMessageEvent":{"type":"toolcall_end","contentIndex":2,"toolCall":{"type":"toolCall","id":"call_write_0","name":"write","arguments":{"path":"hello.txt","content":"hello world\n"}}}}
{"type":"message_end","message":{"role":"assistant","content":[...,{"type":"toolCall","id":"call_write_0","name":"write","arguments":{...}}],"stopReason":"toolUse",...}}
{"type":"tool_execution_start","toolCallId":"call_write_0","toolName":"write","args":{"path":"hello.txt","content":"hello world\n"}}
{"type":"tool_execution_end","toolCallId":"call_write_0","toolName":"write","result":{"content":[{"type":"text","text":"Successfully wrote to hello.txt"}]},"isError":false,"durationMs":1}
{"type":"message_start","message":{"role":"toolResult","toolCallId":"call_write_0","toolName":"write","content":[...],"isError":false,"durationMs":1,"timestamp":...}}
{"type":"message_end","message":{...same...}}
{"type":"turn_end","message":{...},"toolResults":[{...}]}
{"type":"turn_start"}
...
{"type":"tool_execution_end","toolCallId":"call_edit_1","toolName":"edit","result":{"content":[{"type":"text","text":"Successfully replaced 1 block(s) in hello.txt."}],
  "details":{"diff":"-1 hello world\n+1 hello pi","patch":"--- hello.txt\n+++ hello.txt\n@@ -1,1 +1,1 @@\n-hello world\n+hello pi\n","firstChangedLine":1}},"isError":false,"durationMs":2}
```

- `edit` results carry `details.diff` (line-numbered) and `details.patch` (unified diff) for the changes panel. `write` results carry **no diff and no previous content**: the checkpoints extension must supply the old text for write diffs.
- `bash` streams `tool_execution_update` with the cumulative `partialResult` (stdout and stderr interleaved), then `tool_execution_end` with `structuredContent: {output, truncated, exit_code, wall_time_seconds}`; a non-zero exit is `isError: true` and the text ends with `Command exited with code 3`.
- `read`, `write`, `edit` emit no `tool_execution_update`.

Other events (all observed unless marked):

| Event | Sample |
|---|---|
| `queue_update` | `{"type":"queue_update","steering":["steer me"],"followUp":["follow later"]}` (full queue each time) |
| `thinking_level_changed` | `{"type":"thinking_level_changed","level":"max"}` |
| `session_info_changed` | `{"type":"session_info_changed","name":"edit demo"}` |
| `entry_appended` | `{"type":"entry_appended","entry":{"type":"custom","customType":"nc-checkpoint","data":{...},"id":"2940fb2d","parentId":"7090570b","timestamp":"..."}}` (extension `appendEntry`; also emitted for retry `context_edit`) |
| `compaction_start` | `{"type":"compaction_start","reason":"threshold"}` (`manual`, `threshold`, `overflow`) |
| `compaction_end` | `{"type":"compaction_end","reason":"threshold","result":{"summary":"...","firstKeptEntryId":"7af4ac6d","tokensBefore":3910,"estimatedTokensAfter":1707,"usage":{...},"details":{"readFiles":[],"modifiedFiles":["hello.txt"]}},"aborted":false,"willRetry":false}`; failure: no `result`, `errorMessage:"Compaction failed: Nothing to compact (session too small)"` |
| `auto_retry_start` | `{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"500: {\"message\":\"fake upstream overloaded\",\"type\":\"server_error\"}"}` |
| `auto_retry_end` | `{"type":"auto_retry_end","success":true,"attempt":1}`; final failure adds `finalError` **(source)** |
| `summarization_retry_scheduled` / `_attempt_start` / `_finished` | compaction retries **(source)** |
| `bash_execution_update` | `{"type":"bash_execution_update","id":"r2","delta":"direct\n"}` (RPC `bash` only) |
| `extension_error` | `{"type":"extension_error","extensionPath","event","error"}` **(source)** |
| `extension_ui_request` | `{"type":"extension_ui_request","id":"bc01...","method":"notify","message":"...","notifyType":"info"}`; other methods `select`, `confirm`, `input`, `editor` (need a response), `setStatus`, `setWidget`, `setTitle`, `set_editor_text` |

Auto compaction fired after the run (`agent_end` → `compaction_start` → `compaction_end` → `agent_settled`) when `contextTokens > contextWindow - compaction.reserveTokens`. A retry sequence was: assistant `message_end` with `stopReason:"error"` → `turn_end` → `agent_end` → `auto_retry_start` → `entry_appended` (`context_edit` with `replacement:null` hiding the failed message from model context) → `agent_start` → ... → `auto_retry_end` → `agent_settled`. The failed assistant message stays in the session file.

## 5. Messages and session files

### Location and name

pi's default is `<agent-dir>/sessions/--<cwd with leading / removed and / \ : replaced by ->--/<ISO timestamp with : and . replaced by ->_<sessionId>.jsonl`; nullcode's `--session-dir` makes it `<userData>/sessions/<ISO timestamp>_<sessionId>.jsonl`, e.g. `sessions/2026-11-28T06-12-05-443Z_01a220c8-44c3-77b4-bf2f-af9327bb033c.jsonl`. Session ids are UUIDv7. Read the project from the header's `cwd`.

A file is written only once the session contains a user or assistant message (`_hasConversation`). `new_session`, `set_session_name` or a prompt rejected for a missing key leave no file; `get_state.sessionFile` already names the future path.

### Header and entries (real, trimmed)

```json
{"type":"session","version":3,"id":"01a220ca-6b38-72bf-ab80-911645047366","timestamp":"2026-11-28T06:14:26.361Z","cwd":"/path/to/w3","parentSession":"/path/to/sessions/--...--/2026-11-28T06-12-20-604Z_01a220c8-7ffb-74d7-ab40-440efbc8febb.jsonl"}
{"type":"model_change","id":"9f622f99","parentId":null,"timestamp":"...","provider":"opencode-go","modelId":"kimi-k3.1-pro"}
{"type":"thinking_level_change","id":"2865e60b","parentId":"9f622f99","timestamp":"...","thinkingLevel":"high"}
{"type":"session_info","id":"c3eff857","parentId":"2865e60b","timestamp":"...","name":"edit demo"}
{"type":"message","id":"1d5b6fa3","parentId":"c3eff857","timestamp":"...","message":{"role":"system","content":"","sections":{"preamble":"...","tools":"...","rules":"...","docs":"...","project_context":"...","skills":"...","cwd":"..."},"toolsAdded":[...]}}
{"type":"message","id":"dd466ed0","parentId":"1d5b6fa3","timestamp":"...","message":{"role":"user","content":[{"type":"text","text":"SCENARIO_EDIT create and edit hello.txt"}],"timestamp":1795846340646}}
{"type":"message","id":"...","parentId":"dd466ed0","timestamp":"...","message":{"role":"assistant","content":[...],"usage":{...},"stopReason":"toolUse",...}}
{"type":"custom","customType":"nc-checkpoint","data":{...},"id":"2940fb2d","parentId":"7090570b","timestamp":"..."}
{"type":"message","id":"...","parentId":"2940fb2d","timestamp":"...","message":{"role":"toolResult","toolCallId":"call_write_0","toolName":"write","content":[...],"isError":false}}
{"type":"context_edit","id":"ab2bd6bf","parentId":"2f47973b","timestamp":"...","targetId":"2f47973b","replacement":null}
{"type":"compaction","id":"f2ad677b","parentId":"1b8c64a0","timestamp":"...","summary":"...","firstKeptEntryId":"7af4ac6d","tokensBefore":3910,"details":{"readFiles":[],"modifiedFiles":["hello.txt"]},"usage":{...},"fromHook":false,"systemMessage":{...}}
```

Header fields: `type:"session"`, `version` (3), `id`, `timestamp`, `cwd`, `parentSession?` (absolute path of the source file). Entry types: `message` (roles `system`, `user`, `assistant`, `toolResult`, plus `bashExecution` and custom roles), `model_change`, `thinking_level_change`, `usage`, `compaction`, `context_edit`, `branch_summary`, `custom`, `custom_message`, `label`, `session_info` (latest wins; empty name clears). Every entry has `id` (8 hex chars), `parentId`, `timestamp`; the leaf is the last entry appended. The UI transcript should skip `role:"system"` messages and hide messages targeted by a `context_edit` with `replacement:null` only in model context, not in history.

### Listing sessions from disk

pi has no RPC listing. Mirror `SessionManager.list`/`listAll` (`core/session-manager.js` `buildSessionInfo`): for every `*.jsonl` directly in the session dir (nullcode: `<userData>/sessions/*.jsonl`; data folders beside them are skipped), read lines until done; the first line must be `type:"session"` (else skip the file); collect `name` from the latest `session_info`, `firstMessage` from the first user message text, message count, and `modified` = latest user/assistant message timestamp (fallback: header timestamp, then file mtime). Group by header `cwd`; link branches by `parentSession`. Malformed lines are skipped. Deleting a session = deleting its file (pi's own picker does the same).

## 6. new_session, switch_session, fork, clone

All four tear down the current `AgentSession` (abort, `session_shutdown` to extensions), then build a new runtime: settings.json, models.json, extensions, skills, prompt templates and context files are re-read. Extensions get `session_start` with `reason` `new`, `resume` or `fork` and `previousSessionFile`. Extensions can cancel via `session_before_switch` / `session_before_fork` (`{cancelled:true}`). No RPC event is emitted; call `get_state`.

| Command | Result (verified) |
|---|---|
| `new_session` | Fresh session in the same cwd and session dir; header `parentSession` set only when passed. File appears after the first message. |
| `switch_session {sessionPath}` | Opens that file; the runtime moves to the session's header `cwd`. |
| `fork {entryId}` | `entryId` must be a **user** message. New file = path root → parent of that user message (the user message itself is not copied); header `parentSession` = current file; the process now runs the new file. Returns `{text: "<that user message>"}` so the UI can prefill the composer for re-editing. Entry ids are preserved in the copy. If the user message is the first one, the new session starts empty with `parentSession`. |
| `clone` | Same as fork at the current leaf with position `at`: new file with the whole active branch, `parentSession` = current file, process switches to it. |

Both fork and clone copy `session_info`, so the branch inherits the parent's name. The source file is never modified. There is no RPC way to branch "at" an arbitrary assistant message: for "Branch from here" under an assistant message, `fork` the next user message (the new file ends at that assistant reply; ignore the returned text), and use `clone` when it is the last message. For branches inside one file (`/tree`), an extension command with `ctx.navigateTree` would be needed.

Startup equivalents: `--session <file>` (resume), `--fork <file>` (copy whole file into the current cwd), `--session-id <id>`.

## 7. Errors without a key

Prompt with `--model opencode-go/kimi-k3.1-pro:high` and no `OPENCODE_API_KEY` (real): no events, only

```json
{"id":"r2","type":"response","command":"prompt","success":false,"error":"No API key found for opencode-go.\n\nUse /login to log into a provider via OAuth or API key. See:\n  <pkg>/docs/providers.md\n  <pkg>/docs/models.md"}
```

Detect it by prefix `No API key found for `. `get_available_models` returns `[]` and `set_model` returns `Model not found: <provider>/<id>` for unauthenticated providers. A key added later needs a restarted pi process (it is read from the process env).

Provider errors after acceptance arrive as an assistant `message_end` with `stopReason:"error"` and `errorMessage` `"<status>: <provider error JSON>"`, e.g. `"401: {\"message\":\"Invalid API key\",\"type\":\"invalid_request_error\"}"` (not retried), or `"500: ..."` (retried per `retry.*`, then `auto_retry_end`).

## 8. Models: built-in list and injection

### Built-in opencode-go

pi-ai 1.6.0 bundles 33 opencode-go chat models (`pi-ai/dist/providers/data/opencode-go.json`), auth `OPENCODE_API_KEY`, APIs and base URLs per model:

| api | baseUrl | models |
|---|---|---|
| `openai-completions` | `https://opencode.ai/inference/go/openai/v1` | beam-free, deepseek-v4-pro, deepseek-v4.1-flash, glm-5.3, glm-5.3-flash, hy3, hy4, hy4-flash-free, hy4-preview, iceman-contributor-free, kimi-k2.7-code, kimi-k3, **kimi-k3.1-pro**, longcat-2.0, longcat-2.5-free, mimo-v2.5, mimo-v2.5-pro, mimo-v2.6-flash, mimo-v2.6-pro, minimax-m3.1-flash, step-5-preview |
| `openai-responses` | `https://opencode.ai/inference/go/openai/v1` | gpt-5.6-luna, gpt-6-luna, grok-4.7, muse-spark-1.2-contributor, muse-spark-1.3-contributor |
| `anthropic-messages` | `https://opencode.ai/inference/go/anthropic` | claude-haiku-5-5, minimax-m3, qwen3.7-plus, qwen3.8-flash, qwen3.8-max, qwen4-max |
| `google-generative-ai` | `https://opencode.ai/inference/go/google/v1beta` | gemini-4-argon |

The live OpenCode list (saved 2026-11-28 as test/fixtures/opencode-go-models.json) agrees: `recommended_api` `chat-completions`, `responses`, `messages`, `interactions` map to these four APIs, and every built-in id gets the same api and base URL from it, with two adjustments: `messages` lists `https://opencode.ai/inference/go/anthropic/v1` (pi uses it without `/v1`, the Anthropic SDK appends `/v1/messages`), and the `interactions` model also lists a `generate-content` API whose base URL is pi's. The list also has `type: "decision"` and `type: "embedding"` entries, effort lists that include `none` (pi `off`), per-context `overrides` prices (pi `cost.tiers`) and per-duration cache write prices. src/main/catalog/map.ts documents the mapping; test/catalog.test.ts compares it with pi's built-ins. Requests to OpenCode carry `x-opencode-session: <sessionId>` (added by pi-ai for any provider/baseUrl on opencode.ai) and, unless telemetry is off, `x-opencode-client: pi`. User-Agent: `pi/1.6.0 (darwin; node/v24.21.0; arm64)`. `max_tokens` sent was about `contextWindow - input` (1042614 for kimi-k3.1-pro, whose catalog `maxTokens` is 1048576); `reasoning_effort` carries the mapped thinking level.

With `PI_OFFLINE=1`, pi never refreshes this from pi.dev (`models-store.json` stays `{}`).

### Injecting our list: `<agent-dir>/models.json` (verified)

```json
{ "providers": { "opencode-go": {
  "modelOverrides": { "kimi-k3.1-pro": { "contextWindow": 5000, "maxTokens": 1000 } },
  "models": [ { "id": "nc-test", "name": "Nullcode test model", "api": "openai-completions",
    "baseUrl": "http://127.0.0.1:18765/v1", "reasoning": true,
    "thinkingLevelMap": { "off": null, "minimal": null, "low": "low", "medium": null, "high": "high", "xhigh": null, "max": "max" },
    "input": ["text"], "contextWindow": 262144, "maxTokens": 32768,
    "cost": { "input": 1, "output": 2, "cacheRead": 0.1, "cacheWrite": 0 } } ] } } }
```

- `models[]` entries add a model to the built-in provider, or replace a built-in with the same `id`; they keep the provider's auth (`OPENCODE_API_KEY`). `nc-test` appeared in `get_available_models`, `set_model` accepted it, and requests went to its `baseUrl` with the key.
- `modelOverrides[id]` patches built-in models field by field (`name`, `reasoning`, `thinkingLevelMap`, `input`, `cost`, `contextWindow`, `maxTokens`, `headers`, `compat`, ...), but not `api` or `baseUrl`. Verified on kimi-k3.1-pro.
- A provider-level `baseUrl` overrides the base URL of **every** model of that provider regardless of API (verified: all 33 models, including anthropic and google ones, moved to the override). Set `baseUrl` per model instead.
- Built-in models cannot be removed through models.json; filter in the UI.
- Omitted fields default to `reasoning:false`, `input:["text"]`, `contextWindow:128000`, `maxTokens:16384`; `cost` fields are required by the schema. Entries that replace built-ins lose the built-in `compat` (e.g. `maxTokensField:"max_tokens"`, `supportsStore:false`) unless copied; prefer `modelOverrides` for ids already built in and `models[]` only for new ids, or copy `compat` from the built-in entry.
- models.json is read when a runtime is created: at startup and on `new_session`/`switch_session`/`fork`/`clone` (verified: a model added mid-run appeared only after `new_session`). If the running model disappears, stderr warns `Model "<id>" not found for provider "opencode-go". Using custom model id.`
- `pi.registerProvider(name, config)` from an extension adds a layer on top of models.json (`core/provider-composer.js composeModelProvider`); with only `apiKey` set it changes nothing but the key (nullcode's runtime-env extension, §8 API keys).

### API keys

Resolution order (docs/models.md, matches source): runtime `--api-key` → `<agent-dir>/auth.json` → `apiKey` in models.json or an extension's `registerProvider` (literal, `$ENV`, or `!command`) → provider env var (`OPENCODE_API_KEY`). `OPENCODE_API_KEY` in the child env alone works with an empty `auth.json` (pi creates `auth.json` as `{}` but never writes the env key into it; verified). Other env names are listed in `pi --help`.

Providers nullcode offers (`PROVIDERS` in src/shared/api.ts), each with one key variable (pi-ai `env-api-keys.js`): `opencode-go` and `opencode` (Zen) both `OPENCODE_API_KEY`, `kimi-coding` `KIMI_API_KEY`, `zai` `ZAI_API_KEY`, `anthropic` `ANTHROPIC_API_KEY`, `openrouter` `OPENROUTER_API_KEY`, `huggingface` `HF_TOKEN`. Keys reach pi only from the secret store: `buildPiEnv` drops these variables from the inherited environment. A key registered by runtime-env.ts (`pi.registerProvider(id, { apiKey })`) wins over every credential variable pi would read for that provider (`core/provider-composer.js` passes it on as the stored credential, which pi-ai's providers use before `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN` and the like); providers without a key are not offered. Only OpenCode Go's list is replaced through models.json; the others use pi-ai's bundled lists (`providers/data/<id>.json`; OpenRouter image and classifier models are dropped from the pickers). Model ids of OpenRouter and Hugging Face contain `/` (`moonshotai/kimi-k2.7-code`), OpenRouter's also `:` and a leading `~`; `--model openrouter/moonshotai/kimi-k2.7-code:high` resolves because pi matches the provider prefix against known provider ids and takes the thinking level after the last `:` only when it is a valid level (`core/model-resolver.js`). Verified: with `KIMI_API_KEY` in the child env and only runtime-env.ts loaded, `get_available_models` lists the `kimi-coding` models and `--model kimi-coding/kimi-for-coding:high` starts.

How nullcode hands the keys over: the main process puts each saved key's variable into the child env (never argv, never auth.json). `pi-extensions/runtime-env.ts`, loaded with `-e` in every process, copies each into memory, deletes it from `process.env` and calls `pi.registerProvider(<provider>, { apiKey })` with the key escaped as a literal (`$` → `$$`, `!` → `$!`; `core/resolve-config-value.js`), so it is never read as `$ENV` or `!command`. The registration is queued during extension load and applied before the first request; the provider's own `envApiKeyAuth` then resolves it as a stored credential, so headers are unchanged. pi re-imports extensions (fresh module, jiti `moduleCache: false`) for every runtime it builds (`new_session`, `switch_session`, `fork`, `clone`), so the extension keeps the key on `globalThis` under `Symbol.for("nullcode.runtime-env.keys")` for the life of the process. Rejected alternatives: `--api-key` (visible in `ps`), auth.json (a file), stripping it per command (`createBashTool({ spawnHook })` works only by replacing the `bash` tool and leaves the RPC `bash` command, codemode and every other spawner in pi uncovered). Both OpenCode providers are registered with the same key, because the variable is deleted only after every provider has read it (verified: with `OPENCODE_API_KEY`, `get_available_models` lists `opencode` and `opencode-go`). Go is a subscription: without an active one its endpoint answers 403 `An active OpenCode Go subscription is required to use OpenCode Go models.` for every model, including those listed at price 0; Zen bills per request; its price-0 models answer 429 `FreeUsageLimitError` ("Free models work in OpenCode") to pi, also with `x-opencode-client: pi` (tried with a real key), nullcode still marks every price-0 model free in the picker, expecting this to change.

## 9. Commands, prompt templates and skills

`get_commands` (real, with `--approve`):

```json
{"commands":[
 {"name":"llama","description":"Manage llama.cpp router models","source":"extension","sourceInfo":{"path":"builtin:llama.cpp","source":"builtin","scope":"temporary","origin":"top-level"}},
 {"name":"mcp","description":"Manage MCP servers: ...","source":"extension","sourceInfo":{"path":"builtin:mcp","source":"builtin","scope":"temporary","origin":"top-level"}},
 {"name":"fix-tests","description":"Fix failing tests","source":"prompt","sourceInfo":{"path":"<cwd>/.pi/prompts/fix-tests.md","source":"auto","scope":"project","origin":"top-level","baseDir":"<cwd>/.pi"}},
 {"name":"review","description":"Review staged changes","source":"prompt","sourceInfo":{"path":"<agent-dir>/prompts/review.md","source":"auto","scope":"user","origin":"top-level","baseDir":"<agent-dir>"}},
 {"name":"skill:proj-skill","description":"A project test skill","source":"skill","sourceInfo":{"path":"<cwd>/.pi/skills/proj-skill/SKILL.md","source":"auto","scope":"project",...}},
 {"name":"skill:user-skill","description":"A user-level test skill","source":"skill","sourceInfo":{"path":"<agent-dir>/skills/user-skill/SKILL.md","source":"auto","scope":"user",...}}]}
```

- Prompt templates ("команды"): `<agent-dir>/prompts/*.md` and `<cwd>/.pi/prompts/*.md`, frontmatter `description`, body may use `$1`, `$@`. Invoke with `prompt` `"/review src"`.
- Skills: directories with `SKILL.md` (frontmatter `name`, `description`) under `<agent-dir>/skills/`, `<cwd>/.pi/skills/`, ancestor `.agents/skills/` dirs, and **`$HOME/.agents/skills/`** (read from the real `HOME` even with `PI_CODING_AGENT_DIR` set; `--no-skills` disables it). Listed as `skill:<name>` when `enableSkillCommands` is true (default) and in the system prompt `<skills>` section.
- Extension commands: `source:"extension"`; with `--no-extensions` the built-in `llama` and `mcp` disappear.
- Project trust: project `.pi/` resources (prompts, skills, extensions, settings) load only for trusted projects; exception: the startup `sessionDir` lookup reads project settings before trust (§1 Pinned session directory). RPC has no trust prompt, so an untrusted project silently ignores them (verified: `fix-tests` and `proj-skill` were missing without `--approve`). Trust sources: `--approve`, `<agent-dir>/trust.json` (`ProjectTrustStore`), `defaultProjectTrust: "always"` in agent settings, or an extension `project_trust` handler. Projects without trust-requiring resources are trusted. AGENTS.md context files do not need trust.

## 10. settings.json (`<agent-dir>/settings.json`)

Agent settings → pi keys (defaults from `core/settings-defaults.js`):

| Agent setting | Key | Default |
|---|---|---|
| Default model | `defaultProvider` + `defaultModel` (`"opencode-go"`, `"kimi-k3.1-pro"`) | automatic |
| Default effort | `defaultThinkingLevel` (`off`…`max`); per model `modelThinkingLevels["opencode-go/<id>"]` | `medium` |
| Auto compaction | `compaction.enabled` | `true` |
| Keep recent tokens | `compaction.keepRecentTokens` | `20000` |
| Reserve tokens | `compaction.reserveTokens` | `16384` |
| Retry | `retry.enabled`, `retry.maxRetries`, `retry.baseDelayMs` (also `retry.maxAgentDelayMs` 60000, `retry.provider.*`) | `true`, `3`, `2000` |
| Shell | `shellPath` (Git Bash on Windows), `shellCommandPrefix` | platform default |
| Skill commands | `enableSkillCommands` | `true` |
| Code mode | `codemode.mode` (`on`\|`only`), `codemode.inlineBudget`; enabling the tool itself is `defaultTools: ["+codemode"]` | `on`, `3000` |

Keys nullcode should also pin: `enableInstallTelemetry: false`, `enableAnalytics: false` (default false), `defaultProjectTrust` (agent-dir only), `cacheWarming` (`idle` by default; warms provider caches with real requests only for models declaring `promptCache`, which no opencode-go model does in 1.6.0), `steeringMode`, `followUpMode`, `httpIdleTimeoutMs`.

How settings reach a running pi (verified): settings.json is read when a runtime is created. Editing the file while pi runs changes nothing until `new_session`, `switch_session`, `fork` or `clone` (verified: `steeringMode`, `defaultThinkingLevel`, `defaultModel` took effect after `new_session`); otherwise restart the process. Live alternatives exist only for some keys: `set_auto_compaction`, `set_auto_retry`, `set_steering_mode`, `set_follow_up_mode`, `set_thinking_level`, `set_model`. The first four also **persist the value into the global settings.json**; pi writes only the modified keys, merging with the file content at write time (`persistScopedSettings`), so it does not clobber other keys the app wrote. Project `.pi/settings.json` overrides agent settings for trusted projects.

## 11. Extensions and the checkpoints extension

Loading: `-e <file>` per spawn (recommended; the app controls the exact file), or `<agent-dir>/extensions/*.{ts,js}` / `*/index.{ts,js}`, or `"extensions": [paths]` in settings.json. Files load through jiti (TypeScript works without a build). The default export receives `pi: ExtensionAPI`; imports of `@earendil-works/pi-coding-agent`, `typebox`, `@earendil-works/pi-ai` resolve to pi's own copies; Node built-ins are available.

API used for checkpoints (docs/extensions.md, `core/extensions/types.d.ts`):

- `pi.on("tool_call", (event, ctx) => ...)`: fires after `tool_execution_start`, before execution; `event.toolName`, `event.toolCallId`, `event.input` (mutable; `write`: `{path, content}`, `edit`: `{path, edits:[{oldText,newText}]}`), `event.parentToolCallId` for calls made from codemode scripts (so nested writes are covered). Return `{block: true, reason}` to block. Sibling calls are preflighted sequentially, then run in parallel.
- Path: tools resolve `resolveToCwd(path, ctx.cwd)` (`~` expansion, leading `@` stripped, Unicode-space normalization); the extension should use the same rule.
- `pi.on("tool_result", ...)`: can patch `details` (verified: added `details.checkpoint`, which reached `tool_execution_end` and the session file).
- `pi.appendEntry(customType, data)`: persists a `custom` entry (not in model context), emits `entry_appended` over RPC; it becomes the parent of the following tool result. Branch-local, copied by fork/clone.
- `pi.registerCommand(name, {description, handler(args, ctx)})`: appears in `get_commands`; RPC `prompt` `"/nc-revert <toolCallId>"` runs it with `disposition:"handled"`. Extension commands run before the streaming and compaction checks of `prompt` (`core/agent-session.js`), and the `handled` response is written after the handler finished, so a `ctx.ui.notify` from the handler arrives as an `extension_ui_request` line before the response line (verified; nullcode's checkpoint commands reply this way). `pi.appendEntry` works inside a command handler (verified).
- `ctx.sessionManager.getEntries()`, `ctx.cwd`, `ctx.mode` (`"rpc"`), `ctx.ui.notify(message, level)` (becomes `extension_ui_request` `notify`), `pi.on("session_start", (event) => event.reason)`.

Spike (verified end to end: snapshot before write and edit, revert restored `hello world\n`):

```js
import { readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
export default function (pi) {
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'write' && event.toolName !== 'edit') return;
    const abs = resolve(ctx.cwd, String(event.input.path).replace(/^@/, ''));
    const existed = existsSync(abs);
    pi.appendEntry('nc-checkpoint', { toolCallId: event.toolCallId, tool: event.toolName, path: abs, existed, before: existed ? readFileSync(abs, 'utf8') : null });
  });
  pi.registerCommand('nc-revert', { description: 'Revert file changes of one tool call', handler: async (args, ctx) => {
    const cps = ctx.sessionManager.getEntries().filter(e => e.type === 'custom' && e.customType === 'nc-checkpoint' && e.data.toolCallId === args.trim());
    for (const e of cps.reverse()) { if (e.data.existed) writeFileSync(e.data.path, e.data.before); else rmSync(e.data.path, { force: true }); }
    ctx.ui.notify(`reverted ${cps.length} checkpoint(s)`, 'info');
  } });
}
```

nullcode's extension (pi-extensions/checkpoints.ts, protocol in src/shared/checkpoints.ts; the main process calls its commands through `prompt` and receives the reply as a notify, src/shared/extension-rpc.ts) stores old content as blobs in `checkpoints/` of the session's data folder (a branch reverting a change made before it branched finds them gone once the parent is deleted), records one entry per changed file after the tool ran (with the hash after the change, for conflict detection), and reverts the last change per file. Paths in records are as pi resolved them from its real cwd (`process.cwd()` is the realpath: `/private/var/...` for a cwd given as `/var/...` on macOS). Changes made by `bash` are not snapshotted.

### Subagents (pi-extensions/subagents.ts)

pi has no subagents; nullcode's extension creates them in the same pi process with the SDK (`createAgentSession`, `DefaultResourceLoader`, `SessionManager`, `SettingsManager`, all importable from an extension). Protocol: src/shared/subagents.ts. Verified with pi 1.6.0 (test/subagents.test.ts):

- **Keys.** The parent's key exists only in pi's memory (runtime-env), and `ctx.modelRegistry` keeps its runtime private. A child loader with `noExtensions: true` and `extensionFactories: [runtimeEnv, …]` registers the key again from the process-wide stash; requests of the child carry it.
- **Trust.** `SettingsManager.create(cwd, agentDir)` defaults to `projectTrusted: true`, so a child built without it loads `.pi/` skills of a project the user declined (verified by removing the option). The child gets `{ projectTrusted: ctx.isProjectTrusted() }`.
- **Tools.** `createAgentSession({ tools })` is an allowlist; extension tools of the child's own loader are added to it explicitly. Tool parameters are plain JSON Schema objects (pi validates against them; `typebox` is not importable from the repo).
- **Writing to a child.** `session.steer(text)` during its run is read before its next model request; `session.prompt(text)` after the run continues with the whole history. An extension command sent with RPC `prompt` runs while the parent's turn streams (answered `handled` at once), so the card can write to a child at any time.
- **Results.** `pi.sendMessage({ customType, content, display: true, details }, { deliverAs: 'followUp', triggerTurn: true })` starts a parent turn when the parent is idle and waits for the running turn otherwise. It arrives as `message_start`/`message_end` with `role: "custom"`, is stored as a `custom_message` entry, and reaches the model as a user message.
- **System prompt.** An extension tool appears in the `<tools>` section only with `promptSnippet`; `promptGuidelines` bullets are appended flat to `<rules>` while the tool is active, so each names its tool (docs/extensions.md). A child's `appendSystemPrompt` carries a fixed note that its reply goes to the calling agent.
- **Events to the main process.** A child has no UI; the session's own extension instance sends snapshots as `ctx.ui.notify` lines with the prefix `nc-ev:subagent:`, which the host turns into `subagent` events.
- **Commands.** An unknown `/command` sent with RPC `prompt` is not an error: pi answers `disposition: "started"` and the model gets the text. The session's own instance therefore registers its commands at every depth setting, 0 included; only the tools depend on it.
- **Lifetime.** A subagent's pi session lives only while it runs; its file stays. Its call options are a `custom` entry (`nc-subagent`, not in the model's context) in that file, so writing to it later, also after pi restarted, opens the file with `SessionManager.open` and the same options, and the whole history is back (verified: after killing pi, from the card and from the model's `subagent_send`). The subagent's id is its pi session id (`SessionManager.create(cwd, dir, { id })`), so `SessionManager.findById` finds its file in the session's subagents folder without loading transcripts; a fork or clone, whose folder is new, falls back to its own `subagent` tool result (`details.file`, copied by fork and clone). The session service does not stop or restart a process (idle policy, settings change) while a subagent runs, and `session_shutdown` (session replacement, exit) stops running ones, so branching, model switch and revert refuse while one runs. A blocking call (`background: false`) is stopped by the parent's abort signal. Subagent files live in `subagents/` of the top-level session's data folder; deleting a session removes that folder with the rest of its data.
- **Worktree.** `worktree: true` makes the child's worktree (src/main/worktrees.ts) from the caller's checkout HEAD on a new `nullcode/` branch, with the top-level session as its owner, and passes it as `cwd` to `SessionManager.create`, `SettingsManager.create`, the loader and `createAgentSession`, so the child's tools resolve paths there; the option is stored with the others, so a continued run works there again. `NULLCODE_WORKTREES_DIR` names the folder. The worktree is removed with its owner session.

### Web tools (pi-extensions/web.ts)

pi has no web tools; nullcode's extension adds `web_search` and `web_fetch`, both answered by Exa's public MCP server `https://mcp.exa.ai/mcp` (tools `web_search_exa`, `web_fetch_exa`). Verified against the live server (2026-11-29) and with pi 1.6.0 (test/web.test.ts, test/web-pi.test.ts):

- **Protocol.** One POST of JSON-RPC `tools/call` without `initialize` or a session; the answer is one SSE `data:` line (`content-type: text/event-stream`). Without a key it works at Exa's unpublished free rate limit. Tool failures (a bad key, a limit) come as HTTP 200 with `result.isError` and a text; a key would go in `x-api-key` or `Authorization: Bearer` (a bogus one gives 401 there and in OpenCode's `?exaApiKey=`). `web_search_exa` requires `query` and `objective`; `web_fetch_exa` takes `urls` and `maxCharacters` (Exa's default 3000).
- **Gate.** The extension is always loaded (`-e`, and by every subagent) and registers its tools only with `NULLCODE_WEB=1`, which the app sets from the Agent setting `webTools`. A chat's `--tools` allowlist names exactly these two.
- **Safety.** Only that host, no redirects, no cookies, no key; nothing is fetched locally. URLs with credentials and of local or private hosts (no dot, `.local`/`.internal`/`.lan`/`.localhost`, private, loopback, link-local and multicast IP literals) are refused before the request. Bodies over 2 MB cancel the request, output over 100,000 characters is cut, and everything returned is wrapped in a tag with a random nonce marked as untrusted data.

### Browser tools (pi-extensions/browser.ts)

pi has no browser; nullcode's extension adds the 18 `browser_*` tools, which drive the app's built-in browser in the main process (src/main/browser/, protocol in src/shared/browser.ts). Verified with pi 1.6.0 and Electron 45 (test/browser.test.ts; the `turn` e2e scenario drives a real page through every kind of call):

- **Gate.** Loaded with `-e` and registered only with `NULLCODE_BROWSER=1`, which the app sets for project sessions from the Agent setting `browserTools` (Settings → Browser; the renderer sets it to false when the `browser` feature is switched off); chats (their `--tools` allowlist) and subagents (they do not load it) have no browser.
- **Calls go out as events, replies come back as a command.** A tool's `execute` sends `nc-ev:browser:{id, tool, args, images}` with `ctx.ui.notify` and waits (2 minutes at most; the turn's abort signal ends the wait). The host emits it as its `browser` event; the main process runs the call and sends `/nc-browser-reply <nonce> <id> <base64url JSON>` through `prompt`, which pi runs while the turn streams (§11 commands). A reply for a call that was aborted is acknowledged and dropped. A screenshot is written to `browser/` in the session's data folder and named in the reply; the extension reads and deletes it. `images` is `ctx.model.input` including `image`: without it a screenshot returns only a note.
- **Tabs.** The tools act on the agent's tab (the panel's green dot). Tabs the user opens are not the agent's; `browser_tabs list` shows them and `select` makes one the agent's, which the descriptions reserve for when the user asks. Without a tab of its own, a page tool fails with the ids of the user's tabs, and `browser_navigate` and `browser_emulate` open a new tab and name them in the reply (ids only: reply text and errors are not wrapped as untrusted, so titles and URLs stay in `browser_tabs list`) (src/main/browser/tools.ts `ownTab`, `ownOrNewTab`); a model that was told to work in the user's tab otherwise reported no open tabs and opened its own.
- **Untrusted.** Text taken from the page (titles, snapshots, console, network, evaluate results) is wrapped like the web tools' output, also where it is quoted inside a tool's own message or error (dialog messages, exceptions, the element that covers a click: `fromPage` in src/main/browser/page.ts); the extension wraps only a reply's `page`.
- **CDP findings (Electron 45).** Domains can be enabled only after the page loaded something (`about:blank` first). A view that is not in the window lays out at 0×0 and takes no input or screenshots unless `Emulation.setDeviceMetricsOverride` sets its size, so every tab always has one; in a minimized window input also needs `Emulation.setFocusEmulationEnabled`. With an emulation `scale`, `Input.dispatch*` coordinates are CSS pixels times the scale; with touch emulation, mouse events do not click (taps are touch events). `Runtime.evaluate` with `replMode` does not await a promise the expression returns. A tab's DevTools and the debugger work side by side, in either order. `Page.captureScreenshot` with a `clip` rebuilds the view's surface for the picture: a shown tab visibly draws only the clipped part for a moment (seen by the user; in a test, Electron's own `capturePage` of the view fails while it happens, about three times per picture, and never for a picture without a clip). With `captureBeyondViewport` the page is also laid out again (it gets a `resize`). So viewport and element pictures are the whole viewport without a clip, cut and scaled with `nativeImage`; only `fullPage` uses a clip and `captureBeyondViewport`. Overlay highlights (inspect mode, `Overlay.highlightNode`) are not in `Page.captureScreenshot` pictures, so the picture of a picked element gets its frame drawn into the bitmap (src/main/browser/picture.ts).
- **Page dialogs.** Electron shows `alert`/`confirm`/`prompt` of a guest page as a system window even while CDP intercepts them, and a dialog answered with `Page.handleJavaScriptDialog` leaves that window on screen; `disableDialogs` makes them return at once (`confirm` is false). So guest pages have `disableDialogs`, and a script added with `Page.addScriptToEvaluateOnNewDocument` (every frame) replaces the three with a synchronous request to `nullcode-dialog://tab/<token>`, which the main process holds until `browser_dialog` or the panel answers (src/shared/browser.ts `DIALOG_SCHEME`). An input event or evaluation that opens one completes only after the answer, so actions race it. Checked: no console warning for the synchronous request, Fetch interception (`browser_mock` with `*`) does not catch it, and it is left out of `browser_network`. A page whose `Permissions-Policy` has `sync-xhr=()` would get an exception from `confirm`; there the script dismisses the dialog instead and reports it with an asynchronous request, which the tab's console shows the agent.

### Task list (pi-extensions/tasks.ts)

pi has no task list; nullcode's extension adds `task_create`, `task_update` and `task_list`. Protocol and list operations: src/shared/tasks.ts. Verified with pi 1.6.0 (test/tasks.test.ts):

- **Storage.** `tasks.json` in the top-level session's data folder (`<userData>/sessions/<session id>/`, `NULLCODE_SESSIONS_DIR`), not in the session file, so the session and its subagents share it. Every subagent loads its own copy of the extension (an inline factory, like checkpoints) on the list of its caller's top-level session (`ChildEnv.rootId`); copies share only the file and `globalThis`, so reads and writes are synchronous. A fork or clone has a new id and no list. Deleting a session removes it with the data folder.
- **Events.** After a change, the session's own instance sends the list as an `nc-ev:tasks:` notify (a subagent's change goes through a function the session's instance keeps on `globalThis`); the host turns it into a `tasks` event. A session that is not running is read from its file (`tasks.list`).
- **Reminder.** `pi.on('turn_end')` may return `entries` with a `custom_message` (`display: false`); it is stored and reaches the next request as a user message. The session's instance adds one with the open tasks after `REMIND_AFTER_TURNS` turns without a task tool (seen in `tool_call`, which also fires for calls from codemode scripts), and after `session_compact` (in the next `turn_end`, or in `before_agent_start` after a manual `/compact`).

### Session titles (pi-extensions/titles.ts)

pi names a session only by `--name`, `set_session_name` or an extension's `pi.setSessionName`; otherwise its picker shows the first message. nullcode's extension names a session after its first user message, as OpenCode and Claude Code do. Prompt and reply cleanup: src/shared/titles.ts. Verified with pi 1.6.0 (test/pi-host.test.ts):

- **When.** `before_agent_start` with `messageType: "user"` fires before pi appends the user message (`core/agent-session.js _prepareRun`), so a session with no name and no earlier user message entry is at its first prompt. Branches (fork and clone copy `session_info`), sessions the user renamed and old sessions are left alone; the name is checked again when the reply arrives.
- **Request.** `ctx.modelRegistry.streamSimple(ctx.model, …)` with the session's model and key, no `reasoning` (off where the model allows it), `cacheRetention: "none"` and a fresh `sessionId`, like pi's own summaries. Inline attachment blocks are removed from the text first. It runs beside the turn; `session_shutdown` and a 60 s timeout cancel it.
- **Result.** `pi.setSessionName` appends a `session_info` entry and emits `session_info_changed`, which refreshes the index as a rename does. A failure leaves the session unnamed.
- Subagents do not load it.

## 12. Network and filesystem with PI_OFFLINE=1

Hosts in source and their gates:

| Host | Code | RPC + PI_OFFLINE |
|---|---|---|
| Model provider (`opencode.ai/inference/go/...`, or a models.json `baseUrl`) | pi-ai APIs | Contacted on prompts, compaction and the title request of a session's first prompt (pi-extensions/titles.ts) only. |
| `pi.dev/api/models/providers/*` (catalog, every 4 h) | `core/remote-catalog-provider.js`, `main.js:841` | Off: `modelNetworkEnabled = PI_OFFLINE === undefined`; the RPC startup refresh is skipped when offline. |
| `openrouter.ai/api/v1/models/user` (the key's allowed models) | pi-ai `providers/openrouter.js personalizeOpenRouterCatalog` | Off: runs only through a model refresh with network allowed (`core/model-runtime.js`, `modelNetworkEnabled`); offline pi keeps the bundled list. |
| `pi.dev/api/latest-version` | `utils/version-check.js` | Off (`PI_OFFLINE`, `PI_SKIP_VERSION_CHECK`); only used by interactive mode and `pi update`. |
| `pi.dev/api/report-install` | `modes/interactive/interactive-mode.js` | Interactive mode only; also gated by `PI_OFFLINE` and telemetry. |
| `github.com/{sharkdp/fd,BurntSushi/ripgrep}/releases` | `utils/tools-manager.js ensureTool` | Off; only the `grep`/`find` tools (off by default) and interactive mode call it. |
| `pi.dev/api/installer/releases`, npm/git | `package-manager-cli.js`, `core/package-manager.js` | `pi install/update` subcommands only; installs skipped offline. |
| `radius.pi.dev` (Earendil gateway), `pi.dev/session/`, GitHub gist | bug report, `/share`, radius login | Interactive commands or `pi auth login` only; never in RPC. |
| `mcp.exa.ai` (Exa) | pi-extensions/web.ts | Only when the model calls `web_search` or `web_fetch` (Agent setting `webTools`). |
| Any http/https host the agent or the user opens | the built-in browser (src/main/browser/, not pi) | Pages load in the app's main process from the user's machine, only on `browser_*` calls (Agent setting `browserTools`, Settings → Browser) or addresses typed in the Browser panel. |
| `pi.dev/oauth`, MCP server URLs | `extensions/mcp` | Only when `mcp.json` configures servers (`--no-mcp` to rule out). |
| `huggingface.co`, local llama.cpp router | `extensions/llama` | Only through the `/llama` command. |
| Other provider hosts in pi-ai (OpenAI, Anthropic, ...) | pi-ai providers | Only when such a model is selected. |

Observed: a preload hook logging `net.Socket.connect`, `tls.connect` and `dns.lookup` during startup, prompts, retries, compaction, switch and fork recorded only plain TCP connections to the local fake server: no DNS lookups, no TLS connections, nothing to pi.dev or GitHub. `pi-telemetry` has no network code. URLs to github.com in pi-ai and pi-tui are comments or help text.

Files pi writes: everything under `PI_CODING_AGENT_DIR` (`auth.json`, `models-store.json`, `settings.json` when RPC setters run, `trust.json`, `crashes.json`, `bin/`), session files in `--session-dir`, and OS temp files for truncated tool output (`os.tmpdir()/pi-*`). It reads `$HOME/.agents/skills/` (unless `--no-skills`) and context files in the cwd's ancestors (unless `--no-context-files`). `~/.pi` is used only when `PI_CODING_AGENT_DIR` is unset.

## 13. Consequences for the plan

- Use `PI_CODING_AGENT_DIR`, not `--agent-dir` (the flag does not exist and aborts startup).
- Always pass `--model opencode-go/<id>` (or set `defaultProvider` + `defaultModel`): `OPENCODE_API_KEY` also enables OpenCode Zen (`opencode`), which pi otherwise picks.
- Always pass `--session-dir` (pi's default value): a project's `.pi/settings.json` would otherwise choose the session dir before trust is decided.
- Keep provider keys out of `process.env` once pi runs (runtime-env extension): tool subprocesses inherit pi's whole environment.
- Set `PI_TELEMETRY=0` (or `enableInstallTelemetry: false`) to stop the `x-opencode-client: pi` attribution header.
- Model list: write `<agent-dir>/models.json` under `providers["opencode-go"]` with per-model `baseUrl`/`api`; built-ins stay (filter in UI); changes apply on the next runtime replacement or restart.
- Fork works as planned (new file, `parentSession` header), but only from user messages; assistant-message branching maps to `fork(next user message)` or `clone`. Branches inherit the session name. No event announces the switch.
- Settings changes need a session replacement or restart; four RPC setters write settings.json themselves.
- Project `.pi/` prompts and skills need `--approve` or a trust.json entry; the UI needs a trust decision per project.
- `write` tool results have no diff; the checkpoints extension supplies the previous content.

## 14. Not verified

- Windows and Linux behavior; Git Bash `shellPath`.
- Real OpenCode responses (thinking format, usage fields, error bodies). The live model list schema was checked (fixture above); model requests were not.
- `openai-responses`, `anthropic-messages`, `google-generative-ai` streaming shapes (only `openai-completions` was exercised; pi normalizes all to the same events per docs).
- Overflow-recovery compaction, `summarization_retry_*`, `auto_retry_end` failure, `extension_error`, dialog `extension_ui_request`s, image prompts.
- Codemode nested tool calls reaching `tool_call` (source only).
- Subagents: `pi.sendMessage` with `triggerTurn: false` to an idle parent (the note of a stopped background subagent), a child with `codemode` in its tools (`createCodemodeExtension`), `maxTurns`, the limit of 10 running, an exception thrown inside a child's run, real models choosing to delegate.
- `set_auto_compaction` / `set_auto_retry` / `cycle_model` writing settings.json (source only; `set_steering_mode` was observed).
