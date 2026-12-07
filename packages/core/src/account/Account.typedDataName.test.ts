import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Account } from './Account.js';
import { deriveAccountRecordV1 } from './accountRecord.js';
import { JAW_RPC_URL } from '../constants.js';
import { createMemoryStorage } from '../storage-manager/index.js';
import type { PasskeyAccount } from '../passkey-manager/index.js';

// A P-256 point is all restore needs: nothing here checks it is on the curve.
const PUBLIC_KEY = `0x${'11'.repeat(32)}${'22'.repeat(32)}` as const;
const PROMPT_REACHED = new Error('passkey prompt reached');
const RPC_URL = `${JAW_RPC_URL}?chainId=1&api-key=test`;

// The requests no stub here expects. Each one fails the test that made it.
const { unexpectedRequests } = vi.hoisted(() => ({ unexpectedRequests: [] as string[] }));

// The passkey service and the rest of the backend: nothing here reads them.
vi.mock('../api/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/index.js')>()),
    restCall: vi.fn(async (route: string) => {
        unexpectedRequests.push(`backend ${route}`);
        throw new Error(`unexpected backend request ${route}`);
    }),
}));

function unexpected(request: string): never {
    unexpectedRequests.push(request);
    throw new Error(`unexpected request ${request}`);
}

// An undeployed account, so the owner index is 0 with no other read.
function stubRpc() {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: { body?: string }) => {
            const url = input instanceof Request ? input.url : String(input);
            if (url !== RPC_URL || typeof init?.body !== 'string') return unexpected(`fetch ${url}`);
            const body = JSON.parse(init.body);
            const answer = (req: { id: number; method: string }) =>
                req.method === 'eth_getCode'
                    ? { jsonrpc: '2.0', id: req.id, result: '0x' }
                    : unexpected(`rpc ${req.method}`);
            return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
        })
    );
}

// This device stores the credential with the account its key created, so
// restore resolves the account offline.
function storedCredential() {
    const storage = createMemoryStorage();
    const entry: PasskeyAccount = {
        username: 'alice',
        credentialId: 'cred',
        publicKey: PUBLIC_KEY,
        creationDate: '2026-09-01T00:00:00.000Z',
        isImported: false,
        account: deriveAccountRecordV1(PUBLIC_KEY),
    };
    storage.setItem('accounts', [entry]);
    return storage;
}

async function restore() {
    const getFn = vi.fn().mockRejectedValue(PROMPT_REACHED);
    const account = await Account.restore(
        { chainId: 1, apiKey: 'test', rpId: 'example.com', nativeGetFn: getFn, storage: storedCredential() },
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
    beforeEach(() => {
        unexpectedRequests.length = 0;
        stubRpc();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        expect(unexpectedRequests).toEqual([]);
    });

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
