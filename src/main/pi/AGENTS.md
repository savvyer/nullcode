# pi integration

- Extend pi with extensions (`pi-package/extensions/`); never reimplement what it does.
- The reference is pi's own docs in `node_modules/@earendil-works/pi-coding-agent/docs/`. They change with pi's version, so nothing they state is repeated here.
- Skills and context files come only from the project (up to its repository's top) and the agent dir, never from shared home folders: `skills` in src/main/settings.ts and src/main/project-files.ts. A pi update may add a place it reads.
- pi may run in a container (src/main/sandbox/): the main process keeps the host's paths, so a path given to pi goes through `guestPath` and one pi reports through `hostPath`; nothing else of the host (environment, programs, loopback) is there.
- Below is what they omit and more than one place in the code depends on, checked on pi 1.11.0 (test/pi*.test.ts). The reason for one place is a comment at that place.
- On a pi update re-check the list below and the comments that name a pi version (`grep -rn "pi 1\." src pi-package`). A network connection to anything but the model server fails test/pi-host.test.ts.

## What pi's docs omit

- There is no cwd flag. A new session takes the process cwd; a resumed one runs in the cwd of its file header, which cannot change once the file exists. The file is written only after the first user or assistant message; until then `get_state.sessionFile` names the future path.
- pi reports realpaths (its cwd is `process.cwd()`: `/private/var/…` for `/var/…` on macOS) in `get_state`, session headers and tool paths: keep userData, project folders and worktrees as realpaths.
- RPC has no trust prompt: without `--approve` a project's `.pi/` resources are silently ignored.
- Tool subprocesses inherit pi's environment at spawn, so keys leave `process.env` once pi runs (pi-package/extensions/runtime-env.ts).
- pi re-imports extensions for every runtime it builds (`new_session`, `switch_session`, `fork`, `clone`): state that must live as long as the process goes on `globalThis`.
- No event announces that those four commands replaced the session: call `get_state` after each.
- settings.json and models.json are read only when a runtime is created (startup and those four commands). `set_steering_mode`, `set_follow_up_mode`, `set_auto_compaction` and `set_auto_retry` write the global settings.json themselves, merging keys.
- `message_update` carries deltas only, and a block's `*_end` may arrive after later blocks started: key blocks by `contentIndex`.
- A `prompt` answered `success: false` emits no events. Without a key that answer starts with `No API key found for`; a key added later needs a new process.
- An unknown `/command` sent with `prompt` is not an error: the model gets it as text. Extension commands therefore register unconditionally; only tools depend on settings.
- Extension commands run while a turn streams, and a handler's `ctx.ui.notify` line is written before the `handled` response line. nullcode's request/reply channel to its extensions rests on this (src/shared/extension-rpc.ts).
- `fork` and `clone` copy the session name.
- Built-in models cannot be removed through models.json: filter in the UI.
- nullcode replaces pi's default system prompt (pi-package/extensions/prompt.ts): with a `customPrompt` pi renders no `tools`, `rules` or `docs` section, and the `rules` section is rebuilt from the tools' guidelines. Compare with pi's `buildSystemPromptSections` and `buildRules`: a section or rule pi adds there is otherwise lost.
- The declared (active) tools are recorded in the transcript, and a resumed, forked or cloned session gets back what its branch declared. Not with a tool allowlist (`--tools a,b`, SDK `tools: [...]`): there nothing is restored, and every listed tool is declared again whenever a tool registers. A list of only `+name`/`-name` entries is not an allowlist.
- Within a run the prompt follows only the active tools (their snippets and guidelines). Sections and guidelines set in `before_agent_start` stay as that handler left them until the next run.
- A tool called from a codemode script leaves no message of its own in the transcript: the script's result has only a bounded `nestedCalls` record (name, arguments, status, duration, error; no output). Its live `tool_execution_*` events carry `parentToolCallId`. What must outlive the run goes in an entry of the extension's own.
- pi's queue holds a message as the `input` handlers left it, and sending it again runs them again: a handler must leave its own output unchanged.
- The tool declarations and the system prompt lead every request, so any change to them costs a prompt cache miss: keep both as the session first got them, except for what a tool call must add.
