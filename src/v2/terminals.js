import { resolve } from 'node:path';

const limit = 64 * 1024;

// Read the non-consuming output cursor. The model's job_read cursor and
// Harness's decision to promote a command to the background stay untouched.
export function observeJobs(scope, events) {
  const jobs = scope.get('jobs');
  if (!jobs) return;
  const seen = new Map();
  jobs.events.subscribe({ owners: 'scope' }, event => {
    if (event.type === 'registered') {
      if (event.job.owner && ['pwsh', 'bash'].includes(event.job.kind)) {
        seen.set(event.job.id, { owner: event.job.owner, cursor: 0 });
      }
      return;
    }
    if (event.type !== 'output' && event.type !== 'settled') return;
    const jobId = event.type === 'output' ? event.id : event.job.id;
    const record = seen.get(jobId);
    if (!record) return;
    const sessionId = record.owner;
    if (record.cursor < limit) {
      const read = jobs.readAt(jobId, record.cursor, sessionId);
      const text = read.chunks.map(c => (c.gapBefore ? '\n[Output gap]\n' : '') + c.text).join('');
      const bytes = Buffer.from(text).subarray(0, limit - record.cursor);
      record.cursor = read.next;
      if (bytes.length) events.notify('acp/job', { sessionId, jobId, data: bytes.toString('base64') });
    }
    if (event.type === 'settled') {
      seen.delete(jobId);
      const exitStatus = Number.isInteger(event.job.exitCode) ? { exitCode: event.job.exitCode } : {};
      events.notify('acp/job', { sessionId, jobId, exitStatus });
    }
  });
}

// Terminal lifetimes can outlast the tool's result and even its foreground
// turn. Live and replayed output use the same bounded byte buffer.
export class DisplayTerminal {
  #bytes = [];
  #size = 0;
  #emit;
  #info;
  #ended = false;
  background = false;

  constructor(tool, cwd, jobId, emit) {
    this.#emit = emit;
    this.jobId = jobId;
    this.terminalId = 'shell:' + tool.toolCallId;
    const args = tool.rawInput;
    this.#info = { sessionUpdate: 'terminal_update', terminalId: this.terminalId, command: args.command,
      cwd: typeof args.workdir === 'string' ? resolve(cwd, args.workdir) : cwd,
      ...(jobId && { capabilities: { cancel: {} } }) };
  }

  start() { this.#emit(this.#info); }

  get exited() { return this.#ended; }
  get reference() { return { type: 'terminal', terminalId: this.terminalId }; }

  output(data) {
    if (this.#ended || !data || this.#size >= limit) return;
    const bytes = Buffer.from(data, 'base64').subarray(0, limit - this.#size);
    this.#size += bytes.length;
    this.#bytes.push(bytes);
    this.#emit({ sessionUpdate: 'terminal_output_chunk', terminalId: this.terminalId, data: bytes.toString('base64') });
  }

  complete(exitStatus, output, cwd) {
    if (this.#ended) return;
    if (!this.#size && output) this.output(Buffer.from(output).toString('base64'));
    this.#ended = true;
    const update = { sessionUpdate: 'terminal_update', terminalId: this.terminalId,
      exitStatus, capabilities: null, ...(cwd && { cwd }) };
    this.#info = { ...this.#info, ...update };
    this.#emit(update);
  }

  snapshot() {
    return { ...this.#info, output: { data: Buffer.concat(this.#bytes, this.#size).toString('base64') } };
  }
}
