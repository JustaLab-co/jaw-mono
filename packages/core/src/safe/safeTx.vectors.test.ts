/**
 * Golden vectors for Safe transactions: bytes and hashes produced outside TypeScript.
 *
 * Each SafeTx hash is what the Safe contract itself returns from `getTransactionHash` on
 * Base Sepolia, and each MultiSend input is `cast` output. See vectors/README.md for the
 * commands. A red vector means our reading no longer matches the contract's: fix the code.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';

import { hashSafeTx, readSafeTxTypedData, SAFE_TX_TYPES, unpackMultiSend, type SafeOperation } from './safeTx.js';

function vectors<T>(name: string): T[] {
    return JSON.parse(readFileSync(new URL(`../../vectors/${name}.json`, import.meta.url), 'utf8'));
}

type HashVector = {
    description: string;
    chainId: number;
    safe: Address;
    tx: Record<string, string | number>;
    expected: Hex;
};

type MultiSendVector = {
    description: string;
    input: Hex;
    expected: { operation: SafeOperation; to: Address; value: string; data: Hex }[];
};

describe("SafeTx hash vectors (the Safe's own getTransactionHash)", () => {
    for (const v of vectors<HashVector>('safe-tx-hash')) {
        it(v.description, () => {
            const request = readSafeTxTypedData({
                domain: { chainId: v.chainId, verifyingContract: v.safe },
                types: SAFE_TX_TYPES,
                primaryType: 'SafeTx',
                message: v.tx,
            });

            if (!request) throw new Error('the vector is not read as a SafeTx');
            expect(hashSafeTx(request)).toBe(v.expected);
        });
    }
});

describe('MultiSend vectors (cast)', () => {
    for (const v of vectors<MultiSendVector>('safe-multisend')) {
        it(v.description, () => {
            const calls = unpackMultiSend(v.input);

            expect(calls).toEqual(
                v.expected.map((c) => ({
                    operation: c.operation,
                    to: c.to,
                    value: BigInt(c.value),
                    data: c.data,
                }))
            );
        });
    }
});
