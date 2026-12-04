import { getAddress } from 'viem';
import { standardErrors } from '../errors/index.js';
import { isRecord, optionalHexQuantity, requireHexAddress, requireHexBytes32 } from './paramUtils.js';

/** The largest amount a note can hold: the circuits work on uint256 values. */
const MAX_AMOUNT = 2n ** 256n - 1n;

/** Who receives a private transfer. */
export interface PrivateTransferRecipient {
    /** The JAW account that will own the note. */
    address: `0x${string}`;
    /**
     * The recipient's viewing public key, for a recipient whose private account
     * is not registered on the keystore yet. Without it the registered key is used.
     */
    viewingPublicKey?: `0x${string}`;
}

export interface NormalizedPrivateTransferParams {
    /** The token, as the pool names it (BNB is 0xEeee…EEeE). */
    token: `0x${string}`;
    /** In the token's smallest unit, as a hex quantity. */
    amount: `0x${string}`;
    to: PrivateTransferRecipient;
}

export interface NormalizedPrivateWithdrawParams {
    token: `0x${string}`;
    amount: `0x${string}`;
    /** The public address the amount is paid out to. */
    to: `0x${string}`;
}

/**
 * wallet_privateTransfer: `[{ token, amount, to }]`, where `to` is an address or
 * `{ address, viewingPublicKey }`. Which private account pays, and on which site,
 * is decided by keys.jaw.id, never by the params.
 *
 * Unknown fields are refused rather than ignored, so a field added later can't be
 * silently dropped by an older keys.
 *
 * @throws -32602 when the params are anything else
 */
export function normalizePrivateTransferParams(params: unknown): NormalizedPrivateTransferParams {
    const method = 'wallet_privateTransfer';
    const body = requireSpendObject(params, method);
    const to = body.to;
    let recipient: PrivateTransferRecipient;
    if (typeof to === 'string') {
        recipient = { address: getAddress(requireHexAddress(to, method, 'to')) };
    } else if (isRecord(to)) {
        refuseUnknownFields(to, ['address', 'viewingPublicKey'], method, 'to');
        recipient = { address: getAddress(requireHexAddress(to.address, method, 'to.address')) };
        if (to.viewingPublicKey !== undefined) {
            recipient.viewingPublicKey = requireHexBytes32(
                to.viewingPublicKey,
                method,
                'to.viewingPublicKey'
            ).toLowerCase() as `0x${string}`;
        }
    } else {
        throw standardErrors.rpc.invalidParams(`${method}: to must be an address or { address, viewingPublicKey }`);
    }
    return { token: requireToken(body.token, method), amount: requireAmount(body.amount, method), to: recipient };
}

/**
 * wallet_privateWithdraw: `[{ token, amount, to }]`, paying `amount` out of the
 * private account to the public address `to`.
 *
 * @throws -32602 when the params are anything else
 */
export function normalizePrivateWithdrawParams(params: unknown): NormalizedPrivateWithdrawParams {
    const method = 'wallet_privateWithdraw';
    const body = requireSpendObject(params, method);
    return {
        token: requireToken(body.token, method),
        amount: requireAmount(body.amount, method),
        to: getAddress(requireHexAddress(body.to, method, 'to')),
    };
}

function requireSpendObject(params: unknown, method: string): Record<string, unknown> {
    if (!Array.isArray(params) || params.length !== 1 || !isRecord(params[0])) {
        throw standardErrors.rpc.invalidParams(`${method}: expected a single object parameter`);
    }
    refuseUnknownFields(params[0], ['token', 'amount', 'to'], method);
    return params[0];
}

function refuseUnknownFields(value: Record<string, unknown>, allowed: string[], method: string, where?: string) {
    const extra = Object.keys(value).filter((k) => !allowed.includes(k));
    if (extra.length > 0) {
        const field = where ? `${where}.${extra[0]}` : extra[0];
        throw standardErrors.rpc.invalidParams(`${method}: unknown field ${field}`);
    }
}

function requireToken(value: unknown, method: string): `0x${string}` {
    return getAddress(requireHexAddress(value, method, 'token'));
}

function requireAmount(value: unknown, method: string): `0x${string}` {
    // A number can't carry a token amount safely (18 decimals), so only a hex
    // quantity, a decimal string or a bigint are read.
    if (typeof value === 'number') {
        throw standardErrors.rpc.invalidParams(`${method}: amount must be a hex quantity`);
    }
    const amount = optionalHexQuantity(value, method, 'amount');
    if (amount === undefined || BigInt(amount) === 0n || BigInt(amount) > MAX_AMOUNT) {
        throw standardErrors.rpc.invalidParams(`${method}: amount must be a positive hex quantity`);
    }
    return amount;
}
