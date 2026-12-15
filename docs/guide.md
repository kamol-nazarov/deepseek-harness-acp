[← Back to Documentation Hub](README.md) · [Quick Start](../README.md)

# User Guide

Detailed guide to using **DeepSeek Harness ACP** in T3 Code and other ACP v2 clients.

## Contents

- [Harness Permissions](#harness-permissions)
- [Agent Teamwork](#agent-teamwork)
- [Plan Mode & Interactive Questions](#plan-mode--interactive-questions)
- [What T3 Code Passes On](#what-t3-code-passes-on)
- [Attachments](#attachments)
- [Extra Workspace Folders](#extra-workspace-folders)
- [System Prompts](#system-prompts)
- [Session Titles & Deletion](#session-titles--deletion)
- [Stopping & Cancelling Work](#stopping--cancelling-work)
- [Account & Billing Safeguards](#account--billing-safeguards)

---

## Harness Permissions

**Harness permissions** controls Harness's native sandbox and approval preset for the current session. It sits alongside **Mode** in T3 Code's picker and is separate from T3's own approval policy (such as **Supervised** or **Full access**), which controls how T3 answers incoming approval dialogs. Even when T3 auto-approves requests, Harness's native sandbox still enforces its own restrictions.

| Preset | Behavior |
| --- | --- |
| **Harness default** | Uses the Harness profile's default preset. Leaves profile files and OS folder permissions untouched. |
| **Read-only** | Asks before writes. Pair with **Supervised** in T3 to review requests yourself. Harness read tools can read outside the workspace. |
| **Workspace write** | Allows edits inside the workspace and writable extra folders. Wider access still asks for approval (Windows shell commands may also request wider access if the native sandbox cannot bind the workspace). |
| **Full access** | Disables the native sandbox. Before submitting each unrestricted prompt, the adapter asks T3 for a one-turn confirmation. A refusal leaves the prompt unsubmitted. |

- Change presets between turns.
- The selected preset persists across restarts in the Harness session log and is re-checked on reconnect.
- If a custom Harness profile removes or redefines a preset, the adapter withholds that choice when starting the worker.

---

## Agent Teamwork

Enable **Agent teamwork** before sending work that benefits from parallel delegation. Harness decides when to delegate (to test it explicitly, ask the lead to create a shared task, assign a teammate to inspect a file, and mark the task done).

- The lead can spawn fresh or forked teammates, exchange messages, list/wait/interrupt teammates, and manage shared tasks.
- T3 receives shared board updates with owners and progress. Each local [ACP child session](https://agentclientprotocol.com/protocol/v2/subagents) reports its assignment, status, and final reply.
- Child sessions share the same checkout (no separate worktrees), inherit the lead's sandbox, extra folders, and system instructions, and cannot grant themselves wider permissions.
- The toggle is saved per session. Change it while idle after background commands finish:
  - Turning it **off** removes delegation tools and hides the task board.
  - Turning it **on** restores existing tasks without re-running them.
- Replaying a session restores the task board and child outcomes without replaying internal child transcripts as duplicate user messages.

> More active teammates increase token usage.

---

## Plan Mode & Interactive Questions

### Plan mode

Plan mode guides the model using Harness's native plan controller. Switching between `default` and `plan` never changes your **Harness permissions** preset. When Harness finishes drafting a plan, it opens a plan review dialog where you can approve implementation or keep planning.

When Harness asks for tool approval, T3 can allow once, reject once, or dismiss. Unknown selections, stale responses, and disconnected dialogs grant nothing.

### Interactive questions

When a client advertises `elicitation.form`, Harness's native `ask_user_question` tool renders through the client's [ACP form](https://agentclientprotocol.com/protocol/v2/elicitation) dialog:

- Supports single-select, multi-select, and free-text answers (blank fields skip a question).
- Waits until answered or dismissed (no timeout).
- Forms can never grant permissions or approve a plan.
- **Never enter passwords, API keys, or secrets in question dialogs.** The adapter includes a keyword/link filter for sensitive phrasing, but it is defense-in-depth and not a substitute for keeping secrets out of prompts.

---

## What T3 Code Passes On

Verified against T3 Code Nightly builds `0.1.17-nightly.20261214.6214` and `0.1.17-nightly.20261214.6235` (other builds may differ):

- **Forwarded by T3:**
  - Image attachments (when advertised).
  - `.wav` audio attachments up to 10 MiB total per prompt (when audio is advertised — roughly 1 minute of CD-quality WAV).
  - Interactive questions via T3's question dialog.
  - Extra workspace folders and `session/delete` requests.
  - Saved attachment paths inside prompt text (any other file type or WAV above T3's limit reaches the model as a file path).
- **Available to other ACP v2 clients (not sent by those T3 builds):**
  - `session/set_title`, `tool_call/cancel`, `terminal/cancel`, `auth/status`, and `systemPrompt`.
- **Slash commands:** The adapter exposes no ACP slash commands and returns an empty command list so T3's provider probe finishes immediately.
- **Permission dialogs in T3:** T3 auto-grants read/search requests once; switch T3 to **Supervised** to review file edits and shell commands manually. For sandbox escalations, the adapter emits a separate notice with the requested scope and reason before the approval dialog. Full-access turns also include a warning notice.
- **Minor UI quirks:** A single file can appear under both its relative and absolute paths; multi-select forms may display **Other** as a separate question; if a prior session is locked by another process or deleted, T3 may open a fresh session for the thread.

---

## Attachments

ACP v2 prompts accept these [content types](https://agentclientprotocol.com/protocol/v2/content) alongside text:

| Content | Accepted Formats | Limits |
| --- | --- | --- |
| **Images** | PNG, JPEG, WebP, GIF (inline base64, **Flash only**) | Up to 20 per prompt; max 64 MP and 65,535 px per side |
| **Embedded files** | UTF-8 text or supported image formats | 1 MiB of text per prompt (embedded images count toward image limits) |
| **Audio** | WAV, MP3, M4A, AAC, Ogg, WebM, FLAC (transcribed locally) | Up to 5 minutes per clip; 3 minutes max processing |
| **Resource links** | Any URI (passed to the model as label + URI) | No separate limit |

- **Combined budget:** Images and audio share a **20 MiB** decoded limit per prompt. Keep the full encoded prompt under **32 MiB** (64 KiB is reserved for framing; wire frames over 64 MiB close the connection).
- **DeepSeek V4 Pro is text-only:** It rejects images (including queued prompts with images if you switch to Pro mid-queue), while still accepting links, embedded text, and audio transcripts.
- **Validation:** Corrupted media, MIME/signature mismatches, and unsupported formats return clear errors. Animated images pass only their first frame. The adapter never fetches or opens resource URIs.
- **Audio:** Voice clips are transcribed locally on your machine using `ffmpeg` + `whisper.cpp` (or Windows speech recognition as a fallback) and sent to the model as text. See the **[Audio Transcription Guide](audio.md)** for setup, Whisper models, accuracy, and privacy details.

---

## Extra Workspace Folders

[`additionalDirectories`](https://agentclientprotocol.com/protocol/v2/session-setup#additional-workspace-roots) attaches existing absolute directories to a new or resumed session:

- Relative paths remain anchored to the primary workspace.
- Harness also respects `AGENTS.md` and similar instruction files inside extra folders.
- Your active **Harness permissions** apply to extra folders:
  - `workspace-write`: file tools edit extra folders without prompting.
  - `read-only`: every write requires approval.
  - Windows shell commands can read extra folders, but require approval to write in them.
- Harness does not restrict reads to the workspace, so omitting a folder does not hide it from read tools.
- Each `session/resume` replaces the entire list (omitting it removes all extra folders). Running processes keep the permissions they started with; folder existence and symlink targets are re-verified before each model request.

---

## System Prompts

[`systemPrompt`](https://agentclientprotocol.com/protocol/v2/session-setup#system-prompt) accepts text blocks in two modes:

| Mode | Effect |
| --- | --- |
| `append` | Adds your text after Harness's built-in instructions. |
| `override` | Places your text first and replaces Harness's default identity/persona while preserving plan mode rules, tool/MCP instructions, `AGENTS.md`, user personas configured in Harness, available tools, and permissions. |

- Re-send `systemPrompt` on every `session/resume`; resuming without it restores Harness defaults.
- Refused if you have configured a `complete` system prompt inside Harness itself, or if non-text blocks / unknown modes are sent.
- System prompt text is excluded from ACP replay and the adapter's SQLite index (Harness retains it in its own session log).

---

## Session Titles & Deletion

- **Rename (`session/set_title`):** Renames an open or saved session (up to 80 bytes following Harness rules). Persists across restarts and overrides generated titles. When also renamed in `dsh web`, the newer user-chosen title wins.
- **Delete (`session/delete`):** Stops active work and permanently removes the session from the adapter's list so ACP clients can no longer list or resume it. **Deletion applies only to the adapter** — Harness retains its own logs/images and conversations may still appear in `dsh web`.
- Both requests are rejected if another adapter process currently holds the session open.

---

## Stopping & Cancelling Work

| Request | Stops | Keeps Running |
| --- | --- | --- |
| `session/cancel` (lead) | Current turn, teammates, active transcription, and queued prompts | Background commands in an ordinary session that stops cleanly |
| `session/cancel` (child) | That teammate's active work (when child advertises `cancel`) | Lead and independent teammates |
| `tool_call/cancel` | One running foreground `pwsh` or `bash` command | The turn and all other commands |
| `terminal/cancel` | One live foreground or background command | The turn and all other commands |
| `session/close` | All work in the session | Nothing |

- Only shell commands can be [cancelled individually](https://agentclientprotocol.com/protocol/v2/tool-calls#cancelling-tool-calls); file edits, searches, and MCP calls cancel with the turn.
- Cancellation is asynchronous — wait for the final tool/turn status. Commands that finish before cancellation takes effect remain `completed` or `failed`, and partial side effects stay on disk.
- If a turn does not stop within 5 seconds, the adapter terminates that session's Harness worker (ending its background commands too).
- When **Agent teamwork** is enabled, cancelling a submitted lead turn tears down the worker cleanly; the next prompt reopens the session in a fresh worker.

---

## Account & Billing Safeguards

Harness bills a signed-in DeepSeek account when present, and falls back to a saved DeepSeek API key otherwise. To prevent unexpected API key charges:

- **Account-only latch:** Once the adapter uses or signs out a DeepSeek account, it marks the Harness home **account-only**. If the account is later signed out, model requests stop with a sign-in error instead of silently billing an API key. To explicitly allow API key billing again, set `DSH_ACP_ALLOW_API_KEY=1` or delete the `account-only` marker in the adapter's folder under your Harness home.
- **No silent retry on API key:** Failed model requests are never retried on an API key.
- **Web search/fetch billing pin:** In an account worker, [src/v2/auth/web-billing.js](../src/v2/auth/web-billing.js) pins automatic web search and fetch billing to the account in memory and disables the default legacy key fallback without modifying your saved Harness config. (Explicit key billing, custom endpoints/credential references, or `DSH_ACP_ALLOW_API_KEY=1` still permit key charges.)
- **Account status (`auth/status`):** Reports whether an account or API key is configured and which route will be used — never exposing keys, tokens, names, or email addresses. Slow checks respond `unknown` first and follow up via `auth/status_update`.
- **Optional ACP sign-in (`DSH_ACP_ACCOUNT_AUTH=1`):** Off by default (`dsh web` works without it). When enabled on clients supporting URL prompts (outside SSH), exposes `auth/login` and `auth/logout` backed by Harness's own browser sign-in flow, and checks route readiness before session creation/resume (returning `-32000` when definitely signed out with no permitted key so the client can prompt sign-in).
