import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fromHarness, installation } from '../../installation.js';

let harness;

function contains(root, path) {
  const rest = relative(root, path);
  return rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
}

async function read(path, limit, signal) {
  try {
    if ((await stat(path)).size <= limit) return await readFile(path, { encoding: 'utf8', signal });
  } catch { signal?.throwIfAborted(); }
}

// Harness loads AGENTS.md and similar files for cwd, its parent project and the
// nested folders that file tools touch. It ignores every other directory. Treat
// extra roots the same way, with Harness's own discovery, settings and limits.
export class Instructions {
  #scope;
  #cwd;
  #touched = new Set();

  constructor(scope, agent) {
    this.#scope = scope;
    this.#cwd = () => agent.ctx.get('workingDirectory').get(agent.session);
    agent.ctx.on('tools/result', ({ name, arguments: args }, { isError }) => {
      if (isError || !['read', 'write', 'edit'].includes(name) || typeof args?.file_path !== 'string') return;
      const cwd = this.#cwd();
      const directory = dirname(resolve(cwd, args.file_path));
      if (!contains(cwd, directory)) this.#touched.add(directory);
    });
  }

  async load(roots, signal) {
    // A user can disable or customize this plugin in their own profile.
    const plugin = this.#scope.registry.values().find(({ name }) => name === 'agent-instructions');
    const [fiber] = plugin?.fibers ?? [];
    const config = fiber?.effectiveConfig;
    if (!config) return '';
    const { discoverBaselineInstructionFiles: discover, renderAgentInstructions: render } =
      await (harness ??= fromHarness(installation(), 'dsh-agent-instructions'));

    const touched = [...this.#touched];
    const nested = await Promise.all(touched.map(path => realpath(path).catch(() => undefined)));
    // Harness already sends the user's global files and those that apply to cwd.
    // It keeps cwd in its physical spelling, like the roots, so paths compare as text.
    const seen = new Set((await discover({ ...config, cwd: this.#cwd(), signal })).map(f => f.absolutePath));
    const files = [];
    for (const root of roots) {
      for (const path of [root, ...nested.filter(path => path && contains(root, path))]) {
        // Discovery walks up from cwd until it meets projectRoot, so spell both alike.
        const cwd = resolve(root, relative(root, path));
        for (const { absolutePath } of await discover({ ...config, cwd, projectRoot: root, signal })) {
          if (seen.has(absolutePath)) continue;
          seen.add(absolutePath);
          const content = await read(absolutePath, config.maxSourceBytes, signal);
          // CLAUDE.md is often a copy of the AGENTS.md next to it.
          const copy = dirname(absolutePath) + '\0' + content?.trim();
          if (content === undefined || seen.has(copy)) continue;
          seen.add(copy);
          files.push({ absolutePath, displayPath: absolutePath, content });
        }
      }
    }
    // Only folders with instructions need another look before the next request.
    for (const path of touched) this.#touched.delete(path);
    for (const { absolutePath } of files) this.#touched.add(dirname(absolutePath));
    if (!files.length) return '';
    // The caller's runtime context supplies the surrounding tags.
    return render(files, { maxBytes: config.maxBytes }).text.replace(/^<system-reminder>\n|\n<\/system-reminder>$/g, '');
  }
}
