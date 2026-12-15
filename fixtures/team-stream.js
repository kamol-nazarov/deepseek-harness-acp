import { setTimeout as delay } from 'node:timers/promises';

// Exercises the installed spawn/fork providers, the SDK's tree wait and the
// native completion message. Only the LLM endpoint is scripted.
export async function* teamStream({ messages, signal, tools, system }, taskIndex) {
  const instruction = messages[taskIndex].content.find(b => b.text?.startsWith('team-fixture-')).text;
  const after = messages.slice(taskIndex + 1);
  const result = after.find(m => m.role === 'tool');
  if (instruction === 'team-fixture-wait' && result) await delay(30_000, undefined, { signal });
  if (!result && instruction !== 'team-fixture-report') {
    const write = instruction.startsWith('team-fixture-write');
    const name = write ? 'write' : 'team_task_create';
    const args = write ? { file_path: instruction + '.txt', content: 'From the teammate.',
      sandbox_permissions: 'workspace-write', justification: 'Fixture only.' } :
      { subject: instruction === 'team-fixture-wait' ? 'Waiting for Stop' : 'Teammate checked sample',
        description: 'A native child made this task.' };
    yield { type: 'tool-call-delta', index: 0, id: 'child-tool', name, argumentsDelta: JSON.stringify(args) };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
    return;
  }
  const marker = JSON.stringify({ tools: tools?.some(t => t.name === 'team_task_create'),
    instructions: system.includes('TEST-TEAM-INSTRUCTION'),
    denied: result?.isError ?? false });
  yield { type: 'text-delta', index: 0, text: 'TEAM-RESULT ' + marker };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
