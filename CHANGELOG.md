# Changelog

All notable changes to **DeepSeek Harness ACP** are documented in this file.

## [0.0.101] - 2026-12-16

### Added

- **Opt-in diagnostics log:** set `DSH_ACP_LOG` to an absolute file path to record redacted JSON Lines diagnostics: adapter and worker lifecycle, real causes behind generic client errors, and Harness worker stderr. It is off by default, never writes to stdout, and rotates at 5 MiB. See [Troubleshooting](docs/troubleshooting.md).
- **`--doctor`:** read-only health check for Node, the Harness install, Harness home, billing latch, sign-in status, worker startup, audio, the session index and logging. It opens no session and calls no model.
- **Continuous integration:** GitHub Actions run the offline suite on Windows, macOS and Linux, plus a daily canary against `@deepseek-ai/dsh@next` to catch Harness contract changes before users upgrade.

### Changed

- **Harness version range instead of an exact pin:** the adapter accepts `@deepseek-ai/dsh` from `0.3.0-rc.2` through `0.3.x` and checks that every internal Harness package it loads still resolves. It keeps searching other install locations past an incompatible one, and errors now name the version found. Set `DSH_ACP_ALLOW_UNTESTED_DSH=1` to try a build outside the range.
- `--print-config` shows the installed Harness version and marks untested builds.
- The account sign-in helper reports the installed Harness version to DeepSeek instead of the tested one.

### Fixed

- A Windows-only test flake where rewriting the test credentials file failed with `EPERM` while the status helper still had it open.
- The offline test suite now passes on macOS and Linux (owner-only test credentials, resolved `/var/tmp` paths) and on Windows checkouts that sit on a different drive from the user profile.

## [0.0.100] - 2026-12-14

Initial public release.

### Highlights

- **ACP v2 preview + ACP v1 fallback** over newline-delimited JSON-RPC on stdio using `@agentclientprotocol/sdk@2.15.0` and `@deepseek-ai/dsh@0.3.0-rc.2`.
- **Models & reasoning controls:** **DeepSeek V4.1 Flash** (default, with image support) and **DeepSeek V4 Pro** (text-only), four native reasoning effort levels (`off`, `low`, `high`, `max`), and native **Plan mode** with interactive plan review and todo tracking.
- **Native permissions & safety:** Per-session **Harness permissions** selector (`Harness default`, `Read-only`, `Workspace write`, `Full access`) with one-turn full-access confirmation and escalation notices.
- **Agent teamwork:** Opt-in per-session teammate delegation with a shared task board, ACP child sessions, inherited permissions, and individual or full-team cancellation.
- **Rich attachments & local audio transcription:** Inline PNG/JPEG/WebP/GIF images (Flash), embedded UTF-8 text files, resource links, and offline voice transcription via `ffmpeg` + local `whisper.cpp` (or Windows speech recognition fallback).
- **Interactive questions & session lifecycle:** Native `ask_user_question` via ACP `elicitation/create` forms, extra workspace folders (`additionalDirectories`), `systemPrompt` (`append` / `override`), session listing, resume with replay, titles (`session/set_title`), soft deletion (`session/delete`), and individual shell command cancellation (`tool_call/cancel`, `terminal/cancel`).
- **Client MCP & billing safeguards:** Per-session stdio and streamable HTTP MCP servers, account-only billing guard (prevents unexpected API key fallback after account sign-in), `auth/status`, and optional ACP browser sign-in/sign-out (`DSH_ACP_ACCOUNT_AUTH=1`).
- **Easy T3 Code setup:** Added `--print-config` CLI flag to verify Node / Harness prerequisites and print exact copy-pasteable Local ACP settings for T3 Code.
