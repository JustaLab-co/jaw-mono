import {
    Address,
    Hex,
    HttpRequestError,
    RpcRequestError,
    createPublicClient,
    encodeFunctionData,
    erc20Abi,
    formatUnits,
    getAddress,
} from 'viem';
import { SmartAccount, UserOperationExecutionError, entryPoint08Address } from 'viem/account-abstraction';
import { getBundlerClient } from './smartAccount.js';
import { Chain, getClient, store } from '../store/index.js';
import { ERC20_PAYMASTER_ADDRESS, JAW_PROXY_URL, PERMISSIONS_MANAGER_ADDRESS } from '../constants.js';
import {
    getPermissionFromRelay,
    relayPermissionToPermission,
    encodeExecuteBatchWithPermission,
} from '../rpc/permissions.js';
import { callGasFor } from '../rpc/grants.js';
import { balancesAfterCalls, simulateUserOpGasUsage, type MeasuredUserOpGas } from './userOpGasSimulation.js';
import { jawHttp } from '../utils/jawHttp.js';

/**
 * Token quote from the JAW ERC-20 paymaster
 */
export interface TokenQuote {
    tokenAddress: Address;
    postOpGas: bigint;
    /** Native wei to the token's smallest unit, per 1e18 wei, with the paymaster's markup. */
    exchangeRate: bigint;
    /**
     * Native wei to USD with 6 decimals, per 1e18 wei, with the same markup as `exchangeRate`.
     * The markup cancels in `amount * exchangeRateNativeToUsd / exchangeRate / 1e6`, which is
     * the token amount's market value in USD. Absent when the paymaster does not send it.
     */
    exchangeRateNativeToUsd?: bigint;
    paymasterAddress: Address;
}

/**
 * The token's balance once the calls have run, against `tokenCostApproved`. The
 * paymaster takes its fee after the calls, so a batch that spends the token can
 * leave too little to pay with it. `unchecked` when the simulation did not run.
 * `short` also when the paymaster refused the token, with `balanceAfter` only
 * when it was read.
 */
export type FeeAfterCalls =
    | { status: 'covered'; balanceAfter: bigint }
    | { status: 'short'; balanceAfter?: bigint }
    | { status: 'unchecked' };

/**
 * Estimated cost for a token
 */
export interface TokenEstimate {
    tokenAddress: Address;
    symbol: string;
    decimals: number;
    /**
     * Realistic expected cost, for display. Uses the paymaster's own quoted postOp
     * gas (not the padded stub limit) priced at the effective gas price when
     * available. Always <= tokenCostMax.
     */
    tokenCost: bigint;
    tokenCostFormatted: string;
    /**
     * Worst-case ceiling: the maximum the paymaster can charge for this userOp
     * (full gas limits at maxFeePerGas). The approve and the balance check add
     * the approval margin on top: see tokenCostApproved.
     */
    tokenCostMax: bigint;
    tokenCostMaxFormatted: string;
    /**
     * What the wallet approves: `tokenCostMax` with the approval margin on top.
     * Shown as "Up to" and checked against the balance.
     */
    tokenCostApproved: bigint;
    tokenCostApprovedFormatted: string;
    paymasterAddress: Address;
    exchangeRate: bigint;
    /** From the quote: see {@link TokenQuote.exchangeRateNativeToUsd}. */
    exchangeRateNativeToUsd?: bigint;
    /**
     * Whether the user has sufficient balance to pay with this token.
     * Checked against tokenCostApproved so the account can always cover the
     * allowance it is about to grant, and false when `feeAfterCalls` is short.
     */
    hasSufficientBalance: boolean;
    /**
     * The balance left after the calls, against `tokenCostApproved`. Always set
     * by this package; optional so an estimate built elsewhere still type-checks.
     */
    feeAfterCalls?: FeeAfterCalls;
}

/**
 * Token info for estimation
 */
export interface TokenInfo {
    address: Address;
    symbol: string;
    decimals: number;
    /** User's balance in the smallest unit (wei for 18 decimals, etc.) */
    balance: bigint;
}

/**
 * Gas fields from a prepared UserOperation (EntryPoint v0.7/0.8)
 */
export interface UserOpGasFields {
    preVerificationGas: bigint;
    verificationGasLimit: bigint;
    callGasLimit: bigint;
    paymasterVerificationGasLimit?: bigint;
    paymasterPostOpGasLimit?: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas?: bigint;
}

/** The step of `estimateErc20PaymasterCosts` that failed. */
export type Erc20EstimationPhase = 'quote' | 'permission' | 'userOp';

/**
 * Why the userOp was refused. The first three are read from the bundler's
 * JSON-RPC code. `fee-not-payable-after-calls` is the paymaster refusing to sign
 * because the fee token's balance or allowance would be short once the calls ran.
 */
export type Erc20EstimationReason =
    | 'call-reverted'
    | 'account-validation'
    | 'paymaster-validation'
    | 'fee-not-payable-after-calls'
    | 'unknown';

/** ERC-7769 codes, set by the bundler rather than by any contract. */
const BUNDLER_REASONS: Record<number, Erc20EstimationReason> = {
    [-32521]: 'call-reverted',
    [-32500]: 'account-validation',
    [-32501]: 'paymaster-validation',
};

/**
 * A failure of `estimateErc20PaymasterCosts`, with the phase it happened in.
 * The message is the original error's, and the original error is the cause.
 */
export class Erc20EstimationError extends Error {
    readonly phase: Erc20EstimationPhase;
    /** Read from the bundler and the paymaster only in the `userOp` phase; `'unknown'` in the others. */
    readonly reason: Erc20EstimationReason;
    /** The fee token the paymaster refused, when the reason is `fee-not-payable-after-calls`. */
    readonly token?: Address;
    /** The paymaster's JSON-RPC code (-32602), when the reason is `fee-not-payable-after-calls`. */
    readonly code?: number;

    constructor(
        phase: Erc20EstimationPhase,
        public override readonly cause: unknown,
        feeToken?: Address
    ) {
        super(cause instanceof Error ? cause.message : String(cause));
        this.name = 'Erc20EstimationError';
        this.phase = phase;
        if (phase !== 'userOp') {
            this.reason = 'unknown';
        } else if (isFeeRefusal(cause)) {
            this.reason = 'fee-not-payable-after-calls';
            this.token = feeToken;
            this.code = findInChain(cause, RpcRequestError)?.code;
        } else {
            this.reason = bundlerReason(cause);
        }
    }
}

const FEE_REFUSAL_REASONS: unknown[] = ['FEE_BALANCE_AFTER_CALLS', 'FEE_ALLOWANCE_AFTER_CALLS'];

/**
 * The paymaster's pm_getPaymasterData refusing because the fee balance or
 * allowance would be short after the calls. -32602 also covers unrelated
 * refusals, so it takes `data.reason`, or the message from a paymaster that
 * does not send `data` yet.
 */
export function isFeeRefusal(error: unknown): boolean {
    const rpc = findInChain(error, RpcRequestError);
    if (rpc?.code !== -32602) return false;
    const reason = (rpc.data as { reason?: unknown } | undefined)?.reason;
    return FEE_REFUSAL_REASONS.includes(reason) || /^insufficient fee (balance|allowance):/.test(rpc.details);
}

/**
 * viem keeps the code from the response body on the RpcRequestError deep in the
 * cause chain. The errors wrapping it are picked from the message, so they can
 * name the wrong failure. Only the bundler's errors come wrapped in a
 * UserOperationExecutionError; the paymaster's calls in the same phase do not.
 *
 * Our bundler also answers a validation failure (AA23, AA33) with -32521 and a
 * FailedOp message, so that pair says nothing about which side failed.
 */
function bundlerReason(error: unknown): Erc20EstimationReason {
    const execution = findInChain(error, UserOperationExecutionError);
    const rpc = findInChain(execution, RpcRequestError);
    if (!rpc) return 'unknown';
    if (rpc.code === -32521 && /^FailedOp(WithRevert)?\(/.test(rpc.details)) return 'unknown';
    return BUNDLER_REASONS[rpc.code] ?? 'unknown';
}

function findInChain<T>(error: unknown, type: new (...args: never[]) => T): T | undefined {
    const seen = new Set<unknown>();
    let current = error;
    while (current instanceof Error && !seen.has(current)) {
        if (current instanceof type) return current;
        seen.add(current);
        current = current.cause;
    }
    return undefined;
}

async function inPhase<T>(phase: Erc20EstimationPhase, run: () => Promise<T>, feeToken?: Address): Promise<T> {
    try {
        return await run();
    } catch (error) {
        throw new Erc20EstimationError(phase, error, feeToken);
    }
}

/**
 * Buffer applied to the current base fee when pricing the displayed estimate.
 * EIP-1559 lets the base fee rise up to 12.5% per block, so 1.25x absorbs a
 * couple of rising blocks between estimation and inclusion — the shown fee lands
 * at or slightly above the real charge, never below, while staying far under the
 * ~2x ceiling that maxFeePerGas carries.
 */
const DISPLAY_BASE_FEE_BUFFER_BPS = 12500n;
const BPS_DENOMINATOR = 10000n;

/**
 * Margin on the ERC-20 approve. The paymaster refuses an op whose allowance is
 * under the max fee it computes when it signs, and that fee moves after the
 * estimate the ceiling came from.
 */
const APPROVAL_MARGIN_BPS = 12500n;

/** The amount with the approval margin on top, rounded up. */
export function withApprovalMargin(amount: bigint): bigint {
    return (amount * APPROVAL_MARGIN_BPS + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
}

/** Buffer on simulated verification gas: state drift between simulation and inclusion. */
const VERIFICATION_GAS_BUFFER_BPS = 10500n;

/** Larger execution buffer: also covers EIP-3529 refunds the simulation nets out but the EntryPoint bills. */
const EXECUTION_GAS_BUFFER_BPS = 11000n;

/** EntryPoint v0.8 charges 10% of unused callGasLimit once the gap exceeds this. */
const UNUSED_GAS_PENALTY_THRESHOLD = 40000n;

/** EntryPoint bookkeeping invisible to per-phase replay (innerHandleOp, hashing, event, fee collection). Calibrated against real Base Sepolia ops. */
const ENTRYPOINT_OVERHEAD_GAS = 25000n;

/**
 * Display gas from the simulated phases: preVerificationGas, the paymaster
 * verification limit (not simulated), buffered measured phases, EntryPoint
 * overhead, and the unused-callGas penalty (grows with bundler padding, so no
 * proportional buffer can absorb it).
 */
export function computeMeasuredDisplayGas(gas: UserOpGasFields, measured: MeasuredUserOpGas): bigint {
    const bufferedVerification = (measured.verificationGasUsed * VERIFICATION_GAS_BUFFER_BPS) / BPS_DENOMINATOR;
    const bufferedExecution = (measured.executionGasUsed * EXECUTION_GAS_BUFFER_BPS) / BPS_DENOMINATOR;

    const unusedCallGas =
        gas.callGasLimit > measured.executionGasUsed ? gas.callGasLimit - measured.executionGasUsed : 0n;
    const penalty = unusedCallGas > UNUSED_GAS_PENALTY_THRESHOLD ? unusedCallGas / 10n : 0n;

    return (
        gas.preVerificationGas +
        (gas.paymasterVerificationGasLimit || 0n) +
        bufferedVerification +
        bufferedExecution +
        ENTRYPOINT_OVERHEAD_GAS +
        penalty
    );
}

/**
 * Effective gas price for the displayed estimate.
 *
 * The paymaster charges in postOp at the price the EntryPoint settles at —
 * `min(maxFeePerGas, baseFee + maxPriorityFeePerGas)` — NOT the maxFeePerGas
 * ceiling. Pricing the display at a buffered base fee + priority tracks the real
 * charge closely; the result is capped at maxFeePerGas since the settle price
 * can never exceed the userOp's own ceiling.
 */
export function computeEffectiveGasPrice(
    gas: Pick<UserOpGasFields, 'maxFeePerGas' | 'maxPriorityFeePerGas'>,
    baseFeePerGas: bigint,
    bufferBps: bigint = DISPLAY_BASE_FEE_BUFFER_BPS
): bigint {
    const priority = gas.maxPriorityFeePerGas ?? 0n;
    const buffered = (baseFeePerGas * bufferBps) / BPS_DENOMINATOR + priority;
    return buffered < gas.maxFeePerGas ? buffered : gas.maxFeePerGas;
}

/**
 * Fetches token quotes from the ERC-20 paymaster.
 * This gets the exchange rate and postOpGas for each token.
 *
 * @param paymasterUrl - The paymaster URL (e.g., JAW_PAYMASTER_URL with chainId)
 * @param chainId - The chain ID
 * @param tokens - Array of token addresses to get quotes for
 * @returns Array of token quotes with exchange rates
 */
export async function fetchTokenQuotes(
    paymasterUrl: string,
    chainId: number,
    tokens: Address[]
): Promise<TokenQuote[]> {
    // The paymaster expects:
    // - id as a number (not UUID string)
    // - params as [{tokens: [...]}, entryPointAddress, chainIdHex]
    const requestBody = {
        jsonrpc: '2.0',
        id: 1,
        method: 'jaw_getTokenQuotes',
        params: [{ tokens }, entryPoint08Address, `0x${chainId.toString(16)}`],
    };

    // Calls made from the keys origin all carry the same `Origin`, so the caller
    // they act on behalf of travels alongside instead of in it. Only to our own
    // proxy: a paymaster url an app-specific dApp points elsewhere belongs to
    // somebody else, and which dApp the user is on is not theirs to be told.
    const dappOrigin = paymasterUrl.startsWith(JAW_PROXY_URL) ? store.config.get().dappOrigin : undefined;

    const response = await fetch(paymasterUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(dappOrigin ? { 'x-dapp-origin': dappOrigin } : {}),
        },
        body: JSON.stringify(requestBody),
    });

    // A refusal or a server error is not a JSON-RPC envelope, so without this it
    // surfaced as "no quotes array" and hid the status the proxy answered with.
    // The cause keeps the status or code where viem's own errors do, so a caller can tell a
    // failure worth retrying. Its url drops the query, which carries the api key.
    const url = paymasterUrl.split('?')[0];
    if (!response.ok) {
        const body = await response.text();
        throw new Error(`jaw_getTokenQuotes failed with ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`, {
            cause: new HttpRequestError({ status: response.status, url, body: requestBody, details: body }),
        });
    }

    const data = await response.json();

    if (data.error) {
        throw new Error(`jaw_getTokenQuotes error: ${data.error.message || JSON.stringify(data.error)}`, {
            cause: new RpcRequestError({ body: requestBody, error: data.error, url }),
        });
    }

    const result = data.result;
    if (!result?.quotes || !Array.isArray(result.quotes)) {
        throw new Error('Invalid response from jaw_getTokenQuotes: no quotes array');
    }

    const quotes = result.quotes.map(
        (q: {
            token: string;
            postOpGas: string;
            exchangeRate: string;
            exchangeRateNativeToUsd?: string;
            paymaster: string;
        }) => ({
            tokenAddress: q.token as Address,
            postOpGas: BigInt(q.postOpGas),
            exchangeRate: BigInt(q.exchangeRate),
            ...(q.exchangeRateNativeToUsd ? { exchangeRateNativeToUsd: BigInt(q.exchangeRateNativeToUsd) } : {}),
            paymasterAddress: q.paymaster as Address,
        })
    );

    return quotes;
}

/**
 * Estimates ERC-20 paymaster costs for multiple tokens.
 * This:
 * 1. Gets token quotes from the paymaster
 * 2. Prepares a UserOp WITH the paymaster (so estimation works without ETH)
 * 3. Calculates the token cost for each from the paymaster's exchange rate
 *
 * When `permissionId` is provided, calls are routed through the permissions manager
 *
 * @param smartAccount - The smart account to estimate for
 * @param calls - Array of transaction calls (user's intended transactions)
 * @param chain - The chain configuration
 * @param paymasterUrl - The ERC-20 paymaster URL
 * @param tokens - Array of tokens to estimate costs for
 * @param options - Optional permission-based execution context
 * @returns Array of token estimates with costs
 */
export async function estimateErc20PaymasterCosts(
    smartAccount: SmartAccount,
    calls: Array<{ to: Address; value?: bigint; data?: Hex }>,
    chain: Chain,
    paymasterUrl: string,
    tokens: TokenInfo[],
    options?: { permissionId?: Hex; apiKey?: string }
): Promise<TokenEstimate[]> {
    if (tokens.length === 0) {
        return [];
    }

    // No retries + short timeout so a node without eth_simulateV1 can't stall the
    // fee estimate (viem would otherwise retry up to ~40s on every refetch).
    const simClient = createPublicClient({ transport: jawHttp(chain.rpcUrl, { retryCount: 0, timeout: 2_500 }) });

    // 1. Get quotes for all tokens in one call, and meanwhile read each token's
    // balance after the calls. The read never rejects; a token it has no balance
    // for is unchecked.
    const tokenAddresses = tokens.map((t) => t.address);
    const quotesPromise = inPhase('quote', async () => {
        const fetched = await fetchTokenQuotes(paymasterUrl, chain.id, tokenAddresses);
        if (fetched.length === 0) {
            throw new Error('No token quotes returned from paymaster');
        }
        return fetched;
    });
    const userCallsPromise = callsAsSent(calls, options);
    const balancesPromise = userCallsPromise.then(
        (userCalls) => balancesAfterCalls(simClient, smartAccount, userCalls, tokenAddresses),
        () => new Map<Address, bigint>()
    );
    const quotes = await quotesPromise;
    const userCalls = await userCallsPromise;

    // 2. Build calls with dummy approval for estimation
    // Use MaxUint256 for approval - amount doesn't affect gas estimation
    const MaxUint256 = BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');

    // Use the first quote's paymaster address (should be same for all)
    const paymasterAddress = quotes[0]?.paymasterAddress || ERC20_PAYMASTER_ADDRESS;

    // The paymaster checks the fee after the calls for the token the estimate
    // names, so a token the batch drains would fail the estimate for all. The
    // approve's gas is the same whichever token it goes to, but it has to be one
    // the paymaster priced.
    const balancesAfter = await balancesPromise;
    const prepareWith = (token: Address) => {
        const approvalCall = {
            to: token,
            value: 0n,
            data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'approve',
                args: [paymasterAddress, MaxUint256],
            }),
        };
        // 3. Prepare UserOp WITH the paymaster configured
        // This is key - the paymaster being included means estimation won't fail with AA21
        const bundlerClient = getBundlerClient(chain, paymasterUrl, { token });
        return inPhase(
            'userOp',
            async () => {
                const all = [approvalCall, ...userCalls];
                // The same limit as the send, so the paymaster checks the operation that is sent.
                const limit = await callGasFor(bundlerClient, smartAccount, all);
                return bundlerClient.prepareUserOperation({ account: smartAccount, calls: all, ...limit });
            },
            token
        );
    };

    // Fire the base-fee fetch in parallel with the userOp preparation — the two are
    // independent and the block is only consumed after the userOp resolves. Reuse the
    // cached per-chain client when the chain is registered in the store. Best-effort:
    // without a base fee the display falls back to the ceiling price.
    const publicClient = getClient(chain.id) ?? createPublicClient({ transport: jawHttp(chain.rpcUrl) });
    // eslint-disable-next-line ci-checks/no-swallowed-errors -- without a base fee the display uses the ceiling price
    const blockPromise = publicClient.getBlock({ blockTag: 'latest' }).catch(() => null);

    // A token the paymaster refuses after the calls is tried no further: the
    // estimate is made again with the best of the others, until one is accepted,
    // and the refused ones are reported short. The first refusal is thrown when
    // every quote is refused. A token read as 0 after the calls cannot pay a fee
    // and already reads short, so it is not tried unless every token reads 0.
    const payable = quotes.filter((q) => balanceAfter(balancesAfter, q.tokenAddress) !== 0n);
    let left = payable.length > 0 ? payable : quotes.slice(0, 1);
    const refused: Address[] = [];
    let firstRefusal: unknown;
    let userOp: Awaited<ReturnType<typeof prepareWith>> | undefined;
    while (!userOp) {
        const token = richestAfterCalls(left, balancesAfter).tokenAddress;
        try {
            userOp = await prepareWith(token);
        } catch (error) {
            if (!isTypedFeeRefusal(error)) throw error;
            firstRefusal ??= error;
            refused.push(token);
            left = left.filter((q) => q.tokenAddress !== token);
            if (left.length === 0) throw firstRefusal;
        }
    }

    // 4. Extract gas fields from userOp
    const gas: UserOpGasFields = {
        preVerificationGas: userOp.preVerificationGas,
        verificationGasLimit: userOp.verificationGasLimit,
        callGasLimit: userOp.callGasLimit,
        paymasterVerificationGasLimit:
            'paymasterVerificationGasLimit' in userOp
                ? (userOp as { paymasterVerificationGasLimit?: bigint }).paymasterVerificationGasLimit
                : undefined,
        paymasterPostOpGasLimit:
            'paymasterPostOpGasLimit' in userOp
                ? (userOp as { paymasterPostOpGasLimit?: bigint }).paymasterPostOpGasLimit
                : undefined,
        maxFeePerGas: userOp.maxFeePerGas,
        maxPriorityFeePerGas: userOp.maxPriorityFeePerGas,
    };

    // 5. Replay the userOp phases against current state to measure the gas they
    // really consume — the padded limits stay as the fallback (and the ceiling).
    const measuredPromise = simulateUserOpGasUsage(simClient, userOp, smartAccount.entryPoint.address);

    // 6. Price the displayed estimate at the effective gas price instead of the
    // maxFeePerGas ceiling, using the base fee fetched above.
    let displayGasPrice: bigint | undefined;
    const [block, measured] = await Promise.all([blockPromise, measuredPromise]);
    if (block?.baseFeePerGas != null && block.baseFeePerGas > 0n) {
        displayGasPrice = computeEffectiveGasPrice(gas, block.baseFeePerGas);
    }
    const measuredGas = measured ? computeMeasuredDisplayGas(gas, measured) : undefined;

    // 7. Calculate cost for each token using the utility function
    return calculateTokenEstimatesFromGas(gas, quotes, tokens, {
        displayGasPrice,
        measuredGas,
        balancesAfter,
        refused,
    });
}

function isTypedFeeRefusal(error: unknown): boolean {
    return error instanceof Erc20EstimationError && error.reason === 'fee-not-payable-after-calls';
}

/**
 * The calls as the account executes them. For permission-based execution they
 * cannot go to their targets directly: they are routed through the permissions
 * manager.
 */
async function callsAsSent(
    calls: Array<{ to: Address; value?: bigint; data?: Hex }>,
    options?: { permissionId?: Hex; apiKey?: string }
): Promise<Array<{ to: Address; value: bigint; data: Hex }>> {
    if (!options?.permissionId) {
        return calls.map((c) => ({ to: c.to, value: c.value ?? 0n, data: c.data ?? ('0x' as Hex) }));
    }
    const { permissionId, apiKey } = options;
    const permission = await inPhase('permission', async () =>
        relayPermissionToPermission(await getPermissionFromRelay(permissionId, apiKey))
    );
    const formattedCalls = calls.map((call) => ({
        target: getAddress(call.to),
        value: call.value ?? 0n,
        data: call.data ?? ('0x' as Hex),
    }));
    return [
        {
            to: getAddress(PERMISSIONS_MANAGER_ADDRESS),
            value: 0n,
            data: encodeExecuteBatchWithPermission(permission, formattedCalls),
        },
    ];
}

function balanceAfter(balances: ReadonlyMap<Address, bigint> | undefined, token: Address): bigint | undefined {
    for (const [address, balance] of balances ?? []) {
        if (address.toLowerCase() === token.toLowerCase()) return balance;
    }
    return undefined;
}

/**
 * The quote whose token is worth the most in native terms once the calls have
 * run, the earlier one on a tie. The first quote when nothing was read, and
 * also over a token read as empty. Compares balance / exchangeRate by
 * cross-multiplying.
 */
function richestAfterCalls(quotes: TokenQuote[], balances: ReadonlyMap<Address, bigint>): TokenQuote {
    let best = quotes[0];
    let bestBalance = balanceAfter(balances, best.tokenAddress);
    for (const quote of quotes) {
        const balance = balanceAfter(balances, quote.tokenAddress);
        if (balance === undefined) continue;
        const beats =
            bestBalance === undefined ? balance > 0n : balance * best.exchangeRate > bestBalance * quote.exchangeRate;
        if (beats) {
            best = quote;
            bestBalance = balance;
        }
    }
    return best;
}

/** Sum of the userOp gas limits shared by every cost formula (all phases except postOp). */
function sumGasLimitsExceptPostOp(gas: UserOpGasFields): bigint {
    return (
        gas.preVerificationGas + gas.verificationGasLimit + gas.callGasLimit + (gas.paymasterVerificationGasLimit || 0n)
    );
}

/**
 * Calculates the required prefund (total gas cost in wei) from userOp gas fields.
 * This follows the EntryPoint's getRequiredPrefund formula for v0.7/0.8.
 */
export function getRequiredPrefund(gas: UserOpGasFields): bigint {
    const totalGas = sumGasLimitsExceptPostOp(gas) + (gas.paymasterPostOpGasLimit || 0n);

    return totalGas * gas.maxFeePerGas;
}

/**
 * Calculates the worst-case token cost (ceiling) for a userOp.
 *
 * This mirrors the maximum the singleton paymaster can charge in postOp:
 * `costInToken = (actualGasCost + postOpGas * actualFee) * exchangeRate / 1e18`,
 * where actualGasCost is bounded by the full prefund (ALL five gas limits,
 * including paymasterPostOpGasLimit) and actualFee by maxFeePerGas. postOpGas is
 * added ON TOP by the contract (it can't measure its own token transfer), so it
 * appears here in addition to the postOp limit — that is not a double count for
 * the ceiling, it's the contract's exact worst case.
 *
 * The approval amount and the balance check are this plus withApprovalMargin.
 * For the fee shown to the user, use calculateDisplayTokenCost.
 *
 * @param gas - Gas fields from a prepared userOp
 * @param quote - Token quote from fetchTokenQuotes
 * @returns Worst-case token cost in the token's smallest unit
 */
export function calculateTokenCostFromGas(gas: UserOpGasFields, quote: TokenQuote): bigint {
    const totalGas = sumGasLimitsExceptPostOp(gas) + (gas.paymasterPostOpGasLimit || 0n) + quote.postOpGas;

    const maxCostWei = totalGas * gas.maxFeePerGas;

    return (maxCostWei * quote.exchangeRate) / BigInt(1e18);
}

/**
 * Calculates the realistic token cost for display.
 *
 * Differs from the ceiling in two ways:
 * - counts the postOp phase once, via the paymaster's own quoted real postOp gas
 *   (`quote.postOpGas`), instead of also including the padded
 *   `paymasterPostOpGasLimit` stub — the real postOp can't exceed what the
 *   paymaster itself quotes;
 * - prices at `gasPrice` (the effective price when available) instead of the
 *   maxFeePerGas ceiling.
 *
 * @param gas - Gas fields from a prepared userOp
 * @param quote - Token quote from fetchTokenQuotes
 * @param opts.gasPrice - Price per gas for the estimate (defaults to maxFeePerGas)
 * @param opts.measuredGas - Simulated real gas usage (except postOp); replaces the summed limits
 * @returns Expected token cost in the token's smallest unit
 */
export function calculateDisplayTokenCost(
    gas: UserOpGasFields,
    quote: TokenQuote,
    opts?: { gasPrice?: bigint; measuredGas?: bigint }
): bigint {
    // Structurally bounded: should a quote ever exceed the userOp's own postOp
    // limit, the limit wins — the display can never leapfrog the ceiling.
    const postOpGas =
        gas.paymasterPostOpGasLimit != null && gas.paymasterPostOpGasLimit < quote.postOpGas
            ? gas.paymasterPostOpGasLimit
            : quote.postOpGas;

    const totalGas = (opts?.measuredGas ?? sumGasLimitsExceptPostOp(gas)) + postOpGas;

    const costWei = totalGas * (opts?.gasPrice ?? gas.maxFeePerGas);

    return (costWei * quote.exchangeRate) / BigInt(1e18);
}

/**
 * Calculates token estimates from existing gas data and quotes.
 * Use this when you already have a prepared userOp and quotes to avoid redundant API calls.
 *
 * @param gas - Gas fields from a prepared userOp
 * @param quotes - Token quotes from fetchTokenQuotes
 * @param tokens - Token info (for symbol, decimals, balance)
 * @returns Array of token estimates
 */
export function calculateTokenEstimatesFromGas(
    gas: UserOpGasFields,
    quotes: TokenQuote[],
    tokens: TokenInfo[],
    opts?: {
        displayGasPrice?: bigint;
        measuredGas?: bigint;
        balancesAfter?: ReadonlyMap<Address, bigint>;
        /** Tokens the paymaster refused as short after the calls, whatever their balance read. */
        refused?: readonly Address[];
    }
): TokenEstimate[] {
    return quotes.map((quote) => {
        const token = tokens.find((t) => t.address.toLowerCase() === quote.tokenAddress.toLowerCase());
        const decimals = token?.decimals ?? 18;
        const symbol = token?.symbol || 'UNKNOWN';
        const balance = token?.balance || 0n;

        const tokenCostMax = calculateTokenCostFromGas(gas, quote);
        let tokenCost = calculateDisplayTokenCost(gas, quote, {
            gasPrice: opts?.displayGasPrice,
            measuredGas: opts?.measuredGas,
        });
        // The shown estimate can never exceed the ceiling being reserved.
        if (tokenCost > tokenCostMax) tokenCost = tokenCostMax;

        const tokenCostApproved = withApprovalMargin(tokenCostMax);
        const after = balanceAfter(opts?.balancesAfter, quote.tokenAddress);
        const refused = opts?.refused?.some((t) => t.toLowerCase() === quote.tokenAddress.toLowerCase()) ?? false;
        let feeAfterCalls: FeeAfterCalls = { status: 'unchecked' };
        if (after !== undefined) {
            feeAfterCalls = { status: refused || after < tokenCostApproved ? 'short' : 'covered', balanceAfter: after };
        } else if (refused) {
            feeAfterCalls = { status: 'short' };
        }
        const hasSufficientBalance = balance >= tokenCostApproved && feeAfterCalls.status !== 'short';
        const tokenCostFormatted = formatTokenAmount(tokenCost, decimals);
        const tokenCostMaxFormatted = formatTokenAmount(tokenCostMax, decimals);
        const tokenCostApprovedFormatted = formatTokenAmount(tokenCostApproved, decimals);

        return {
            tokenAddress: quote.tokenAddress,
            symbol,
            decimals,
            tokenCost,
            tokenCostFormatted,
            tokenCostMax,
            tokenCostMaxFormatted,
            tokenCostApproved,
            tokenCostApprovedFormatted,
            paymasterAddress: quote.paymasterAddress,
            exchangeRate: quote.exchangeRate,
            ...(quote.exchangeRateNativeToUsd !== undefined
                ? { exchangeRateNativeToUsd: quote.exchangeRateNativeToUsd }
                : {}),
            hasSufficientBalance,
            feeAfterCalls,
        };
    });
}

/**
 * Builds the paymaster context for paying gas with an estimated ERC-20 token.
 *
 * `gas` is the worst-case ceiling (`tokenCostMax`), not the displayed
 * estimate: the paymaster's postOp can charge up to the ceiling, and an
 * insufficient allowance reverts the whole operation. The SDK approves no more
 * than it, and no more than its own estimate at send time, then adds the
 * approval margin on top, so `gas` carries none. The spender is always the
 * paymaster the SDK's own quote names. Every UI that lets a user pay in ERC-20
 * should build its paymaster context through this helper so the rule lives in
 * one place.
 */
export function buildErc20PaymasterContext(estimate: TokenEstimate): { token: Address; gas: string } {
    return {
        token: estimate.tokenAddress,
        gas: estimate.tokenCostMax.toString(),
    };
}

/**
 * Encodes an ERC-20 approval call for the paymaster.
 *
 * @param tokenAddress - The ERC-20 token to approve
 * @param spender - The paymaster address to approve
 * @param amount - The amount to approve (in token's smallest unit)
 * @returns The encoded call data
 */
export function encodeApprovalCall(
    tokenAddress: Address,
    spender: Address,
    amount: bigint
): { to: Address; value: bigint; data: Hex } {
    return {
        to: tokenAddress,
        value: 0n,
        data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [spender, amount],
        }),
    };
}

/**
 * Formats a token amount for display.
 * Shows up to 4 decimal places for amounts < 1, 2 decimal places otherwise.
 */
function formatTokenAmount(amount: bigint, decimals: number): string {
    const formatted = formatUnits(amount, decimals);
    const num = parseFloat(formatted);

    if (num === 0) return '0';
    if (num < 1) return num.toFixed(4);
    return num.toFixed(2);
}
