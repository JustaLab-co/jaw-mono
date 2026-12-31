/** The v2 vectors, and the recipe of the test deployment they come from (vectors/README.md). */
import { readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import type { AccountRecipeV3 } from '../src/account/contracts.js';

const read = (name: string) => JSON.parse(readFileSync(new URL(`../vectors/${name}.json`, import.meta.url), 'utf8'));

export type VectorCall = { to: Address; value: string; data: Hex };

export const accountVectors = read('v2-account') as {
  chainId: number;
  recipe: Omit<AccountRecipeV3, 'version' | 'nonce'>;
  accounts: Array<{ description: string; owner: Hex; address: Address; factoryData: Hex }>;
  execute: Array<{ description: string; calls: VectorCall[]; expected: Hex }>;
  nonce: { account: Address; lane: number; key: Hex; expected: string };
  operation: { operation: Record<string, string>; hash: Hex };
  recoveryInstall: { expected: Hex };
  addGuardian: { guardian: { verifier: Address; signer: Hex; delay: number }; install: Hex; add: Hex };
  executeError: { index: number; returnData: Hex; expected: Hex };
};

export const RECIPE: AccountRecipeV3 = { ...accountVectors.recipe, version: 3, nonce: 0n };

export const signatureVectors = read('v2-signatures') as {
  testKeys: { passkey: Hex; address: Hex };
  operations: Array<{
    description: string;
    owner: 'passkey' | 'address';
    ownerIndex: number;
    hash: Hex;
    expected: Hex;
  }>;
};

type VectorGrant = {
  verifier: Address;
  grantee: Hex;
  start: number;
  end: number;
  calls: Array<{ target: Address; selector: Hex; checker: Address }>;
  spends: Array<{ token: Address; allowance: string; unit: number; multiplier: number }>;
  feePaymasters: [];
  payments: [];
};

export const permissionVectors = read('v2-permissions') as {
  module: Address;
  grants: Array<{
    description: string;
    spender: Address;
    grant: VectorGrant;
    encoded: Hex;
    hash: Hex;
    ids: Array<{ grantNonce: string; grantId: Hex }>;
  }>;
  permissionIds: Array<{ chainId: number; module: Address; account: Address; grantId: Hex; expected: Hex }>;
  calls: {
    installValidator: Hex;
    installExecutor: Hex;
    revokeAll: Hex;
    grant: Hex;
    revoke: Hex;
    executeAs: { account: Address; calls: VectorCall[]; expected: Hex };
  };
};

/** A vector's grant with its amounts as the encoder takes them. */
export const toGrant = (grant: VectorGrant) => ({
  ...grant,
  spends: grant.spends.map((spend) => ({ ...spend, allowance: BigInt(spend.allowance) })),
});

const UNITS = ['minute', 'hour', 'day', 'week', 'month', 'forever'] as const;

/** The permission an app asked for, that a vector's grant comes from. */
export const toPermission = ({ spender, grant }: { spender: Address; grant: VectorGrant }, account: Address) => ({
  account,
  spender,
  start: grant.start,
  end: grant.end,
  salt: 7n,
  calls: grant.calls,
  spends: toGrant(grant).spends.map((spend) => ({ ...spend, unit: UNITS[spend.unit] })),
});
