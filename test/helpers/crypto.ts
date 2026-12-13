import type { SecretCrypto } from '../../src/main/secrets.ts';

/** Reversible fake "encryption" so tests can check that a file holds no plain key. */
export function fakeCrypto(available = true, backend: ReturnType<SecretCrypto['backend']> = 'keychain'): SecretCrypto {
  return {
    isEncryptionAvailable: async () => available,
    encryptString: async (plain) => Buffer.from([...Buffer.from(plain)].map((b) => b ^ 0x5a)),
    decryptString: async (enc) => ({ result: Buffer.from([...enc].map((b) => b ^ 0x5a)).toString(), shouldReEncrypt: false }),
    backend: () => backend,
  };
}
