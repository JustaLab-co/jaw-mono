import { describe, expect, it } from 'vitest';
import { derivePrivacyAccount, openPrivacyKeystore } from './privacy-account';

const ADDRESS = '0xD413CC41024B17c1DA4123292dA650CF5cD6056b';
const seed = () => new Uint8Array(32).map((_, i) => i + 1);

describe('derivePrivacyAccount', () => {
  it('derives the Privacy Pools account for a fixed seed', async () => {
    // Pinned from an implementation outside this code: the private accounts demo's
    // lib/privacy/keys.ts (jaw-privacy-demo 77c1d6b), which matched the PRF proof of
    // concept (ENGR-1509): its keystore's viewing and nullifying keys, and the two hashes
    // from the 0xbow SDK's Poseidon. A change
    // here gives every user a different private account.
    expect(await derivePrivacyAccount(seed(), ADDRESS)).toEqual({
      protocol: 'privacy-pools/v1',
      address: ADDRESS,
      viewingKey: '0x287677ac7ed478e480771e760e398d08c9113c861b08ac9bc5f6d9b7ce1f9145',
      nullifyingKey: '0x2e6d999622bacffd530e8ffb62630cf7bdd2c270c4ac8536676421ee6fab7e7d',
      viewingPublicKey: '0xa6e3f0cb2059f234418768aa5442e1865cf96256ac9f057bb8f448bb4d25cd41',
      nullifyingKeyHash: '0x1292dbed87b603cd9b5e2d65584fbb378fdb7c67a3586699de9c29d3afaa1cb9',
      authDigest: '0x2cdf5219309480fabe2cba26f63cb8659c5783ba08dd86cdc433e2e041ece0a0',
      revocableKeyIndex: '0x0',
    });
  });

  it('returns read access only: the viewing and nullifying keys and public values, never the revocable key', async () => {
    const account = await derivePrivacyAccount(seed(), ADDRESS);
    expect(Object.keys(account).sort()).toEqual(
      [
        'address',
        'authDigest',
        'nullifyingKey',
        'nullifyingKeyHash',
        'protocol',
        'revocableKeyIndex',
        'viewingKey',
        'viewingPublicKey',
      ].sort()
    );
  });

  it('wipes the seed once it is used', async () => {
    const bytes = seed();
    await derivePrivacyAccount(bytes, ADDRESS);
    expect(bytes.every((b) => b === 0)).toBe(true);
  });

  it('refuses a seed of the wrong length, and still wipes it', async () => {
    const bytes = new Uint8Array(16).fill(9);
    await expect(derivePrivacyAccount(bytes, ADDRESS)).rejects.toThrow(/32 bytes/);
    expect(bytes.every((b) => b === 0)).toBe(true);
  });

  it('gives a different account for a different seed', async () => {
    const other = new Uint8Array(32).fill(7);
    const a = await derivePrivacyAccount(seed(), ADDRESS);
    const b = await derivePrivacyAccount(other, ADDRESS);
    expect(b.viewingPublicKey).not.toBe(a.viewingPublicKey);
    expect(b.nullifyingKeyHash).not.toBe(a.nullifyingKeyHash);
  });
});

describe('openPrivacyKeystore', () => {
  it('opens the same account the app sees, with the revocable key kept in keys', async () => {
    const keystore = await openPrivacyKeystore(seed());
    const account = await derivePrivacyAccount(seed(), ADDRESS);
    expect(keystore.getViewingKeyPair().publicKey).toBe(account.viewingPublicKey);
    expect(keystore.getPrivateNullifyingKey()).toBe(account.nullifyingKey);
  });

  it('wipes the seed once it is used', async () => {
    const bytes = seed();
    await openPrivacyKeystore(bytes);
    expect(bytes.every((b) => b === 0)).toBe(true);
  });
});
