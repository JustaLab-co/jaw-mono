import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Account } from './Account.js';

// A P-256 point is all restore needs: nothing here checks it is on the curve.
const PUBLIC_KEY = `0x${'11'.repeat(32)}${'22'.repeat(32)}` as const;
const PROMPT_REACHED = new Error('passkey prompt reached');

// An undeployed account, so the owner index is 0 with no other read.
function stubRpc() {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: { body: string }) => {
            const body = JSON.parse(init.body);
            const answer = (req: { id: number }) => ({ jsonrpc: '2.0', id: req.id, result: '0x' });
            return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
        })
    );
}

async function restore() {
    const getFn = vi.fn().mockRejectedValue(PROMPT_REACHED);
    const account = await Account.restore(
        { chainId: 1, apiKey: 'test', rpId: 'example.com', nativeGetFn: getFn },
        'cred',
        PUBLIC_KEY
    );
    return { account, getFn };
}

function typedData(primaryType: string) {
    return {
        domain: { name: 'Token', version: '1', chainId: 1 },
        types: {
            [primaryType]: [
                { name: 'owner', type: 'address' },
                { name: 'value', type: 'uint256' },
            ],
        },
        primaryType,
        message: { owner: '0x0000000000000000000000000000000000000001', value: 1n },
    };
}

describe('Account.signTypedData primary type', () => {
    beforeEach(stubRpc);
    afterEach(() => vi.unstubAllGlobals());

    it('refuses a lowercase primary type before the passkey prompt', async () => {
        const { account, getFn } = await restore();

        await expect(account.signTypedData(typedData('permit') as never)).rejects.toThrow(/"permit"/);
        expect(getFn).not.toHaveBeenCalled();
    });

    it('refuses a primary type with a non-word character before the passkey prompt', async () => {
        const { account, getFn } = await restore();

        await expect(account.signTypedData(typedData('HyperliquidTransaction:UsdSend') as never)).rejects.toThrow(
            /"HyperliquidTransaction:UsdSend"/
        );
        expect(getFn).not.toHaveBeenCalled();
    });

    it('refuses EIP712Domain as the primary type before the passkey prompt', async () => {
        const { account, getFn } = await restore();
        const domain = { name: 'Token', version: '1', chainId: 1 };
        const request = {
            domain,
            types: {
                EIP712Domain: [
                    { name: 'name', type: 'string' },
                    { name: 'version', type: 'string' },
                    { name: 'chainId', type: 'uint256' },
                ],
            },
            primaryType: 'EIP712Domain',
            message: domain,
        };

        await expect(account.signTypedData(request as never)).rejects.toThrow(/"EIP712Domain"/);
        expect(getFn).not.toHaveBeenCalled();
    });

    function mail(field: string) {
        return {
            domain: { name: 'Mail', version: '1', chainId: 1 },
            types: {
                Mail: [
                    { name: 'from', type: 'Holder' },
                    { name: field, type: 'uint256' },
                ],
                Holder: [{ name: 'name', type: 'string' }],
            },
            primaryType: 'Mail',
            message: { from: { name: 'Cow' }, [field]: 1n },
        };
    }

    it('refuses a field name whose closing paren reorders the contents type before the passkey prompt', async () => {
        const { account, getFn } = await restore();

        await expect(account.signTypedData(mail('x)') as never)).rejects.toThrow(/"x\)"/);
        expect(getFn).not.toHaveBeenCalled();
    });

    // viem hashes "0]" as an array of the struct "0", a type no contract can declare (ENGR-1588).
    it('refuses a field typed "0]" before the passkey prompt', async () => {
        const { account, getFn } = await restore();
        const request = {
            domain: { name: 'Mail', version: '1', chainId: 1 },
            types: { Mail: [{ name: 'from', type: '0]' }], '0': [{ name: 'name', type: 'string' }] },
            primaryType: 'Mail',
            message: { from: [{ name: 'Cow' }] },
        };

        await expect(account.signTypedData(request as never)).rejects.toThrow(/"0\]"/);
        expect(getFn).not.toHaveBeenCalled();
    });

    it('reaches the passkey prompt for an array of a struct', async () => {
        const { account, getFn } = await restore();
        const request = {
            domain: { name: 'Mail', version: '1', chainId: 1 },
            types: { Mail: [{ name: 'from', type: 'Holder[]' }], Holder: [{ name: 'name', type: 'string' }] },
            primaryType: 'Mail',
            message: { from: [{ name: 'Cow' }] },
        };

        await expect(account.signTypedData(request as never)).rejects.toThrow(/passkey prompt reached/);
        expect(getFn).toHaveBeenCalledTimes(1);
    });

    it('reaches the passkey prompt for a closing paren the contents type keeps in place', async () => {
        const { account, getFn } = await restore();

        await expect(account.signTypedData(mail('a)b') as never)).rejects.toThrow(/passkey prompt reached/);
        expect(getFn).toHaveBeenCalledTimes(1);
    });

    it('reaches the passkey prompt with a malformed type the primary type never reaches', async () => {
        const { account, getFn } = await restore();
        const request = { ...typedData('Permit'), types: { ...typedData('Permit').types, Junk: 'x' } };

        await expect(account.signTypedData(request as never)).rejects.toThrow(/passkey prompt reached/);
        expect(getFn).toHaveBeenCalledTimes(1);
    });

    it('reaches the passkey prompt for a capitalized primary type', async () => {
        const { account, getFn } = await restore();

        await expect(account.signTypedData(typedData('Permit') as never)).rejects.toThrow(/passkey prompt reached/);
        expect(getFn).toHaveBeenCalledTimes(1);
    });
});
