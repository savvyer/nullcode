/**
 * Keys are decrypted only in the main process, only to build a pi child's environment and an added
 * provider's model list request; the renderer sees `configured` and the last 4 characters. The
 * decrypted keys are kept in memory until a key changes, so starting pi processes asks the OS
 * secret store once.
 */
import { storedKeyEnv, isAddedProvider, KEY_OWNERS, keyEnv, keyName, keyOwner, keyTail, providerById, type ProviderKeyStatus, type SecretBackend, type SecretsStatus } from '../shared/api.ts';
import { Emitter } from '../shared/emitter.ts';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { isRecord, readJson, writeFileAtomic } from './fs-util.ts';

/** The subset of Electron `safeStorage` nullcode uses (its async API; the sync one is deprecated in Electron 45). */
export interface SecretCrypto {
  isEncryptionAvailable(): Promise<boolean>;
  encryptString(plain: string): Promise<Buffer>;
  /** `shouldReEncrypt`: the key was rotated; encrypt the result again and store it. */
  decryptString(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  backend(): SecretBackend;
}

interface StoredKey {
  blob: string;
  last4: string;
  savedAt: string;
}

/** A key: printable ASCII without spaces (it becomes an environment variable). */
const KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;
/** A shorter key of a hosted provider is a paste gone wrong; the user's own servers take any (`ollama`, `EMPTY`). */
const MIN_HOSTED_KEY = 8;

export function backendName(platform: NodeJS.Platform, linuxBackend?: string): SecretBackend {
  if (platform === 'darwin') return 'keychain';
  if (platform === 'win32') return 'dpapi';
  if (linuxBackend === 'basic_text') return 'basic_text';
  if (linuxBackend === 'gnome_libsecret') return 'libsecret';
  if (linuxBackend?.startsWith('kwallet')) return 'kwallet';
  return 'unknown';
}

/** Each text encrypted with the OS secret store, as base64; fails when the store is not available. */
export async function sealSecrets(crypto: SecretCrypto, plain: readonly string[]): Promise<string[]> {
  if (!(await crypto.isEncryptionAvailable())) throw new AppFailure('encryption-unavailable', 'the OS secret store is not available');
  return Promise.all(plain.map(async (text) => (await crypto.encryptString(text)).toString('base64')));
}

export class SecretStore extends Emitter<{ changed: Record<string, never> }> {
  readonly #file: string;
  readonly #crypto: SecretCrypto;
  readonly #fixed: Record<string, string>;
  #keys = new Map<string, StoredKey>();
  /** Result of the last `envKeys` decryption; cleared when the keys change. */
  #envKeys: Promise<Record<string, string>> | null = null;

  /**
   * @param fixed Keys by key owner's id that e2e runs hand in (they cannot write the OS secret store);
   *   empty in the app, which takes keys from the store only, never from its environment.
   */
  constructor(file: string, crypto: SecretCrypto, fixed: Record<string, string> = {}) {
    super();
    this.#file = file;
    this.#crypto = crypto;
    this.#fixed = fixed;
  }

  /** Reads the file (without decrypting anything). */
  async load(): Promise<void> {
    const raw = await readJson(this.#file);
    this.#keys.clear();
    this.#envKeys = null;
    if (!isRecord(raw) || !isRecord(raw['providers'])) return;
    for (const [id, value] of Object.entries(raw['providers'])) {
      if (!keyEnv(id) || !isRecord(value)) continue;
      const { blob, last4, savedAt } = value;
      if (typeof blob === 'string' && typeof last4 === 'string' && typeof savedAt === 'string') this.#keys.set(id, { blob, last4: last4.slice(-4), savedAt });
    }
  }

  /** Never includes key material beyond the last 4 characters. */
  async status(): Promise<SecretsStatus> {
    const backend = this.#crypto.backend();
    const providers: ProviderKeyStatus[] = KEY_OWNERS.map((p) => {
      const stored = this.#keys.get(p.id);
      const fixed = this.#fixed[p.id];
      return {
        id: p.id,
        name: keyName(p.id),
        configured: stored !== undefined || !!fixed,
        last4: stored?.last4 ?? (fixed ? keyTail(fixed) : null),
      };
    });
    const added = Object.fromEntries([...this.#keys].filter(([id]) => isAddedProvider(id)).map(([id, k]) => [id, { last4: k.last4, savedAt: k.savedAt }]));
    return { backend, encryptionAvailable: await this.#crypto.isEncryptionAvailable(), weak: backend === 'basic_text', hasKey: KEY_OWNERS.some((p) => this.hasKey(p.id)), providers, added };
  }

  async set(provider: string, key: string): Promise<void> {
    if (!keyEnv(provider)) throw new AppFailure('not-found', `unknown provider ${provider}`);
    const min = isAddedProvider(provider) ? 1 : MIN_HOSTED_KEY;
    if (key.length < min || !KEY_PATTERN.test(key)) throw new AppFailure('invalid-argument', `the key must be ${min}-512 printable characters without spaces`);
    const [blob] = await sealSecrets(this.#crypto, [key]);
    this.#keys.set(provider, { blob: blob!, last4: keyTail(key), savedAt: new Date().toISOString() });
    await this.#changed();
  }

  async remove(provider: string): Promise<void> {
    if (!keyEnv(provider)) throw new AppFailure('not-found', `unknown provider ${provider}`);
    // Without a key nothing changes, so pi processes are not restarted for nothing.
    if (!this.#keys.delete(provider)) return;
    await this.#changed();
  }

  /** Whether a provider has a key (its own or the shared one); added providers need none. */
  hasKey(provider: string): boolean {
    if (isAddedProvider(provider)) return true;
    const owner = providerById(keyOwner(provider));
    return !!owner && (this.#keys.has(owner.id) || !!this.#fixed[owner.id]);
  }

  /**
   * A key that fails to decrypt (secret store reset, other user) is skipped and reported.
   * @returns `{ ENV_NAME: key }` (a fresh copy; decrypted once until the keys change).
   */
  async envKeys(): Promise<Record<string, string>> {
    this.#envKeys ??= this.#decryptAll().catch((error: unknown) => {
      this.#envKeys = null;
      throw error;
    });
    return { ...(await this.#envKeys) };
  }

  /** An added provider's key, or null without one. */
  async addedKey(provider: string): Promise<string | null> {
    return (await this.envKeys())[storedKeyEnv(provider)] ?? null;
  }

  async #decryptAll(): Promise<Record<string, string>> {
    const out: Record<string, string> = Object.fromEntries(Object.entries(this.#fixed).map(([id, key]) => [storedKeyEnv(id), key]));
    let rotated = false;
    for (const [id, stored] of this.#keys) {
      try {
        const { result, shouldReEncrypt } = await this.#crypto.decryptString(Buffer.from(stored.blob, 'base64'));
        out[keyEnv(id)!] = result;
        if (shouldReEncrypt) {
          stored.blob = (await this.#crypto.encryptString(result)).toString('base64');
          rotated = true;
        }
      } catch (error) {
        console.error(`nullcode: cannot decrypt the key of ${id}: ${errorMessage(error)}`);
      }
    }
    if (rotated) await this.#save();
    return out;
  }

  async #changed(): Promise<void> {
    this.#envKeys = null;
    await this.#save();
    this.emit('changed', {});
  }

  async #save(): Promise<void> {
    const providers = Object.fromEntries(this.#keys);
    await writeFileAtomic(this.#file, `${JSON.stringify({ version: 1, providers }, null, 2)}\n`);
  }
}
