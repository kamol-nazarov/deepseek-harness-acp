// Web search and fetch in a worker that serves the DeepSeek account.
//
// Two Harness plugins bill DeepSeek web calls. On the account route both send
// the account sign-in first and, once the account has signed out, the API key
// saved in Harness:
// - web-deepseek-api, the Search and Fetch APIs, through its searchBilling and
//   fetchBilling settings. Their default, auto, orders account, then api-key.
// - web-search-deepseek, legacy Messages search and the default search on a
//   DeepSeek route. It has no billing setting and falls back to apiKeyEnv.
// In such a worker, unless DSH_ACP_ALLOW_API_KEY=1, this sets both billings to
// account and points the default apiKeyEnv at a reference that holds nothing.
// After a sign-out those calls fail, or Harness withholds the tools, as the
// model route fails, instead of billing the key.
//
// Changes stay in this process. Harness's loader commits these volatile
// settings into the running plugins without a restart and writes no profile.
// Explicit settings stay: a billing other than auto, a custom apiKeyEnv, and an
// own endpoint. Inside Harness a Search or Fetch API endpoint of its own takes
// precedence over billing, and legacy search with baseURL or
// DEEPSEEK_SEARCH_BASE_URL is left alone. Only the name in apiKeyEnv is
// compared here. No credential or literal key is read.
import { randomBytes } from 'node:crypto';

const api = { id: 'web-deepseek-api', name: '@deepseek-ai/dsh-web-deepseek-api' };
const legacy = { id: 'web-search-deepseek', name: '@deepseek-ai/dsh-web-search-deepseek' };
const billings = ['searchBilling', 'fetchBilling'];
// Harness's reference for its saved API key, the default of legacy search.
const savedKey = 'DEEPSEEK_API_KEY';
// A reference that neither Harness's store nor any environment holds. It is
// new for each worker process and follows Harness's reference syntax.
const noKey = 'DSH_ACP_ACCOUNT_ONLY_' + randomBytes(16).toString('hex').toUpperCase();
const searchBase = 'DEEPSEEK_SEARCH_BASE_URL';

// The two tools that call ctx.web in the sdk profile. A profile reload restores
// the settings from disk, so check again before each of them.
export const webTools = new Set(['web_search', 'web_fetch']);

const accountOnly = ({ provider, env = process.env }) =>
  provider === 'deepseek-account' && env.DSH_ACP_ALLOW_API_KEY !== '1';
// Plain settings. A !!js expression is not evaluated here.
const plain = value => value !== null && typeof value === 'object' && typeof value.__jsExpr !== 'string' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

// The web-deepseek-api settings for a worker, or undefined to keep them.
// Only an unset or auto billing changes. The result is a new object.
export function accountBilling(config, choice) {
  if (!accountOnly(choice) || (config != null && !plain(config))) return;
  const automatic = billings.filter(field => config?.[field] == null || config[field] === 'auto');
  if (automatic.length) return { ...config, ...Object.fromEntries(automatic.map(field => [field, 'account'])) };
}

// The web-search-deepseek settings for a worker, or undefined to keep them.
// `searchBaseURL` is DEEPSEEK_SEARCH_BASE_URL from Harness's launch environment.
export function accountSearch(config, { searchBaseURL, ...choice }) {
  if (!accountOnly(choice) || (config != null && !plain(config))) return;
  if (config?.baseURL != null || searchBaseURL !== undefined) return;
  if (config?.apiKeyEnv == null || config.apiKeyEnv === savedKey) return { ...config, apiKeyEnv: noKey };
}

// Applies both to the running plugins. Repeating it is cheap and changes
// nothing once the settings fit. Resolves to a status for each plugin id:
// 'changed', 'unchanged', or 'absent' when Harness runs no such plugin.
export async function guardWebBilling(ctx, provider, env = process.env) {
  const launched = ctx.get('launchEnvironment');
  const searchBaseURL = launched ? launched.get(searchBase)?.value : env[searchBase];
  const rules = new Map([
    [api, config => accountBilling(config, { provider, env })],
    [legacy, config => accountSearch(config, { provider, env, searchBaseURL })],
  ]);
  const status = Object.fromEntries([...rules.keys()].map(({ id }) => [id, 'absent']));
  for (const entry of [...ctx.get('loader')?.entries() ?? []]) {
    const plugin = [...rules.keys()].find(({ id, name }) => entry.options.id === id && entry.options.name === name);
    if (!plugin || !entry.fiber?.uid) continue;
    const config = rules.get(plugin)(entry.options.config);
    if (config) await entry.update({ config });
    status[plugin.id] = config || status[plugin.id] === 'changed' ? 'changed' : 'unchanged';
  }
  return status;
}
