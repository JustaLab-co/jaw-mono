import { encodePacked, hexToBigInt } from 'viem';
import type { SmartAccount } from 'viem/account-abstraction';

const SEQUENCE_MASK = (1n << 64n) - 1n;

/**
 * `sendCalls` was given a `nonceSequence` that an op already used, so nothing
 * was signed or sent.
 */
export class NonceSequenceUsedError extends Error {
    constructor(
        readonly nonceKey: bigint,
        /** The sequence the caller asked for. */
        readonly nonceSequence: bigint,
        /** The key's next sequence on chain. */
        readonly currentSequence: bigint
    ) {
        super(`Nonce key ${nonceKey} is at sequence ${currentSequence}, past the requested ${nonceSequence}`);
        this.name = 'NonceSequenceUsedError';
    }
}

/**
 * The nonce for a send pinned to one sequence, or undefined when it is not
 * pinned. It is built from what the caller asked for and never from the read,
 * so an op that lands after the read still leaves this one unable to land.
 */
export async function pinnedNonce(
    smartAccount: SmartAccount,
    nonceKey: bigint | undefined,
    nonceSequence: bigint | undefined
): Promise<bigint | undefined> {
    if (nonceSequence === undefined) return undefined;
    if (nonceKey === undefined) throw new Error('nonceSequence needs a nonceKey');

    // Throws on a value that does not fit, which would otherwise change the key.
    const nonce = hexToBigInt(encodePacked(['uint192', 'uint64'], [nonceKey, nonceSequence]));
    const current = await smartAccount.getNonce({ key: nonceKey });
    if (current > nonce) throw new NonceSequenceUsedError(nonceKey, nonceSequence, current & SEQUENCE_MASK);
    return nonce;
}
