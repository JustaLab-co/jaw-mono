import fc from 'fast-check';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { decodeFunctionData, type Hex } from 'viem';
import type { SmartAccount } from 'viem/account-abstraction';
import { restCall } from '../api/index.js';
import { sendTransaction } from '../account/smartAccount.js';
import {
    getPermissionFromRelay,
    revokePermission,
    SPEND_PERMISSIONS_MANAGER_ABI,
    type StorePermissionApiResponse as Details,
} from './permissions.js';
import { A, B, C, contractId, details, FULL, GOLDEN } from '../../testing/permissionId.js';

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));
vi.mock('../account/smartAccount.js', () => ({ sendTransaction: vi.fn(), getBundlerClient: vi.fn() }));

const PROPERTY = { seed: 0x1a7, numRuns: 300 };
const FIELDS = ['account', 'spender', 'start', 'end', 'salt', 'calls', 'spends', 'chainId'] as const;

const answerWith = (answer: unknown) => vi.mocked(restCall).mockResolvedValue(answer as never);
const revoke = (id: string) => revokePermission({} as SmartAccount, id as Hex, { id: 84532 }, undefined);

beforeEach(() => vi.clearAllMocks());

describe('getPermissionFromRelay', () => {
    test.each(GOLDEN)('Given %s, When read by its id, Then it is returned unchanged', async (_, golden) => {
        answerWith(golden);

        expect(contractId(golden)).toBe(golden.permissionId);
        await expect(getPermissionFromRelay(golden.permissionId as Hex)).resolves.toBe(golden);
    });

    test('Given a call without a checker, When read, Then it counts as the zero address', async () => {
        const answer = { ...FULL, calls: [{ target: B, selector: '0xa9059cbb' }, FULL.calls[1]] };
        answerWith(answer);

        await expect(getPermissionFromRelay(FULL.permissionId as Hex)).resolves.toBe(answer);
    });

    test('Given an id in upper case, When read, Then it is still the same permission', async () => {
        answerWith(FULL);

        const id: Hex = `0x${FULL.permissionId.slice(2).toUpperCase()}`;
        await expect(getPermissionFromRelay(id)).resolves.toBe(FULL);
    });

    test('Given any details and their id, When read, Then they are returned unchanged', async () => {
        await fc.assert(
            fc.asyncProperty(details, async (any) => {
                const answer = { ...any, permissionId: contractId(any as Details) };
                answerWith(answer);
                await expect(getPermissionFromRelay(answer.permissionId)).resolves.toBe(answer);
            }),
            PROPERTY
        );
    });

    test.each<[string, object]>([
        ['an address that is not one', { account: '0x12' }],
        ['a number over its type', { start: 2 ** 48 }],
        ['a network that cannot be read', { chainId: 'base' }],
        ['no network', { chainId: undefined }],
        ['no list of calls', { calls: undefined }],
        ['an unknown period', { spends: [{ ...FULL.spends[0], unit: 'decade' }] }],
    ])('Given %s, When read by id, Then it is refused as not matching', async (_, change) => {
        answerWith({ ...FULL, ...change });

        await expect(getPermissionFromRelay(FULL.permissionId as Hex)).rejects.toMatchObject({
            name: 'PermissionMismatchError',
            message: `The details of permission ${FULL.permissionId} do not match its id, so it cannot be used or revoked. Nothing was sent.`,
        });
    });
});

describe('revokePermission', () => {
    test('Given details with any one field different, When revoked by id, Then nothing is sent or deleted', async () => {
        await fc.assert(
            fc.asyncProperty(details, details, fc.constantFrom(...FIELDS), async (one, other, field) => {
                const id = contractId(one as Details);
                const changed = { ...one, [field]: other[field], permissionId: id };
                fc.pre(contractId(changed as Details) !== id);
                vi.clearAllMocks();
                answerWith(changed);

                await expect(revoke(id)).rejects.toThrow(/do not match its id/);

                expect(sendTransaction).not.toHaveBeenCalled();
                expect(restCall).toHaveBeenCalledTimes(1);
            }),
            PROPERTY
        );
    });

    test('Given lists built from the same entries, When revoked by id, Then only the exact lists are sent', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.shuffledSubarray(FULL.calls),
                fc.shuffledSubarray(FULL.spends),
                async (calls, spends) => {
                    const sameCalls =
                        calls.every((call, i) => call === FULL.calls[i]) && calls.length === FULL.calls.length;
                    const sameSpends =
                        spends.every((spend, i) => spend === FULL.spends[i]) && spends.length === FULL.spends.length;
                    vi.clearAllMocks();
                    answerWith({ ...FULL, calls, spends });

                    const [outcome] = await Promise.allSettled([revoke(FULL.permissionId)]);

                    expect(outcome.status).toBe(sameCalls && sameSpends ? 'fulfilled' : 'rejected');
                    expect(sendTransaction).toHaveBeenCalledTimes(sameCalls && sameSpends ? 1 : 0);
                }
            ),
            PROPERTY
        );
    });

    test('Given details that match, When revoked by id, Then the struct sent is the one the id names', async () => {
        answerWith(FULL);

        await revoke(FULL.permissionId);

        const [, calls] = vi.mocked(sendTransaction).mock.calls[0];
        const { functionName, args } = decodeFunctionData({
            abi: SPEND_PERMISSIONS_MANAGER_ABI,
            data: calls[0].data as Hex,
        });
        expect(functionName).toBe('revoke');
        expect(args[0]).toMatchObject({
            account: A,
            spender: B,
            salt: 255n,
            calls: FULL.calls,
            spends: [
                { token: B, allowance: 1_000_000n, unit: 2, multiplier: 1 },
                { token: C, allowance: 5n, unit: 4, multiplier: 12 },
                { token: A, allowance: 7n, unit: 5, multiplier: 1 },
            ],
        });
    });
});
