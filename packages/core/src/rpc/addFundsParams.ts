import { standardErrors } from '../errors/index.js';
import { describeValue, isRecord, optionalChainId, optionalChainIdList } from './paramUtils.js';

const METHOD = 'wallet_addFunds';

/**
 * A wallet_addFunds request after validation, with the chain in hex like every
 * other normalized request.
 *
 * Every field is a hint about what to show. Nothing here can name where the
 * funds go: the destination is the connected account, resolved by the wallet
 * (see `resolveDestination`). A dapp that could name the destination could point
 * the QR at an address the user does not own, while the user is looking at
 * wallet chrome — so an `address` key in the params is ignored rather than
 * honoured.
 *
 * `chainId` and `chains` answer two different questions and are both kept:
 * `chainId` is where the QR points (EIP-681 pins exactly one chain), `chains` is
 * the set the screen offers to deposit on. A dapp that accepts funds on several
 * chains sends `chains`; one that takes them on a single chain can send just
 * `chainId`, which the signers read as a one-entry list so the screen offers
 * that chain alone.
 */
export interface NormalizedAddFundsParams {
    /** Hex chainId, or undefined when the dapp left the chain to the wallet. */
    chainId?: `0x${string}`;
    /**
     * Hex chainIds the dapp accepts deposits on, deduplicated in order, or
     * undefined when the dapp expressed no preference.
     *
     * Undefined is not the same as a one-entry list. Absent means "the wallet
     * decides what to show", which is every chain the account works on; a list
     * means the dapp is narrowing that, even to one.
     */
    chains?: `0x${string}`[];
    /**
     * The coin the user chose to buy, as a symbol. A purchase is locked to it on
     * the request's chain; deposits are not filtered. Absent when the dapp named
     * none, and never filled in with a default.
     */
    token?: string;
}

const TOKEN_SYMBOL = /^[A-Za-z0-9.]{1,12}$/;

function optionalTokenSymbol(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !TOKEN_SYMBOL.test(value)) {
        throw standardErrors.rpc.invalidParams(
            `${METHOD}: token must be a coin symbol such as 'USDC', got ${describeValue(value)}`
        );
    }
    return value;
}

/**
 * Validates the dapp's params. Runs in `validateSigningRequest`, so a malformed
 * request is refused with -32602 before any dialog opens, in both modes.
 *
 * Absent params are legal, unlike the other normalizers: `wallet_addFunds` with
 * no arguments is the common case and means "show the connected account on the
 * connected chain". That is why this does not use `requireParamsObject`, which
 * refuses an empty envelope.
 */
export function normalizeAddFundsParams(params: unknown): NormalizedAddFundsParams {
    if (params === undefined || params === null) return {};
    if (!Array.isArray(params)) {
        throw standardErrors.rpc.invalidParams(`${METHOD}: expected a single object parameter`);
    }
    if (params.length === 0 || params[0] === undefined || params[0] === null) return {};
    if (!isRecord(params[0])) {
        throw standardErrors.rpc.invalidParams(`${METHOD}: expected a single object parameter`);
    }

    const chainId = optionalChainId(params[0].chainId, METHOD);
    const chains = optionalChainIdList(params[0].chains, METHOD, 'chains');
    const token = optionalTokenSymbol(params[0].token);

    // A `chainId` outside the dapp's own `chains` is incoherent: the QR would
    // pin a chain the same request says it does not accept, so the code and the
    // row under it would contradict each other. Refused for the same reason an
    // empty list is — it is a dapp bug, and resolving it silently (by dropping
    // either half) would hide it while showing the user something wrong.
    //
    // Here rather than in the signer so both hosts inherit it: the popup never
    // sees a validated request, it re-runs this function on the raw params.
    //
    // Compared as BigInt because the two fields can spell one chain
    // differently — `0x01` against `0x1` is the same chain.
    if (chainId !== undefined && chains && !chains.some((c) => BigInt(c) === BigInt(chainId))) {
        throw standardErrors.rpc.invalidParams(`${METHOD}: chainId ${chainId} is not in chains [${chains.join(', ')}]`);
    }

    return { chainId, chains, ...(token !== undefined && { token }) };
}
