import { RequestError } from '@agentclientprotocol/sdk';

const modes = ['append', 'override'];
// The SDK profile's own persona. Any other text under this name is the user's.
const persona = { name: 'deployment:persona-prefix', text: 'You are a coding agent powered by the {{model}} model.' };

export function systemPromptCapabilities() {
  return { mode: { override: {} } };
}

// Errors can reach client logs, so they never quote the prompt.
export function validateSystemPrompt(value) {
  if (value == null) return;
  const { mode, content } = value;
  if (!modes.includes(mode)) throw RequestError.invalidParams(undefined, 'Unsupported system prompt mode.');
  if (!Array.isArray(content) || !content.length ||
      content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
    throw RequestError.invalidParams(undefined, 'A system prompt takes one or more text blocks.');
  }
  return { mode, text: content.map(({ text }) => text).join('\n\n') };
}

// Returns async (agent, prompt). Await it with the session's validated prompt,
// or undefined for Harness's defaults, before the first turn after each open.
export function installSystemPrompt(scope) {
  const prompts = new WeakMap();
  const order = name => scope.get('systemPrompt').getSectionOrder(name);

  // Harness sends sections as system messages, announces a changed section
  // before the next model request and repeats the current ones after compaction.
  scope.on('system-prompt/assemble', async (_, { scope: agent }, next) => {
    const assembly = await next();
    const { mode, text = '' } = prompts.get(agent) ?? {};
    const override = mode === 'override';
    if (override) {
      // General instructions come first. Policies, tools and MCP servers follow.
      const policies = order('PLAN_POLICY');
      for (const section of assembly.sections) {
        if (section.order < policies && (section.name !== persona.name || section.text === persona.text)) section.text = '';
      }
    }
    assembly.sections.push({
      name: 'acp:system-prompt',
      // An appended prompt still leaves the last word to the user's own suffix.
      order: override ? order('DEPLOYMENT_PERSONA_PREFIX') : order('DEPLOYMENT_PERSONA_SUFFIX') - 1,
      // Empty text withdraws a prompt that an earlier process left in the saved
      // session. Harness sends nothing if there was none.
      text,
      interpolate: false,
      replacement: 'The client application\'s earlier instructions no longer apply.',
    });
    return assembly;
  });

  return async (agent, prompt) => {
    // Set it before waiting, so the latest of several calls wins.
    prompts.set(agent, prompt);
    if (!prompt) return;
    // A user can configure one complete prompt. Harness then ignores all others.
    const { sections } = await scope.get('systemPrompt').assemble({ scope: agent });
    if (sections.some(section => section.complete)) throw new Error('Harness uses its own complete system prompt');
  };
}
