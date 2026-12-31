/** The v2 account, against `cast` and the deployed EntryPoint (vectors/README.md). Only the network is faked. */
import {
    createClient,
    custom,
    decodeErrorResult,
    decodeFunctionData,
    encodeAbiParameters,
    type Hex,
    decodeAbiParameters,
    parseAbiParameters,
} from 'viem';
import {
    entryPoint08Abi,
    entryPoint08Address,
    getUserOperationHash,
    type UserOperation,
    type WebAuthnAccount,
} from 'viem/account-abstraction';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { beforeEach, describe, expect, it } from 'vitest';
import { softPasskey } from '../../testing/softPasskey.js';
import { accountVectors, RECIPE, signatureVectors } from '../../testing/v2Vectors.js';
import { jawAccountAbi } from './abi/jawAccount.js';
import { deriveAccountRecordV3 } from './accountRecord.js';
import { isV2Account } from './contracts.js';
import { toJawAccount } from './toJawAccount.js';
import { WEBAUTHN_STUB_SIGNATURE } from './toJustanAccount.js';

const [passkeyVector, addressVector] = accountVectors.accounts;
const { testKeys, operations } = signatureVectors;
const passkey = softPasskey(testKeys.passkey, 'localhost');
const key = privateKeyToAccount(testKeys.address);

/** The nonce keys asked of the EntryPoint. */
let nonceKeys: bigint[];
const client = createClient({
    chain: baseSepolia,
    transport: custom({
        async request({ method, params }) {
            if (method === 'eth_getCode') return '0x';
            if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
            const [{ to, data }] = params;
            expect(to.toLowerCase()).toBe(entryPoint08Address.toLowerCase());
            const { args } = decodeFunctionData({ abi: entryPoint08Abi, data });
            const nonceKey = args![1] as bigint;
            nonceKeys.push(nonceKey);
            return encodeAbiParameters([{ type: 'uint256' }], [nonceKey << 64n]);
        },
    }),
});

const accountOf = (owner: WebAuthnAccount | typeof key, ownerBytes: Hex, ownerIndex = 0) =>
    toJawAccount({
        client,
        owner,
        ownerIndex,
        ownerValidator: RECIPE.ownerValidator,
        record: deriveAccountRecordV3(ownerBytes, RECIPE),
    });
const passkeyAccount = () => accountOf(passkey, passkeyVector.owner);

const toCalls = (calls: (typeof accountVectors.execute)[number]['calls']) =>
    calls.map((call) => ({ ...call, value: BigInt(call.value) }));

const operation = (() => {
    const { sender, factory, factoryData, callData, ...numbers } = accountVectors.operation.operation;
    const amounts = Object.fromEntries(Object.entries(numbers).map(([name, value]) => [name, BigInt(value)]));
    return { sender, factory, factoryData, callData, ...amounts, signature: '0x' } as unknown as UserOperation<'0.8'>;
})();

beforeEach(() => {
    nonceKeys = [];
});

describe('calls', () => {
    it.each(accountVectors.execute)('encodes $description', async ({ calls, expected }) => {
        expect(await (await passkeyAccount()).encodeCalls(toCalls(calls))).toBe(expected);
    });

    it.each(accountVectors.execute)('decodes $description back', async ({ calls, expected }) => {
        expect(await (await passkeyAccount()).decodeCalls!(expected)).toEqual(toCalls(calls));
    });

    it('fills in a call with no value and no data', async () => {
        const account = await passkeyAccount();
        const [, { to }] = accountVectors.execute[2].calls;
        const data = await account.encodeCalls([{ to }, { to }]);
        expect(await account.decodeCalls!(data)).toEqual(Array(2).fill({ to, value: 0n, data: '0x' }));
    });

    it('refuses an empty list', async () => {
        await expect((await passkeyAccount()).encodeCalls([])).rejects.toThrow('at least one call');
    });

    it('refuses to decode a mode it never encodes', async () => {
        const [{ expected }] = accountVectors.execute;
        const tryMode = expected.replace('0xe9ae5c530000', '0xe9ae5c530001') as Hex;
        await expect((await passkeyAccount()).decodeCalls!(tryMode)).rejects.toThrow('Unsupported execution mode');
    });

    it('reads which call of a batch failed', () => {
        const { index, returnData, expected } = accountVectors.executeError;
        expect(decodeErrorResult({ abi: jawAccountAbi, data: expected })).toMatchObject({
            errorName: 'JawAccount_ExecuteError',
            args: [BigInt(index), returnData],
        });
    });
});

describe('nonce', () => {
    const { key: expectedKey, lane, expected } = accountVectors.nonce;

    it('puts the owner validator in front of the key', async () => {
        const nonce = await (await passkeyAccount()).getNonce({ key: BigInt(lane) });
        expect(nonceKeys).toEqual([BigInt(expectedKey)]);
        expect(nonce).toBe(BigInt(expected));
    });

    it('keeps the validator whole when the key is over 32 bits', async () => {
        await (await passkeyAccount()).getNonce({ key: (0xabcdefn << 32n) | BigInt(lane) });
        expect(nonceKeys).toEqual([BigInt(expectedKey)]);
    });

    // viem picks the key itself for a normal send, from the clock.
    it('keeps the validator whole with the key viem picks', async () => {
        await (await passkeyAccount()).getNonce();
        expect(nonceKeys[0] >> 32n).toBe(BigInt(RECIPE.ownerValidator));
    });
});

describe('deploy', () => {
    it.each([
        ['a passkey', passkey, passkeyVector],
        ['an address', key, addressVector],
    ] as const)('gives the address and factory call of an account owned by %s', async (_, owner, vector) => {
        const account = await accountOf(owner, vector.owner);
        expect(account.address).toBe(vector.address);
        expect(await account.getFactoryArgs()).toEqual({ factory: RECIPE.factory, factoryData: vector.factoryData });
        expect(isV2Account(account)).toBe(true);
    });
});

describe('operation signature', () => {
    const [passkeySignature, ...addressSignatures] = operations;

    it('is over the hash the EntryPoint computes', () => {
        const hash = getUserOperationHash({
            chainId: accountVectors.chainId,
            entryPointAddress: entryPoint08Address,
            entryPointVersion: '0.8',
            userOperation: operation,
        });
        expect(hash).toBe(accountVectors.operation.hash);
    });

    it.each(addressSignatures)('is the one the validator accepts for $description', async (vector) => {
        const account = await accountOf(key, passkeyVector.owner, vector.ownerIndex);
        expect(await account.signUserOperation(operation)).toBe(vector.expected);
    });

    it('is the one the validator accepts for a passkey', async () => {
        // The vector is for another operation, so the passkey is handed that operation's hash.
        const owner = { ...passkey, signTypedData: () => passkey.sign({ hash: passkeySignature.hash }) };
        const account = await accountOf(owner as never, passkeyVector.owner);
        expect(await account.signUserOperation(operation)).toBe(passkeySignature.expected);
    });

    it('is estimated with a passkey signature', async () => {
        expect(await (await passkeyAccount()).getStubSignature()).toBe(WEBAUTHN_STUB_SIGNATURE);
    });

    it('is estimated with the index of the owner that signs', async () => {
        const read = (signature: Hex) =>
            decodeAbiParameters(parseAbiParameters('(uint256 ownerIndex, bytes signatureData)'), signature)[0];
        const account = await accountOf(passkey, passkeyVector.owner, 300);
        expect(read(await account.getStubSignature())).toEqual({
            ...read(WEBAUTHN_STUB_SIGNATURE),
            ownerIndex: 300n,
        });
    });
});

it('refuses to sign messages, which v2 does in another format', async () => {
    const account = await passkeyAccount();
    await expect(account.signMessage({ message: 'hi' })).rejects.toThrow('cannot sign messages yet');
    await expect(account.signTypedData({} as never)).rejects.toThrow('cannot sign typed data yet');
});
