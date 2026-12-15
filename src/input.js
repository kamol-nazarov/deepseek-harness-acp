import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, parse } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';

export function input(blocks) {
  const content = blocks.map(block => {
    if (block.type === 'text') return { type: 'text', text: block.text };
    // Give the URI to Harness as context. Never fetch or open a link in the bridge.
    if (block.type === 'resource_link') return { type: 'text', text: block.name + ' <' + block.uri + '>' };
    throw RequestError.invalidParams(undefined, 'Send text or resource links.');
  });
  if (!content.some(block => block.text.trim())) throw RequestError.invalidParams(undefined, 'Empty prompt');
  return content;
}

// On Windows, isAbsolute('\\project') is true even though the drive depends
// on where the adapter was launched. ACP workspaces must stand on their own.
export function fullyQualified(path) {
  return typeof path === 'string' && isAbsolute(path) &&
    (process.platform !== 'win32' || parse(path).root.length > 1);
}

export function directory(path) {
  try {
    // Preserve the spelling that earlier versions used in session indexes.
    if (fullyQualified(path) && statSync(path).isDirectory()) return realpathSync(path);
  } catch { /* Use a stable error without disclosing filesystem diagnostics. */ }
  throw RequestError.invalidParams(undefined, 'cwd must be an existing absolute directory.');
}
