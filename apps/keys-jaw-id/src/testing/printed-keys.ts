import { inspect } from 'node:util';
import { vi } from 'vitest';

const LEVELS = ['log', 'info', 'debug', 'warn', 'error'] as const;

/** Records the console and every key the page makes from here on: its key pairs and its session keys. */
export function recordKeysAndConsole() {
  const subtle = crypto.subtle;
  const printed = LEVELS.map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  const pairs = vi.spyOn(subtle, 'generateKey');
  const sessions = vi.spyOn(subtle, 'deriveKey');

  return {
    output: () =>
      inspect(
        printed.flatMap((level) => level.mock.calls),
        { depth: null, maxStringLength: null, maxArrayLength: null }
      ),
    /** The secret of each private key and session key, in hex and in both base64 alphabets. */
    async keys() {
      const privateKeys = (await Promise.all(pairs.mock.results.map(({ value }) => value))) as CryptoKeyPair[];
      const calls = [...sessions.mock.calls];
      const sessionKeys = await Promise.all(
        // Derived again as extractable: the page's own copy cannot be read.
        calls.map(([algorithm, key, type, , usages]) =>
          subtle.deriveKey(algorithm, key, type, true, usages as KeyUsage[])
        )
      );
      const jwks = await Promise.all([
        ...privateKeys.map(async ({ privateKey }) => (await subtle.exportKey('jwk', privateKey)).d!),
        ...sessionKeys.map(async (key) => (await subtle.exportKey('jwk', key)).k!),
      ]);
      return {
        privateKeys: privateKeys.length,
        sessionKeys: sessionKeys.length,
        forms: jwks.flatMap((jwk) => {
          const bytes = Buffer.from(jwk, 'base64url');
          return [bytes.toString('hex'), jwk, bytes.toString('base64')];
        }),
      };
    },
    restore: () => [...printed, pairs, sessions].forEach((spy) => spy.mockRestore()),
  };
}
