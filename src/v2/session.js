import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '@agentclientprotocol/sdk';
import { Harness } from '../harness.js';
import { log } from '../log.js';
import { configOptions, defaults, select } from './config.js';
import { contentLayout, hasImages, materializeContent, prepareContent, refusedImage, requireVision } from './content.js';
import { formsSupported } from './questions.js';
import { Transcript } from './transcript.js';
import { Teammates } from './teammates.js';
import { V2Turn } from './turn.js';

// The client gets each prompt back as a user_message. Both have to fit in one
// ACP message, which the SDK limits to 32 MiB unless a client raises it.
const maxPromptBytes = 32 * 1024 * 1024 - 64 * 1024;
const noSetup = Object.freeze({ servers: [], additionalDirectories: [], systemPrompt: undefined });

export class Session {
  #manifest;
  #index;
  // The client's complete setup: MCP servers, extra roots and system prompt.
  // Only this process and Harness's own log hold it, never the index or a reply.
  #setup;
  #harness;
  #opening;
  #permissions;
  #settingsChanged = false;
  #t3 = false;
  #boardPending = false;
  // MCP servers that Harness could not reach and the client has not heard of.
  #missing = 0;
  #writes = Promise.resolve();
  #status = { sessionUpdate: 'state_update', state: 'idle', background: [] };
  #queue = [];
  #pending = new Map();
  #unwritten = new Map();
  #storageWarning = false;
  #active;
  #running;
  #closing;
  #recorded;
  // Setup, setting and title changes run one at a time and in order. A prompt
  // waits for every change that came before it was sent to Harness.
  #changes = Promise.resolve();
  #changing = 0;

  constructor({ manifest, client, index, sessionId, cwd, setup, config = defaults, started = false,
    updatedAt = new Date().toISOString(), recorded = false, title = null, titledAt = null,
    additionalDirectories = setup?.additionalDirectories ?? [] }) {
    this.#manifest = manifest;
    this.client = client;
    this.#index = index;
    this.#setup = setup ?? { ...noSetup, additionalDirectories };
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.config = { ...defaults, ...config }; // Older index rows predate the permission picker.
    this.started = started;
    this.updatedAt = updatedAt;
    this.title = title;
    this.titledAt = titledAt;
    // The extra roots that apply, as session/list reports them.
    this.additionalDirectories = additionalDirectories;
    this.#recorded = recorded;
    this.transcript = new Transcript(cwd, update => this.#send(update), () => this.state(this.#status.state));
    this.teammates = new Teammates(sessionId, frame => this.#hold([frame]));
  }

  get closing() { return !!this.#closing; }
  info() {
    const { sessionId, cwd, updatedAt, title, additionalDirectories } = this;
    return { sessionId, cwd, updatedAt, title, additionalDirectories };
  }
  options() { return { configOptions: configOptions(this.config, this.#permissions?.available) }; }
  drain() { return this.#writes; }

  #save() {
    this.updatedAt = new Date().toISOString();
    try {
      this.#index().save(this);
      this.#recorded = true;
    } catch (error) {
      log.error('session/storage-failed', error, { sessionId: this.sessionId });
      if (!this.#recorded) throw RequestError.internalError();
      this.#warnStorage();
    }
  }

  #warnStorage(error) {
    if (error) log.error('session/storage-failed', error, { sessionId: this.sessionId });
    if (this.#storageWarning) return;
    this.#storageWarning = true;
    this.#send({ sessionUpdate: 'notice', severity: 'error',
      title: 'Could not update the local session index',
      description: 'Settings or retry identifiers may be unavailable after a restart.' });
  }

  #send(update) { return this.#hold([update]); }

  // Writes the updates that `batch` holds or resolves to. Every later update
  // waits for them, also while `batch` is still pending.
  #hold(batch) {
    this.#writes = this.#writes.then(async () => {
      for (const row of await batch) {
        const params = row.sessionUpdate ? { sessionId: this.sessionId, update: row } : row;
        await this.client.notify('session/update', params);
      }
    }).catch(() => this.cancel());
    return this.#writes;
  }

  state(state, fields) {
    this.#status = { sessionUpdate: 'state_update', state, background: this.transcript.background(), ...fields };
    this.#send(this.#status);
  }

  cancelTeammate(id) {
    const runId = this.teammates.running(id);
    if (runId) void this.#harness?.interruptTeammate(id, runId).catch(() => {});
  }

  // T3's file and shell dialogs show paths or the command and omit the
  // description. Keep the native reason on the permission request too.
  sandboxNotice(reason) {
    if (!this.#t3 || !reason) return;
    const mode = /^escalate sandbox to (workspace-write|danger-full-access)(?=:| )/.exec(reason)?.[1];
    if (!mode) return;
    const full = mode === 'danger-full-access';
    this.#send({ sessionUpdate: 'notice', severity: full ? 'warning' : 'info',
      title: full ? 'Harness requests full access' : 'Harness requests workspace write access',
      description: reason });
  }

  #announce() {
    if (this.#settingsChanged) {
      this.#settingsChanged = false;
      this.#send({ sessionUpdate: 'config_option_update', ...this.options() });
    }
    const count = this.#missing;
    this.#missing = 0;
    if (count) this.#send({ sessionUpdate: 'notice', severity: 'warning',
      title: 'Some MCP tools are unavailable',
      description: 'Harness could not connect to ' + count + ' client-provided server(s).' });
  }

  #alive() {
    if (this.#closing) throw RequestError.sessionNotFound(this.sessionId);
  }

  #links() {
    if (!this.#recorded) return new Map();
    // Without them, links and embedded resources replay as the text Harness keeps.
    try { return this.#index().links(this.sessionId); } catch { return new Map(); }
  }

  async #open(setup) {
    // Only a client that declared form elicitation is offered ask_user_question.
    const questions = await formsSupported(this.client);
    this.#t3 = (await this.client.initialized)?.request?.info?.name === 't3-code';
    this.#alive();
    const worker = this.#harness = new Harness(this.#manifest, this.cwd, this.sessionId, this.config,
      event => this.transcript.job(event), () => {
        // A worker that ended by itself takes its running jobs along.
        if (this.#harness === worker) void this.#retire();
      }, questions);
    this.#missing = await worker.prepare(this.started, this.config, setup.servers, setup.additionalDirectories,
      setup.systemPrompt);
    // A native session can also have been changed in dsh web. Never turn a
    // cached value from the ACP index into a fresh grant on worker startup.
    const before = this.options();
    const permissions = this.#permissions = await worker.permissions();
    if (!permissions.isDefault || this.config.permissions !== 'default') {
      this.config.permissions = permissions.current;
    }
    this.#settingsChanged = !isDeepStrictEqual(before, this.options());
    await this.#syncTitle();
    if (this.started) {
      const events = await worker.history();
      this.transcript.restore(events, this.#links());
      this.teammates.restore(events);
    }
    // Changing the switch can create a native session before the first ACP
    // prompt. Its team/mode event happened before any live turn was attached.
    else this.transcript.showTeam(this.config.teamwork);
  }

  // Resolves once a worker runs this session with `setup`, which the session
  // already uses unless a change is applying a new one. Rejects with an error
  // for the client and leaves no worker behind.
  #ready(setup = this.#setup) {
    if (this.#closing) return Promise.reject(RequestError.sessionNotFound(this.sessionId));
    if (this.#opening) return this.#opening;
    if (this.#harness?.usable) return Promise.resolve();
    const opening = this.#opening = this.#start(setup).finally(() => {
      if (this.#opening === opening) this.#opening = undefined;
    });
    // Every caller gets the error. An open that nobody waits for any more needs no report.
    opening.catch(() => {});
    return opening;
  }

  async #start(setup) {
    await this.#retire(); // A worker that has ended.
    this.#alive();
    try {
      await this.#open(setup);
    } catch (error) {
      log.error('session/open-failed', error, { sessionId: this.sessionId });
      await this.#retire();
      if (error instanceof RequestError) throw error;
      throw new RequestError(-32603, 'Harness could not open this session. Check its installation and model configuration.');
    }
  }

  async #retire() {
    const worker = this.#harness;
    if (!worker) return;
    await worker.close();
    if (this.#harness === worker) {
      this.#harness = undefined;
      this.transcript.retire();
    }
  }

  // Match the native title, which dsh web can change too. If the worker cannot
  // do it now, the next open tries again with the title from the index.
  async #syncTitle() {
    try {
      const { title, titledAt } = await this.#harness.title(this.title, this.titledAt);
      if (title === this.title) return;
      Object.assign(this, { title, titledAt });
      if (this.#recorded) this.#index().save(this);
    } catch (error) {
      // A title never blocks a prompt.
      log.warn('session/title-sync-failed', { sessionId: this.sessionId, error });
    }
  }

  // Runs `work` after all earlier changes. A failure that a close caused
  // reports the session as gone.
  #change(work) {
    this.#changing++;
    const result = this.#changes.then(() => {
      this.#alive();
      return work();
    }).catch(error => {
      throw this.#closing ? RequestError.sessionNotFound(this.sessionId) : error;
    });
    this.#changes = result.then(() => {}, () => {}).finally(() => {
      this.#changing--;
      this.#pump();
    });
    return result;
  }

  // Makes `setup` the session's own, completely, or changes nothing.
  async #apply(setup) {
    await this.#opening?.catch(() => {});
    this.#alive();
    const worker = this.#harness;
    if (worker?.usable) {
      try {
        this.#missing = await worker.configure({}, { servers: setup.servers,
          directories: setup.additionalDirectories, systemPrompt: setup.systemPrompt });
      } catch (error) {
        log.error('session/setup-failed', error, { sessionId: this.sessionId });
        // Harness refused the system prompt and kept the earlier setup.
        if (error instanceof RequestError) throw error;
        // Anything else may have changed part of it, such as granted roots. A
        // new worker starts from what the session has stored.
        await this.#retire();
        this.#alive();
        throw new RequestError(-32603, 'Harness could not apply the session setup.');
      }
    } else if (this.started || setup.systemPrompt || this.config.permissions !== 'default' || this.config.teamwork) {
      // Opening applies the setup. Only Harness can tell whether it uses a system prompt.
      await this.#ready(setup);
    }
    this.#alive();
    const moved = !isDeepStrictEqual(this.additionalDirectories, setup.additionalDirectories);
    this.#setup = setup;
    this.additionalDirectories = setup.additionalDirectories;
    if (moved && this.#recorded) {
      // Not activity, so the session keeps its place in the list.
      try { this.#index().save(this); } catch (error) { this.#warnStorage(error); }
    }
  }

  // ACP's resume replaces the whole setup. Updates wait from the moment the
  // request arrives: a replay is complete, and nothing live comes between its
  // parts. A resume that fails sends nothing at all.
  async resume(setup, replay) {
    const release = Promise.withResolvers();
    const written = this.#hold(release.promise);
    // A worker that runs now keeps the transcript current. Each later event
    // comes after the release, so it is not part of this snapshot.
    let rows = replay && this.#harness?.usable && !this.#opening ? this.transcript.snapshot() : undefined;
    let children = this.#harness?.usable && !this.#opening ? this.teammates.snapshot(replay) : undefined;
    try {
      await this.#change(async () => {
        await this.#apply(setup);
        // A worker that opened just now restored the transcript from Harness.
        if (replay) rows ??= this.transcript.snapshot();
        children ??= this.teammates.snapshot(replay);
        release.resolve([
          ...replay ? [...rows, ...children.history, { sessionUpdate: 'replay_complete' }] : this.transcript.backgroundSnapshot(),
          ...children.current,
          this.#status,
          // A null title would clear the name that a client shows.
          { sessionUpdate: 'session_info_update', ...(this.title && { title: this.title }), updatedAt: this.updatedAt },
        ]);
        this.#announce();
      });
    } finally {
      release.resolve([]);
    }
    await written;
    return { ...this.options(), availableCommands: [] };
  }

  // Starts the worker now. Use it when only Harness can check the setup.
  open() { return this.#ready(); }

  async configure(params) {
    // Write the update before the response. Outside the change, because a resume
    // that came later holds the updates until it is done.
    const settings = await this.#change(async () => {
      select(this.config, params);
      const { configId, value } = params;
      if (this.config[configId] === value) return this.options();
      if (configId === 'permissions' || configId === 'teamwork') {
        // An existing approval must be answered or cancelled under the policy
        // that asked it. Do not change the permissions of in-flight work.
        if (this.#active) throw RequestError.invalidRequest(undefined,
          'Wait for the current turn to finish before changing permissions or teamwork.');
        if (configId === 'permissions') await this.#ready();
      }
      await this.#opening?.catch(() => {});
      // The SDK admits images asynchronously, then captures the first step's
      // model before appending the message. A switch in that gap would silently
      // replace the picture with a placeholder on a text-only model.
      const item = this.#active?.item;
      if (configId === 'model' && item?.admittingImage && !item.inserted) await item.promise.catch(() => {});
      this.#alive();
      const worker = this.#harness;
      if (configId === 'teamwork') {
        // The delegation tools and their prompt guidance are profile plugins.
        // Switch the private worker between turns so Off unmounts both.
        if (this.transcript.background().length) throw RequestError.invalidRequest(undefined,
          'Finish background commands before switching Agent teamwork.');
        await this.#retire();
        this.#alive();
        const previous = this.config;
        this.config = { ...previous, teamwork: value };
        try { await this.#ready(); }
        catch (error) { this.config = previous; throw error; }
        // T3 treats a plan update between turns as a request to run again.
        // Its picker is applied just before the next prompt is submitted.
        if (this.#t3) this.#boardPending = true;
        else this.transcript.showTeam(value, true);
      } else if (worker?.usable) {
        // Only this setting. Harness can change the mode by itself during a turn.
        try {
          if (configId === 'permissions') this.#permissions = await worker.permissions(value);
          else await worker.configure({ [configId]: value });
        }
        catch (error) {
          log.error('session/configure-failed', error, { sessionId: this.sessionId, configId });
          // A worker that did not answer is in an unknown state. Start a new one.
          if (!error?.reported || configId === 'permissions') await this.#retire();
          if (configId === 'permissions') throw RequestError.invalidRequest(undefined,
            'Harness could not apply that permission preset. Check the configured presets.');
          throw RequestError.invalidParams(undefined, 'Harness could not apply this setting.');
        }
      } else if (configId === 'permissions') {
        throw RequestError.internalError();
      }
      this.#alive();
      this.config = { ...this.config, [configId]: value };
      this.#save();
      const options = this.options();
      this.#settingsChanged = false;
      this.#send({ sessionUpdate: 'config_option_update', ...options });
      return options;
    });
    await this.drain();
    return settings;
  }

  // Index the title first. A client may only hear success once it is stored.
  async setTitle(title) {
    const result = await this.#change(async () => {
      await this.#opening?.catch(() => {});
      this.#alive();
      const next = { title, titledAt: Date.now() };
      this.#index().save({ ...this, ...next });
      this.#recorded = true;
      Object.assign(this, next);
      if (this.#harness?.usable) await this.#syncTitle();
      this.#send({ sessionUpdate: 'session_info_update', title: this.title });
      return this.title;
    });
    await this.drain();
    return result;
  }

  modeChanged(active) {
    const mode = active ? 'plan' : 'default';
    if (this.config.mode === mode) return;
    this.config = { ...this.config, mode };
    this.#save();
    this.#send({ sessionUpdate: 'config_option_update', ...this.options() });
  }

  prompt({ prompt, idempotencyKey: key }, signal) {
    if (signal.aborted) throw RequestError.requestCancelled();
    let item;
    if (key != null) {
      const messageId = this.#unwritten.get(key) ?? (this.#recorded && this.#index().lookup(this.sessionId, key));
      if (messageId) return { messageId };
      item = this.#pending.get(key);
    }
    if (!item) {
      if (Buffer.byteLength(JSON.stringify(prompt)) > maxPromptBytes) {
        throw RequestError.invalidParams(undefined, 'A prompt can have at most 32 MiB.');
      }
      // Only after the lookup, so a retry keeps its message ID even after the
      // model changed. While a change runs the model can still take pictures, so
      // the check before sending decides.
      const content = prepareContent(prompt,
        this.#changing ? { ...this.config, inputModalities: ['text', 'image'] } : this.config);
      item = { content, prompt, key, ...Promise.withResolvers(), inserted: false };
      if (key != null) this.#pending.set(key, item);
      this.#queue.push(item);
      this.#pump();
    }
    const withdraw = () => {
      if (item.inserted) return;
      if (this.#active?.item === item) this.#active.turn.cancel();
      else {
        const at = this.#queue.indexOf(item);
        if (at >= 0) this.#reject(this.#queue.splice(at, 1)[0], RequestError.requestCancelled());
      }
    };
    signal.addEventListener('abort', withdraw, { once: true });
    return item.promise.finally(() => signal.removeEventListener('abort', withdraw));
  }

  insert(item, messageId) {
    // A user/message append is the insertion point. A subsequent provider
    // failure must never turn this successful response into a request error.
    item.inserted = true;
    if (item.key != null) this.#pending.delete(item.key);
    item.resolve({ messageId });
    this.transcript.user(messageId, item.prompt);
    if (this.#boardPending) {
      this.#boardPending = false;
      this.transcript.showTeam(this.config.teamwork, true);
    }
    try { this.#index().remember(this.sessionId, item.key, messageId, contentLayout(item.content)); }
    catch (error) {
      // Once inserted, even a storage failure cannot turn success into an
      // unanswered prompt or a duplicate tool invocation on this connection.
      if (item.key != null) this.#unwritten.set(item.key, messageId);
      this.#warnStorage(error);
    }
  }

  #reject(item, error) {
    if (item.key != null) this.#pending.delete(item.key);
    item.reject(error);
  }

  #pump() {
    if (this.#running || this.#closing || this.#changing || !this.#queue.length) return;
    this.#running = this.#run(this.#queue.shift()).finally(() => {
      this.#running = undefined;
      this.#pump();
    });
  }

  // The blocks for Harness, once every earlier change applies. Undefined when
  // the turn was cancelled first.
  async #materialize(item, signal) {
    const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    const visual = hasImages(item.content);
    let blocks, model;
    for (;;) {
      while (this.#changing && !signal.aborted) await Promise.race([this.#changes, aborted]);
      if (signal.aborted) return;
      await Promise.race([this.#ready(), aborted]);
      if (signal.aborted) return;
      this.#announce();
      if (this.#changing) continue;
      if (blocks && (!visual || model === this.config.model)) {
        item.admittingImage = visual;
        return blocks;
      }
      // The model may have changed while the prompt waited. The route that runs
      // it knows best whether it takes pictures.
      model = this.config.model;
      let inputModalities;
      if (visual) inputModalities = await Promise.race([this.#harness?.inputModalities(model).catch(() => {}), aborted]);
      if (signal.aborted) return;
      const config = { ...this.config, model, inputModalities: inputModalities ?? undefined };
      // A later model needs its own vision check, but the transcript of a
      // recording in the same prompt is independent of the model.
      if (blocks) requireVision(config);
      else blocks = await materializeContent(item.content, { signal, cwd: this.cwd, config });
    }
  }

  async #run(item) {
    const turn = new V2Turn(this, item);
    const { signal } = turn;
    this.#active = { turn, item };
    this.state('running');
    // Harness ends a cancelled turn by itself. A worker that does not is retired.
    let guard, submitted = false, failure;
    const arm = () => {
      if (submitted && signal.aborted) guard ??= setTimeout(() => { void this.#retire(); }, 5000);
    };
    signal.addEventListener('abort', arm, { once: true });
    try {
      const blocks = await this.#materialize(item, signal);
      if (blocks && !signal.aborted && this.#permissions?.full) await turn.confirmFullAccess();
      if (blocks && !signal.aborted) {
        // Store the session before Harness can hold anything of it.
        if (!this.started || !this.#recorded) {
          this.started = true;
          this.#save();
        }
        submitted = true;
        await this.#harness.run(turn, blocks);
      }
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(guard);
      signal.removeEventListener('abort', arm);
      // Harness permanently closes delegation on a drained root. Reopen the
      // same session on demand so the next turn gets a working team again.
      if (submitted && signal.aborted && this.config.teamwork) await this.#retire();
    }
    if (failure && !(failure instanceof RequestError)) {
      log.error('session/turn-failed', failure, { sessionId: this.sessionId });
      // Harness refuses a damaged picture before inserting anything. Its worker can go on.
      const refused = !item.inserted && refusedImage(failure);
      if (refused) failure = refused;
      else await this.#retire();
    }
    this.teammates.finish(signal.aborted);
    const status = turn.finish(failure);
    if (!item.inserted) {
      this.#reject(item, signal.aborted ? RequestError.requestCancelled() :
        failure instanceof RequestError ? failure : new RequestError(-32603, 'Harness did not insert this prompt.'));
    }
    if (this.#recorded && item.inserted) {
      this.#save();
      this.#send({ sessionUpdate: 'session_info_update', updatedAt: this.updatedAt });
    }
    this.#active = undefined;
    this.state('idle', status);
    await this.drain();
  }

  cancel() {
    for (const item of this.#queue.splice(0)) this.#reject(item, RequestError.requestCancelled());
    this.#active?.turn.cancel();
  }

  async stopTerminal(terminalId) {
    const jobId = this.transcript.liveJob(terminalId);
    if (!jobId || !await this.#harness?.stopJob(jobId).catch(() => false)) {
      throw RequestError.invalidParams(undefined, 'Unknown or finished terminal.');
    }
    return {};
  }

  async cancelTool(toolCallId) {
    const worker = this.#harness;
    const stop = (jobId, reason) => worker?.usable ? worker.stopJob(jobId, reason) : false;
    if (!await this.transcript.cancelTool(toolCallId, stop)) {
      throw RequestError.invalidParams(undefined, 'Unknown, finished or non-cancellable tool call.');
    }
    return {};
  }

  close(preserveEmpty = false) {
    if (!this.#closing) {
      this.#closing = this.#dispose(preserveEmpty);
      this.#closing.catch(() => {});
    }
    return this.#closing;
  }

  async #dispose(preserveEmpty) {
    try {
      this.cancel();
      // While a worker opens, no turn is in Harness yet. Stop the open, and the
      // turn and changes that wait for it end at once.
      if (this.#opening) await this.#retire();
      await this.#running;
      // Changes can also wait for a worker that runs. Without it they end at once.
      if (this.#changing) await this.#retire();
      await this.#changes;
      await this.#opening?.catch(() => {});
      await this.#retire();
      await this.drain();
      // Explicit close permits later resume even with an empty history.
      // A discovery probe that just drops stdin leaves no session behind.
      if (preserveEmpty && !this.#recorded) this.#save();
    } finally {
      // MCP settings can hold secrets. Nothing of the setup outlives the session.
      this.#setup = noSetup;
      if (this.#recorded) {
        try { this.#index().release(this.sessionId); }
        catch { /* An owner check later finds that this process has ended. */ }
      }
    }
  }
}
