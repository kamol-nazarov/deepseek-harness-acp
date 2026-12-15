import { validateHeaderName, validateHeaderValue } from 'node:http';
import { RequestError } from '@agentclientprotocol/sdk';
import { MODEL } from '../harness.js';
import { fullyQualified } from '../input.js';
import { permissionChoices } from './permissions.js';

export const defaults = Object.freeze({
  model: MODEL, mode: 'default', thought_level: 'high', permissions: 'default', teamwork: false,
});

const fields = [
  ['model', 'Model', [[MODEL, 'DeepSeek V4.1 Flash'], ['deepseek-v4-pro', 'DeepSeek V4 Pro']]],
  ['mode', 'Mode', [['default', 'Default'], ['plan', 'Plan']]],
  ['thought_level', 'Reasoning', [['off', 'Off'], ['low', 'Low'], ['high', 'High'], ['max', 'Max']]],
  ['permissions', 'Harness permissions', permissionChoices],
];

export function configOptions(config, available) {
  const selectors = fields.flatMap(([configId, name, choices]) => {
    const permissions = configId === 'permissions';
    // T3 uses the "mode" category for entering and leaving plan mode.
    // Keep the sandbox separate so restoring a plan cannot restore a grant.
    if (permissions && available) {
      if (!available.length) return [];
      choices = choices.filter(([id]) => id === 'default' || available.includes(id));
    }
    return [{ configId, category: permissions ? '_permissions' : configId, name,
      type: 'select', currentValue: config[configId] ?? defaults[configId],
      options: choices.map(([value, name, description]) => ({ value, name, ...(description && { description }) })),
    }];
  });
  return [...selectors, {
    configId: 'teamwork', category: '_teamwork', name: 'Agent teamwork', type: 'boolean',
    description: 'Let Harness agents share a task board and work in this checkout. This can use more tokens.',
    currentValue: config.teamwork === true,
  }];
}

export function select(config, { type, configId, value }) {
  if (configId === 'teamwork' && type === 'boolean' && typeof value === 'boolean') {
    return { ...config, teamwork: value };
  }
  const field = fields.find(([id]) => id === configId);
  if (type !== 'id' || !field?.[2].some(([id]) => id === value)) {
    throw RequestError.invalidParams(undefined, 'Unknown session setting or value.');
  }
  return { ...config, [configId]: value };
}

function invalid() {
  throw RequestError.invalidParams(undefined, 'Invalid or unsupported MCP server configuration.');
}

function pairs(entries = [], http = false) {
  const keys = new Set();
  const values = Object.create(null);
  for (const { name, value } of entries) {
    const key = http || process.platform === 'win32' ? name.toLowerCase() : name;
    if (!name || /[=\0]/.test(name) || keys.has(key) || value.includes('\0') ||
        value.includes('$' + '{credential:')) invalid();
    if (http) {
      try { validateHeaderName(name); validateHeaderValue(name, value); } catch { invalid(); }
    }
    keys.add(key);
    values[name] = value;
  }
  return values;
}

// Keep these objects in this connection and its private worker only. In
// particular env and headers never belong in argv, the session index or ACP.
export function mcpEntries(servers = [], cwd) {
  const seen = new Set();
  return servers.map(server => {
    const { name, type } = server;
    if (!name.trim() || seen.has(name) || /[\0\r\n]/.test(name)) invalid();
    seen.add(name);
    if (type === 'stdio') {
      const { command, args = [], env } = server;
      if (!fullyQualified(command) || [command, ...args].some(s => s.includes('\0'))) invalid();
      return { name, entry: { transport: 'stdio', command, args, env: pairs(env), cwd } };
    }
    if (type === 'http') {
      const url = URL.parse(server.url);
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) invalid();
      return { name, entry: { transport: 'streamable-http', url: url.href, headers: pairs(server.headers, true) } };
    }
    invalid();
  });
}
