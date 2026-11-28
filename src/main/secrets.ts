/**
 * API keys encrypted with Electron safeStorage (Keychain, DPAPI, libsecret/KWallet) and stored as
 * base64 blobs in `<userData>/secrets.json`. Keys are decrypted only in the main process, only to
 * build a pi child's environment; the renderer sees `configured` and the last 4 characters. The
 * decrypted keys are kept in memory until a key changes, so starting pi processes asks the OS
 * secret store once. The crypto backend is injected so tests run without Electron.
 */
import { KEY_OWNERS, keyOwner, PROVIDERS, type ProviderKeyStatus, type SecretBackend, type SecretsStatus } from '../shared/api.ts';
import { Emitter } from '../shared/emitter.ts';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { isRecord, readJson, writeFileAtomic } from './fs-util.ts';

/** The subset of Electron `safeStorage` nullcode uses (its async API; the sync one is deprecated in Electron 45). */
export interface SecretCrypto {
  isEncryptionAvailable(): Promise<boolean>;
  encryptString(plain: string): Promise<Buffer>;
  /** `shouldReEncrypt`: the key was rotated; encrypt the result again and store it. */
  decryptString(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  /** Storage backend name (`safeStorage.getSelectedStorageBackend()` on Linux). */
  backend(): SecretBackend;
}

interface StoredKey {
  blob: string;
  last4: string;
  savedAt: string;
}

/** A key: printable ASCII without spaces (it becomes an environment variable). */
const KEY_PATTERN = /^[\x21-\x7e]{8,512}$/;

/**
 * Maps Electron's backend names to `SecretBackend`.
 * @param platform `process.platform`.
 * @param linuxBackend `safeStorage.getSelectedStorageBackend()` on Linux.
 * @returns The backend.
 */
export function backendName(platform: NodeJS.Platform, linuxBackend?: string): SecretBackend {
  if (platform === 'darwin') return 'keychain';
  if (platform === 'win32') return 'dpapi';
  if (linuxBackend === 'basic_text') return 'basic_text';
  if (linuxBackend === 'gnome_libsecret') return 'libsecret';
  if (linuxBackend?.startsWith('kwallet')) return 'kwallet';
  return 'unknown';
}

/** Whether an id owns a key (Zen uses OpenCode Go's). */
function isOwner(id: string): boolean {
  return KEY_OWNERS.some((p) => p.id === id);
}

/** Encrypted key file; emits `changed` after a key was saved or removed. */
export class SecretStore extends Emitter<{ changed: Record<string, never> }> {
  readonly #file: string;
  readonly #crypto: SecretCrypto;
  readonly #env: NodeJS.ProcessEnv;
  #keys = new Map<string, StoredKey>();
  /** Result of the last `envKeys` decryption; cleared when the keys change. */
  #envKeys: Promise<Record<string, string>> | null = null;

  /**
   * @param file `<userData>/secrets.json`.
   * @param crypto safeStorage (or a test double).
   * @param env The app's environment (keys set there are used when none is saved).
   */
  constructor(file: string, crypto: SecretCrypto, env: NodeJS.ProcessEnv) {
    super();
    this.#file = file;
    this.#crypto = crypto;
    this.#env = env;
  }

  /** Reads the file (without decrypting anything). */
  async load(): Promise<void> {
    const raw = await readJson(this.#file);
    this.#keys.clear();
    this.#envKeys = null;
    if (!isRecord(raw) || !isRecord(raw['providers'])) return;
    for (const [id, value] of Object.entries(raw['providers'])) {
      if (!isOwner(id) || !isRecord(value)) continue;
      const { blob, last4, savedAt } = value;
      if (typeof blob === 'string' && typeof last4 === 'string' && typeof savedAt === 'string') this.#keys.set(id, { blob, last4: last4.slice(-4), savedAt });
    }
  }

  /**
   * Status for the UI; never includes key material beyond the last 4 characters.
   * @returns Backend and per-provider state.
   */
  async status(): Promise<SecretsStatus> {
    const backend = this.#crypto.backend();
    const providers: ProviderKeyStatus[] = KEY_OWNERS.map((p) => {
      const stored = this.#keys.get(p.id);
      return {
        id: p.id,
        // A shared key is named after every provider it serves ("OpenCode Go · OpenCode Zen").
        name: PROVIDERS.filter((x) => keyOwner(x.id) === p.id).map((x) => x.name).join(' · '),
        env: p.env,
        configured: stored !== undefined,
        last4: stored?.last4 ?? null,
        savedAt: stored?.savedAt ?? null,
        fromEnvironment: typeof this.#env[p.env] === 'string' && this.#env[p.env] !== '',
      };
    });
    return { backend, encryptionAvailable: await this.#crypto.isEncryptionAvailable(), weak: backend === 'basic_text', hasKey: KEY_OWNERS.some((p) => this.hasKey(p.id)), providers };
  }

  /**
   * Encrypts and saves a key.
   * @param provider A `KEY_OWNERS` id.
   * @param key The key text (trimmed by the caller's validator).
   */
  async set(provider: string, key: string): Promise<void> {
    if (!isOwner(provider)) throw new AppFailure('not-found', `unknown provider ${provider}`);
    if (!KEY_PATTERN.test(key)) throw new AppFailure('invalid-argument', 'the key must be 8-512 printable characters without spaces');
    if (!(await this.#crypto.isEncryptionAvailable())) throw new AppFailure('encryption-unavailable', 'the OS secret store is not available');
    const blob = (await this.#crypto.encryptString(key)).toString('base64');
    this.#keys.set(provider, { blob, last4: key.slice(-4), savedAt: new Date().toISOString() });
    await this.#changed();
  }

  /**
   * Deletes a saved key.
   * @param provider A `KEY_OWNERS` id.
   */
  async remove(provider: string): Promise<void> {
    if (!isOwner(provider)) throw new AppFailure('not-found', `unknown provider ${provider}`);
    this.#keys.delete(provider);
    await this.#changed();
  }

  /** Whether a provider has a key (its own or the shared one; saved or in the environment). */
  hasKey(provider: string): boolean {
    const owner = KEY_OWNERS.find((p) => p.id === keyOwner(provider));
    return !!owner && (this.#keys.has(owner.id) || (typeof this.#env[owner.env] === 'string' && this.#env[owner.env] !== ''));
  }

  /**
   * Decrypts the saved keys for a pi child's environment.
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

  async #decryptAll(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    let rotated = false;
    for (const p of KEY_OWNERS) {
      const stored = this.#keys.get(p.id);
      if (!stored) continue;
      try {
        const { result, shouldReEncrypt } = await this.#crypto.decryptString(Buffer.from(stored.blob, 'base64'));
        out[p.env] = result;
        if (shouldReEncrypt) {
          stored.blob = (await this.#crypto.encryptString(result)).toString('base64');
          rotated = true;
        }
      } catch (error) {
        console.error(`nullcode: cannot decrypt the ${p.name} key: ${errorMessage(error)}`);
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
