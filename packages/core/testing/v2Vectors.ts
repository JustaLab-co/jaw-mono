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
