// Test-only Cordis plugin loaded from a disposable DSH_HOME. Only the model
// is scripted. Harness still runs its own agent loop, file tools and approval service.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fromHarness, installation } from '../src/installation.js';
import { content, instructions } from './features-markers.js';
import { teamStream } from './team-stream.js';

export const name = 'offline-test-model';
export const inject = ['llm'];

// Harness appends prompt changes and keeps superseded text in history. Follow
// its section records to find the instructions that still apply to this request.
function systemText(messages, system = '') {
  let applied = new Map();
  for (const message of messages.filter(m => m.role === 'system')) {
    const { reset, sections } = message.source ?? {};
    if (reset) applied = new Map();
    if (!sections) applied.set(message, message.content.map(block => block.text).join('\n'));
    for (const { name, state, contentIndex } of sections ?? []) {
      if (state === 'retired') applied.delete(name);
      else applied.set(name, message.content[contentIndex].text);
    }
  }
  return [system, ...applied.values()].join('\n');
}

// Answers are booleans. Instruction text must not reach the transcript this way.
function seenInstructions({ messages, system, tools }) {
  const applied = systemText(messages, system);
  const elsewhere = JSON.stringify(messages.filter(m => m.role !== 'system'));
  const markers = Object.entries(instructions);
  return {
    ...Object.fromEntries(markers.map(([name, value]) => [name, applied.includes(value)])),
    outsideSystem: markers.some(([, value]) => elsewhere.includes(value)),
    readTool: !!tools?.some(tool => tool.name === 'read'),
  };
}

export async function apply(ctx) {
  const { LlmAdapter, LlmError } = await fromHarness(installation(), 'dsh-llm');

  // Lists markers in the order the model received them. Image bytes come from
  // the native attachment store, so a text placeholder cannot pass for an image.
  async function seenContent(message, signal) {
    const seen = [];
    for (const block of message?.content ?? []) {
      if (block.type === 'image') {
        const { mediaType, width, height } = block.attachment;
        const { data } = await ctx.get('attachments').readImage(block.attachment, signal);
        seen.push({ mediaType, width, height, sha256: createHash('sha256').update(data).digest('hex') });
      } else {
        const at = name => block.text?.indexOf(content[name]) ?? -1;
        seen.push(...Object.keys(content).filter(name => at(name) >= 0).sort((a, b) => at(a) - at(b)));
      }
    }
    return seen;
  }

  class ScriptedModel extends LlmAdapter {
    async resolveModel(provider, model) {
      const efforts = ['off', 'low', 'high', 'max'].map(id => ({ id, name: id }));
      return { provider, id: model, name: model, context: { contextWindow: 1_048_576 },
        // Same as the real catalog. Harness replaces images for a text-only model.
        inputModalities: model === 'deepseek-flash' ? ['text', 'image'] : ['text'],
        reasoning: { efforts, defaultEffort: 'high' } };
    }

    async *stream({ messages, system, signal, model, reasoningEffort, tools }) {
      const index = messages.findLastIndex(m => m.role === 'user' && m.source.kind === 'user');
      const childTask = messages.findLastIndex(m => m.role === 'user' && m.source.kind === 'agent-message' &&
        m.content.some(b => b.text?.startsWith('team-fixture-')));
      if (childTask >= 0 && childTask >= index) {
        yield* teamStream({ messages, signal, tools, system: systemText(messages, system) }, childTask);
        return;
      }
      const completion = messages.slice(index + 1).findLast(m => m.role === 'user' && m.source.kind === 'subagent-settled');
      if (completion) {
        const report = completion.content.find(b => b.text?.includes('TEAM-RESULT '));
        yield { type: 'text-delta', index: 0, text: report?.text ?? 'No teammate report' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const text = messages[index]?.content.map(block => block.text).join('') ?? '';
      const result = messages.slice(index + 1).find(m => m.role === 'tool');
      if (text === 'auth-error') throw new LlmError('private-test-detail', 'ACCOUNT_TOKEN_INVALID');
      if (text === 'slow') {
        yield { type: 'text-delta', index: 0, text: 'started' };
        await delay(20_000, undefined, { signal });
      }
      if (!result && ['shell', 'background', 'review', 'todos', 'mcp', 'edit', 'patch'].includes(text)) {
        const [name, args] = {
          edit: ['edit', { file_path: 'sample.txt', old_string: 'orchard-617', new_string: 'orchard-922',
            sandbox_permissions: 'workspace-write', justification: 'Update the test marker.' }],
          patch: ['apply_patch', {
            input: ['*** Begin Patch', '*** Update File: sample.txt', '*** Move to: moved.txt', '@@',
              '-orchard-922 🥝', '+orchard-723 🥝', '*** Add File: extra.txt', '+second', '*** End Patch'].join('\n'),
            sandbox_permissions: 'workspace-write', justification: 'Test a two-file change.' }],
          shell: process.platform === 'win32'
            ? ['pwsh', { command: "Write-Output 'shell-615'", description: 'Print the disposable shell test marker' }]
            : ['bash', { command: 'echo shell-615', description: 'Print the disposable shell test marker' }],
          background: process.platform === 'win32'
            ? ['pwsh', { command: "Write-Output 'early-marker'; Start-Sleep -Seconds 12", run_in_background: true,
              description: 'Print a marker and wait for cancellation' }]
            : ['bash', { command: 'echo early-marker && sleep 12', run_in_background: true,
              description: 'Print a marker and wait for cancellation' }],
          review: ['exit_plan_mode', { plan: '# Sample plan\n\nRead the fixture.' }],
          todos: ['todo_write', { todos: [{ content: 'Check fixture', status: 'in_progress' }] }],
          mcp: [tools?.find(tool => tool.name.endsWith('echo_fixture'))?.name ?? 'missing_echo_fixture', {}],
        }[text];
        yield { type: 'tool-call-delta', index: 0, id: 'fixture-' + text, name, argumentsDelta: JSON.stringify(args) };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      if (text.startsWith('call ') && !result) {
        const [name, args] = JSON.parse(text.slice(5));
        yield { type: 'tool-call-delta', index: 0, id: 'call-' + index, name, argumentsDelta: JSON.stringify(args) };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      if (text.startsWith('write-') && !result) {
        yield {
          type: 'tool-call-delta', index: 0, id: 'example-write', name: 'write',
          argumentsDelta: JSON.stringify({
            file_path: text + '.txt', content: 'Created after approval.',
            sandbox_permissions: 'workspace-write', justification: 'Create a disposable test file.',
          }),
        };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      if (text === 'read' && !result) {
        yield { type: 'reasoning-delta', index: 0, text: 'Checking ' };
        yield { type: 'reasoning-delta', index: 0, text: 'fixture.' };
        yield { type: 'text-delta', index: 1, text: 'Opening file.\n' };
        yield {
          type: 'tool-call-delta', index: 2, id: 'example-1', name: 'read',
          argumentsDelta: JSON.stringify({ file_path: 'sample.txt' }),
        };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const previous = messages.slice(0, index).findLast(m => m.role === 'user' && m.source.kind === 'user');
      const probe = text === 'probe-team-tools' ? tools.map(tool => tool.name).filter(name =>
        /^(team_task_|subagent|send_message|interrupt_agent|list_agents|wait_agent)/.test(name)).sort() :
        text.startsWith('probe-instructions') ? seenInstructions({ messages, system, tools }) :
        text.startsWith('probe-input') ? await seenContent(messages[index], signal) :
        text.startsWith('probe-previous') ? await seenContent(previous, signal) : undefined;
      const answer = probe ? JSON.stringify(probe) : text === 'config' ? model + '/' + reasoningEffort :
        text === 'previous' ? previous?.content.map(block => block.text).join('') : result
        ? result.isError ? 'refused' : result.content.map(block => block.text).join('')
        : text;
      yield { type: 'text-delta', index: 0, text: 'Answer ' };
      yield { type: 'text-delta', index: 0, text: answer };
      yield { type: 'finish', reason: { kind: text === 'limit' ? 'max-tokens' : 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['deepseek-official'], new ScriptedModel());
  // Harness's own default persona names the model. A synthetic name there shows
  // whether that built-in line still applies. No test has to copy its text.
  ctx.on('system-prompt/assemble', (assembly, context, next) => {
    assembly.variables.model = instructions.builtin;
    return next();
  });
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next();
    if (exec.name === 'read' && decision.kind === 'allow') {
      return { kind: 'ask', reason: 'Fixture permission for sample.txt' };
    }
    return decision;
  });
}
