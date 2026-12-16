[← Back to Documentation Hub](README.md) · [User Guide](guide.md)

# Troubleshooting & Diagnostics

When a session fails, the adapter keeps the ACP client's error message short and private. Two opt-in tools help you see what actually happened: a JSON Lines log and `--doctor`.

## Contents

- [Enable Logging in T3 Code](#enable-logging-in-t3-code)
- [What Is Logged](#what-is-logged)
- [Run Doctor](#run-doctor)
- [Reading the Doctor Output](#reading-the-doctor-output)
- [Filing an Issue](#filing-an-issue)

---

## Enable Logging in T3 Code

1. Open **Settings → Providers** and edit your **DeepSeek Harness** provider.
2. Open the **Environment** section.
3. Add a row with the name `DSH_ACP_LOG` and an absolute path to a file, for example:

   | Name | Value |
   | --- | --- |
   | `DSH_ACP_LOG` | `C:\Users\you\.dsh\deepseek-harness-acp\adapter.log` |

4. Save the provider and start a new thread. The folder must already exist; the adapter creates the log file but never its parent folders.

Logging is only enabled when `DSH_ACP_LOG` is a fully qualified absolute path. Anything else is ignored. The file is created with owner-only permissions (`0600` on Unix-like systems), and the setting is inherited by the private Harness worker so worker stderr and control failures are included.

To turn logging off again, remove the row or start a new thread without the variable.

## What Is Logged

Each line is one JSON object:

```json
{"time":"2026-01-01T12:00:00.000Z","pid":12345,"level":"info","event":"adapter/start","version":"0.0.100","node":"v24.24.0","platform":"win32","arch":"x64"}
```

Logged events include:

- Adapter start and stop, Node runtime, platform and architecture.
- Worker spawn and exit (session id, pid, code, signal, whether the close was expected).
- Worker startup failures with their real reason, such as a timeout, missing live plugin/model route, unexpected runtime, or billing route refusal.
- Worker stderr lines (redacted, capped at 2,000 characters per line and about 200 lines per worker) and control timeouts or failures with the worker's error summary.
- Session failures where the client only receives a generic message: open, setup, configuration, turn failures, session index storage failures and title sync warnings.

The log never contains prompt text, the client's system prompt, MCP server environment variables or headers, conversation content or tool output. Call sites only pass safe fields such as event names, ids, codes, counts and error details. On top of that, every string is scrubbed before writing:

- API-key-like strings (`sk-...`), `Bearer ...` tokens, JWT-like tokens and `api_key=...` / `token:...` / `secret=...` / `password:...` / `authorization:...` values become `[redacted]`, including quoted JSON forms such as `"apiKey":"..."`.
- Any field named like a credential (`token`, `apiKey`, `password`, `authorization`, `cookie`, `headers`, `env` and similar) is dropped whole, whatever its value looks like.
- Strings longer than 4,000 characters are truncated, error stacks keep at most 20 lines, and error causes are included only to three levels deep.

When the file grows past 5 MiB it is rotated: the old file is renamed to `<path>.1` (replacing any previous `.1`) and a fresh file is started. Logging never writes to stdout, so it cannot corrupt the ACP JSON-RPC stream, and logging failures never interrupt the adapter.

## Run Doctor

`--doctor` checks the setup and prints a plain-text report. Run it in a terminal with the same environment as your T3 provider (including any `DSH_HOME`, `DSH_ACP_ROOT`, `DSH_ACP_LOG` or proxy variables):

```bash
deepseek-harness-acp --doctor
```

From a source checkout:

```bash
node src/cli.js --doctor
```

On Windows, if global Node is older than the required version, use the bundled runtime path printed by `--print-config` or run the bundled `node.exe` directly.

## Reading the Doctor Output

Each check prints one line: `OK`, `WARN` or `FAIL`. `WARN` marks something optional or worth knowing; `FAIL` includes a hint after `—` on how to fix it. The command exits with code `0` when no check fails, otherwise `1`.

Checks:

1. **node** — whether the running Node version is supported (`^24.22.3 || >=26.13.1`).
2. **harness** — which `@deepseek-ai/dsh` build the adapter would use and where. A later `0.3.x` build than the tested `0.3.0-rc.2` shows `WARN` (untested); no usable build shows `FAIL` with each candidate location and why it was refused.
3. **harness-home** — the resolved Harness home and whether the adapter folder exists there.
4. **billing** — whether the account-only billing marker exists and whether the API-key override is set.
5. **sign-in** — whether a DeepSeek account or an allowed saved API key is available. It only reads status; it does not open a session or call a model.
6. **worker** — boots a private worker and waits for its ready message with the provider name. It does not initialize a session or send a prompt.
7. **audio** — whether `ffmpeg` and a local transcription engine are available. Audio is optional and only reports `OK` or `WARN`.
8. **index** — if the local SQLite session index exists, counts its sessions read-only. It never creates the file.
9. **logging** — whether `DSH_ACP_LOG` is set to a usable absolute path whose parent folder exists and is writable.

Doctor output contains only statuses, paths and versions, never credentials or secrets. It does not change your sign-in, history or billing marker.

## Filing an Issue

If you open an issue, attach:

- The adapter version (`deepseek-harness-acp --version`).
- The full `--doctor` output.
- The relevant section of the log file around the failure.
- Your T3 Code version, Node version, OS and the steps that triggered the problem.

**Skim the log before attaching it.** Logs are designed to avoid secrets and conversation content, but they still contain local paths, session ids and error diagnostics from your machine. Remove anything you do not want to share publicly.
