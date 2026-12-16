import { fork } from 'node:child_process';
import { once } from 'node:events';
import { RequestError } from '@agentclientprotocol/sdk';
import { fromHarness } from './installation.js';
import { log, redact } from './log.js';
import { admitRoute } from './v2/auth/billing.js';

export const MODEL = 'deepseek-flash';

const refusedPrompt = () => RequestError.invalidParams(undefined,
  'Harness cannot use this system prompt, because its own configuration has a complete one.');

// One SDK process per active ACP session. Harness fixes its workspace and
// provider at initialize, so changing cwd on a shared process is unsafe.
export class Harness {
  #child;
  #rpc;
  #closed;
  #closing;
  #active;
  #startup;
  #sessionId;
  #submitted = false;
  #controls = new Map();
  #nextKey = 0;

  // onExit runs once the process has ended, also when it ended by itself.
  // questions: a v2 client renders form elicitations, so offer ask_user_question.
  constructor(manifest, cwd, sessionId, config, onJob, onExit, questions = false) {
    this.#sessionId = sessionId;
    this.#startup = this.#open(manifest, cwd, config, onJob, onExit, questions);
    // Every caller awaits it. A process closed before then needs no report.
    this.#startup.catch(() => {});
  }

  // False once the process is closing or has ended.
  get usable() { return !this.#closing && !!this.#child?.connected; }

  async #open(manifest, cwd, config, onJob, onExit, questions) {
    const { JsonRpcLineTransport } = await fromHarness(manifest, 'dsh-sdk-protocol');
    if (this.#closing) throw new Error('Closed during startup');
    const args = config ? [manifest, 'v2', ...(questions ? ['questions'] : []),
      ...(config.teamwork === true ? ['teamwork'] : [])] : [manifest];
    const watchStderr = log.enabled;
    const child = this.#child = fork(new URL('./worker.js', import.meta.url), args, {
      // Explicit, so that the child gets exactly what this process uses as its environment.
      cwd, env: process.env, windowsHide: true, execArgv: [],
      stdio: ['pipe', 'pipe', watchStderr ? 'pipe' : 'ignore', 'ipc'],
    });
    log.info('worker/spawn', {
      sessionId: this.#sessionId, pid: child.pid, v2: !!config, questions: !!config && questions,
      teamwork: config?.teamwork === true,
    });
    if (watchStderr && child.stderr) this.#watchStderr(child);
    const rpc = this.#rpc = new JsonRpcLineTransport(child.stdout, child.stdin);
    this.#closed = new Promise(resolve => child.once('close', (code, signal) => {
      log.info('worker/exit', {
        sessionId: this.#sessionId, pid: child.pid, code, signal, expected: !!this.#closing,
      });
      rpc.close();
      for (const control of this.#controls.values()) control.reject(new Error('Worker closed'));
      resolve();
      onExit?.();
    }));
    child.on('message', reply => {
      if (reply?.type !== 'control') return;
      const control = this.#controls.get(reply.key);
      if (!control) return;
      // The worker answered, so it is still in a known state.
      if (reply.failed) {
        control.summary = reply.error;
        control.reject(Object.assign(new Error('Worker operation failed'), { reported: true }));
      } else control.resolve(reply.result);
    });
    child.on('error', error => {
      log.error('worker/error', error, { sessionId: this.#sessionId, pid: child.pid });
      rpc.close();
    });
    child.stdin.on('error', () => rpc.close());
    rpc.onNotification((method, params) => {
      if (params.sessionId !== this.#sessionId) return;
      if (method === 'acp/job') onJob?.(params);
      else this.#active?.event(method, params);
    });
    rpc.onRequest(async (method, params) => {
      if (method === 'user-question/ask') {
        if (config && params.sessionId === this.#sessionId && this.#active) return this.#active.question(params);
        return { cancelled: true };
      }
      if (method === 'approval/request' && params.sessionId === this.#sessionId && this.#active) {
        return this.#active.permission(params);
      }
      return { outcome: 'cancelled' };
    });
    rpc.start();

    const signal = AbortSignal.timeout(30_000);
    const pid = child.pid;
    let ready;
    try {
      [ready] = await Promise.race([
        once(child, 'message', { signal }),
        this.#closed.then(() => { throw new Error('Harness exited during startup'); }),
      ]);
      if (ready?.type !== 'ready' || !['deepseek-account', 'deepseek-official'].includes(ready.provider)) {
        throw new Error('Missing live plugin or unknown model route');
      }
      // Before any prompt can run. Throws for a route that the user has not approved.
      admitRoute(manifest, ready.provider);
      const result = await rpc.request('initialize', {
        cwd, provider: ready.provider, model: config?.model ?? MODEL, approvalRequests: true,
        ...(config && { reasoningEffort: config.thought_level, capabilities: { userQuestions: true } }),
      }, signal);
      if (result?.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw new Error('Unexpected runtime');
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      log.error('worker/startup-failed', error, {
        sessionId: this.#sessionId, pid, ...(timeout && { reason: 'timeout' }),
        ...(ready?.provider && { provider: ready.provider }),
      });
      throw error;
    }
  }

  // Harness prints diagnostics to stderr. Keep a bounded, redacted copy in the
  // log so a failed worker can be understood without the client seeing it.
  #watchStderr(child) {
    const sessionId = this.#sessionId;
    const pid = child.pid;
    const maxLine = 2000;
    const maxLines = 200;
    let pending = '';
    let skipping = false;
    let lines = 0;
    let marked = false;
    const emit = raw => {
      if (lines >= maxLines) {
        if (!marked) {
          marked = true;
          log.warn('worker/stderr', { sessionId, pid, line: '[truncated]', truncated: true });
        }
        return;
      }
      lines++;
      const text = redact(raw);
      log.warn('worker/stderr', { sessionId, pid, line: text.length > maxLine ? text.slice(0, maxLine) : text });
    };
    child.stderr.setEncoding('utf8');
    child.stderr.on('error', () => {});
    child.stderr.on('data', chunk => {
      let text = pending + chunk;
      while (text.length) {
        const at = text.indexOf('\n');
        if (skipping) {
          if (at < 0) { text = ''; break; }
          skipping = false;
          text = text.slice(at + 1);
          continue;
        }
        if (at < 0) break;
        emit(text.slice(0, at).replace(/\r$/, ''));
        text = text.slice(at + 1);
      }
      if (!skipping && text.length > maxLine) {
        emit(text.slice(0, maxLine));
        skipping = true;
        text = '';
      }
      pending = text;
    });
    child.stderr.on('end', () => {
      if (pending && !skipping) emit(pending.replace(/\r$/, ''));
      pending = '';
    });
  }

  // Opens the native session and applies the session's complete setup. Resolves
  // with the number of client MCP servers that are unavailable.
  async prepare(resume, config, servers, directories = [], systemPrompt) {
    await this.#startup;
    const open = method => this.#rpc.request(method, { sessionId: this.#sessionId }, AbortSignal.timeout(30_000));
    try {
      await open(resume ? 'session/resume' : 'session/working-directory/get');
    } catch (error) {
      // A session without prompts can still exist natively, for example after
      // Harness checked its system prompt. Resume it, and never replace a log.
      if (resume) throw error;
      await open('session/resume');
      resume = true;
    }
    // Harness restores pending input from a crash. ACP has its own queue and
    // never acknowledged those messages. Do not run them on the next prompt.
    if (resume) await this.#control('discardUninserted');
    return this.configure(config, { servers, directories, systemPrompt });
  }

  // Changes only the settings in `config`. A `setup` replaces the client's MCP
  // servers, extra roots and system prompt together. Harness checks the prompt
  // first and changes nothing if it refuses it.
  async configure(config, setup) {
    const { refused, unavailable = 0 } = await this.#control('configure', { config, ...setup });
    if (refused) throw refusedPrompt();
    return unavailable;
  }

  history() { return this.#control('history'); }
  permissions(selection) { return this.#control('permissions', { selection }); }
  interruptTeammate(id, runId) { return this.#control('interruptTeammate', { id, runId }); }
  title(title, titledAt) { return this.#control('title', { title, titledAt }); }
  stopJob(jobId, reason) { return this.#control('stopJob', { jobId, reason }); }
  // What the provider's own model list says the model takes.
  inputModalities(model) { return this.#control('inputModalities', { model }); }

  async #control(action, params) {
    if (!this.#child?.connected) throw new Error('Harness unavailable');
    const key = ++this.#nextKey;
    const control = Promise.withResolvers();
    const entry = Object.assign(control, { action, summary: undefined });
    this.#controls.set(key, entry);
    const guard = setTimeout(() => control.reject(Object.assign(new Error('Worker timed out'), { timeout: true })), 30_000);
    try {
      this.#child.send({ type: 'control', key, action, sessionId: this.#sessionId, ...params },
        error => { if (error) control.reject(error); });
      return await control.promise;
    } catch (error) {
      log.error(error?.timeout ? 'worker/control-timeout' : 'worker/control-failed', entry.summary ?? error, {
        sessionId: this.#sessionId, pid: this.#child?.pid, action,
      });
      throw error;
    } finally {
      clearTimeout(guard);
      this.#controls.delete(key);
    }
  }

  async run(turn, contentBlocks) {
    await this.#startup;
    if (turn.signal.aborted) return;
    this.#active = turn;
    const sessionId = this.#sessionId;
    const cancel = () => {
      // A prompt receipt means followup() ran. Before then there may be no
      // Agent to cancel, so recheck the signal immediately after the receipt.
      if (this.#submitted && this.#child.connected) {
        this.#child.send({ type: 'cancel', sessionId, seen: turn.seen }, error => {
          if (error) void this.close();
        });
      }
    };
    turn.signal.addEventListener('abort', cancel, { once: true });
    try {
      const receipt = await this.#rpc.request('session/prompt', { sessionId, contentBlocks });
      if (!receipt?.messageId) throw new Error('Missing enqueue receipt');
      turn.receipt(receipt.messageId);
      this.#submitted = true;
      if (turn.signal.aborted) cancel();
      // The receipt alone says nothing about text, tools, or the turn result.
      await this.#rpc.request('session/wait', { sessionId });
      // A failed pre-step hook can return the unconsumed message to Harness's
      // durable inbox. Remove it before rejecting this request or starting another.
      if (!turn.inserted) await this.#control('discardUninserted', { messageId: receipt.messageId });
    } finally {
      turn.signal.removeEventListener('abort', cancel);
      this.#submitted = false;
      this.#active = undefined;
    }
  }

  close() {
    return this.#closing ??= this.#dispose();
  }

  async #dispose() {
    if (!this.#child) await this.#startup.catch(() => {});
    if (!this.#child) return;
    const child = this.#child;
    // Use SDK shutdown to dispose agents and flush session persistence.
    // A child that never became ready can still stop on stdin EOF.
    if (!child.stdin.destroyed) {
      void this.#rpc.request('shutdown', {}, AbortSignal.timeout(4_000))
        .catch(() => child.stdin.end());
    }
    const guard = setTimeout(() => child.kill(), 6_000);
    try { await this.#closed; } finally { clearTimeout(guard); }
  }
}
