<img src="assets/icon.svg" width="64" height="64" alt="DeepSeek Harness ACP">

# DeepSeek Harness ACP

[![Release](https://img.shields.io/badge/release-v0.0.101-0891b2)](https://github.com/kamol-nazarov/deepseek-harness-acp/releases/tag/v0.0.101)
[![Protocol](https://img.shields.io/badge/ACP-v2%20preview%20%2B%20v1-0891b2)](https://agentclientprotocol.com/protocol/v2/initialization)
[![DeepSeek Harness](https://img.shields.io/badge/dsh-0.3.0--rc.2-0891b2)](https://www.npmjs.com/package/@deepseek-ai/dsh)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Run **DeepSeek Harness (`0.3.0-rc.2`)** inside **T3 Code** (and any other ACP client) over newline-delimited JSON-RPC on stdio.

The adapter negotiates [ACP v2 preview](https://agentclientprotocol.com/protocol/v2/initialization) automatically and keeps [ACP v1](https://agentclientprotocol.com/protocol/v1/initialization) available on the same command.

### Highlights

- **Models & reasoning:** **DeepSeek V4.1 Flash** (default, with image support) and text-only **DeepSeek V4 Pro**, plus four native reasoning levels (`off`, `low`, `high`, `max`).
- **Native Harness workflows:** Native **Plan mode** with interactive plan review, per-session **Harness permissions**, opt-in **Agent teamwork** with a shared task board and child sessions, and interactive questions (`elicitation/create`).
- **Rich context & offline audio:** Inline images (Flash), embedded text files, resource links, extra workspace folders, custom system prompts, and local offline voice transcription via `ffmpeg` + `whisper.cpp` (or Windows speech recognition).
- **Full session & tool control:** Session listing, resume with history replay, titles, soft delete, structured file diffs, agent-owned terminals, individual shell command cancellation, and client MCP servers (stdio + streamable HTTP).
- **Billing safeguards:** Account-only billing guard prevents unexpected API key fallback after signing in with a DeepSeek account.

---

## Quick Start (T3 Code)

### Prerequisites

- **Node.js `^24.22.3 || >=26.13.1`** — on Windows x64, a local Node `24.24.0` runtime is installed automatically via `optionalDependencies`, even if your global Node is older.
- **DeepSeek Harness `0.3.0-rc.2` or any later `0.3.x` build** — tested against `0.3.0-rc.2`; the adapter verifies internal Harness package contracts at startup (set `DSH_ACP_ALLOW_UNTESTED_DSH=1` to try another release).

### 1. Install DeepSeek Harness and the adapter

**Option A — One-line global install (easiest)**

macOS / Linux:

```bash
npm install -g @deepseek-ai/dsh@0.3.0-rc.2 https://github.com/kamol-nazarov/deepseek-harness-acp/releases/download/v0.0.101/deepseek-harness-acp-0.0.101.tgz
```

Windows (PowerShell):

```powershell
npm.cmd install -g @deepseek-ai/dsh@0.3.0-rc.2 https://github.com/kamol-nazarov/deepseek-harness-acp/releases/download/v0.0.101/deepseek-harness-acp-0.0.101.tgz
```

**Option B — Clone from source**

```bash
npm install -g @deepseek-ai/dsh@0.3.0-rc.2
git clone https://github.com/kamol-nazarov/deepseek-harness-acp.git
cd deepseek-harness-acp
npm ci
```

*(On Windows PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.)*

### 2. Print your T3 Code config & verify setup

```bash
deepseek-harness-acp --print-config
```

*(From a source checkout, run `node src/cli.js --print-config`.)*

This checks your Node runtime and `@deepseek-ai/dsh@0.3.0-rc.2` installation and prints the exact **Executable** and **Arguments** paths for your machine.

### 3. Sign in to DeepSeek (once)

Run `dsh web` (or the PowerShell command printed by `--print-config` if your global Node on Windows is older than `24.22.3`). In the browser tab Harness opens, click **Sign in** or configure **Models → DeepSeek API**, then close `dsh web`.

> Keep credentials out of your T3 command, prompts, and repositories. Start a new T3 session after changing sign-in.

### 4. Add the Local ACP command in T3 Code

Open **Settings → Providers → Add provider → Show more → Local ACP command** and enter:

| Field | Value |
| --- | --- |
| **Display Name** | `DeepSeek Harness` |
| **Executable** | The `Executable` path printed by `--print-config` |
| **Arguments** | One row containing the `Arguments` path printed by `--print-config` |

Save, refresh **Settings → Providers**, start a new thread, and choose **DeepSeek Harness → DeepSeek V4.1 Flash**.

> Connect directly to Node (not `npx`) so `stdout` carries only newline-delimited JSON-RPC. Any other ACP v2/v1 client works over stdio the same way.

---

## T3 Code Controls

| Control | Choices | Behavior |
| --- | --- | --- |
| **Model** | `deepseek-flash` (default), `deepseek-v4-pro` | Switches the model for subsequent requests. Pro is text-only (no images). |
| **Reasoning** | `off`, `low`, `high` (default), `max` | Sets Harness's native reasoning effort. |
| **Mode** | `default`, `plan` | Uses Harness's plan controller with interactive plan review. |
| **Harness permissions** | `Harness default`, `Read-only`, `Workspace write`, `Full access` | Sets the native sandbox and approval preset for the current session. |
| **Agent teamwork** | `Off` (default), `On` | Enables native teammate delegation and a shared task board in the checkout. |

## Environment Variables

Optional environment settings (configured in T3 under the provider's **Environment** section). None holds a credential.

| Variable | Effect |
| --- | --- |
| `DSH_ACP_ROOT` | Absolute path to `@deepseek-ai/dsh`'s package folder (only needed for a custom global npm prefix). |
| `DSH_ACP_ALLOW_UNTESTED_DSH=1` | Allows an `@deepseek-ai/dsh` version outside the supported `0.3.x` range (the package contract check still runs). |
| `DSH_ACP_WHISPER_MODEL` | Absolute path to a local `whisper.cpp` model for [audio transcription](docs/audio.md). |
| `DSH_ACP_ALLOW_API_KEY=1` | Allows billing the API key saved in Harness after a DeepSeek account has been used. |
| `DSH_ACP_ACCOUNT_AUTH=1` | Exposes `auth/login` and `auth/logout` over ACP for clients that support URL prompts. |
| `DSH_ACP_LOG` | Absolute path to an opt-in, redacted diagnostics log (see [Troubleshooting](docs/troubleshooting.md)). Off by default. |

If something fails, run `deepseek-harness-acp --doctor` (or `node src/cli.js --doctor` from a source checkout). It checks Node, Harness, sign-in, worker startup, audio and logging without opening a session or calling the model.

---

## Documentation

All detailed guides live in [`docs/`](docs/README.md):

| Document | Description |
| --- | --- |
| [Documentation Hub](docs/README.md) | Overview and quick navigation for all guides |
| [User Guide](docs/guide.md) | Permissions, Agent teamwork, plan mode, questions, attachments, extra folders, system prompts, titles/deletion, cancellation, billing safeguards, and T3 client notes |
| [Audio Guide](docs/audio.md) | Offline voice transcription with `whisper.cpp` or Windows speech recognition, model hashes, formats, limits, errors, and privacy |
| [Architecture & Protocol](docs/architecture.md) | ACP v2 vs. v1 coverage matrix, internal components (router, workers, SQLite index, locks, MCP), and test/verification overview |
| [Troubleshooting](docs/troubleshooting.md) | Opt-in diagnostics log (`DSH_ACP_LOG`), `--doctor` checks, and what to attach to an issue |
| [Changelog](CHANGELOG.md) | Release history (`v0.0.101`) |
| [Contributing](CONTRIBUTING.md) | Local development setup, offline test isolation, and PR guidelines |

---

## Development & Testing

```bash
npm test                                  # Full offline isolated test suite
npm test -- test/v2-session.test.js       # Run a single test file
```

Tests run in a disposable offline Harness home via [scripts/offline-tests.js](scripts/offline-tests.js) using scripted models — never touching your real sign-in, history, or credits. See [CONTRIBUTING.md](CONTRIBUTING.md) for Windows PowerShell and Whisper test options.

## License

[MIT](LICENSE) © 2026 kamol-nazarov
