import { BaseError, getAbiItem, HttpRequestError, TimeoutError, type Hex } from 'viem';
import { getBlockNumber, getLogs, getTransactionReceipt } from 'viem/actions';
import {
    entryPoint08Abi,
    entryPoint08Address,
    type BundlerClient,
    type UserOperationReceipt,
} from 'viem/account-abstraction';

import { withoutApiKey } from '../utils/redact.js';

export type OperationReceipt = Pick<UserOperationReceipt, 'success' | 'receipt'>;

// How long the chain is read once the bundler has failed to answer: 20 reads,
// 3 seconds apart.
const CHAIN_LOOKUP_ATTEMPTS = 20;
const CHAIN_LOOKUP_INTERVAL_MS = 3_000;
// How far behind the head the search starts. It has to cover the time between
// sending and the bundler's refusal, which assumes the bundler refuses right
// away, as Etherspot does, rather than after polling on its own. RPC providers
// cap the eth_getLogs range, some at 500 blocks, and the range grows while polling.
const CHAIN_LOOKUP_BLOCKS = 100n;

const userOperationEvent = getAbiItem({ abi: entryPoint08Abi, name: 'UserOperationEvent' });

/** The operation was sent and has no receipt yet, so it can still get on chain. */
export class OperationPendingError extends Error {}

const isBundlerTimeout = (error: unknown) =>
    error instanceof Error && error.name === 'WaitForUserOperationReceiptTimeoutError';

/**
 * Whether the bundler's answer to the send was lost, so it may have taken the operation. viem wraps
 * a failed estimate the same way, and only the request body in the message tells them apart.
 */
function isSendUnanswered(error: unknown): boolean {
    if (!(error instanceof BaseError)) return false;
    const failure = error.walk((cause) => cause instanceof TimeoutError || cause instanceof HttpRequestError);
    if (!failure?.message.includes('eth_sendUserOperation')) return false;

    // A 4xx is a refusal. A 5xx can come from a gateway after the bundler took the operation.
    const status = failure instanceof HttpRequestError ? failure.status : undefined;
    return status === undefined || status < 400 || status >= 500;
}

/** Whether a send failed in a way that leaves the operation able to get on chain. */
export const isOperationPending = (error: unknown): error is Error =>
    error instanceof OperationPendingError || isBundlerTimeout(error) || isSendUnanswered(error);

/**
 * Waits for a user operation's receipt, reading the chain when the bundler fails
 * to return it. Some bundlers fail the lookup for an operation they did bundle:
 * Etherspot answers "Missing/invalid userOpHash" for EntryPoint v0.8, whose own
 * event carries the same result.
 *
 * Resolves undefined when the operation is not on chain yet. A bundler timeout is
 * rethrown, since it already means "not yet".
 */
export async function waitForOperationReceipt(
    bundlerClient: BundlerClient,
    hash: Hex
): Promise<OperationReceipt | undefined> {
    try {
        return await bundlerClient.waitForUserOperationReceipt({ hash });
    } catch (error) {
        if (isBundlerTimeout(error)) throw error;
        console.warn(`The bundler returned no receipt for ${hash}, reading it from the chain:`, withoutApiKey(error));
    }

    const client = bundlerClient.client;
    if (!client) return undefined;

    try {
        const head = await getBlockNumber(client);
        // A chain younger than the window, a local node or a new testnet, starts at genesis.
        const fromBlock = head > CHAIN_LOOKUP_BLOCKS ? head - CHAIN_LOOKUP_BLOCKS : 0n;
        for (let attempt = 1; attempt <= CHAIN_LOOKUP_ATTEMPTS; attempt++) {
            const [event] = await getLogs(client, {
                address: entryPoint08Address,
                event: userOperationEvent,
                args: { userOpHash: hash },
                fromBlock,
                strict: true,
            });
            if (event) {
                const receipt = await getTransactionReceipt(client, { hash: event.transactionHash });
                return { success: event.args.success, receipt };
            }
            if (attempt < CHAIN_LOOKUP_ATTEMPTS) {
                await new Promise((resolve) => setTimeout(resolve, CHAIN_LOOKUP_INTERVAL_MS));
            }
        }
    } catch (error) {
        console.warn(`Reading the receipt for ${hash} from the chain failed:`, withoutApiKey(error));
    }
    return undefined;
}
