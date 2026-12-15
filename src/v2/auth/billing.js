import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';

export const harnessHome = (manifest, env) =>
  createRequire(manifest)('@deepseek-ai/dsh-home-paths').resolveDshHome(undefined, env);

// A worker uses the signed-in account and otherwise Harness's API key. Left
// alone, signing out would move the next session to the key without a word.
// This note prevents that. It sits on disk because clients sign out from a
// process of their own, and its existence is all that matters.
export class Billing {
  #folder;
  #note;
  #approved;

  constructor(manifest, env) {
    this.#folder = join(harnessHome(manifest, env), 'deepseek-harness-acp');
    this.#note = join(this.#folder, 'account-only');
    this.#approved = env.DSH_ACP_ALLOW_API_KEY === '1';
  }

  requireAccount() {
    mkdirSync(this.#folder, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(this.#note, 'deepseek-harness-acp used or signed out a DeepSeek account. It bills an API key saved\n' +
        'in Harness only if DSH_ACP_ALLOW_API_KEY=1 is set or this file is deleted.\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  get allowsKey() {
    if (this.#approved) return true;
    try {
      statSync(this.#note);
      return false;
    } catch (error) {
      return error.code === 'ENOENT';
    }
  }
}

// Call once a worker has reported its route and before it gets a prompt.
export function admitRoute(manifest, provider, env = process.env) {
  const billing = new Billing(manifest, env);
  if (provider === 'deepseek-account') billing.requireAccount();
  else if (!billing.allowsKey) {
    throw RequestError.authRequired(undefined, 'The DeepSeek account is signed out. Sign in again, ' +
      'or set DSH_ACP_ALLOW_API_KEY=1 to bill the API key saved in Harness.');
  }
}
