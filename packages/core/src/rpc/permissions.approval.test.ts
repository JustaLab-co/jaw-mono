/**
 * A grant answers with the id of its own approval. Only the network is mocked: the bundler send
 * with its receipt, the receipt read and the relay call. The hash, the encoder and the event decode are real.
 */
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { keccak256, toHex, type Address, type Hex } from 'viem';
import { getTransactionReceipt } from 'viem/actions';
import type { SmartAccount } from 'viem/account-abstraction';
import { restCall } from '../api/index.js';
import { sendForReceipt } from '../account/smartAccount.js';
import { PERMISSIONS_MANAGER_ADDRESS } from '../constants.js';
import { A, approvalLog, B, C, contractId, details, FULL, GOLDEN } from '../../testing/permissionId.js';
import { grantPermissions, type StorePermissionApiResponse as Details } from './permissions.js';

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));
vi.mock('../account/smartAccount.js', () => ({ sendForReceipt: vi.fn(), getBundlerClient: vi.fn() }));
vi.mock('viem/actions', async (original) => ({
    ...(await original<typeof import('viem/actions')>()),
    getTransactionReceipt: vi.fn(),
}));

type Granted = Omit<Details, 'permissionId'>;

const TX: Hex = `0x${'fe'.repeat(32)}`;
const PROPERTY = { seed: 0x1a7, numRuns: 300 };

const idOf = (granted: Granted) => contractId(granted as Details);
/** The bundler and the node answer with the same receipt. */
const receiptHolds = (logs: unknown[]) => {
    const receipt = { transactionHash: TX, logs } as never;
    vi.mocked(sendForReceipt).mockResolvedValue(receipt);
    vi.mocked(getTransactionReceipt).mockResolvedValue(receipt);
};

/** Grants exactly these details: the salt and the start, which the SDK picks, are fed through their sources. */
function grant(granted: Granted) {
    const digits = BigInt(granted.salt).toString(16).padStart(64, '0');
    let next = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => parseInt(digits[next++], 16) / 16);
    vi.spyOn(Date, 'now').mockReturnValue(granted.start * 1000 + 500);
    return grantPermissions(
        { address: granted.account } as SmartAccount,
        granted.end,
        granted.spender as Address,
        { calls: granted.calls, spends: granted.spends } as never,
        { id: Number(granted.chainId) } as never,
        undefined
    );
}

/** The id the relay was asked to keep the permission under, if it was asked at all. */
const storedId = () => (vi.mocked(restCall).mock.calls[0]?.[2] as { permissionId: Hex } | undefined)?.permissionId;

beforeEach(() => {
    vi.clearAllMocks();
    // The relay answers a store with the record it stored.
    vi.mocked(restCall).mockImplementation(async (_route, _method, body) => body as never);
});
afterEach(() => vi.restoreAllMocks());

const OTHERS: [string, Granted[]][] = [
    [
        'other grants of the same account',
        [
            { ...FULL, spender: C },
            { ...FULL, calls: [] },
        ],
    ],
    [
        'the same grant of other accounts',
        [
            { ...FULL, account: B },
            { ...FULL, account: C },
        ],
    ],
    [
        'the same grant with other salts',
        [
            { ...FULL, salt: '0x0' },
            { ...FULL, salt: '0xfe' },
        ],
    ],
    ['the same lists in another order', [{ ...FULL, calls: [...FULL.calls].reverse() }]],
];

describe('the id of a grant', () => {
    test.each(GOLDEN)('Given %s, When granted, Then the id is the one the contract gives it', async (_, golden) => {
        receiptHolds([approvalLog({ ...golden, spender: C }), approvalLog(golden)]);

        await expect(grant(golden)).resolves.toMatchObject({ permissionId: golden.permissionId });
        expect(storedId()).toBe(golden.permissionId);
    });

    describe.each(OTHERS)('Given %s in the receipt', (_, others) => {
        test.each([...others.keys(), others.length])(
            'When its approval is at %i, Then it is the one read',
            async (at) => {
                receiptHolds(
                    [...others, FULL].map((_, i) => approvalLog(i === at ? FULL : others[i > at ? i - 1 : i]))
                );

                await expect(grant(FULL)).resolves.toMatchObject({ permissionId: FULL.permissionId, account: A });
                expect(storedId()).toBe(FULL.permissionId);
            }
        );
    });

    test('Given logs of other contracts and other events, When granted, Then they are passed over', async () => {
        receiptHolds([
            { address: B, topics: [], data: '0x' },
            { address: PERMISSIONS_MANAGER_ADDRESS, topics: [keccak256(toHex('Other()'))], data: '0x' },
            approvalLog({ ...FULL, salt: '0x1' }, B),
            approvalLog(FULL),
        ]);

        await expect(grant(FULL)).resolves.toMatchObject({ permissionId: FULL.permissionId });
    });

    test('Given a receipt with the addresses and ids in upper case, When granted, Then it still matches', async () => {
        const upper = (hex: string) => `0x${hex.slice(2).toUpperCase()}`;
        const log = approvalLog(FULL, upper(PERMISSIONS_MANAGER_ADDRESS));
        receiptHolds([{ ...log, topics: [log.topics[0], upper(FULL.permissionId)] }]);

        await expect(grant(FULL)).resolves.toMatchObject({ permissionId: FULL.permissionId });
    });

    test('Given any grants in one receipt, When one is granted, Then it gets its own id wherever it is', async () => {
        await fc.assert(
            fc.asyncProperty(details, fc.array(details, { maxLength: 4 }), fc.nat(), async (own, others, seed) => {
                vi.clearAllMocks();
                const at = seed % (others.length + 1);
                receiptHolds([...others.slice(0, at), own, ...others.slice(at)].map((one) => approvalLog(one)));

                await expect(grant(own)).resolves.toMatchObject({ permissionId: idOf(own) });
                expect(storedId()).toBe(idOf(own));
            }),
            PROPERTY
        );
    });
});

describe('a receipt without the approval', () => {
    const REVOKED = keccak256(toHex('PermissionRevoked(bytes32)'));

    test.each<[string, unknown[]]>([
        ['no logs', []],
        ['only the approval of another account', [approvalLog({ ...FULL, account: B })]],
        ['only the same grant with another salt', [approvalLog({ ...FULL, salt: '0xfe' })]],
        ['only the same grant on another network', [approvalLog({ ...FULL, chainId: '0x2105' })]],
        ['only an approval from another contract', [approvalLog(FULL, B)]],
        [
            'only another event about the same id',
            [{ address: PERMISSIONS_MANAGER_ADDRESS, topics: [REVOKED, FULL.permissionId], data: '0x' }],
        ],
    ])('Given %s, When granted, Then it fails with the transaction and stores nothing', async (_, logs) => {
        receiptHolds(logs);

        await expect(grant(FULL)).rejects.toMatchObject({
            code: -32603,
            message: `Transaction ${TX} was sent, but its receipt has no approval of permission ${FULL.permissionId}. The permission may be active, so check the transaction before granting again.`,
        });
        expect(restCall).not.toHaveBeenCalled();
    });

    test('Given any other grants in the receipt, When granted, Then it fails and stores nothing', async () => {
        await fc.assert(
            fc.asyncProperty(details, fc.array(details, { maxLength: 4 }), async (own, others) => {
                vi.clearAllMocks();
                receiptHolds(others.filter((one) => idOf(one) !== idOf(own)).map((one) => approvalLog(one)));

                await expect(grant(own)).rejects.toThrow(TX);
                expect(restCall).not.toHaveBeenCalled();
            }),
            PROPERTY
        );
    });
});
