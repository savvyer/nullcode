/**
 * nullcode runtime environment: a pi extension that removes from pi's own environment, once pi is
 * running, the variables that pi's tool subprocesses must not inherit (pi's bash tool spawns every
 * command with `...process.env`, `utils/shell.js getShellEnv`).
 *
 * - `ELECTRON_RUN_AS_NODE`: the app starts pi with the Electron binary in Node mode; without this,
 *   Electron-based CLIs the user runs from the agent (editors, other Electron apps) would start as
 *   plain Node. pi 1.6.0 never re-executes `process.execPath` in RPC mode (it does so only for
 *   `pi update`), so pi itself does not need it.
 * - The key of each provider nullcode offers (`OPENCODE_API_KEY`, `KIMI_API_KEY`, ...): the key moves into pi's
 *   memory as the provider's literal `apiKey` (`pi.registerProvider`), so model requests still
 *   authenticate while npm scripts, tests and dependency lifecycle scripts the agent runs never see
 *   it. Nothing is written to auth.json or any other file.
 *
 * pi re-imports extensions for every runtime it builds (`new_session`, `switch_session`, `fork`,
 * `clone`), after the variable is gone, so the key is kept on `globalThis` under a registered symbol
 * for the life of the pi process.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { PROVIDERS } from '../src/shared/api.ts';

const KEYS = Symbol.for('nullcode.runtime-env.keys');

type KeyStash = { [KEYS]?: Map<string, string> };

/**
 * Escapes a key for pi's config value syntax (`core/resolve-config-value.js`): `$$` is a literal
 * `$` and `$!` a literal `!`, so a key is never read as `$ENV` interpolation or a `!command`.
 * @param key The raw key.
 * @returns A config value that resolves to exactly `key`.
 */
export function literalConfigValue(key: string): string {
  return key.replace(/[$!]/g, '$$$&');
}

/** Extension entry point. */
export default function runtimeEnv(pi: ExtensionAPI): void {
  delete process.env['ELECTRON_RUN_AS_NODE'];
  const stash = globalThis as KeyStash;
  const keys = (stash[KEYS] ??= new Map<string, string>());
  // Read every variable before deleting any: OpenCode Go and Zen share OPENCODE_API_KEY.
  for (const provider of PROVIDERS) {
    const value = process.env[provider.env];
    if (value) keys.set(provider.id, value);
  }
  for (const provider of PROVIDERS) {
    delete process.env[provider.env];
    const key = keys.get(provider.id);
    if (key) pi.registerProvider(provider.id, { apiKey: literalConfigValue(key) });
  }
}
