# Updating pi

Re-check after every pi update: the facts in [AGENTS.md](AGENTS.md), the comments that name a pi version (`grep -rn "pi 1\.\|pi-coding-agent 1\." src pi-extensions`), and the network table below. Then change the version in AGENTS.md and those comments.

## Network with `PI_OFFLINE=1`

| Host | Code in pi | When |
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
| `mcp.exa.ai` | pi-extensions/web.ts (ours) | Only when the model calls `web_search` or `web_fetch`. |

How it was checked: the hosts were collected from pi's dist source, then a preload hook that logs `net.Socket.connect`, `tls.connect` and `dns.lookup` through startup, prompts, retries, compaction, switch and fork; it showed only connections to the fake model server.

pi writes under `PI_CODING_AGENT_DIR`, into `--session-dir`, and `os.tmpdir()/pi-*` for truncated tool output.

## Not verified yet

- Windows and Linux behavior of pi itself; Git Bash `shellPath`.
- Real OpenCode responses, and the streaming shapes of `openai-responses`, `anthropic-messages` and `google-generative-ai` (only `openai-completions` ran).
- Overflow-recovery compaction, `summarization_retry_*`, a failed `auto_retry_end`, `extension_error`, image prompts.
- Calls from codemode scripts reaching the extensions' `tool_call` handlers.
- `set_auto_compaction`, `set_auto_retry` and `cycle_model` writing settings.json (read in source; `set_steering_mode` was observed).
- Subagents: a note to an idle parent with `triggerTurn: false`, `codemode` in a child's tools, `maxTurns`, the limit of 10 running, an exception inside a child's run.
