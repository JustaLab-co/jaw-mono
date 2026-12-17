import { encodeFunctionData, erc20Abi, type Address, type Hex } from 'viem';
import { NATIVE_TOKEN } from '../rpc/permissions.js';
import type { PermissionsDetail } from '../rpc/permissions.js';
import { withoutApiKey } from '../utils/redact.js';
import { calculateTokenCostFromGas, withApprovalMargin, type UserOpGasFields } from './erc20Paymaster.js';

/**
 * The spender of a permission sends every userOp that permission authorises, and
 * the ERC-20 paymaster charges the sender. Nothing funds the spender before its
 * first op, so without help that op has no fee source and has to be sponsored.
 *
 * The grant is the one transaction the account owner already signs, so it is
 * where the spender gets what it needs. This sizes the transfer that rides
 * along in it, in two steps: a quote before the grant screen renders, so the
 * user sees what leaves the account and where it goes, and a check at the
 * grant, so what is sent is exactly what they saw.
 *
 * The destination is always the spender being approved and the token is always
 * one picked here, neither of them anything a caller supplies: the grant screen
 * must not become a place a dapp can ask to move funds.
 *
 * On Base and Base Sepolia that token is USDC, whatever the permission spends,
 * because it is what the paymaster charges the spender in. On any other chain it
 * is the first ERC-20 the permission spends, or the native coin when it spends
 * nothing else. Native gas needs no paymaster, so a native prefund is
 * priced wei to wei and sent as value.
 */

/**
 * The gas limits of the most expensive operation the spender has to pay for
 * itself: a disconnect that lands as its first op, carrying the EIP-7702
 * authorization, the permission manager set up as a co-owner, one
 * `revokeAsSpender` and the approve to the paymaster.
 *
 * Measured on Base Sepolia on 2026-12-16 with a fresh key, estimate only:
 * verification 109,304, call 366,182, preVerification 256,101, paymaster
 * verification 75,000 and postOp 51,675, 858,262 in all. PreVerification moves
 * with the L1 data fee and came to 204k at a higher max fee, so this is the high
 * side. Each further revoke in the batch adds about 63k.
 *
 * Gas rather than an amount of token, because a tenth of a token is $0.10 in
 * USDC and three hundred in WETH and the permission's spend token is whatever
 * the requester wrote. The paymaster's exchange rate turns this into that token.
 *
 * Priced with the approval margin it is also the gate: a permission whose
 * allowance is under it is too tight to fund. In an ERC-20 the spender could not
 * cover the approve the paymaster checks for this operation; a native permission
 * is held to the same bar.
 *
 * Returned as the gas fields `calculateTokenCostFromGas` reads, so the
 * paymaster's max for this op is one call with the fee and the quote. The five
 * limits add up to 860,000: the measured figures, with preVerification rounded
 * up to the high side.
 */
export function disconnectOpGas(maxFeePerGas: bigint): UserOpGasFields {
    return {
        verificationGasLimit: 109_304n,
        callGasLimit: 366_182n,
        preVerificationGas: 257_839n,
        paymasterVerificationGasLimit: 75_000n,
        paymasterPostOpGasLimit: 51_675n,
        maxFeePerGas,
    };
}

/**
 * What the prefund sends over the paymaster's max for that operation at the
 * grant's prices. The disconnect comes later, at whatever the max fee is then,
 * and the paymaster refuses an op whose allowance is under the max it computes
 * when it signs. On Base Sepolia the max fee was seen at 32e6 and at 14e6 on
 * different days, 2.3 times apart, and a payer sized at the gas price was
 * refused for 35,931 holding 19,247. Three times covers that spread. What the
 * spender does not spend is returned at disconnect.
 */
const PREFUND_MARGIN = 3n;

/**
 * The fee reserve: the least a grant on Base sends, whatever it allows and in
 * whatever token. It is what the JAW server keeps at the payer for a session's
 * first op (50,000 units) and then for a delegated disconnect at its ceiling
 * (25,000 with a 1.25 margin, 31,250). Below it a first op that is also the disconnect cannot sweep in one op.
 *
 * A fixed number of the token is safe here and nowhere else, because USDC is a
 * known dollar and the server's reserves are written in it. It goes out as its
 * own transfer on the grant screen, on top of the allowance, and what the session
 * does not spend comes back at disconnect.
 */
const USDC_PREFUND = 81_250n;

/** Circle's USDC on the chains the JAW server runs sessions on. */
const USDC_BY_CHAIN: Record<number, Address> = {
    8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    84532: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
};

/** The fixed least a prefund sends on `chainId`, or 0 when it is sized from gas alone. */
function prefundFloor(chainId: number): bigint {
    return USDC_BY_CHAIN[chainId] ? USDC_PREFUND : 0n;
}

const larger = (a: bigint, b: bigint) => (a > b ? a : b);

/**
 * The ceiling on what the prefund may move, and the reason it is the
 * permission's own allowance rather than a number.
 *
 * The prefund prices in gas, which is what the fee is denominated in, and that
 * is right until gas is expensive. The same margin is a fraction of a cent
 * on Base and tens of dollars on mainnet, and all of it lands on the session
 * address, outside the permission, where nothing meters it any more.
 *
 * A fixed cap in the token cannot be written down once: a tenth is $0.10 in
 * USDC and three hundred in WETH, which is the reason the amount is priced in
 * gas to begin with. A cap in native value has the same problem across chains,
 * since a unit of ETH and a unit of POL are not the same money.
 *
 * The permission already carries a number in the right token: what it lets the
 * session spend in a period. Sending more than that to the spender funds it past
 * anything it could do with the authority it was given, so that is the ceiling.
 * It needs no table, it moves when the grant moves, and it is a figure the user
 * approved on the same screen.
 *
 * A permission may carry several periods for one token, and the contract applies
 * every one of them, so the effective cap is their intersection: the tightest
 * entry is the one that binds, and it is the number the chain actually enforces.
 * A `forever` entry never renews, so there is no window long enough for a wider
 * one to matter. Taking the minimum keeps the result independent of the order
 * the requester happened to write them in.
 *
 * `@jaw.id/cli` encodes that same rule a second time, in `policyFromPermission`
 * (`x402/policy.ts`), keeping every matching limit rather than reducing them
 * because it has to report which one refuses. One fact, two encodings, either
 * side of a boundary the CLI deliberately does not cross at startup. A change to
 * what the contract charges lands in both.
 *
 * They fail differently, and on purpose. An unreadable allowance is null here
 * and no prefund goes out; the CLI skips that entry and keeps enforcing the
 * rest. This is the side that is about to move funds.
 *
 * A permission too tight to cover one operation is refused outright by
 * `quoteSpenderPrefund` rather than trimmed to it.
 *
 * USDC on Base is the exception, see `USDC_PREFUND`: the ceiling bounds what is
 * priced from gas, and the fixed amount goes out even above it. See `capFor`.
 */
function ceilingFor(permissions: PermissionsDetail, token: Address): bigint | null {
    let tightest: bigint | null = null;
    for (const spend of permissions.spends ?? []) {
        if (!isSameToken(tokenOf(spend), token)) continue;
        try {
            const allowance = BigInt(spend.allowance);
            if (tightest === null || allowance < tightest) tightest = allowance;
        } catch {
            // The allowance reaches here from the grant request, so it is a
            // number the requester wrote. Null like every other unreadable input
            // in this module: a ceiling we cannot size is one we cannot hold to,
            // and skipping just the unreadable entry would silently widen the
            // ceiling to whatever the readable ones say.
            return null;
        }
    }
    return tightest !== null && tightest > 0n ? tightest : null;
}

/**
 * The most a prefund in `token` may move: the permission's allowance in it, or
 * the fixed USDC prefund when that is larger or the permission spends no USDC.
 * Null when the allowance cannot be read.
 */
function capFor(chainId: number, permissions: PermissionsDetail, token: Address): bigint | null {
    const floor = prefundFloor(chainId);
    const spendsIt = (permissions.spends ?? []).some((spend) => isSameToken(tokenOf(spend), token));
    if (!spendsIt) return floor;

    const ceiling = ceilingFor(permissions, token);
    return ceiling === null ? null : larger(ceiling, floor);
}

/**
 * A transfer to the spender, sized before the grant screen renders so the screen
 * can show it. What it shows is what goes out: `Account.grantPermissions` sends
 * this amount as is and never prices it again.
 */
export interface SpenderPrefund {
    /** USDC on Base and Base Sepolia, else the permission's own spend token. `NATIVE_TOKEN` for the native coin. */
    token: Address;
    /** The spender being approved, and the only possible destination. */
    spender: Address;
    /** In the token's smallest unit. */
    amount: bigint;
}

/**
 * What `quoteSpenderPrefund` found. `transfer` is one to show and send.
 * `below-one-operation` is the decline a person can act on, by granting more:
 * the allowance is under what one operation costs with the approval margin, so
 * no transfer the permission allows could fund the session.
 */
export type SpenderPrefundQuote =
    | ({ kind: 'transfer' } & SpenderPrefund)
    | { kind: 'below-one-operation'; token: Address; allowance: bigint; operationCost: bigint };

/** Options for the grant. */
export interface GrantPermissionsOptions {
    /**
     * A transfer from `quoteSpenderPrefund` to ride along in the grant, so the
     * spender's first userOp can pay its own fee. Checked against the
     * permission and the account's balance before anything is sent, and the
     * grant fails rather than send something other than this.
     *
     * The paymaster `gas` passed with it has to be sized over a batch that
     * includes `spenderPrefundCall(prefund)`: the transfer is part of what the
     * transaction costs.
     */
    prefund?: SpenderPrefund;
    /**
     * What the app that asked says the permission is for, as the grant screen showed it. Checked
     * and stored next to the permission; never signed. See `normalizePermissionNote`.
     */
    note?: string;
}

/** Reads this needs, injected so the caller owns the client and the caching. */
export interface PrefundReader {
    /** The native balance when `token` is `NATIVE_TOKEN`. */
    balanceOf(token: Address, owner: Address): Promise<bigint>;
    /** The `maxFeePerGas` a userOp sent now would carry, which is what the paymaster charges at. */
    maxFeePerGas(): Promise<bigint>;
    /**
     * The paymaster's rate for this token, wei to its smallest unit, and the
     * postOp gas it adds on top of the limits, or null when the paymaster does
     * not take it. Null is also an answer: a token the paymaster will not accept
     * cannot pay the spender's fee, so sending it would not do what the prefund
     * is for. Never asked for the native coin.
     */
    paymasterQuote(token: Address): Promise<{ exchangeRate: bigint; postOpGas: bigint } | null>;
}

export interface PrefundQuoteArgs {
    /** The chain the grant lands on, which decides whether `USDC_PREFUND` applies. */
    chainId: number;
    /** The account granting the permission, which the transfer comes out of. */
    account: Address;
    /** The address being approved as spender, and the only possible destination. */
    spender: Address;
    permissions: PermissionsDetail;
    read: PrefundReader;
}

/**
 * The transfer that funds the spender's first operation, or why there is none
 * the user could act on. Null when it is not needed or not affordable, which
 * the screen has nothing to say about.
 *
 * Not the fee: that depends on a batch the transfer is part of, so it is
 * checked at the grant, by `checkSpenderPrefund`, against an estimate that
 * includes this.
 */
export async function quoteSpenderPrefund(args: PrefundQuoteArgs): Promise<SpenderPrefundQuote | null> {
    const token = prefundToken(args.chainId, args.permissions);
    // Off Base, a permission that authorises no spend has no token to prefund in,
    // and picking one ourselves would move funds the permission never mentioned.
    if (!token) return null;

    const cap = capFor(args.chainId, args.permissions, token);
    if (cap === null) return null;
    const floor = prefundFloor(args.chainId);

    // What goes out, once it is known: nothing to a spender that still holds it
    // from the last grant (the CLI re-grants to the same key whenever it
    // recreates a session), and nothing the account could not send. The fee
    // comes on top of this and is checked at the grant.
    const send = async (amount: bigint): Promise<SpenderPrefundQuote | null> => {
        if (amount === 0n) return null;
        if ((await args.read.balanceOf(token, args.spender)) >= amount) return null;
        if ((await args.read.balanceOf(token, args.account)) < amount) return null;
        return { kind: 'transfer', token, spender: args.spender, amount };
    };

    // `exchangeRate` is wei to the token's smallest unit, which is what turns
    // an amount of gas into an amount of this token on this chain right now.
    // Native gas needs no paymaster, so there is no postOp on top.
    const quote = isNative(token) ? { exchangeRate: 10n ** 18n, postOpGas: 0n } : await args.read.paymasterQuote(token);
    // The fixed USDC prefund needs no price, so a paymaster that will not quote
    // does not hold it back. Any other token has no floor, and sends nothing.
    if (quote === null) return await send(floor);
    let maxFeePerGas: bigint;
    try {
        maxFeePerGas = await args.read.maxFeePerGas();
    } catch (error) {
        if (floor === 0n) throw error;
        console.warn('Could not read the gas price, sending the fixed USDC prefund:', withoutApiKey(error));
        return await send(floor);
    }
    const disconnectMaxAt = (fee: bigint) => calculateTokenCostFromGas(disconnectOpGas(fee), quote);

    // A permission that cannot cover one operation is one no transfer can fix:
    // the spender would hold the whole allowance, outside the permission where
    // nothing meters it, and still not land an op. Refused rather than trimmed
    // to the allowance, which is what sent all of it.
    //
    // Not for the fixed USDC prefund: it goes out whatever the fee is at the
    // grant, the session waits out a spike, and declining it would leave the
    // spender with nothing at all.
    const operationCost = withApprovalMargin(disconnectMaxAt(maxFeePerGas));
    if (floor === 0n && operationCost > cap) {
        return { kind: 'below-one-operation', token, allowance: cap, operationCost };
    }

    // Ask for the paymaster's max for a disconnect with its margin on the max
    // fee, and settle for the allowance. Trimming here funds a session that
    // runs. Never under the fixed USDC prefund.
    const priced = disconnectMaxAt(maxFeePerGas * PREFUND_MARGIN);
    // An account short of the priced amount still sends the fixed one.
    return (await send(larger(priced < cap ? priced : cap, floor))) ?? (await send(floor));
}

/** The transfer a prefund sends, for the grant and for estimating it. */
export function spenderPrefundCall(prefund: SpenderPrefund): { to: Address; value: bigint; data: Hex } {
    if (isNative(prefund.token)) return { to: prefund.spender, value: prefund.amount, data: '0x' };
    return {
        to: prefund.token,
        value: 0n,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [prefund.spender, prefund.amount] }),
    };
}

export interface PrefundCheckArgs {
    chainId: number;
    prefund: SpenderPrefund;
    account: Address;
    spender: Address;
    permissions: PermissionsDetail;
    /**
     * The paymaster context for this transaction. When it names the prefund's
     * token, its `gas` is what the paymaster will take from `account` on top of
     * the transfer.
     */
    paymasterContext?: Record<string, unknown>;
    read: Pick<PrefundReader, 'balanceOf'>;
}

/**
 * The transfer a quoted prefund sends, once it has been checked against the
 * grant it rides in. Throws, before anything is sent, when the grant cannot send
 * exactly what the screen showed.
 *
 * The quote reaches here through the caller, so it is held to the same rules it
 * was built under: the destination is the spender being approved, the token is
 * the one `prefundToken` picks, and the amount fits inside `capFor`.
 */
export async function checkSpenderPrefund(args: PrefundCheckArgs): Promise<{ to: Address; value: bigint; data: Hex }> {
    const { prefund } = args;

    if (prefund.spender.toLowerCase() !== args.spender.toLowerCase()) {
        throw new Error(`The spender prefund is addressed to ${prefund.spender}, not to the spender being approved.`);
    }
    const token = prefundToken(args.chainId, args.permissions);
    if (!token || token.toLowerCase() !== prefund.token.toLowerCase()) {
        throw new Error(
            `The spender prefund is in ${prefund.token}, which is not the token this permission spends, nor the one its chain takes fees in.`
        );
    }
    const cap = capFor(args.chainId, args.permissions, token);
    if (prefund.amount <= 0n || cap === null || prefund.amount > cap) {
        throw new Error('The spender prefund is larger than the permission allows.');
    }

    const fee = paymasterFeeIn(prefund.token, args.paymasterContext);
    if (fee === null) {
        // Sending the transfer against a fee we cannot size is how the account
        // ends up short in postOp, reverting the grant after it was signed.
        throw new Error(
            'Could not size the fee this grant pays in the prefund token, so the prefund cannot be checked. ' +
                'Estimate the grant with the prefund included, or pay the fee in another token.'
        );
    }

    const balance = await args.read.balanceOf(prefund.token, args.account);
    if (balance < prefund.amount + fee) {
        throw new Error(
            `The account no longer holds the ${prefund.amount} of ${prefund.token} shown for the spender` +
                (fee > 0n ? ', with the fee on top' : '') +
                '. Nothing was sent.'
        );
    }

    return spenderPrefundCall(prefund);
}

/**
 * What the paymaster will charge for this transaction, when it charges in the
 * same token the prefund goes out in. Anything else, or a sponsored transaction,
 * takes nothing from the balance the prefund comes out of.
 */
function paymasterFeeIn(token: Address, context?: Record<string, unknown>): bigint | null {
    const contextToken = context?.token as string | undefined;
    const gas = context?.gas as string | bigint | undefined;
    if (contextToken?.toLowerCase() !== token.toLowerCase()) return 0n;
    // A context that names this token but no `gas` is the path where
    // `createErc20ApprovalCall` sizes the ceiling itself, so the paymaster does
    // charge here and there is a fee to leave behind; we just cannot see it from
    // this side. Null, like an unreadable one.
    if (gas === undefined) return null;
    try {
        // The approve grants the fee with its margin, and signing checks the
        // balance against that, so the prefund has to leave the same behind.
        return withApprovalMargin(BigInt(gas));
    } catch {
        // The context reaches here from the grant request, so this is a number
        // the requester wrote. Null rather than zero: a fee we cannot read is
        // one we cannot leave room for, and sending the transfer anyway is how
        // the account ends up short and takes the grant down with it.
        return null;
    }
}

/**
 * Whether a spend entry names `token`.
 *
 * The address arrives as whatever the requester wrote, so the comparison is
 * case-insensitive and tolerates surrounding space. One place, because the two
 * callers below would otherwise each carry their own copy of that rule and only
 * one of them would get fixed the day it turns out to be wrong.
 */
function isSameToken(candidate: string, token: Address): boolean {
    return candidate.trim().toLowerCase() === token.toLowerCase();
}

/** A spend with no token is a native one, as `buildGrantPermissionCall` encodes it. */
function tokenOf(spend: NonNullable<PermissionsDetail['spends']>[number]): string {
    return spend.token?.trim() || NATIVE_TOKEN;
}

const isNative = (token: Address) => isSameToken(token, NATIVE_TOKEN);

/**
 * The token a prefund goes out in. On Base it is USDC, which the paymaster takes,
 * whatever the permission spends. Elsewhere it is the first ERC-20 the permission
 * authorises spending, else the native coin when it authorises that.
 */
function prefundToken(chainId: number, permissions: PermissionsDetail): Address | null {
    const usdc = USDC_BY_CHAIN[chainId];
    if (usdc) return usdc;

    let native = false;
    for (const spend of permissions.spends ?? []) {
        const token = tokenOf(spend) as Address;
        if (!isNative(token)) return token;
        native = true;
    }
    return native ? NATIVE_TOKEN : null;
}
