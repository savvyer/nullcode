/**
 * Removes from pi's own environment, once pi runs, the provider keys its tool subprocesses must not
 * inherit (pi's bash tool spawns every command with `...process.env`, `utils/shell.js getShellEnv`).
 * Keys arrive under nullcode's own names (`storedKeyEnv`), never pi's: the app drops pi's key
 * variables from what pi inherits. Each key moves into pi's memory as the literal `apiKey` of the
 * providers that use it (`pi.registerProvider`), so model requests still authenticate while npm scripts, tests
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
 * leaves the others and models.json working. llama.cpp is pi's own provider (llama.ts).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent';
import { ADDED_PROVIDERS_FILE, isAddedProvider, KEY_ENV_PREFIX, keyOwner, LLAMA_CPP, PROVIDERS, storedKeyEnv } from '../../src/shared/api.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { isRecord } from '../../src/shared/guards.ts';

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

/** A key taken out of the environment, by its variable (llama.ts). */
export const storedKey = (variable: string): string | undefined => (globalThis as KeyStash)[KEYS]?.get(variable);

export default function runtimeEnv(pi: ExtensionAPI): void {
  const stash = globalThis as KeyStash;
  const keys = (stash[KEYS] ??= new Map<string, string>());
  // Every key variable leaves the environment, also one whose provider is no longer listed.
  for (const name of Object.keys(process.env).filter((n) => n.startsWith(KEY_ENV_PREFIX))) {
    const value = process.env[name];
    if (value) keys.set(name, value);
    delete process.env[name];
  }
  for (const provider of PROVIDERS) {
    // Providers that share a key (OpenCode Go and Zen) get their owner's.
    const key = keys.get(storedKeyEnv(keyOwner(provider.id)));
    if (key) pi.registerProvider(provider.id, { apiKey: literalConfigValue(key) });
  }
  for (const [id, config] of Object.entries(readAdded())) {
    try {
      pi.registerProvider(id, { ...config, apiKey: literalConfigValue(keys.get(storedKeyEnv(id)) ?? NO_KEY) });
    } catch (error) {
      console.error(`nullcode: provider ${id} was not registered: ${errorMessage(error)}`);
    }
  }
}

/** `ADDED_PROVIDERS_FILE` as the catalog wrote it; empty without one. */
export function readAddedFile(): Record<string, unknown> {
  const dir = process.env['PI_CODING_AGENT_DIR'];
  if (!dir) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(path.join(dir, ADDED_PROVIDERS_FILE), 'utf8'));
    return isRecord(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** The providers to register whole; llama.cpp's entry is only its address (llama.ts). */
function readAdded(): Record<string, ProviderConfig> {
  return Object.fromEntries(Object.entries(readAddedFile()).filter(([id]) => isAddedProvider(id) && id !== LLAMA_CPP)) as Record<string, ProviderConfig>;
}
