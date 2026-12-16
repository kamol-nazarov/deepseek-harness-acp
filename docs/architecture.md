[← Back to Documentation Hub](README.md) · [User Guide](guide.md)

# Architecture & ACP Protocol Reference

Technical overview of **DeepSeek Harness ACP** (`v0.0.101`), its ACP v2/v1 protocol surface, internal modules, and offline verification suite.

## Contents

- [ACP v2 vs. v1 Protocol Coverage](#acp-v2-vs-v1-protocol-coverage)
- [Internal Architecture](#internal-architecture)
- [Testing & Verification](#testing--verification)

---

## ACP v2 vs. v1 Protocol Coverage

The adapter registers all 14 v2 requests and the `session/cancel` notification defined in `@agentclientprotocol/sdk@2.15.0`'s `AGENT_METHODS`, while retaining a complete v1 fallback on the same stdio entry point. Unsupported methods remain unregistered (`-32601`).

| Area | ACP v2 Preview | ACP v1 Fallback |
| --- | --- | --- |
| **Initialization** | `info`, nested session capabilities, typed [configuration options](https://agentclientprotocol.com/protocol/v2/session-config-options) | `agentInfo`, `agentCapabilities`, Flash only |
| **Prompts** | Acknowledges insertion with `messageId`; streams text & reasoning; reports `running`, `requires_action`, `idle` + stop reason; queues overlapping prompts in order | Streams text & reasoning; returns stop reason at completion; rejects concurrent prompts |
| **Tools** | `tool_call_update` creates/updates cards with terminal references; content chunks carry output and diffs | `tool_call` followed by status and text updates |
| **Permissions** | Native permission presets, tool approvals, one-turn full-access confirmation, separate plan review | Native approval with v1 tool card |
| **Teamwork** | Boolean `teamwork` option, shared task board, ACP child sessions, individual & whole-team cancellation | Disabled |
| **Questions** | Native `ask_user_question` via `elicitation/create` for clients supporting forms | Disabled |
| **Account** | `auth/status`, `auth/status_update`, opt-in browser sign-in/sign-out (`DSH_ACP_ACCOUNT_AUTH=1`) | Account-only billing guard |
| **Session Lifecycle** | `session/list`, `session/resume` + history replay, `session/set_title`, `session/delete`, prompt retries, cancel, ordered close | New, prompt, cancel, close |
| **File Changes** | Structured absolute paths + bounded Git patches from `write`, `edit`, and `apply_patch` | Text only |
| **Shell & Terminals** | Agent-owned terminal updates, base64 output, exit status, background tracking, `tool_call/cancel` & `terminal/cancel` | Text only |
| **Plans** | Markdown plan review and todo-list updates | Disabled |
| **Client MCP** | Stdio and streamable HTTP via Harness's native MCP manager (resume replaces the server list) | Skipped (reports count in `_meta["deepseek-harness-acp/ignoredMcpServers"]`) |

- **ACP v1 limitations:** Accepts text and resource links only; rejects `additionalDirectories` and `systemPrompt`; exposes no account endpoints.
- **Terminal ownership:** The agent owns all v2 terminals — clients display output and can cancel live commands, but cannot create terminals or write to stdin.

---

## Internal Architecture

### Entry Point & Protocol Routing

- [`src/cli.js`](../src/cli.js) — Entry point. When invoked with no arguments, connects newline-delimited JSON-RPC over stdio (64 MiB wire frame ceiling so oversized prompts receive structured `-32602` errors instead of dropping the connection). When invoked with CLI flags (`--print-config`, `--version`, `--help`), delegates to [`src/cli-info.js`](../src/cli-info.js); `--doctor` runs the read-only health checks in [`src/doctor.js`](../src/doctor.js).
- [`src/log.js`](../src/log.js) — Opt-in JSON Lines diagnostics log (`DSH_ACP_LOG`). Off by default, never writes to stdout, redacts credential-like strings and fields, rotates at 5 MiB. Workers inherit it and also pipe their stderr there, so generic client errors keep a private, local explanation.
- [`src/agent.js`](../src/agent.js) — Uses `@agentclientprotocol/sdk`'s `agentProtocolRouter` to route v2 clients to [`src/v2/agent.js`](../src/v2/agent.js) and v1 clients to the built-in v1 handler.
- [`src/installation.js`](../src/installation.js) — Resolves the globally installed `@deepseek-ai/dsh` (or `DSH_ACP_ROOT`), accepts `0.3.0-rc.2` through `0.3.x` (or any build with `DSH_ACP_ALLOW_UNTESTED_DSH=1`), verifies that the adapter's internal Harness packages resolve from that install, and reports specific client-safe errors when no candidate qualifies.

### Workers, Events & Replay

- [`src/worker.js`](../src/worker.js) & [`src/v2/worker.js`](../src/v2/worker.js) — Boot Harness's `sdk` profile per active workspace over an ordered private IPC pipe.
  - Prompt admission waits for native `user/message` insertion to acknowledge a v2 `messageId`, and waits for `session/wait` and `turn/end` to settle the turn.
  - The v2 plugin appends bounded display metadata via ignorable plugin records: text tool output capped at 32,768 UTF-16 code units, live terminal display at 64 KiB, and rendered patches at 128 Ki UTF-16 code units (falling back to paths/operations for huge diffs).
- [`src/v2/session.js`](../src/v2/session.js) — Reconstructs history from Harness on `session/resume` with `replayFrom: { type: "start" }`, emits `replay_complete`, current state, and session info, and never re-executes past tools or approvals. Omitting `replayFrom` reattaches live background terminals and current state without replaying history.

### Storage, Locks & Concurrency

- [`src/v2/store.js`](../src/v2/store.js) — Local SQLite index (`node:sqlite`) under `<DSH_HOME>/deepseek-harness-acp/index.sqlite`. Tracks workspace paths, extra folders, titles, timestamps, settings, ownership, hashed retry keys, message IDs, layout metadata, and deleted session IDs. Discovery probes that never send a prompt leave no entry; explicit `session/close` preserves even empty sessions.
- [`src/v2/owner.js`](../src/v2/owner.js) — Enforces single-process ownership per session using reusable `owner-N.sqlite` lock files beside the index, recovering safely from crashes even when Windows reuses PIDs.

### Media, MCP & Security Boundaries

- [`src/v2/content.js`](../src/v2/content.js), [`src/v2/images.js`](../src/v2/images.js), [`src/v2/audio.js`](../src/v2/audio.js) — Validate attachments as a whole before queuing. Harness stores images natively (replay loads up to 64 MiB newest-first, showing `[Image unavailable]` for older ones); audio clips replay as transcripts. Leading `/word` tokens inside embedded files or transcripts never trigger Harness skills.
- **Client MCP:** Headers and env vars are passed to the private worker over IPC and kept out of the SQLite index, command lines, errors, and replay. Stdio servers require absolute executable paths; SSE and credential templates are unsupported.
- [`src/v2/auth.js`](../src/v2/auth.js) & [`src/v2/auth/web-billing.js`](../src/v2/auth/web-billing.js) — Run account checks and optional browser sign-in in an isolated Harness helper process that returns no secrets, enforce the account-only billing latch, and pin automatic web search/fetch billing to the signed-in account.
- **Per-launch overlays:** Disable Harness scheduling by default and keep delegation disabled unless **Agent teamwork** ([`src/v2/teamwork.js`](../src/v2/teamwork.js)) is enabled for the session. Raw provider diagnostics are stripped from ACP RPC errors.

---

## Testing & Verification

### Automated Offline Suite

The repository ships with **235 automated tests** across 30 test files (`test/*.test.js`), executed through [`scripts/offline-tests.js`](../scripts/offline-tests.js):

- **Strict isolation:** Every test process runs in a disposable Harness home (`~/.cache/deepseek-harness-acp-tests` on Windows, `/var/tmp` on Unix) with all live DeepSeek routes disabled and a non-routable proxy set, ensuring zero accidental network requests, credit spend, or personal profile mutation.
- **Real Harness plugins + scripted models:** Exercises actual Harness SDK plugins, file edits/diffs, PowerShell/shell execution and cancellation, loopback HTTP and local stdio MCP servers, SQLite index migrations and concurrent ownership locks, billing guards, teamwork delegation, interactive questions, and local audio transcription.
- **Audio tests:** Tests requiring `ffmpeg`, a local Whisper model (`DSH_ACP_WHISPER_MODEL`), or Windows speech voices skip automatically when unavailable.

### Live T3 Code Verification

Prior to packaging **`v0.0.100`**, end-to-end compatibility was verified against **T3 Code Nightly** (`0.1.17-nightly.20261214.6214` and `0.1.17-nightly.20261214.6235`) on Windows x64 with Node `24.24.0`, `@deepseek-ai/dsh@0.3.0-rc.2`, and `@agentclientprotocol/sdk@2.15.0`:

- Verified live ACP v2 streaming (text + reasoning), native file reads, interactive `ask_user_question` forms, image + Whisper WAV attachments in one prompt, **Harness permissions** presets, **Agent teamwork** delegation with shared task board and child sessions, and clean turn cancellation.
- Verified provider probe speed (immediate empty `available_commands_update`), terminal reference association and reattachment, permission escalation notices, and clean `npm ci` installs.
