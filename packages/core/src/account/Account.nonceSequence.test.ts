import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBundlerClient } from 'viem/account-abstraction';
import { pad, type Address, type Hex } from 'viem';
import { getCode, readContract } from 'viem/actions';
import { jawPaymasterUrl } from '../constants.js';
import { Account, type SendCallsOptions } from './Account.js';
import { NonceSequenceUsedError } from './nonceSequence.js';
import { toJustanAccount } from './toJustanAccount.js';

// Only the network and the passkey account are faked: what is asserted is the op the bundler receives.
vi.mock('viem/account-abstraction', async (importOriginal) => ({
    ...(await importOriginal<typeof import('viem/account-abstraction')>()),
    createBundlerClient: vi.fn(),
}));
vi.mock('viem/actions', async (importOriginal) => ({
    ...(await importOriginal<typeof import('viem/actions')>()),
    getCode: vi.fn(async () => undefined),
    readContract: vi.fn(async () => TARGET),
    call: vi.fn(async () => ({})),
}));
vi.mock('../analytics/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../analytics/index.js')>()),
    logAccountIssuance: vi.fn(),
}));
vi.mock('./toJustanAccount.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./toJustanAccount.js')>()),
    toJustanAccount: vi.fn(),
}));
vi.mock('../rpc/permissions.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../rpc/permissions.js')>()),
    getPermissionFromRelay: vi.fn(async () => ({})),
    relayPermissionToPermission: vi.fn(() => ({
        account: ACCOUNT,
        spender: TARGET,
        start: 0,
        end: 1,
        salt: 0n,
        calls: [],
        spends: [],
    })),
}));
vi.mock('../rpc/wallet_sendCalls.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../rpc/wallet_sendCalls.js')>()),
    storeCallStatus: vi.fn(),
    waitForReceiptInBackground: vi.fn(),
}));

const ACCOUNT: Address = '0x1111111111111111111111111111111111111111';
const TARGET: Address = '0x1234567890123456789012345678901234567890';
const ENTRY_POINT: Address = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108';
const PERMISSION: Hex = `0x${'ab'.repeat(32)}`;
const CALLS = [{ to: TARGET, data: '0xabcd' as Hex }];
const KEY = 0xd4a1n;
const UINT64_MAX = (1n << 64n) - 1n;
const nonceAt = (sequence: bigint) => (KEY << 64n) | sequence;

/** The key's next sequence on chain. A test moves it to land an op. */
let onChain: bigint;
const getNonce = vi.fn(async ({ key }: { key: bigint }) => (key << 64n) | onChain);
const signAuthorization = vi.fn(async () => ({
    address: TARGET,
    chainId: 84532,
    nonce: 0,
    r: '0x1',
    s: '0x2',
    yParity: 0,
}));
const signUserOperation = vi.fn(async (_op: { nonce: bigint }) => '0x5151' as Hex);
const prepareUserOperation = vi.fn();
const request = vi.fn();
const onSigned = vi.fn();

const sentNonces = () => request.mock.calls.map(([{ params }]) => BigInt(params[0].nonce));

// An EIP-7702 account not delegated yet, so the send also has an authorization to sign.
async function send(options: SendCallsOptions, paymasterUrl?: string, paymasterContext?: Record<string, unknown>) {
    const account = await Account.fromLocalAccount(
        { chainId: 84532, apiKey: 'key' },
        { address: ACCOUNT, type: 'local', source: 'privateKey' } as never,
        { eip7702: true }
    );
    return account.sendCalls(CALLS, { onSigned, ...options }, paymasterUrl, paymasterContext);
}

beforeEach(() => {
    vi.clearAllMocks();
    onChain = 2n;
    vi.mocked(readContract).mockResolvedValue(TARGET);
    vi.mocked(toJustanAccount).mockResolvedValue({
        address: ACCOUNT,
        getAddress: async () => ACCOUNT,
        isDeployed: async () => true,
        entryPoint: { address: ENTRY_POINT, version: '0.8' },
        getNonce,
        signAuthorization,
        signUserOperation,
    } as never);
    prepareUserOperation.mockImplementation(async (params: object) => ({
        sender: ACCOUNT,
        nonce: 7n,
        callData: '0x',
        callGasLimit: 1n,
        verificationGasLimit: 1n,
        preVerificationGas: 1n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        ...params,
    }));
    request.mockResolvedValue('0xuserophash');
    vi.mocked(createBundlerClient).mockReturnValue({ prepareUserOperation, request } as never);
});

describe.each([
    ['without a permission', undefined],
    ['under a permission', PERMISSION],
])('Account.sendCalls with a pinned sequence, %s', (_, permissionId) => {
    const pinned = (nonceSequence: bigint) => send({ permissionId, nonceKey: KEY, nonceSequence });

    const expectRefused = async (sending: Promise<unknown>, sequence: bigint, currentSequence: bigint) => {
        const error = await sending.catch((err: unknown) => err);
        expect(error).toBeInstanceOf(NonceSequenceUsedError);
        expect(error).toMatchObject({
            name: 'NonceSequenceUsedError',
            nonceKey: KEY,
            nonceSequence: sequence,
            currentSequence,
        });
        expect(prepareUserOperation).not.toHaveBeenCalled();
        expect(signAuthorization).not.toHaveBeenCalled();
        expect(signUserOperation).not.toHaveBeenCalled();
        expect(onSigned).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
    };

    it('given the first op landed before the retry, then the retry is refused and nothing is signed or sent', async () => {
        await pinned(2n);
        onChain = 3n;
        vi.clearAllMocks();

        await expectRefused(pinned(2n), 2n, 3n);
    });

    it('given the first op lands between the caller read and the send, then the send is refused', async () => {
        const read = (await getNonce({ key: KEY })) & UINT64_MAX;
        onChain = 3n;

        await expectRefused(pinned(read), 2n, 3n);
    });

    it('given the first op lands after the sequence is checked, then the op still goes out at the pinned sequence', async () => {
        getNonce.mockImplementationOnce(async ({ key }) => {
            const before = (key << 64n) | onChain;
            onChain = 3n;
            return before;
        });

        await pinned(2n);

        expect(sentNonces()).toEqual([nonceAt(2n)]);
        expect(signUserOperation.mock.lastCall?.[0].nonce).toBe(nonceAt(2n));
    });

    // viem spreads the paymaster's answer over the op, nonce included.
    it('given the paymaster answers with another nonce, then nothing is signed or sent', async () => {
        prepareUserOperation.mockImplementationOnce(async (params: object) => ({ ...params, nonce: 77n << 64n }));

        await expect(pinned(2n)).rejects.toThrow('nonce changed');
        expect(signUserOperation).not.toHaveBeenCalled();
        expect(onSigned).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
    });

    // Once a sweep has landed, estimating it again reverts. The caller has to see why, not the revert.
    it('given the fee is paid in a token, then the refusal comes before the fee is estimated', async () => {
        onChain = 3n;
        const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));

        await expectRefused(
            send({ permissionId, nonceKey: KEY, nonceSequence: 2n }, jawPaymasterUrl(84532), { token: TARGET }),
            2n,
            3n
        );
        expect(fetch).not.toHaveBeenCalled();
        fetch.mockRestore();
    });

    it('given the first op is still held, then both ops share the sequence and only one can land', async () => {
        await pinned(2n);
        await pinned(2n);

        expect(sentNonces()).toEqual([nonceAt(2n), nonceAt(2n)]);
    });

    it('given the read is behind the pinned sequence, then the op goes out at the pinned one', async () => {
        onChain = 1n;

        await pinned(2n);

        expect(sentNonces()).toEqual([nonceAt(2n)]);
    });
});

describe('Account.sendCalls nonce options', () => {
    it('given sequence 0, then it is pinned like any other', async () => {
        onChain = 1n;

        await expect(send({ nonceKey: KEY, nonceSequence: 0n })).rejects.toMatchObject({
            name: 'NonceSequenceUsedError',
            currentSequence: 1n,
        });
        expect(request).not.toHaveBeenCalled();
    });

    it('given key 0 at sequence 0, then the op stays there when the first one lands after the check', async () => {
        onChain = 0n;
        getNonce.mockImplementationOnce(async () => {
            onChain = 1n;
            return 0n;
        });

        await send({ nonceKey: 0n, nonceSequence: 0n });

        expect(sentNonces()).toEqual([0n]);
    });

    it('given another account in from, then the sequence is checked on that account', async () => {
        const other: Address = '0x2222222222222222222222222222222222222222';
        const otherNonce = vi.fn(async () => nonceAt(3n));
        vi.mocked(toJustanAccount).mockImplementation(
            async ({ address }) =>
                ({
                    address: address ?? ACCOUNT,
                    getAddress: async () => address ?? ACCOUNT,
                    getNonce: address === other ? otherNonce : getNonce,
                }) as never
        );
        vi.mocked(getCode).mockResolvedValueOnce('0x01');
        vi.mocked(readContract).mockImplementation((async (
            _client: unknown,
            { functionName }: { functionName: string }
        ) => (functionName === 'nextOwnerIndex' ? 1n : pad(ACCOUNT))) as never);

        await expect(send({ from: other, nonceKey: KEY, nonceSequence: 2n })).rejects.toBeInstanceOf(
            NonceSequenceUsedError
        );
        expect(otherNonce).toHaveBeenCalledWith({ key: KEY });
    });

    it('given a key without a sequence, then the op takes the next one', async () => {
        onChain = 3n;

        await send({ nonceKey: KEY });

        expect(sentNonces()).toEqual([nonceAt(3n)]);
    });

    it('given a sequence without a key, then it is refused rather than sent under a fresh key', async () => {
        await expect(send({ nonceSequence: 2n })).rejects.toThrow('nonceSequence needs a nonceKey');
        expect(request).not.toHaveBeenCalled();
    });

    // One past a uint64 would change the key the op is sent under.
    it.each([-1n, UINT64_MAX + 1n])('given sequence %s, then it is refused as out of range', async (nonceSequence) => {
        await expect(send({ nonceKey: KEY, nonceSequence })).rejects.toMatchObject({
            name: 'IntegerOutOfRangeError',
        });
        expect(request).not.toHaveBeenCalled();
    });
});
