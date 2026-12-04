import { sha256, stringToBytes } from 'viem';

/** Plain http is accepted only here, for local development. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The PRF key label for a site's private account (wallet_getPrivacyAccount,
 * wallet_privateTransfer, wallet_privateWithdraw).
 *
 * In cross-platform mode every app sees the same PRF output (the passkey belongs
 * to keys.jaw.id), so the requesting origin goes into the label: each site gets
 * its own key and can never ask for another site's. The origin comes from the
 * message channel, never from the app's params.
 *
 * `jaw.id/app-key/<first 16 bytes of sha256(origin), hex>/<purpose>`, where the
 * purpose already ends in its version (`privacy-pools/v1`). The `app-key` segment
 * predates the method's name and stays: changing the format gives every app new
 * keys, and with them new private accounts.
 *
 * Only real web origins get a key. Extensions, `file:` pages, sandboxed frames and
 * other opaque origins all read as the origin `"null"`, so they would share one key;
 * plain http outside localhost can be rewritten in transit. Both are refused.
 *
 * @throws when the origin is not https, or http on localhost
 */
export function privacyKeysLabel(origin: string, purpose: string): string {
  const url = new URL(origin);
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
  if (!secure || url.origin === 'null') {
    throw new Error(`Private accounts are not available to ${url.origin === 'null' ? 'this page' : url.origin}`);
  }
  const originHash = sha256(stringToBytes(url.origin)).slice(2, 34);
  return `jaw.id/app-key/${originHash}/${purpose}`;
}
