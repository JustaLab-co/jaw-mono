import type { Address, Hex } from 'viem';
import type { IKeystoreManager } from '@0xbow/privacy-pools-v2-sdk';

/**
 * A private account on 0xbow Privacy Pools v1, as wallet_getPrivacyAccount
 * returns it to an app: read access, never spending.
 *
 * The viewing key finds the account's notes (what it received) and the
 * nullifying key tells which of them are spent, so together they give the
 * balance and history. Neither can move funds: 0xbow's transfer, withdraw and
 * ragequit circuits all also need the revocable key. The revocable key and the
 * seed everything comes from never leave this module.
 */
export interface PrivacyAccount {
  protocol: 'privacy-pools/v1';
  /** The JAW account that owns the notes. */
  address: Address;
  /** Private viewing key (x25519): decrypts the account's notes. Read-only. */
  viewingKey: Hex;
  /**
   * Private nullifying key: computes each note's nullifier, so the app can tell
   * which notes are spent. Read-only: spending also needs the revocable key.
   */
  nullifyingKey: Hex;
  /** What senders encrypt notes to; registered on the keystore. */
  viewingPublicKey: Hex;
  /** Poseidon(nullifying key): registered on the keystore, public once registered. */
  nullifyingKeyHash: Hex;
  /** Poseidon(AUTH_TYPE_DIRECT_KEY, revocable key): registered on the keystore, public once registered. */
  authDigest: Hex;
  /** Rotation index of the revocable key the auth digest is for. */
  revocableKeyIndex: Hex;
}

/** The PRF label purpose for the Privacy Pools keys. Part of the key: never change it. */
export const PRIVACY_POOLS_PURPOSE = 'privacy-pools/v1';

/**
 * The 0xbow SDK derives keys from a root secret that its own flow takes from a
 * wallet signature (`deriveRootSecret`). Here the root comes from the passkey's
 * PRF instead, through one HKDF step, and the rest is the SDK's own code
 * (`deriveAppSecret`, `deriveKeys`), so the keys keep its formats and rotation
 * scheme. Same labels as the PRF proof of concept (ENGR-1509).
 */
const ROOT_SALT = 'JAW-PRF';
const ROOT_INFO = 'JAW-PRF-Secret-Derivation-v1-Root';

/**
 * Derives the private account for `address` from the 32 bytes the passkey's PRF
 * gave for this site, and returns what an app may hold. Zeroes `seed` and every
 * intermediate byte array before returning, whether it succeeds or not.
 *
 * The 0xbow SDK is loaded here, on first use, so the rest of keys does not pay
 * for it.
 */
export async function derivePrivacyAccount(seed: Uint8Array, address: Address): Promise<PrivacyAccount> {
  const { sdk, keys } = await deriveKeys(seed);
  const poseidon = await sdk.PoseidonHashService.create();
  return {
    protocol: 'privacy-pools/v1',
    address,
    viewingKey: keys.viewingPrivateKey,
    nullifyingKey: keys.privateNullifyingKey,
    viewingPublicKey: keys.viewingPublicKey,
    nullifyingKeyHash: poseidon.hash([keys.privateNullifyingKey]),
    authDigest: poseidon.hash([sdk.AUTH_TYPE_DIRECT_KEY, keys.privateRevocableKey]),
    revocableKeyIndex: '0x0',
  };
}

/**
 * The full keystore of the private account, revocable key included, for keys'
 * own spending screens (wallet_privateTransfer, wallet_privateWithdraw). It never
 * leaves keys: nothing built from it but a proof and a transaction is sent out.
 * Same derivation as derivePrivacyAccount, so both see the same account.
 */
export async function openPrivacyKeystore(seed: Uint8Array): Promise<IKeystoreManager> {
  const { sdk, keys } = await deriveKeys(seed);
  return new sdk.KeystoreManager({ ...keys, revocableKeyIndex: '0x0' });
}

type Sdk = typeof import('@0xbow/privacy-pools-v2-sdk');

/** PRF output to the SDK's keys. Zeroes `seed` and every intermediate byte array. */
async function deriveKeys(seed: Uint8Array) {
  if (seed.length !== 32) {
    seed.fill(0);
    throw new Error(`The privacy seed must be 32 bytes, got ${seed.length}`);
  }
  let root: Uint8Array | null = null;
  try {
    const sdk: Sdk = await import('@0xbow/privacy-pools-v2-sdk');
    root = await hkdfSha256(seed, ROOT_SALT, ROOT_INFO);

    // deriveAppSecret and deriveKeys are protected on the SDK's CryptoService.
    class PrfCryptoService extends sdk.CryptoService {
      keysFromRoot(rootSecret: Uint8Array) {
        const appSecret = this.deriveAppSecret(rootSecret, new TextEncoder().encode(sdk.APP_IDENTIFIER));
        try {
          return this.deriveKeys(appSecret, 0n);
        } finally {
          appSecret.fill(0);
        }
      }
    }
    const keys = new PrfCryptoService().keysFromRoot(root);

    // The SDK's own consistency check: sizes, and the public key matching its private key.
    new sdk.KeystoreManager({ ...keys, revocableKeyIndex: '0x0' });
    return { sdk, keys };
  } finally {
    seed.fill(0);
    root?.fill(0);
  }
}

/** HKDF-SHA256 (RFC 5869) through WebCrypto, as the PRF derivation in core does. */
async function hkdfSha256(ikm: Uint8Array, salt: string, info: string): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(salt), info: encoder.encode(info) },
    key,
    256
  );
  return new Uint8Array(bits);
}
