import { describe, expect, it } from 'vitest';
import { normalizePrivateTransferParams, normalizePrivateWithdrawParams } from './privateSpendParams.js';

const BNB = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const TO = '0xd413cc41024b17c1da4123292da650cf5cd6056b';
const TO_CHECKSUMMED = '0xD413CC41024B17c1DA4123292dA650CF5cD6056b';
const KEY = `0x${'ab'.repeat(32)}`;

describe('normalizePrivateTransferParams', () => {
    it('reads a plain address as the recipient and checksums it', () => {
        expect(normalizePrivateTransferParams([{ token: BNB, amount: '0x10', to: TO }])).toEqual({
            token: BNB,
            amount: '0x10',
            to: { address: TO_CHECKSUMMED },
        });
    });

    it("keeps a recipient's viewing public key, for an account not registered yet", () => {
        expect(
            normalizePrivateTransferParams([
                {
                    token: BNB,
                    amount: '0x10',
                    to: { address: TO, viewingPublicKey: KEY.toUpperCase().replace('0X', '0x') },
                },
            ]).to
        ).toEqual({ address: TO_CHECKSUMMED, viewingPublicKey: KEY });
    });

    it('accepts a decimal string or a bigint amount, as hex', () => {
        expect(normalizePrivateTransferParams([{ token: BNB, amount: '16', to: TO }]).amount).toBe('0x10');
        expect(normalizePrivateTransferParams([{ token: BNB, amount: 16n, to: TO }]).amount).toBe('0x10');
    });

    it.each([
        ['no params', undefined],
        ['an empty list', []],
        ['two params', [{}, {}]],
        ['an object instead of a list', { token: BNB, amount: '0x1', to: TO }],
        ['an origin, so an app cannot name another site', [{ token: BNB, amount: '0x1', to: TO, origin: 'x' }]],
        ['a from, so an app cannot name the paying account', [{ token: BNB, amount: '0x1', to: TO, from: TO }]],
        ['a missing token', [{ amount: '0x1', to: TO }]],
        ['a short token', [{ token: '0x1234', amount: '0x1', to: TO }]],
        ['a zero amount', [{ token: BNB, amount: '0x0', to: TO }]],
        ['a missing amount', [{ token: BNB, to: TO }]],
        ['a number amount', [{ token: BNB, amount: 1, to: TO }]],
        ['a negative amount', [{ token: BNB, amount: -1n, to: TO }]],
        ['an amount over uint256', [{ token: BNB, amount: `0x1${'0'.repeat(64)}`, to: TO }]],
        ['a missing recipient', [{ token: BNB, amount: '0x1' }]],
        ['a short recipient', [{ token: BNB, amount: '0x1', to: '0x12' }]],
        ['a recipient of the wrong type', [{ token: BNB, amount: '0x1', to: 5 }]],
        ['a short viewing key', [{ token: BNB, amount: '0x1', to: { address: TO, viewingPublicKey: '0x12' } }]],
        ['an unknown recipient field', [{ token: BNB, amount: '0x1', to: { address: TO, note: 'x' } }]],
    ])('refuses %s with -32602', (_, params) => {
        expect(() => normalizePrivateTransferParams(params)).toThrow(expect.objectContaining({ code: -32602 }));
    });
});

describe('normalizePrivateWithdrawParams', () => {
    it('reads the token, amount and public recipient', () => {
        expect(normalizePrivateWithdrawParams([{ token: BNB, amount: '0x10', to: TO }])).toEqual({
            token: BNB,
            amount: '0x10',
            to: TO_CHECKSUMMED,
        });
    });

    it.each([
        [
            'a recipient object: a withdrawal pays a public address',
            [{ token: BNB, amount: '0x1', to: { address: TO } }],
        ],
        ['an unknown field', [{ token: BNB, amount: '0x1', to: TO, chainId: '0x38' }]],
        ['a zero amount', [{ token: BNB, amount: '0x0', to: TO }]],
        ['no params', []],
    ])('refuses %s with -32602', (_, params) => {
        expect(() => normalizePrivateWithdrawParams(params)).toThrow(expect.objectContaining({ code: -32602 }));
    });
});
