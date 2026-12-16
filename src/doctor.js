// Standalone health check for troubleshooting. It prints one status line per
// check and returns an exit code. It never changes the Harness home or signs in.
import { fork } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nodeSupported } from './cli-info.js';
import { fullyQualified } from './input.js';
import { DSH_VERSION, installationInfo } from './installation.js';
import { redact } from './log.js';
import { ffmpeg, engine } from './v2/audio/engines.js';
import { Billing, harnessHome } from './v2/auth/billing.js';
import { startHost } from './v2/auth/host.js';

const WORKER_READY_TIMEOUT = 30_000;
const WORKER_STOP_GRACE = 6_000;

const oneLine = value => redact(String(value ?? '')).replace(/\s*\r?\n\s*/g, ' ').slice(0, 1000);

// Fork the worker exactly like the adapter does, wait for its ready message,
// then disconnect it. It never initializes a session or calls a model.
function workerProvider(manifest, env) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./worker.js', import.meta.url), [manifest], {
      cwd: dirname(manifest), env, windowsHide: true, execArgv: [],
      stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    });
    let settled = false;
    let ended = false;
    let timer;
    // On Windows, Node can skip 'close' after disconnect(), even though the
    // child has exited. Wait for either event so the check never hangs.
    const endedPromise = new Promise(resolve => {
      const done = () => { ended = true; resolve(); };
      child.once('close', done);
      child.once('exit', done);
    });
    const shutdown = finish => {
      let finished = false;
      const guard = setTimeout(() => {
        if (!ended) { try { child.kill(); } catch { /* Already gone. */ } }
        done();
      }, WORKER_STOP_GRACE);
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(guard);
        finish();
      };
      if (ended) done();
      else {
        void endedPromise.then(done);
        if (child.connected) {
          try { child.disconnect(); } catch { /* Already gone. */ }
        }
      }
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      shutdown(() => reject(error));
    };
    child.once('error', fail);
    child.once('close', () => fail(new Error('Worker exited before ready')));
    child.once('exit', () => fail(new Error('Worker exited before ready')));
    child.on('message', message => {
      if (settled || message?.type !== 'ready') return;
      settled = true;
      clearTimeout(timer);
      shutdown(() => resolve(message.provider));
    });
    timer = setTimeout(() => fail(new Error('Worker did not report ready within 30 s')), WORKER_READY_TIMEOUT);
  });
}

export async function runDoctor({ out = process.stdout, env = process.env } = {}) {
  let failed = false;
  let manifest, home;
  const write = line => out.write(line + '\n');
  const report = (status, check, detail, fix) => {
    if (status === 'FAIL') failed = true;
    const tail = status === 'FAIL' && fix ? ` — ${oneLine(fix)}` : '';
    write(`${status.padEnd(6)}${check}  ${oneLine(detail)}${tail}`);
  };

  if (nodeSupported(process.version)) report('OK', 'node', process.version);
  else report('FAIL', 'node', `${process.version} is unsupported`,
    'install Node ^24.22.3 or >=26.13.1');

  try {
    const info = installationInfo();
    manifest = info.manifest;
    // A later 0.3 build passes the contract check but has not been verified end to end.
    if (info.tested) report('OK', 'harness', `${info.version} at ${info.root}`);
    else report('WARN', 'harness', `${info.version} at ${info.root} (untested build; verified with ${DSH_VERSION})`);
  } catch (error) {
    report('FAIL', 'harness', error?.message ?? String(error),
      `install @deepseek-ai/dsh@${DSH_VERSION} globally or set DSH_ACP_ROOT`);
    if (Array.isArray(error?.candidates)) {
      for (const entry of error.candidates) {
        const item = entry ?? {};
        const version = item.version ? ` version ${oneLine(item.version)}` : '';
        const reason = item.reason ? ` — ${oneLine(item.reason)}` : '';
        write(`  candidate ${oneLine(item.root ?? '(unknown root)')}${version}${reason}`);
      }
    }
  }

  if (!manifest) {
    report('WARN', 'harness-home', 'skipped: Harness installation unavailable');
  } else {
    try {
      home = harnessHome(manifest, env);
      const folder = join(home, 'deepseek-harness-acp');
      report('OK', 'harness-home',
        `${home} (adapter folder ${existsSync(folder) ? 'exists' : 'does not exist'})`);
    } catch (error) {
      report('FAIL', 'harness-home', error?.message ?? String(error), 'check DSH_HOME and home folder permissions');
    }
  }

  if (!manifest) {
    report('WARN', 'billing', 'skipped: Harness installation unavailable');
  } else {
    try {
      const billing = new Billing(manifest, env);
      const allows = billing.allowsKey;
      home ??= harnessHome(manifest, env);
      const marker = join(home, 'deepseek-harness-acp', 'account-only');
      const approved = env.DSH_ACP_ALLOW_API_KEY === '1';
      const detail = (allows ? 'a saved API key may be billed' : 'account-only: a saved API key is never billed') +
        `; marker ${existsSync(marker) ? 'present' : 'absent'} (${marker}); ` +
        `DSH_ACP_ALLOW_API_KEY ${approved ? 'is set' : 'is not set'}`;
      // The latch is a safeguard, not a fault. The sign-in check warns when it
      // leaves a session with nothing to bill.
      report('OK', 'billing', detail);
    } catch (error) {
      report('FAIL', 'billing', error?.message ?? String(error), 'check DSH_HOME and the Harness installation');
    }
  }

  if (!manifest) {
    report('WARN', 'sign-in', 'skipped: Harness installation unavailable');
  } else {
    let host;
    try {
      host = startHost(manifest, 'status', { env, opened() {} });
      const status = await host.result;
      try { await host.close(); } catch { /* Already closed. */ }
      const account = status?.account === true;
      const apiKey = status?.apiKey === true;
      if (account) {
        report('OK', 'sign-in', 'DeepSeek account is signed in');
      } else if (apiKey) {
        if (new Billing(manifest, env).allowsKey) {
          report('OK', 'sign-in', 'API key is saved and billing allows it');
        } else {
          report('WARN', 'sign-in',
            'only an API key is saved, and the account-only billing latch blocks it ' +
            '(sign in again or set DSH_ACP_ALLOW_API_KEY to 1)');
        }
      } else {
        report('FAIL', 'sign-in', 'no DeepSeek account or API key is saved',
          'run "dsh web" to sign in or configure Models -> DeepSeek API in Harness');
      }
    } catch (error) {
      try { await host?.close(); } catch { /* Already closed. */ }
      report('FAIL', 'sign-in', error?.message ?? String(error), 'check the Harness installation and sign-in setup');
    }
  }

  if (!manifest) {
    report('WARN', 'worker', 'skipped: Harness installation unavailable');
  } else {
    try {
      const provider = await workerProvider(manifest, env);
      if (typeof provider !== 'string' || !provider) throw new Error('Worker reported ready without a provider');
      report('OK', 'worker', `ready (provider ${provider})`);
    } catch (error) {
      report('FAIL', 'worker', error?.message ?? String(error),
        'check the Harness installation and profile configuration');
    }
  }

  try {
    const ff = ffmpeg();
    const recognized = engine();
    const whisperSet = !!env.DSH_ACP_WHISPER_MODEL;
    if (ff && recognized) {
      report('OK', 'audio', `ffmpeg at ${ff}; transcription engine available`);
    } else if (whisperSet && !recognized) {
      report('WARN', 'audio', 'DSH_ACP_WHISPER_MODEL is set but the model file is missing or incomplete; audio is unavailable' +
        (ff ? '' : ' (and ffmpeg was not found on PATH)'));
    } else if (!ff && !recognized) {
      report('WARN', 'audio', 'ffmpeg and a transcription engine were not found; audio is unavailable');
    } else if (!ff) {
      report('WARN', 'audio', 'a transcription engine was found, but ffmpeg was not found on PATH; audio is unavailable');
    } else {
      report('WARN', 'audio', 'ffmpeg was found, but no transcription engine is available; audio is unavailable');
    }
  } catch (error) {
    report('WARN', 'audio', `could not check audio: ${error?.message ?? error}`);
  }

  if (!home) {
    report('WARN', 'index', 'skipped: Harness home unavailable');
  } else {
    const indexPath = join(home, 'deepseek-harness-acp', 'index.sqlite');
    if (!existsSync(indexPath)) {
      report('OK', 'index', `no session index yet (${indexPath})`);
    } else {
      let db;
      try {
        db = new DatabaseSync(indexPath, { readOnly: true });
        const row = db.prepare('SELECT COUNT(*) AS total FROM sessions').get();
        report('OK', 'index', `${Number(row?.total ?? 0)} session(s) in ${indexPath}`);
      } catch (error) {
        report('FAIL', 'index', error?.message ?? String(error),
          'check the session index file and back it up before changing it');
      } finally {
        try { db?.close(); } catch { /* Already closed. */ }
      }
    }
  }

  const logPath = env.DSH_ACP_LOG;
  if (!logPath) {
    report('OK', 'logging', 'DSH_ACP_LOG is not set; logging is disabled');
  } else if (!fullyQualified(logPath)) {
    report('WARN', 'logging', 'DSH_ACP_LOG is set but is not a fully qualified absolute path; logging is disabled');
  } else {
    const parent = dirname(logPath);
    try {
      if (!statSync(parent).isDirectory()) throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' });
      accessSync(parent, constants.W_OK);
      if (existsSync(logPath)) {
        if (!statSync(logPath).isFile()) throw new Error('Log path is not a file');
        accessSync(logPath, constants.W_OK);
      }
      report('OK', 'logging', `logging to ${logPath}`);
    } catch (error) {
      const reason = error?.message === 'Log path is not a file' ? 'log path is not a file'
        : error?.code === 'ENOENT' ? 'parent directory does not exist'
        : error?.code === 'ENOTDIR' ? 'parent path is not a directory'
        : error?.code === 'EACCES' || error?.code === 'EPERM' ? 'path is not writable'
        : error?.message ?? String(error);
      report('WARN', 'logging', `DSH_ACP_LOG is set but unusable (${reason}): ${logPath}`);
    }
  }

  return failed ? 1 : 0;
}
