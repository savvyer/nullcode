/**
 * Removes from pi's own environment, once pi runs, the provider keys its tool subprocesses must not
 * inherit (pi's bash tool spawns every command with `...process.env`, `utils/shell.js getShellEnv`).
 * The key of each provider nullcode offers moves into pi's memory as the provider's literal
 * `apiKey` (`pi.registerProvider`), so model requests still authenticate while npm scripts, tests
 * and dependency lifecycle scripts the agent runs never see it. Nothing is written to auth.json or
 * any other file.
 *
 * pi's own short startup subprocesses run before extensions load and still see the keys.
 * Rejected: `--api-key` (visible in `ps`), auth.json (a file), stripping per command with the bash
 * tool's `spawnHook` (misses the RPC `bash` command, codemode and pi's other spawners).
 *
 * pi re-imports extensions for every runtime it builds, after the variables are gone, so the keys
 * are kept on `globalThis` under a registered symbol for the life of the pi process.
 *
 * Providers the user added (`ADDED_PROVIDERS_FILE`, written by src/main/catalog/catalog.ts) are
 * registered whole here, each with its key or a placeholder: pi offers no model of a provider
 * without a key, and a server without auth ignores it. Registered one by one, a provider pi rejects
 * leaves the others and models.json working.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent';
import { ADDED_PROVIDERS_FILE, addedKeyEnv, isAddedProvider, PROVIDERS } from '../../src/shared/api.ts';

const KEYS = Symbol.for('nullcode.runtime-env.keys');
/** As pi's own llama.cpp provider sends without a key. */
const NO_KEY = 'local';

type KeyStash = { [KEYS]?: Map<string, string> };

/**
 * Escapes a key for pi's config value syntax (`core/resolve-config-value.js`): `$$` is a literal
 * `$` and `$!` a literal `!`, so a key is never read as `$ENV` interpolation or a `!command`.
 */
export function literalConfigValue(key: string): string {
  return key.replace(/[$!]/g, '$$$&');
}

export default function runtimeEnv(pi: ExtensionAPI): void {
  const stash = globalThis as KeyStash;
  const keys = (stash[KEYS] ??= new Map<string, string>());
  // Keyed by variable: providers that share one (OpenCode Go and Zen) get the same key.
  for (const provider of PROVIDERS) {
    const value = process.env[provider.env];
    if (value) keys.set(provider.env, value);
    delete process.env[provider.env];
    const key = keys.get(provider.env);
    if (key) pi.registerProvider(provider.id, { apiKey: literalConfigValue(key) });
  }
  for (const [id, config] of Object.entries(readAdded())) {
    const env = addedKeyEnv(id);
    const value = process.env[env];
    if (value) keys.set(env, value);
    delete process.env[env];
    try {
      pi.registerProvider(id, { ...config, apiKey: literalConfigValue(keys.get(env) ?? NO_KEY) });
    } catch (error) {
      console.error(`nullcode: provider ${id} was not registered: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function readAdded(): Record<string, ProviderConfig> {
  const dir = process.env['PI_CODING_AGENT_DIR'];
  if (!dir) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path.join(dir, ADDED_PROVIDERS_FILE), 'utf8'));
  } catch {
    return {};
  }
  if (typeof raw !== 'object' || raw === null) return {};
  return Object.fromEntries(Object.entries(raw).filter(([id]) => isAddedProvider(id))) as Record<string, ProviderConfig>;
}
