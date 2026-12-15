import { realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { relative } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import { directory, fullyQualified } from '../input.js';
import { Instructions } from './roots/instructions.js';

// Validate ACP's additionalDirectories for a new or resumed session. Harness
// grants physical paths only. The native lookup also settles letter case, short
// names and trailing separators, so two spellings of one directory are equal.
export function normalizeRoots(paths, cwd) {
  const primary = realpathSync.native(directory(cwd));
  const roots = new Set();
  for (const [index, path] of (paths ?? []).entries()) {
    let root;
    try {
      if (fullyQualified(path) && statSync(path).isDirectory()) root = realpathSync.native(path);
    } catch { /* Use a stable error without disclosing filesystem diagnostics. */ }
    if (!root) {
      throw RequestError.invalidParams(undefined,
        'additionalDirectories[' + index + '] must be an existing absolute directory.');
    }
    if (root !== primary) roots.add(root);
  }
  return [...roots];
}

// The same test Harness applies to a grant each time a file tool writes.
async function intact(root) {
  try {
    const target = await realpath(root);
    return relative(root, target) === '' && (await stat(target)).isDirectory();
  } catch { return false; }
}

class Roots {
  #agent;
  #instructions;
  #requested = [];
  #grants = new Map();
  #context = '';

  constructor(scope, agent) {
    this.#agent = agent;
    this.#instructions = new Instructions(scope, agent);
    // agent.ctx owns these registrations and the grants below. Harness removes
    // them with the agent and never applies them to another session.
    agent.ctx.get('systemPrompt').context({
      name: 'acp:additional-directories', order: 1000, required: true, interpolate: false,
      text: () => this.#context,
    });
    agent.ctx.on('system-prompt/assemble', async (_assembly, { signal }, next) => {
      await this.#refresh(signal);
      return next();
    });
  }

  async replace(directories) {
    this.#requested = [...directories];
    this.#revoke(directories);
    await this.#refresh();
    return [...this.#grants.keys()];
  }

  #revoke(keep) {
    for (const [root, dispose] of this.#grants) {
      if (keep.includes(root)) continue;
      dispose?.();
      this.#grants.delete(root);
    }
  }

  // Runs before every model request. While one granted directory is missing or
  // redirected, Harness refuses all workspace writes, even those inside cwd.
  // Withdraw such a root and offer it again if the directory returns.
  async #refresh(signal) {
    const requested = this.#requested;
    const active = [];
    for (const root of requested) if (await intact(root)) active.push(root);
    const instructions = active.length ? await this.#instructions.load(active, signal) : '';
    if (requested !== this.#requested) return; // A newer list has replaced this one.
    this.#revoke(active);
    const policy = this.#agent.ctx.get('sandboxPolicy');
    for (const root of active) {
      if (!this.#grants.has(root)) this.#grants.set(root, policy?.registerWritableRoot(this.#agent.session, root));
    }
    this.#context = active.length ? [
      'Additional workspace directories: ' + JSON.stringify(active) + '. ' +
        'Use absolute paths for files in them. Relative paths resolve from the current working directory. ' +
        'The current file and approval policies also apply there.',
      instructions && 'Each instruction file below applies to work in its own directory.\n\n' + instructions,
    ].filter(Boolean).join('\n\n') : '';
  }
}

// Call once at plugin start. The returned function replaces the complete list
// for one live agent and resolves with the directories that are usable now.
export function installRoots(scope) {
  const agents = new WeakMap();
  return async (agent, directories) => {
    let roots = agents.get(agent);
    if (!roots) {
      if (!directories?.length) return [];
      agents.set(agent, roots = new Roots(scope, agent));
    }
    return roots.replace(directories ?? []);
  };
}
