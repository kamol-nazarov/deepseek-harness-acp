# Contributing

Thanks for helping improve **DeepSeek Harness ACP**!

## Prerequisites

- **Node.js** `^24.22.3 || >=26.13.1` (on Windows x64, `npm ci` also installs a local Node `24.24.0` runtime under `node_modules/node-win-x64/bin/node.exe`).
- **DeepSeek Harness** `0.3.x` (tested with `0.3.0-rc.2`):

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

### Continuous integration

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the same offline suite on Windows, macOS and Linux (Node 24, plus Node 26 on Linux) for every push to `main` and every pull request. It installs the Harness build named by `DSH_VERSION` and runs package checks (`npm pack` contents, CLI flags, syntax).
- [`.github/workflows/harness-canary.yml`](.github/workflows/harness-canary.yml) runs daily against `@deepseek-ai/dsh@next` with `DSH_ACP_ALLOW_UNTESTED_DSH=1`. A failure there means a newer Harness build changed something the adapter depends on. Fix it before users upgrade. You can also start it manually with another dist-tag.

## Guidelines

- **Never commit credentials, API keys, tokens, or personal machine paths.**
- **Verify Harness contracts before bumping `DSH_VERSION`:** [src/installation.js](src/installation.js) accepts `@deepseek-ai/dsh` from `DSH_VERSION` up to `0.3.x` (`>=0.3.0-rc.2 <0.4.0-0`) and checks that every internal Harness package the adapter loads (the `HARNESS_CONTRACT` list) still resolves from the install. Raise `DSH_VERSION` only after verifying the adapter against the new build.
- **Keep stdout clean:** When invoked without flags, `src/cli.js` speaks newline-delimited JSON-RPC over stdio. Never write logs or diagnostics to `stdout`.
- **Keep line endings LF:** This repository enforces LF line endings via `.gitattributes`.
- **Add or update isolated tests** in `test/` for any behavioral change and verify `npm test` passes before opening a PR.
