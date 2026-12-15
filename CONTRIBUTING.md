# Contributing

Thanks for helping improve **DeepSeek Harness ACP**!

## Prerequisites

- **Node.js** `^24.22.3 || >=26.13.1` (on Windows x64, `npm ci` also installs a local Node `24.24.0` runtime under `node_modules/node-win-x64/bin/node.exe`).
- **DeepSeek Harness** exact pinned version:

  ```bash
  npm install -g @deepseek-ai/dsh@0.3.0-rc.2
  ```

## Local setup & tests

```bash
git clone https://github.com/kamol-nazarov/deepseek-harness-acp.git
cd deepseek-harness-acp
npm ci
npm test
```

On Windows PowerShell, you can run with the bundled Node 24 runtime directly:

```powershell
.\node_modules\node-win-x64\bin\node.exe scripts/offline-tests.js --test-concurrency=3
```

Run a single test file:

```bash
npm test -- test/v2-session.test.js
```

### Offline test isolation

- Always run tests through `npm test` (which invokes [scripts/offline-tests.js](scripts/offline-tests.js)) rather than bare `node --test`. The launcher creates an isolated disposable Harness home with all live DeepSeek routes disabled so tests never touch your real sign-in, session history, or API credits.
- Audio tests that require `ffmpeg`, a local Whisper model (`DSH_ACP_WHISPER_MODEL`), or Windows speech voices skip themselves automatically when unavailable.

## Guidelines

- **Never commit credentials, API keys, tokens, or personal machine paths.**
- **Verify Harness contracts before bumping `DSH_VERSION`:** The adapter pins `@deepseek-ai/dsh` in [src/installation.js](src/installation.js) because it integrates directly with Harness's internal SDK and plugin contracts.
- **Keep stdout clean:** When invoked without flags, `src/cli.js` speaks newline-delimited JSON-RPC over stdio. Never write logs or diagnostics to `stdout`.
- **Keep line endings LF:** This repository enforces LF line endings via `.gitattributes`.
- **Add or update isolated tests** in `test/` for any behavioral change and verify `npm test` passes before opening a PR.
