/**
 * Which networks a recovery change can be relayed to, and why the others
 * can't. The backend rejects a whole batch when one network named in it fails
 * its dry run, so only networks where the batch passes are `ready`.
 */
import { describe, expect, it } from 'vitest';
import {
    addRecoveryOp,
    planRecoveryNetworks,
    planRecoverySetup,
    planRecoverySync,
    removeRecoveryOp,
    setThresholdOp,
    toOwnerBytes,
    computeRecoveryId,
    type ReachableRecoveryChainConfig,
    type UnreachableRecoveryChainConfig,
} from './recovery.js';
import { SIGNATURE_RECOVERY_PROVIDER_ADDRESS } from '../constants.js';

const ACCOUNT = '0x201bcE6e444BA385F9c79d972D6b8E7dCc58e98c' as const;
const PROVIDER = SIGNATURE_RECOVERY_PROVIDER_ADDRESS;
const A = toOwnerBytes('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
const B = toOwnerBytes('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
const CONNECTED = 84_532;

function method(commitment: `0x${string}`, delay = 60) {
    return {
        recoveryId: computeRecoveryId(ACCOUNT, PROVIDER, commitment),
        provider: PROVIDER,
        commitment,
        delay,
        recognized: true,
    };
}

function chain(chainId: number, overrides: Partial<ReachableRecoveryChainConfig> = {}): ReachableRecoveryChainConfig {
    return {
        chainId,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold: 1,
        recoveries: [method(A)],
        ...overrides,
    };
}

/** A network that did not answer the config read. */
function unreachable(chainId: number): UnreachableRecoveryChainConfig {
    return { chainId, status: 'UNREACHABLE', deployed: null, enrolled: null, threshold: null, recoveries: null };
}

const NOT_DEPLOYED = { deployed: false, enrolled: false, threshold: 1, recoveries: [] };

/** The signing key owns the account on every network listed. */
function owners(...chainIds: number[]) {
    return new Map(chainIds.map((chainId) => [chainId, true]));
}

describe('planRecoveryNetworks', () => {
    it('says why each network can or cannot take the change, in the order given', () => {
        const chains = [
            chain(CONNECTED),
            chain(10, NOT_DEPLOYED),
            chain(8453, { enrolled: false, threshold: 1, recoveries: [] }),
            chain(42_161),
        ];

        const plan = planRecoveryNetworks(
            chains,
            new Map([
                [CONNECTED, true],
                [42_161, false],
            ]),
            CONNECTED
        );

        expect(plan.networks.map(({ chainId, status }) => [chainId, status])).toEqual([
            [CONNECTED, 'ready'],
            [10, 'not-deployed'],
            [8453, 'not-available'],
            [42_161, 'not-owner'],
        ]);
    });

    it('marks a network whose owner read failed as unreachable, and plans from the others', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED), chain(10), chain(8453)],
            new Map<number, boolean | null>([
                [CONNECTED, true],
                [10, null],
                [8453, true],
            ]),
            CONNECTED
        );

        expect(plan.networks.map(({ chainId, status }) => [chainId, status])).toEqual([
            [CONNECTED, 'ready'],
            [10, 'unreachable'],
            [8453, 'ready'],
        ]);
        expect(plan.base?.chainId).toBe(CONNECTED);
    });

    it('treats a network with no owner read as one the key does not own', () => {
        const plan = planRecoveryNetworks([chain(CONNECTED), chain(10)], owners(CONNECTED), CONNECTED);

        expect(plan.networks[1].status).toBe('not-owner');
    });

    it('plans from the connected network when it is ready', () => {
        const connected = chain(CONNECTED, { recoveries: [method(A), method(B)], threshold: 2 });
        const plan = planRecoveryNetworks([chain(10), connected], owners(10, CONNECTED), CONNECTED);

        expect(plan.base).toEqual(connected);
        expect(plan.networks.map(({ status }) => status)).toEqual(['out-of-sync', 'ready']);
    });

    it('plans from the first ready network when the connected one is not ready', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, NOT_DEPLOYED), chain(10), chain(8453)],
            owners(10, 8453),
            CONNECTED
        );

        expect(plan.base?.chainId).toBe(10);
        expect(plan.networks.map(({ status }) => status)).toEqual(['not-deployed', 'ready', 'ready']);
    });

    it('plans from the first ready network when the connected one does not support recovery', () => {
        const plan = planRecoveryNetworks([chain(10), chain(8453)], owners(10, 8453), 1);

        expect(plan.base?.chainId).toBe(10);
    });

    it.each([
        ['another guardian', { recoveries: [method(B)] }],
        ['another wait', { recoveries: [method(A, 120)] }],
        ['another threshold', { recoveries: [method(A), method(B)], threshold: 2 }],
    ])('marks a network with %s as out of sync with the base', (_, change) => {
        const plan = planRecoveryNetworks([chain(CONNECTED), chain(10, change)], owners(CONNECTED, 10), CONNECTED);

        expect(plan.networks[1].status).toBe('out-of-sync');
    });

    it('marks a network with no guardians yet as behind the base, not out of sync', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })],
            owners(CONNECTED, 10),
            CONNECTED
        );

        expect(plan.networks.map(({ chainId, status }) => [chainId, status])).toEqual([
            [CONNECTED, 'ready'],
            [10, 'behind'],
        ]);
    });

    it('marks a network with no guardians as out of sync, not behind, when the base holds none either', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, { threshold: 1, recoveries: [] }), chain(10, { threshold: 2, recoveries: [] })],
            owners(CONNECTED, 10),
            CONNECTED
        );

        expect(plan.networks.map(({ status }) => status)).toEqual(['ready', 'out-of-sync']);
    });

    describe('the base', () => {
        const EMPTY = { threshold: 1, recoveries: [] };

        it('is the network that holds the guardians when the connected one holds none', () => {
            const plan = planRecoveryNetworks([chain(10), chain(CONNECTED, EMPTY)], owners(10, CONNECTED), CONNECTED);

            expect(plan.base?.chainId).toBe(10);
            expect(plan.networks.map(({ chainId, status }) => [chainId, status])).toEqual([
                [10, 'ready'],
                [CONNECTED, 'behind'],
            ]);
        });

        // A repair copies the base, so a base the connected network holds alone would copy the
        // minority's guardians over the majority's.
        it('is the config most networks share, not the connected network holding another, and says so', () => {
            const plan = planRecoveryNetworks(
                [chain(10, { recoveries: [method(B)] }), chain(8453, { recoveries: [method(B)] }), chain(CONNECTED)],
                owners(10, 8453, CONNECTED),
                CONNECTED
            );

            expect(plan.base?.chainId).toBe(10);
            expect(plan.connectedIsBase).toBe(false);
            expect(plan.networks.map(({ status }) => status)).toEqual(['ready', 'ready', 'out-of-sync']);
            expect(planRecoverySync(plan).groups).toEqual([
                expect.objectContaining({ chainIds: [CONNECTED], ops: expect.any(Array) }),
            ]);
        });

        it('is the connected network when its config ties with another for the most networks', () => {
            const plan = planRecoveryNetworks(
                [
                    chain(10, { recoveries: [method(B)] }),
                    chain(8453),
                    chain(CONNECTED),
                    chain(1, { recoveries: [method(B)] }),
                ],
                owners(10, 8453, CONNECTED, 1),
                CONNECTED
            );

            expect(plan.base?.chainId).toBe(CONNECTED);
            expect(plan.connectedIsBase).toBe(true);
        });

        it('is the lowest chain id holding the config the most networks share when the connected one holds none', () => {
            const plan = planRecoveryNetworks(
                [
                    chain(42_161, { recoveries: [method(B)] }),
                    chain(8453, { recoveries: [method(B)] }),
                    chain(10),
                    chain(CONNECTED, EMPTY),
                ],
                owners(42_161, 8453, 10, CONNECTED),
                CONNECTED
            );

            expect(plan.base?.chainId).toBe(8453);
            expect(plan.connectedIsBase).toBe(false);
        });

        it('is the network whose guardians the most others share when the connected one has none', () => {
            const plan = planRecoveryNetworks(
                [chain(10, { recoveries: [method(B)] }), chain(8453), chain(42_161), chain(CONNECTED, EMPTY)],
                owners(10, 8453, 42_161, CONNECTED),
                CONNECTED
            );

            expect(plan.base?.chainId).toBe(8453);
            expect(plan.networks.map(({ status }) => status)).toEqual(['out-of-sync', 'ready', 'ready', 'behind']);
        });

        it('is the lowest chain id among networks the same number of others agree with, whatever the order given', () => {
            const chains = [chain(8453, { recoveries: [method(B)] }), chain(10), chain(CONNECTED, EMPTY)];

            const plan = planRecoveryNetworks(chains, owners(8453, 10, CONNECTED), CONNECTED);
            const reversed = planRecoveryNetworks([...chains].reverse(), owners(8453, 10, CONNECTED), CONNECTED);

            expect(plan.base?.chainId).toBe(10);
            expect(reversed.base?.chainId).toBe(10);
        });

        it('is the connected network when no network holds guardians', () => {
            const plan = planRecoveryNetworks(
                [chain(10, EMPTY), chain(CONNECTED, EMPTY)],
                owners(10, CONNECTED),
                CONNECTED
            );

            expect(plan.base?.chainId).toBe(CONNECTED);
            expect(plan.networks.map(({ status }) => status)).toEqual(['ready', 'ready']);
        });

        it('never comes from a network where the key is not an owner, even one holding guardians', () => {
            const plan = planRecoveryNetworks([chain(10), chain(CONNECTED, EMPTY)], owners(CONNECTED), CONNECTED);

            expect(plan.base?.chainId).toBe(CONNECTED);
            expect(plan.networks.map(({ status }) => status)).toEqual(['not-owner', 'ready']);
        });
    });

    describe('how the base was picked', () => {
        const EMPTY = { threshold: 1, recoveries: [] };
        const OTHER = { recoveries: [method(B)] };
        const SLOWER = { recoveries: [method(A, 120)] };
        const BOTH = { recoveries: [method(A), method(B)], threshold: 2 };

        it('says majority when more than half of the networks with guardians hold its list', () => {
            const plan = planRecoveryNetworks(
                [chain(10), chain(8453), chain(CONNECTED, OTHER)],
                owners(10, 8453, CONNECTED),
                CONNECTED
            );

            expect(plan.baseChoice).toBe('majority');
            expect(plan.base?.chainId).toBe(10);
        });

        it.each<[string, ReturnType<typeof chain>[]]>([
            ['two of four', [chain(10), chain(8453), chain(42_161, OTHER), chain(CONNECTED, SLOWER)]],
            ['two of five', [chain(10), chain(8453), chain(42_161, OTHER), chain(1, SLOWER), chain(CONNECTED, BOTH)]],
        ])('says plurality, never majority, when the list held most is held by %s networks', (_, chains) => {
            const plan = planRecoveryNetworks(chains, owners(...chains.map((network) => network.chainId)), CONNECTED);

            expect(plan.baseChoice).toBe('plurality');
            expect(plan.base?.chainId).toBe(10);
            expect(plan.baseOptions?.[0].chainIds).toEqual([10, 8453]);
        });

        it('says tie when two lists are held by as many networks, half each', () => {
            const plan = planRecoveryNetworks(
                [chain(10), chain(8453, OTHER), chain(42_161, OTHER), chain(CONNECTED)],
                owners(10, 8453, 42_161, CONNECTED),
                CONNECTED
            );

            expect(plan.baseChoice).toBe('tie');
            expect(plan.base?.chainId).toBe(CONNECTED);
        });

        it('counts only the networks with guardians: networks with none are behind, not outvoting the list', () => {
            const plan = planRecoveryNetworks(
                [chain(10), chain(8453), chain(42_161, OTHER), chain(1, EMPTY), chain(CONNECTED, EMPTY)],
                owners(10, 8453, 42_161, 1, CONNECTED),
                CONNECTED
            );

            expect(plan.baseChoice).toBe('majority');
            expect(plan.base?.chainId).toBe(10);
        });

        it('offers as base options only lists with guardians, and takes each of their networks as baseChainId', () => {
            const chains = [chain(10), chain(8453, OTHER), chain(42_161, EMPTY), chain(CONNECTED, EMPTY)];
            const owned = owners(10, 8453, 42_161, CONNECTED);

            const plan = planRecoveryNetworks(chains, owned, CONNECTED);

            expect(plan.baseOptions?.map((option) => option.chainIds)).toEqual([[10], [8453]]);
            for (const chainId of plan.baseOptions?.flatMap((option) => option.chainIds) ?? []) {
                expect(planRecoveryNetworks(chains, owned, CONNECTED, chainId).base?.chainId).toBe(chainId);
            }
            expect(() => planRecoveryNetworks(chains, owned, CONNECTED, 42_161)).toThrow(
                expect.objectContaining({ code: -32602 })
            );
        });

        it('offers no base option when no network holds guardians, though it still plans from the connected one', () => {
            const plan = planRecoveryNetworks(
                [chain(10, EMPTY), chain(CONNECTED, EMPTY)],
                owners(10, CONNECTED),
                CONNECTED
            );

            expect(plan.base?.chainId).toBe(CONNECTED);
            expect(plan.baseOptions).toEqual([]);
        });
    });

    it('treats the same guardians in another order as in sync', () => {
        const plan = planRecoveryNetworks(
            [
                chain(CONNECTED, { recoveries: [method(A), method(B)] }),
                chain(10, { recoveries: [method(B), method(A)] }),
            ],
            owners(CONNECTED, 10),
            CONNECTED
        );

        expect(plan.networks[1].status).toBe('ready');
    });

    it('has no base when no network is ready, so nothing can be relayed', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, NOT_DEPLOYED), chain(10, { enrolled: false, threshold: 1, recoveries: [] })],
            new Map(),
            CONNECTED
        );

        expect(plan.base).toBeUndefined();
        expect(plan.networks.map(({ status }) => status)).toEqual(['not-deployed', 'not-available']);
    });

    it('marks a network that did not answer as unreachable, never as undeployed or unenrolled', () => {
        const plan = planRecoveryNetworks([chain(CONNECTED), unreachable(10)], owners(CONNECTED, 10), CONNECTED);

        expect(plan.networks.map(({ chainId, status }) => [chainId, status])).toEqual([
            [CONNECTED, 'ready'],
            [10, 'unreachable'],
        ]);
    });

    it('never plans from a network that did not answer, even the connected one', () => {
        const plan = planRecoveryNetworks([unreachable(CONNECTED), chain(10)], owners(CONNECTED, 10), CONNECTED);

        expect(plan.base?.chainId).toBe(10);
        expect(plan.networks.map(({ status }) => status)).toEqual(['unreachable', 'ready']);
    });

    it('has no base when every network that answered cannot take the change', () => {
        const plan = planRecoveryNetworks([unreachable(CONNECTED), chain(10, NOT_DEPLOYED)], new Map(), CONNECTED);

        expect(plan.base).toBeUndefined();
        expect(plan.networks.map(({ status }) => status)).toEqual(['unreachable', 'not-deployed']);
    });
});

describe('planRecoverySync', () => {
    const EMPTY = { threshold: 1, recoveries: [] };
    const C = toOwnerBytes('0xcccccccccccccccccccccccccccccccccccccccc');
    /** The base holds A and B, either approving. */
    const BASE = { recoveries: [method(A), method(B)], threshold: 1 };

    function sync(chains: Parameters<typeof planRecoveryNetworks>[0], chainIds?: number[]) {
        return planRecoverySync(
            planRecoveryNetworks(chains, owners(...chains.map(({ chainId }) => chainId)), CONNECTED),
            chainIds
        );
    }

    it('copies the base guardians to every network that is behind, all of them in one signed batch', () => {
        const { base, groups, skipped } = sync([chain(CONNECTED, BASE), chain(10, EMPTY), chain(8453, EMPTY)]);

        expect(base?.chainId).toBe(CONNECTED);
        expect(groups).toEqual([
            {
                chainIds: [10, 8453],
                changes: expect.any(Array),
                ops: [addRecoveryOp({ commitment: A, delay: 60 }), addRecoveryOp({ commitment: B, delay: 60 })],
            },
        ]);
        expect(skipped).toEqual([]);
    });

    it('gives a network with other guardians its own batch, which adds the base guardians and removes its own', () => {
        const { groups } = sync([chain(CONNECTED, BASE), chain(10, EMPTY), chain(8453, { recoveries: [method(C)] })]);

        expect(groups.map(({ chainIds }) => chainIds)).toEqual([[10], [8453]]);
        expect(groups[1].ops).toEqual([
            addRecoveryOp({ commitment: A, delay: 60 }),
            addRecoveryOp({ commitment: B, delay: 60 }),
            removeRecoveryOp(computeRecoveryId(ACCOUNT, PROVIDER, C)),
        ]);
    });

    it("sets the base's threshold where it differs", () => {
        const { groups } = sync([
            chain(CONNECTED, { ...BASE, threshold: 2 }),
            chain(10, { recoveries: [method(A), method(B)], threshold: 1 }),
        ]);

        expect(groups).toEqual([{ chainIds: [10], changes: expect.any(Array), ops: [setThresholdOp(2)] }]);
    });

    it('leaves out the networks already in line, and the ones it cannot reach without saying they differ', () => {
        const { groups, skipped } = sync([
            chain(CONNECTED, BASE),
            chain(10, BASE),
            chain(8453, NOT_DEPLOYED),
            chain(42_161, { enrolled: false, threshold: 1, recoveries: [] }),
        ]);

        expect(groups).toEqual([]);
        expect(skipped).toEqual([]);
    });

    it('reports a network where the key is not an owner, and one that did not answer, and repairs neither', () => {
        const chains = [chain(CONNECTED, BASE), chain(10, EMPTY), unreachable(8453)];

        const { groups, skipped } = planRecoverySync(planRecoveryNetworks(chains, owners(CONNECTED), CONNECTED));

        expect(groups).toEqual([]);
        expect(skipped).toEqual([
            { chainId: 10, reason: 'not-owner' },
            { chainId: 8453, reason: 'unreachable' },
        ]);
    });

    it('repairs only the networks asked for, and reports only those', () => {
        const chains = [chain(CONNECTED, BASE), chain(10, EMPTY), chain(8453, EMPTY), unreachable(42_161)];

        const { groups, skipped } = sync(chains, [8453]);

        expect(groups.map(({ chainIds }) => chainIds)).toEqual([[8453]]);
        expect(skipped).toEqual([]);
    });

    it('has nothing to copy when no network can take a change, or the base holds no guardians', () => {
        expect(sync([chain(CONNECTED, NOT_DEPLOYED), chain(10, NOT_DEPLOYED)]).groups).toEqual([]);
        expect(sync([chain(CONNECTED, EMPTY), chain(10, EMPTY)]).groups).toEqual([]);
    });

    it('refuses with -32602 to copy a base that holds a method with another provider', () => {
        const other = '0x5555555555555555555555555555555555555555' as const;
        const foreign = { ...method(C), provider: other, recognized: false };

        expect(() =>
            sync([chain(CONNECTED, { recoveries: [method(A), foreign], threshold: 1 }), chain(10, EMPTY)])
        ).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining(`chain ${CONNECTED} cannot be copied`),
            })
        );
    });

    it('refuses with -32602 a network that needs more operations than one batch carries', () => {
        const many = Array.from({ length: 9 }, (_, i) =>
            method(toOwnerBytes(`0x${(i + 1).toString(16).padStart(40, '0')}`))
        );
        const others = Array.from({ length: 9 }, (_, i) =>
            method(toOwnerBytes(`0x${(i + 1).toString(16).padStart(40, 'f')}`))
        );

        expect(() =>
            sync([
                chain(CONNECTED, { recoveries: many, threshold: 1 }),
                chain(10, { recoveries: others, threshold: 1 }),
            ])
        ).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining('Chain 10 needs 18 operations') })
        );
    });

    it('gives networks that need as many operations, but different ones, a batch each', () => {
        const D = toOwnerBytes('0xdddddddddddddddddddddddddddddddddddddddd');

        const { groups } = sync([
            chain(CONNECTED, BASE),
            chain(10, { recoveries: [method(C)] }),
            chain(8453, { recoveries: [method(D)] }),
        ]);

        expect(groups.map(({ chainIds, ops }) => [chainIds, ops.at(-1)])).toEqual([
            [[10], removeRecoveryOp(computeRecoveryId(ACCOUNT, PROVIDER, C))],
            [[8453], removeRecoveryOp(computeRecoveryId(ACCOUNT, PROVIDER, D))],
        ]);
    });

    it('lists the networks of a batch in ascending order, and the batches by their lowest network, whatever the order given', () => {
        const { groups } = sync([
            chain(CONNECTED, BASE),
            chain(42_161, EMPTY),
            chain(8453, { recoveries: [method(C)] }),
            chain(10, EMPTY),
            chain(1, { recoveries: [method(C)] }),
            chain(5, BASE),
            chain(7, BASE),
        ]);

        expect(groups.map(({ chainIds }) => chainIds)).toEqual([
            [1, 8453],
            [10, 42_161],
        ]);
    });

    it('carries a network that needs exactly as many operations as one batch takes', () => {
        const sixteen = Array.from({ length: 16 }, (_, i) =>
            method(toOwnerBytes(`0x${(i + 1).toString(16).padStart(40, '0')}`))
        );

        const { groups } = sync([chain(CONNECTED, { recoveries: sixteen, threshold: 1 }), chain(10, EMPTY)]);

        expect(groups).toEqual([{ chainIds: [10], changes: expect.any(Array), ops: expect.any(Array) }]);
        expect(groups[0].ops).toHaveLength(16);
    });

    it('answers no batches, and no base, when no network can take a change', () => {
        const plan = planRecoveryNetworks([chain(CONNECTED, NOT_DEPLOYED), unreachable(10)], owners(), CONNECTED);

        expect(planRecoverySync(plan)).toEqual({ groups: [], skipped: [{ chainId: 10, reason: 'unreachable' }] });
    });

    it('answers no batches when the base holds no guardians, even for a network whose threshold differs', () => {
        const chains = [chain(CONNECTED, EMPTY), chain(10, { threshold: 2, recoveries: [] })];

        const { base, groups, skipped } = sync(chains);

        expect(base?.chainId).toBe(CONNECTED);
        expect(groups).toEqual([]);
        expect(skipped).toEqual([]);
    });

    it('answers no batches, and refuses nothing, when every network is in line with a base it could not copy', () => {
        const other = '0x5555555555555555555555555555555555555555' as const;
        const foreign = { ...method(C), provider: other, recognized: false };
        const config = { recoveries: [method(A), foreign], threshold: 1 };

        const { base, groups, skipped } = sync([chain(CONNECTED, config), chain(10, config)]);

        expect(base?.chainId).toBe(CONNECTED);
        expect(groups).toEqual([]);
        expect(skipped).toEqual([]);
    });

    it('splits networks that need the same batch into batches of at most 32 networks', () => {
        const behind = Array.from({ length: 40 }, (_, i) => chain(1_000 + i, EMPTY));

        const { groups } = sync([chain(CONNECTED, BASE), ...behind]);

        expect(groups.map(({ chainIds }) => chainIds.length)).toEqual([32, 8]);
        expect(groups.flatMap(({ chainIds }) => chainIds)).toEqual(behind.map(({ chainId }) => chainId));
        expect(new Set(groups.map(({ ops }) => JSON.stringify(ops))).size).toBe(1);
    });
});

describe('a request whose guardian approvals are still valid', () => {
    const EMPTY = { threshold: 1, recoveries: [] };
    const REQUEST_ID = `0x${'cd'.repeat(32)}` as const;
    const EXPIRY = '2030-01-01T00:00:00.000Z';
    /** A and B approved a request closed everywhere; it was opened on chain 10 only. */
    const APPROVED_BY_A_AND_B = {
        requestId: REQUEST_ID,
        expiry: EXPIRY,
        approvedBy: [
            { provider: PROVIDER, commitment: A },
            { provider: PROVIDER, commitment: B },
        ],
        openedOn: [10],
    };
    const TWO_OF_A_B = { recoveries: [method(A), method(B)], threshold: 2 };

    it('is named, with its expiry and the network, by a repair that copies guardians its approvals reach where it was never opened', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, TWO_OF_A_B), chain(10, TWO_OF_A_B), chain(8453, EMPTY)],
            owners(CONNECTED, 10, 8453),
            CONNECTED
        );

        expect(planRecoverySync(plan, undefined, [APPROVED_BY_A_AND_B]).openableRequests).toEqual([
            { requestId: REQUEST_ID, expiry: EXPIRY, chainIds: [8453] },
        ]);
    });

    it('is not named for a network where it was already opened, whose manager spent its approvals', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, TWO_OF_A_B), chain(10, EMPTY)],
            owners(CONNECTED, 10),
            CONNECTED
        );

        expect(planRecoverySync(plan, undefined, [APPROVED_BY_A_AND_B]).openableRequests).toEqual([]);
    });

    it('is not named when its approvals do not reach the threshold copied', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, TWO_OF_A_B), chain(8453, EMPTY)],
            owners(CONNECTED, 8453),
            CONNECTED
        );
        const onlyA = { ...APPROVED_BY_A_AND_B, approvedBy: [{ provider: PROVIDER, commitment: A }] };

        expect(planRecoverySync(plan, undefined, [onlyA]).openableRequests).toEqual([]);
    });

    it('is named when who approved could not be read, since its approvals may reach any threshold', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, TWO_OF_A_B), chain(8453, EMPTY)],
            owners(CONNECTED, 8453),
            CONNECTED
        );

        expect(
            planRecoverySync(plan, undefined, [{ ...APPROVED_BY_A_AND_B, approvedBy: null }]).openableRequests
        ).toEqual([{ requestId: REQUEST_ID, expiry: EXPIRY, chainIds: [8453] }]);
    });

    it('is named by a setup that lowers the threshold to what its approvals reach, on every network written', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED, { recoveries: [method(A), method(B)], threshold: 2 }), chain(8453, TWO_OF_A_B)],
            owners(CONNECTED, 8453),
            CONNECTED
        );
        const onlyA = { ...APPROVED_BY_A_AND_B, approvedBy: [{ provider: PROVIDER, commitment: A }], openedOn: [] };

        const setup = planRecoverySetup(
            plan,
            {
                recoveries: [
                    { commitment: A, delay: 60 },
                    { commitment: B, delay: 60 },
                ],
                threshold: 1,
            },
            [onlyA]
        );

        expect(setup.chainIds).toEqual([CONNECTED, 8453]);
        expect(setup.openableRequests).toEqual([
            { requestId: REQUEST_ID, expiry: EXPIRY, chainIds: [8453, CONNECTED] },
        ]);
    });

    it('is not named by a setup that changes nothing its approvals could not already do', () => {
        const plan = planRecoveryNetworks([chain(CONNECTED, TWO_OF_A_B)], owners(CONNECTED), CONNECTED);

        const setup = planRecoverySetup(
            plan,
            {
                recoveries: [
                    { commitment: A, delay: 120 },
                    { commitment: B, delay: 60 },
                ],
                threshold: 2,
            },
            [{ ...APPROVED_BY_A_AND_B, openedOn: [] }]
        );

        expect(setup.ops.length).toBeGreaterThan(0);
        expect(setup.openableRequests).toEqual([]);
    });
});

describe('planRecoverySetup', () => {
    it('plans the ops from the base to every ready network, and lists the ones it leaves', () => {
        const plan = planRecoveryNetworks(
            [chain(CONNECTED), chain(10), chain(8453, { threshold: 1, recoveries: [] }), unreachable(1)],
            owners(CONNECTED, 10, 8453),
            CONNECTED
        );

        const setup = planRecoverySetup(plan, {
            recoveries: [
                { commitment: A, delay: 60 },
                { commitment: B, delay: 60 },
            ],
            threshold: 2,
        });

        expect(setup.chainIds).toEqual([CONNECTED, 10]);
        expect(setup.ops).toEqual([addRecoveryOp({ commitment: B, delay: 60 }), setThresholdOp(2)]);
        expect(setup.skipped).toEqual([
            { chainId: 8453, reason: 'behind' },
            { chainId: 1, reason: 'unreachable' },
        ]);
        expect(setup.openableRequests).toBeUndefined();
    });

    it('plans nothing, and no network, when no network can take a change', () => {
        const plan = planRecoveryNetworks([chain(CONNECTED, NOT_DEPLOYED)], owners(), CONNECTED);

        expect(planRecoverySetup(plan, { recoveries: [{ commitment: A, delay: 60 }], threshold: 1 })).toEqual({
            changes: [],
            ops: [],
            chainIds: [],
            skipped: [],
        });
    });
});
