import { JAW_RPC_URL } from '@jaw.id/core';
import type { Address } from 'viem';

/**
 * 0xbow Privacy Pools v2 on BNB Chain, where private accounts live. The SDK's
 * own DEPLOYMENTS table only has Sepolia, so the addresses are set here, from
 * docs.privacypools.com/deployments/bnb.md.
 */
export const PRIVACY_POOLS = {
  chainId: 56,
  chainName: 'BNB Chain',
  entrypoint: '0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3',
  pool: '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed',
  keystore: '0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71',
  aspRegistry: '0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0',
  relaySwaps: '0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8',
  deploymentBlock: 119401440n,
  aspUrl: 'https://api-v2.0xbow.io',
  /** 0xbow's relayer: it submits transfers and withdrawals, so no account of the user's appears as the sender. */
  relayer: {
    name: '0xbow Relayer',
    url: 'https://relayer-v2-prod-149184580131.us-east1.run.app',
    address: '0x9e2f1B234953F46c6091636290E9035618EA3C07',
    processorAddress: '0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461',
  },
  /** BNB, as the pool names it. */
  nativeToken: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
} as const satisfies Record<string, unknown> & { entrypoint: Address };

/**
 * Where keys serves 0xbow's proving circuits (public/circuits, in Git LFS). The
 * path names the SDK version whose manifest pins their sha256, so a file never
 * changes under its URL and can be cached for good. Bumping the SDK means
 * copying its circuits to a new folder; a test fails until then.
 */
export const CIRCUITS_SDK_VERSION = '1.1.0';
export const CIRCUITS_BASE_URL = `/circuits/privacy-pools/${CIRCUITS_SDK_VERSION}`;

/**
 * The circuits keys serves: one note in, and one or two out. That covers a
 * withdrawal from one deposit (change back) and a transfer from one deposit
 * (the recipient's note and change back). Larger shapes are 29-42 MB each and
 * are added when spending from several deposits at once is.
 */
export const SERVED_CIRCUITS = ['transact_1x1', 'transact_1x2'] as const;

/** JAW's RPC for BNB Chain: it serves the pool's whole log range in one request. */
export function privacyPoolsRpcUrl(apiKey?: string): string {
  const base = `${JAW_RPC_URL}?chainId=${PRIVACY_POOLS.chainId}`;
  return apiKey ? `${base}&api-key=${encodeURIComponent(apiKey)}` : base;
}
