import fc from 'fast-check';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
    concatHex,
    decodeFunctionData,
    encodeAbiParameters,
    keccak256,
    parseAbiParameters,
    toHex,
    type Hex,
} from 'viem';
import type { SmartAccount } from 'viem/account-abstraction';
import { restCall } from '../api/index.js';
import { sendTransaction } from '../account/smartAccount.js';
import { PERMISSIONS_MANAGER_ADDRESS } from '../constants.js';
import {
    getPermissionFromRelay,
    revokePermission,
    SPEND_PERMISSIONS_MANAGER_ABI,
    type StorePermissionApiResponse as Details,
} from './permissions.js';

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));
vi.mock('../account/smartAccount.js', () => ({ sendTransaction: vi.fn(), getBundlerClient: vi.fn() }));

const A = '0x1111111111111111111111111111111111111111';
const B = '0x2222222222222222222222222222222222222222';
const C = '0x3333333333333333333333333333333333333333';
const ZERO = '0x0000000000000000000000000000000000000000';

// Every permissionId below comes from getHash of the deployed JustaPermissionManager on Base
// Sepolia, called with `cast call`, not from this code.
const EMPTY: Details = {
    permissionId: '0x594c08271b119568a6425534bddb8ca0e745dfa39889a961d1e9b420c8e0207e',
    account: A,
    spender: B,
    start: 1_700_000_000,
    end: 1_800_000_000,
    salt: '0xff',
    calls: [],
    spends: [],
    chainId: '0x14a34',
};
const FULL: Details = {
    ...EMPTY,
    permissionId: '0x6f6941e4cbdb68183b3f129e2badf524c962bc826b997e53281f61a2b6ed48f7',
    calls: [
        { target: B, selector: '0xa9059cbb', checker: ZERO },
        { target: C, selector: '0x095ea7b3', checker: A },
    ],
    spends: [
        { token: B, allowance: '0xf4240', unit: 'day', multiplier: 1 },
        { token: C, allowance: '0x5', unit: 'year', multiplier: 1 },
        { token: A, allowance: '0x7', unit: 'forever', multiplier: 1 },
    ],
};
const ZEROS: Details = {
    ...EMPTY,
    permissionId: '0x1996bd41baa601d7ed19d0593b18be6fea68d612e662addc550811e88d6f57ad',
    start: 0,
    end: 0,
    salt: '0x0',
};
const ONES: Details = {
    ...EMPTY,
    permissionId: '0x5c141a892d1288689f69391a26216d9e09708d04b13c8ff5e3eef199a07e21de',
    start: 1,
    end: 1,
    salt: '0x1',
    calls: [{ target: B, selector: '0x00000001', checker: ZERO }],
    spends: [{ token: B, allowance: '0x1', unit: 'minute', multiplier: 1 }],
};
const MAX: Details = {
    ...EMPTY,
    permissionId: '0xda3cee4cea80c8e1ff81a2d0a1020635cdbbaf6d7b5b5596f8073ad50d4452c6',
    start: 2 ** 48 - 1,
    end: 2 ** 48 - 1,
    salt: `0x${'f'.repeat(64)}`,
    calls: [{ target: B, selector: '0xffffffff', checker: C }],
    spends: [{ token: B, allowance: `0x${'f'.repeat(40)}`, unit: 'minute', multiplier: 65_535 }],
};
const GOLDEN: [string, Details][] = [
    ['calls, spends and a year', FULL],
    ['empty lists', EMPTY],
    ['every number at 0', ZEROS],
    ['every number at 1', ONES],
    ['every number at its maximum', MAX],
];

const CALL = 'CallPermission(address target,bytes4 selector,address checker)';
const SPEND = 'SpendLimit(address token,uint160 allowance,uint8 unit,uint16 multiplier)';
const PERMISSION =
    'Permission(address account,address spender,uint48 start,uint48 end,uint256 salt,CallPermission[] calls,SpendLimit[] spends)';
const UNITS = { minute: 0, hour: 1, day: 2, week: 3, month: 4, forever: 5 };

const typeHash = (type: string) => keccak256(toHex(type));
const encode = (types: string, values: unknown[]) =>
    keccak256(encodeAbiParameters(parseAbiParameters(types) as never, values as never));

/** The id as JustaPermissionManager.sol computes it, spelled out by hand so it shares no code with the SDK. */
function contractId(details: Details): Hex {
    const calls = details.calls.map((call) =>
        encode('bytes32, address, bytes4, address', [typeHash(CALL), call.target, call.selector, call.checker ?? ZERO])
    );
    const spends = details.spends.map(({ token, allowance, unit, multiplier }) =>
        encode('bytes32, address, uint160, uint8, uint16', [
            typeHash(SPEND),
            token,
            BigInt(allowance),
            unit === 'year' ? UNITS.month : UNITS[unit],
            unit === 'year' ? multiplier * 12 : multiplier,
        ])
    );
    const struct = encode('bytes32, address, address, uint48, uint48, uint256, bytes32, bytes32', [
        typeHash(PERMISSION + CALL + SPEND),
        details.account,
        details.spender,
        details.start,
        details.end,
        BigInt(details.salt),
        keccak256(concatHex(calls)),
        keccak256(concatHex(spends)),
    ]);
    const domain = encode('bytes32, bytes32, bytes32, uint256, address', [
        typeHash('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
        typeHash('JustaPermissionManager'),
        typeHash('1'),
        BigInt(details.chainId),
        PERMISSIONS_MANAGER_ADDRESS,
    ]);
    return keccak256(concatHex(['0x1901', domain, struct]));
}

/** 0, 1 and the largest value always come up, whatever the rest of the range does. */
const uint = (bits: number) => {
    const max = 2n ** BigInt(bits) - 1n;
    return fc.oneof(fc.constantFrom(0n, 1n, max), fc.bigInt({ min: 0n, max }));
};
const hex = (bits: number) => uint(bits).map((value) => toHex(value));
const fixedHex = (bytes: number) => uint(bytes * 8).map((value) => toHex(value, { size: bytes }));

const aCall = fc.record({ target: fixedHex(20), selector: fixedHex(4), checker: fixedHex(20) });
const aSpend = fc.oneof(
    fc.record({
        token: fixedHex(20),
        allowance: hex(160),
        unit: fc.constantFrom('minute', 'hour', 'day', 'week', 'month', 'forever'),
        multiplier: uint(16).map(Number),
    }),
    fc.record({
        token: fixedHex(20),
        allowance: hex(160),
        unit: fc.constant('year'),
        multiplier: fc.constantFrom(0, 1, 5461),
    })
);
const listOf = <T>(entry: fc.Arbitrary<T>) => fc.oneof(fc.constant<T[]>([]), fc.array(entry, { maxLength: 5 }));
const details = fc.record({
    account: fixedHex(20),
    spender: fixedHex(20),
    start: uint(48).map(Number),
    end: uint(48).map(Number),
    salt: hex(256),
    calls: listOf(aCall),
    spends: listOf(aSpend),
    chainId: fc.constantFrom('0x1', '0x2105', '0x14a34'),
}) as fc.Arbitrary<Omit<Details, 'permissionId'>>;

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
