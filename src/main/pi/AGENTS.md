# pi integration

- pi is the engine: never reimplement what pi does; extend it with pi extensions (`pi-extensions/`).
- The reference is pi's own docs in `node_modules/@earendil-works/pi-coding-agent/docs/` (`rpc.md`, `rpc-commands.md`, `json.md`, `session-format.md`, `settings.md`, `models-configuration.md`, `extensions.md`). This file holds only what they do not say and several places in the code depend on; the reason for one place is a comment at that place.
- Everything below was checked on pi 1.6.0 with real `--mode rpc` runs against a local fake model server (test/pi*.test.ts), unless listed under "Not verified". On a pi update re-check it, the network table first.

## Launch

- The agent dir comes only from `PI_CODING_AGENT_DIR`; `--agent-dir` does not exist and aborts startup. Without the variable even `pi --help` writes `~/.pi/agent/`.
- Always pass `--model`: `OPENCODE_API_KEY` also authorizes OpenCode Zen, and pi otherwise picks a Zen model. With `--session`, `--model` wins over the model stored in the session, so pass the session's last model.
- Always pass `--session-dir`: pi reads `sessionDir` from the project's `.pi/settings.json` before trust is decided, and `--no-approve` does not stop that.
- There is no cwd flag. A new session takes the process cwd; a resumed one runs in the cwd of its file header, which cannot change once the file exists. The file is written only after the first user or assistant message; until then `get_state.sessionFile` names the future path.
- RPC has no trust prompt: without `--approve` a project's `.pi/` resources are silently ignored.
- `PI_TELEMETRY=0`: otherwise every OpenCode request carries `x-opencode-client: pi`.
- pi reads `$HOME/.agents/skills/` from the real `HOME` even with the agent dir set.
- Tool subprocesses inherit pi's whole environment, read at spawn time, so keys must leave `process.env` once pi runs (pi-extensions/runtime-env.ts). Rejected: `--api-key` (visible in `ps`), auth.json (a file), stripping per command with the bash tool's `spawnHook` (misses the RPC `bash` command, codemode and pi's other spawners).
- pi re-imports extensions for every runtime it builds (`new_session`, `switch_session`, `fork`, `clone`): module state is lost, so state that must live as long as the process goes on `globalThis`.

## Protocol

- No event announces that `new_session`, `switch_session`, `fork` or `clone` replaced the session: call `get_state` after each.
- settings.json and models.json are read only when a runtime is created (startup and those four commands). `set_steering_mode`, `set_follow_up_mode`, `set_auto_compaction` and `set_auto_retry` write the global settings.json themselves, merging keys.
- `agent_end` ends one run; the session is idle only at `agent_settled`. A `prompt` answered `success: false` emits no events at all.
- `message_update` carries deltas only, and a block's `*_end` may arrive after later blocks started: key blocks by `contentIndex`.
- An unknown `/command` sent with `prompt` is not an error: the model gets it as text. Extension commands therefore register unconditionally; only tools depend on settings.
- Extension commands run while a turn streams, and a handler's `ctx.ui.notify` line is written before the `handled` response line. nullcode's request/reply channel to its extensions rests on this (src/shared/extension-rpc.ts).
- `fork` takes only a user message entry. Branching at an assistant message is `fork` of the next user message, or `clone` when it is the last. Both copy the session name.
- Without a key, `prompt` fails with `No API key found for …` and no events; a key added later needs a new process.
- `write` results carry no diff and no previous content (`edit` results do): pi-extensions/checkpoints.ts records the old content. Changes made through `bash` are not recorded.
- There is no RPC command that lists sessions: src/main/sessions/parse.ts reads the files as pi's `SessionManager.list` does.
- models.json: a provider-level `baseUrl` moves every model of the provider whatever its API, so set it per model. A `models[]` entry that replaces a built-in id loses the built-in `compat`; use `modelOverrides` for built-in ids. Built-ins cannot be removed; filter in the UI.

## Network with `PI_OFFLINE=1`

| Host | Code | When |
|---|---|---|
| Model provider (`opencode.ai/inference/go/…`, a models.json `baseUrl`, other pi-ai providers) | pi-ai | Prompts, compaction, the title request of a session's first prompt (pi-extensions/titles.ts). |
| `pi.dev/api/models/providers/*` | `core/remote-catalog-provider.js`, `main.js` | Off: `modelNetworkEnabled = PI_OFFLINE === undefined`. |
| `openrouter.ai/api/v1/models/user` | pi-ai `providers/openrouter.js` | Off: only through a model refresh with network allowed. |
| `pi.dev/api/latest-version` | `utils/version-check.js` | Off; interactive mode and `pi update` only. |
| `pi.dev/api/report-install` | `modes/interactive/interactive-mode.js` | Interactive mode only. |
| `github.com/{sharkdp/fd,BurntSushi/ripgrep}/releases` | `utils/tools-manager.js` | Off. |
| `pi.dev/api/installer/releases`, npm, git | `package-manager-cli.js`, `core/package-manager.js` | `pi install`/`update` only. |
| `radius.pi.dev`, `pi.dev/session/`, GitHub gist | bug report, `/share`, login | Interactive commands only. |
| `pi.dev/oauth`, MCP server URLs | `extensions/mcp` | Not loaded (`--no-extensions`). |
| `huggingface.co`, llama.cpp router | `extensions/llama` | Not loaded (`--no-extensions`). |
| `mcp.exa.ai` | pi-extensions/web.ts | Only when the model calls `web_search` or `web_fetch`. |

Check: a preload hook that logs `net.Socket.connect`, `tls.connect` and `dns.lookup` through startup, prompts, retries, compaction, switch and fork showed only connections to the fake server.

pi writes under `PI_CODING_AGENT_DIR`, into `--session-dir`, and `os.tmpdir()/pi-*` for truncated tool output.

## Not verified

- Windows and Linux behavior of pi itself; Git Bash `shellPath`.
- Real OpenCode responses, and the streaming shapes of `openai-responses`, `anthropic-messages` and `google-generative-ai` (only `openai-completions` ran).
- Overflow-recovery compaction, `summarization_retry_*`, a failed `auto_retry_end`, `extension_error`, image prompts.
- Calls from codemode scripts reaching the extensions' `tool_call` handlers.
- `set_auto_compaction`, `set_auto_retry` and `cycle_model` writing settings.json (read in source; `set_steering_mode` was observed).
- Subagents: a note to an idle parent with `triggerTurn: false`, `codemode` in a child's tools, `maxTurns`, the limit of 10 running, an exception inside a child's run.
