# nullcode

A desktop coding agent: an app over the [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent). Bring an API key, or point it at a local model (llama.cpp, Ollama, LM Studio). No telemetry, no background requests.

![nullcode: sessions, chat and the changes panel](docs/screenshot.png)

## Install

Download from the [latest release](https://github.com/savvyer/nullcode/releases/latest):

| System | File | Notes |
|---|---|---|
| macOS (Apple silicon) | `.dmg` | Not notarized: open it once, then allow it in System Settings → Privacy & Security. |
| Windows (x64) | `.exe` | Unsigned, so SmartScreen warns. Needs [Git for Windows](https://git-scm.com/download/win). |
| Linux (x64, arm64) | `.deb`, `.rpm`, `.tar.gz` | |

Then add a key or a local server in Settings → Providers. [Docker](https://docs.docker.com/get-started/get-docker/) is only needed for the sandbox.

## Build from source

Needs Node 24 and pnpm 12.

```sh
pnpm install
pnpm fetch-tools   # fd, rg and the voice input model
pnpm start         # build and launch
pnpm package       # release files for this machine, in dist/
```

For development: `pnpm dev` (watch mode) and `pnpm gate` (every check CI runs).

## Docs

- [AGENTS.md](AGENTS.md): rules for contributors and coding agents.

## License

[MIT](LICENSE). Voice input uses [tinyasr](https://github.com/dkaraush/tinyasr) (Apache 2.0) and [Silero VAD](https://github.com/snakers4/silero-vad) (MIT).
