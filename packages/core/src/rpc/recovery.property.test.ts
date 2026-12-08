/**
 * Properties of the recovery encoding, checked against what
 * `JustaRecoveryManager` declares.
 *
 * The op payloads reach the manager as opaque bytes it decodes by op type, and
 * the planner's order is what keeps a batch from reverting on a rule the
 * contract enforces mid-way. Neither has a compile-time link to the Solidity,
 * so the assertions are written against it rather than against our own
 * constants, and decoded with an ABI written from the Solidity rather than the
 * local `RECOVERY_MANAGER_ABI` the encoder uses.
 *
 * jaw-recovery/src/interfaces/IRecoveryManager.sol @ 062a5c4
 *
 *     struct AdminOp { uint8 opType; bytes data; }
 *     // ADD_RECOVERY    => abi.encode(address provider, bytes commitment, uint32 delay)
 *     // REMOVE_RECOVERY => abi.encode(bytes32 recoveryId)
 *     // SET_THRESHOLD   => abi.encode(uint256 threshold)
 *     // CANCEL_REQUEST  => abi.encode(bytes32 requestId)
 *
 * and the rules every op is held to, in order, atomically: a threshold stays
 * within [1, recoveryCount] (InvalidThreshold); a removal may not leave fewer
 * recoveries than the effective threshold, which defaults to 1, except a full
 * opt-out to zero (RemovalBelowThreshold); a recovery is added once
 * (RecoveryAlreadyAdded) and removed only if registered (RecoveryNotRegistered).
 */
import fc from 'fast-check';
import {
    concat,
    decodeAbiParameters,
    getAddress,
    hexToBytes,
    keccak256,
    numberToHex,
    parseAbiParameters,
    toHex,
    type Address,
    type Hex,
} from 'viem';
import * as P256 from 'ox/P256';
import { beforeEach, describe, it, expect, vi } from 'vitest';

import { restCall } from '../api/index.js';
import { SIGNATURE_RECOVERY_PROVIDER_ADDRESS } from '../constants.js';
import {
    AdminOpType,
    addRecoveryOp,
    assertRecoveryAdminBatchLimits,
    buildAddRecoveryCall,
    cancelRequestOp,
    computeRecoveryId,
    diffRecoveryConfig,
    listAllCeremonies,
    MAX_CEREMONY_LIST_PAGES,
    normalizeSetupRecoveryParams,
    planRecoveryNetworks,
    planRecoverySync,
    recoveryAdminExpirySeconds,
    recoveryCommitmentProblem,
    recoveryRequestCode,
    removeRecoveryOp,
    setThresholdOp,
    toOwnerBytes,
    type AdminOp,
    type CeremonyListEntry,
    type ReachableRecoveryChainConfig,
    type RecoveryChainConfig,
    type RecoveryConfig,
    type RecoveryMethod,
} from './recovery.js';

// Only the call that reaches the backend is faked, for the paging properties.
vi.mock('../api/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/index.js')>()),
    restCall: vi.fn(),
}));

// A fixed seed, so a red build means someone broke something rather than that
// the generator picked differently today.
fc.configureGlobal({ seed: 0x7ec, numRuns: 200 });

const ACCOUNT = '0x1111111111111111111111111111111111111111' as const;
const PROVIDER = SIGNATURE_RECOVERY_PROVIDER_ADDRESS;

const ADD_DATA = parseAbiParameters('address provider, bytes commitment, uint32 delay');
const ID_DATA = parseAbiParameters('bytes32 id');
const THRESHOLD_DATA = parseAbiParameters('uint256 threshold');

const hexBytes = (min: number, max: number) =>
    fc.uint8Array({ minLength: min, maxLength: max }).map((b) => `0x${Buffer.from(b).toString('hex')}` as Hex);
const address = hexBytes(20, 20).map((h) => h as Address);
const paddedAddress = address.map((a) => `0x${'00'.repeat(12)}${a.slice(2)}` as Hex);
const commitment = fc.oneof(paddedAddress, hexBytes(64, 64));
const bytes32 = hexBytes(32, 32);

describe('the op payloads, as the manager decodes them', () => {
    it('ADD_RECOVERY carries the provider, the commitment and the delay', () => {
        fc.assert(
            fc.property(address, commitment, fc.integer({ min: 0, max: 2 ** 32 - 1 }), (provider, c, delay) => {
                // At a deployment whose provider is `provider`: the one an add may name.
                const op = addRecoveryOp({ provider, commitment: c, delay }, { provider });

                expect(op.opType).toBe(AdminOpType.ADD_RECOVERY);
                const [sentProvider, sentCommitment, sentDelay] = decodeAbiParameters(ADD_DATA, op.data);
                expect(sentProvider).toBe(getAddress(provider));
                expect(sentCommitment).toBe(c);
                expect(sentDelay).toBe(delay);
            })
        );
    });

    it("refuses with -32602 a provider other than the deployment's, in the op and in the account's own call", () => {
        fc.assert(
            fc.property(
                address.filter((a) => a.toLowerCase() !== PROVIDER.toLowerCase()),
                commitment,
                (provider, c) => {
                    const refusal = expect.objectContaining({
                        code: -32602,
                        message: `provider must be the signature recovery provider ${PROVIDER}`,
                    });
                    expect(() => addRecoveryOp({ provider, commitment: c, delay: 60 })).toThrow(refusal);
                    expect(() => buildAddRecoveryCall(ACCOUNT, { provider, commitment: c, delay: 60 })).toThrow(
                        refusal
                    );
                }
            )
        );
    });

    it('defaults the provider to the signature provider when the caller omits it', () => {
        fc.assert(
            fc.property(commitment, fc.integer({ min: 0, max: 2 ** 32 - 1 }), (c, delay) => {
                const [sentProvider] = decodeAbiParameters(ADD_DATA, addRecoveryOp({ commitment: c, delay }).data);
                expect(sentProvider).toBe(getAddress(PROVIDER));
            })
        );
    });

    it('refuses a delay the uint32 cannot hold, rather than truncating it', () => {
        // Our input types the delay as a bare number, so nothing before the
        // encoder rejects this. Silently keeping the low 32 bits would register
        // a timelock nobody asked for.
        fc.assert(
            fc.property(fc.integer({ min: 2 ** 32, max: 2 ** 40 }), (delay) => {
                expect(() => addRecoveryOp({ commitment: `0x${'44'.repeat(64)}`, delay })).toThrow(
                    /not in safe 32-bit unsigned integer range/
                );
            })
        );
    });

    it('SET_THRESHOLD carries the threshold as a uint256', () => {
        fc.assert(
            fc.property(fc.integer({ min: 0, max: 2 ** 31 }), (threshold) => {
                const op = setThresholdOp(threshold);
                expect(op.opType).toBe(AdminOpType.SET_THRESHOLD);
                expect(decodeAbiParameters(THRESHOLD_DATA, op.data)[0]).toBe(BigInt(threshold));
            })
        );
    });

    it('REMOVE_RECOVERY and CANCEL_REQUEST carry the id alone', () => {
        fc.assert(
            fc.property(bytes32, (id) => {
                const remove = removeRecoveryOp(id);
                const cancel = cancelRequestOp(id);
                expect(remove.opType).toBe(AdminOpType.REMOVE_RECOVERY);
                expect(cancel.opType).toBe(AdminOpType.CANCEL_REQUEST);
                expect(decodeAbiParameters(ID_DATA, remove.data)[0]).toBe(id);
                expect(decodeAbiParameters(ID_DATA, cancel.data)[0]).toBe(id);
            })
        );
    });
});

describe('owner bytes, the MultiOwnable form the manager compares against', () => {
    it('pads an address to 32 bytes with twelve zero bytes in front', () => {
        fc.assert(
            fc.property(address, (a) => {
                expect(toOwnerBytes(a).toLowerCase()).toBe(`0x${'00'.repeat(12)}${a.slice(2)}`.toLowerCase());
            })
        );
    });

    it('leaves a 64-byte public key as it is', () => {
        fc.assert(
            fc.property(hexBytes(64, 64), (key) => {
                expect(toOwnerBytes(key)).toBe(key);
            })
        );
    });

    it('refuses any other length with -32602', () => {
        fc.assert(
            fc.property(
                fc.integer({ min: 0, max: 100 }).filter((n) => n !== 20 && n !== 64),
                (length) => {
                    const bytes = `0x${'ab'.repeat(length)}` as Hex;
                    expect(() => toOwnerBytes(bytes)).toThrow(/20-byte address or a 64-byte public key/);
                    try {
                        toOwnerBytes(bytes);
                    } catch (err) {
                        expect((err as { code?: number }).code).toBe(-32602);
                    }
                }
            )
        );
    });
});

/**
 * The manager's state for one account and the rules it holds each op to. An
 * op the contract would revert throws here, so a batch the planner orders
 * wrongly fails the property instead of landing a partial config on chain.
 */
type Manager = { registered: Map<string, RecoveryMethod>; threshold: number };

const key = (provider: Address, c: Hex) => `${provider.toLowerCase()}:${c.toLowerCase()}`;

function apply(manager: Manager, op: AdminOp): void {
    const count = manager.registered.size;
    switch (op.opType) {
        case AdminOpType.ADD_RECOVERY: {
            const [provider, c, delay] = decodeAbiParameters(ADD_DATA, op.data);
            if (manager.registered.has(key(provider, c))) throw new Error('RecoveryAlreadyAdded');
            manager.registered.set(key(provider, c), {
                recoveryId: computeRecoveryId(ACCOUNT, provider, c),
                provider,
                commitment: c,
                delay,
                recognized: provider === PROVIDER,
            });
            return;
        }
        case AdminOpType.REMOVE_RECOVERY: {
            const [id] = decodeAbiParameters(ID_DATA, op.data);
            const entry = [...manager.registered.entries()].find(([, m]) => m.recoveryId === id);
            if (!entry) throw new Error('RecoveryNotRegistered');
            const effective = manager.threshold === 0 ? 1 : manager.threshold;
            if (count - 1 !== 0 && count - 1 < effective) throw new Error('RemovalBelowThreshold');
            manager.registered.delete(entry[0]);
            return;
        }
        case AdminOpType.SET_THRESHOLD: {
            const [threshold] = decodeAbiParameters(THRESHOLD_DATA, op.data);
            if (threshold < 1n || threshold > BigInt(count)) throw new Error('InvalidThreshold');
            manager.threshold = Number(threshold);
            return;
        }
        default:
            throw new Error('a config batch carries no cancel');
    }
}

/** Five commitments to draw from, so current and desired overlap often. */
const POOL = ['aa', 'bb', 'cc', 'dd', 'ee'].map((b) => `0x${'00'.repeat(12)}${b.repeat(20)}` as Hex);

const methods = fc.uniqueArray(
    fc.record({ commitment: fc.constantFrom(...POOL), delay: fc.constantFrom(60, 3_600, 86_400) }),
    { selector: (m) => m.commitment, maxLength: 4 }
);

const current: fc.Arbitrary<ReachableRecoveryChainConfig> = methods.chain((ms) =>
    fc.record({
        chainId: fc.constant(84_532),
        status: fc.constant('OK' as const),
        deployed: fc.constant(true),
        enrolled: fc.boolean(),
        // `recoveryThreshold` answers 1 for a threshold never set, so the read never reports 0.
        threshold: ms.length === 0 ? fc.constant(1) : fc.integer({ min: 1, max: ms.length }),
        recoveries: fc.constant(
            ms.map((m) => ({
                ...m,
                provider: PROVIDER,
                recoveryId: computeRecoveryId(ACCOUNT, PROVIDER, m.commitment),
                recognized: true,
            }))
        ),
    })
);

const desired: fc.Arbitrary<RecoveryConfig> = methods
    .filter((ms) => ms.length > 0)
    .chain((ms) => fc.record({ recoveries: fc.constant(ms), threshold: fc.integer({ min: 1, max: ms.length }) }));

function asManager(config: ReachableRecoveryChainConfig): Manager {
    return {
        registered: new Map(config.recoveries.map((m) => [key(m.provider, m.commitment), m])),
        threshold: config.threshold,
    };
}

describe('the batch that takes the on-chain config to the desired one', () => {
    it('lands on the manager in the order it is signed, and ends in the desired config', () => {
        fc.assert(
            fc.property(current, desired, (from, to) => {
                const manager = asManager(from);

                for (const op of diffRecoveryConfig(from, to)) apply(manager, op);

                const landed = [...manager.registered.values()]
                    .map(({ commitment: c, delay }) => ({ commitment: c, delay }))
                    .sort((a, b) => a.commitment.localeCompare(b.commitment));
                const wanted = [...to.recoveries].sort((a, b) => a.commitment.localeCompare(b.commitment));
                expect(landed).toEqual(wanted);
                expect(manager.threshold).toBe(to.threshold);
            })
        );
    });

    it('is empty when the chain already holds the desired config', () => {
        fc.assert(
            fc.property(
                current.filter((c) => c.recoveries.length > 0),
                (from) => {
                    const same: RecoveryConfig = {
                        recoveries: from.recoveries.map(({ commitment: c, delay }) => ({ commitment: c, delay })),
                        threshold: from.threshold,
                    };
                    expect(diffRecoveryConfig(from, same)).toEqual([]);
                }
            )
        );
    });
});

const anyOp: fc.Arbitrary<AdminOp> = fc.oneof(
    fc.record({ commitment: commitment, delay: fc.integer({ min: 0, max: 2 ** 32 - 1 }) }).map(addRecoveryOp),
    bytes32.map(removeRecoveryOp),
    fc.integer({ min: 1, max: 16 }).map(setThresholdOp),
    bytes32.map(cancelRequestOp)
);

describe('how long a signed batch stays submittable', () => {
    it('is a day less ten minutes for a cancel that travels alone, inside the most the backend accepts', () => {
        // `assertExpiry` in the backend's admin-batch write service refuses a cancel whose expiry
        // is more than 86,400 s after its own clock.
        const backendMaximum = 86_400;
        fc.assert(
            fc.property(bytes32, (requestId) => {
                const seconds = recoveryAdminExpirySeconds([cancelRequestOp(requestId)]);
                expect(seconds).toBe(85_800);
                expect(backendMaximum - seconds).toBe(600);
            })
        );
    });

    it('is ten minutes for any other batch, the most the backend accepts for one', () => {
        fc.assert(
            fc.property(
                fc
                    .array(anyOp, { minLength: 1, maxLength: 20 })
                    .filter((ops) => !(ops.length === 1 && ops[0].opType === AdminOpType.CANCEL_REQUEST)),
                (ops) => {
                    expect(recoveryAdminExpirySeconds(ops)).toBe(600);
                }
            )
        );
    });
});

describe('the size of a batch the backend accepts', () => {
    const batch = (opCount: number) => Array.from({ length: opCount }, () => setThresholdOp(1));
    const chainIds = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

    it('lets through any batch of at most 16 ops for at most 32 networks', () => {
        fc.assert(
            fc.property(fc.integer({ min: 1, max: 16 }), fc.integer({ min: 1, max: 32 }), (ops, chains) => {
                expect(() => assertRecoveryAdminBatchLimits(batch(ops), chainIds(chains))).not.toThrow();
            })
        );
    });

    it('refuses with -32602 any batch of more than 16 ops, before anything is signed', () => {
        fc.assert(
            fc.property(fc.integer({ min: 17, max: 64 }), fc.integer({ min: 1, max: 32 }), (ops, chains) => {
                expect(() => assertRecoveryAdminBatchLimits(batch(ops), chainIds(chains))).toThrow(
                    expect.objectContaining({ code: -32602, message: expect.stringContaining('at most 16') })
                );
            })
        );
    });

    it('refuses with -32602 any batch for more than 32 networks, before anything is signed', () => {
        fc.assert(
            fc.property(fc.integer({ min: 1, max: 16 }), fc.integer({ min: 33, max: 96 }), (ops, chains) => {
                expect(() => assertRecoveryAdminBatchLimits(batch(ops), chainIds(chains))).toThrow(
                    expect.objectContaining({ code: -32602, message: expect.stringContaining('at most 32') })
                );
            })
        );
    });
});

/** A network the backend could not read, or one it read in any of the states a read can return. */
const networkConfig = (chainId: number): fc.Arbitrary<RecoveryChainConfig> =>
    fc.oneof(
        fc.constant({
            chainId,
            status: 'UNREACHABLE' as const,
            deployed: null,
            enrolled: null,
            threshold: null,
            recoveries: null,
        }),
        current.chain((config) =>
            fc.record({ deployed: fc.boolean() }).map(({ deployed }) => ({
                ...config,
                chainId,
                deployed,
                enrolled: deployed && config.enrolled,
            }))
        )
    );

const networks = fc
    .uniqueArray(fc.integer({ min: 1, max: 100_000 }), { minLength: 1, maxLength: 6 })
    .chain((ids) => fc.tuple(...ids.map(networkConfig)));

describe('a network that did not answer the config read', () => {
    it('is unreachable, never the base, and leaves every other network where it would be without it', () => {
        fc.assert(
            fc.property(networks, fc.func(fc.boolean()), (chains, owns) => {
                const owners = new Map(chains.map((chain) => [chain.chainId, owns(chain.chainId)]));
                const connected = chains[0].chainId;

                const plan = planRecoveryNetworks(chains, owners, connected);
                const answered = planRecoveryNetworks(
                    chains.filter((chain) => chain.status === 'OK'),
                    owners,
                    connected
                );

                for (const network of plan.networks) {
                    if (network.config.status === 'UNREACHABLE') expect(network.status).toBe('unreachable');
                }
                expect(plan.base?.status ?? 'OK').toBe('OK');
                expect(plan.base).toEqual(answered.base);
                expect(plan.networks.filter((network) => network.config.status === 'OK')).toEqual(answered.networks);
            })
        );
    });
});

/** A plan's inputs: the networks, who owns the account on each, and the connected chain id. */
const planInputs = networks.chain((chains) =>
    fc.record({
        chains: fc.constant(chains),
        owners: fc
            .array(fc.boolean(), { minLength: chains.length, maxLength: chains.length })
            .map((owns) => new Map(chains.map((chain, i) => [chain.chainId, owns[i]]))),
        connected: fc.constantFrom(0, ...chains.map((chain) => chain.chainId)),
        shuffled: fc.shuffledSubarray(chains, { minLength: chains.length, maxLength: chains.length }),
    })
);

/** Whether two networks hold the same threshold and methods, each with the same wait, in any order. */
function sameConfig(a: ReachableRecoveryChainConfig, b: ReachableRecoveryChainConfig): boolean {
    const keys = (config: ReachableRecoveryChainConfig) =>
        config.recoveries
            .map((method) => `${method.provider.toLowerCase()}:${method.commitment.toLowerCase()}:${method.delay}`)
            .sort()
            .join('|');
    return a.threshold === b.threshold && keys(a) === keys(b);
}

/**
 * A plan's inputs where networks share configs: each network holds one of a few configs, so one
 * config held by more networks than another, and a tie, are both common.
 */
const sharedPlanInputs = fc
    .tuple(
        fc.array(current, { minLength: 1, maxLength: 3 }),
        fc.uniqueArray(fc.integer({ min: 1, max: 100_000 }), { minLength: 1, maxLength: 7 })
    )
    .chain(([pool, ids]) =>
        fc
            .tuple(
                fc.array(fc.nat({ max: pool.length - 1 }), { minLength: ids.length, maxLength: ids.length }),
                fc.array(fc.boolean(), { minLength: ids.length, maxLength: ids.length }),
                fc.constantFrom(0, ...ids)
            )
            .map(([picks, owns, connected]) => {
                const chains: RecoveryChainConfig[] = ids.map((chainId, i) => ({
                    ...pool[picks[i]],
                    chainId,
                    deployed: true,
                    enrolled: true,
                }));
                return {
                    chains,
                    owners: new Map(ids.map((chainId, i) => [chainId, owns[i]])),
                    connected,
                };
            })
    );

/** The networks a change could land on, as the planner reads them. */
function couldTakeAChange(
    chains: RecoveryChainConfig[],
    owners: ReadonlyMap<number, boolean>
): ReachableRecoveryChainConfig[] {
    return chains.filter(
        (chain): chain is ReachableRecoveryChainConfig =>
            chain.status === 'OK' && chain.deployed && chain.enrolled && owners.get(chain.chainId) === true
    );
}

describe('the base a recovery change is planned from', () => {
    it('never holds no guardians while a network that could take the change holds some', () => {
        fc.assert(
            fc.property(planInputs, ({ chains, owners, connected }) => {
                const { base } = planRecoveryNetworks(chains, owners, connected);
                const candidates = couldTakeAChange(chains, owners);

                expect(base === undefined).toBe(candidates.length === 0);
                if (candidates.some((chain) => chain.recoveries.length > 0)) {
                    expect(base?.recoveries.length).toBeGreaterThan(0);
                }
            })
        );
    });

    it('is a config held by at least as many networks as any other config they could plan from', () => {
        fc.assert(
            fc.property(fc.oneof(planInputs, sharedPlanInputs), ({ chains, owners, connected }) => {
                const { base } = planRecoveryNetworks(chains, owners, connected);
                const candidates = couldTakeAChange(chains, owners);
                const guarded = candidates.filter((chain) => chain.recoveries.length > 0);
                const pool = guarded.length > 0 ? guarded : candidates;
                fc.pre(base !== undefined);

                const holders = (config: ReachableRecoveryChainConfig) =>
                    pool.filter((other) => sameConfig(other, config)).length;
                for (const other of pool)
                    expect(holders(base as ReachableRecoveryChainConfig)).toBeGreaterThanOrEqual(holders(other));
            })
        );
    });

    it('is the connected network when its config is held by as many networks as the most held one', () => {
        fc.assert(
            fc.property(fc.oneof(planInputs, sharedPlanInputs), ({ chains, owners, connected }) => {
                const candidates = couldTakeAChange(chains, owners);
                const guarded = candidates.filter((chain) => chain.recoveries.length > 0);
                const pool = guarded.length > 0 ? guarded : candidates;
                const own = pool.find((chain) => chain.chainId === connected);
                fc.pre(own !== undefined);
                const holders = (config: ReachableRecoveryChainConfig) =>
                    pool.filter((other) => sameConfig(other, config)).length;
                fc.pre(pool.every((other) => holders(own as ReachableRecoveryChainConfig) >= holders(other)));

                const plan = planRecoveryNetworks(chains, owners, connected);
                expect(plan.base?.chainId).toBe(connected);
                expect(plan.connectedIsBase).toBe(true);
            })
        );
    });

    it('is the same network whatever order the networks come in', () => {
        fc.assert(
            fc.property(planInputs, ({ chains, owners, connected, shuffled }) => {
                expect(planRecoveryNetworks(shuffled, owners, connected).base?.chainId).toBe(
                    planRecoveryNetworks(chains, owners, connected).base?.chainId
                );
            })
        );
    });

    it('marks behind exactly the networks that could take the change, hold no guardians, and trail a base that holds some', () => {
        fc.assert(
            fc.property(planInputs, ({ chains, owners, connected }) => {
                const { base, networks: planned } = planRecoveryNetworks(chains, owners, connected);
                const candidates = new Set(couldTakeAChange(chains, owners).map((chain) => chain.chainId));

                for (const network of planned) {
                    const empty = network.config.status === 'OK' && network.config.recoveries.length === 0;
                    const expected = candidates.has(network.chainId) && empty && (base?.recoveries.length ?? 0) > 0;
                    expect(network.status === 'behind').toBe(expected);
                }
            })
        );
    });
});

/** The config a manager holds, as methods and a threshold, in a stable order. */
function held(manager: Manager) {
    return {
        recoveries: [...manager.registered.values()]
            .map(({ commitment: c, delay }) => ({ commitment: c.toLowerCase(), delay }))
            .sort((a, b) => a.commitment.localeCompare(b.commitment)),
        threshold: manager.threshold,
    };
}

describe('bringing networks into line with the base', () => {
    it('takes every network of a group to the base config when its ops land there in order', () => {
        fc.assert(
            fc.property(planInputs, ({ chains, owners, connected }) => {
                const plan = planRecoveryNetworks(chains, owners, connected);
                const { base, groups } = planRecoverySync(plan);
                const configOf = new Map(plan.networks.map((network) => [network.chainId, network.config]));

                for (const group of groups) {
                    for (const chainId of group.chainIds) {
                        const manager = asManager(configOf.get(chainId) as ReachableRecoveryChainConfig);

                        for (const op of group.ops) apply(manager, op);

                        expect(held(manager)).toEqual(held(asManager(base as ReachableRecoveryChainConfig)));
                    }
                }
            })
        );
    });

    it('puts every network that is behind or out of sync in exactly one group, and no other network', () => {
        fc.assert(
            fc.property(planInputs, ({ chains, owners, connected }) => {
                const plan = planRecoveryNetworks(chains, owners, connected);
                const { base, groups } = planRecoverySync(plan);

                const grouped = groups.flatMap((group) => group.chainIds).sort((a, b) => a - b);
                const differing = plan.networks
                    .filter((network) => network.status === 'behind' || network.status === 'out-of-sync')
                    .map((network) => network.chainId)
                    .sort((a, b) => a - b);
                expect(grouped).toEqual((base?.recoveries.length ?? 0) > 0 ? differing : []);
            })
        );
    });

    it('never asks for more than 16 ops or 32 networks in one signature, however many networks are behind', () => {
        const behind = fc.integer({ min: 1, max: 100 }).map((count) =>
            Array.from({ length: count }, (_, i) => ({
                chainId: 1_000 + i,
                status: 'OK' as const,
                deployed: true,
                enrolled: true,
                threshold: 1,
                recoveries: [],
            }))
        );
        fc.assert(
            fc.property(
                current.filter((config) => config.enrolled && config.recoveries.length > 0),
                behind,
                (base, rest) => {
                    const chains = [base, ...rest];
                    const owners = new Map(chains.map((chain) => [chain.chainId, true]));

                    const { groups } = planRecoverySync(planRecoveryNetworks(chains, owners, base.chainId));

                    expect(groups.flatMap((group) => group.chainIds)).toHaveLength(rest.length);
                    for (const group of groups) {
                        expect(group.ops.length).toBeLessThanOrEqual(16);
                        expect(group.chainIds.length).toBeLessThanOrEqual(32);
                        expect(() => assertRecoveryAdminBatchLimits(group.ops, group.chainIds)).not.toThrow();
                    }
                }
            )
        );
    });
});

describe('reading every page of the ceremony list', () => {
    beforeEach(() => {
        vi.mocked(restCall).mockReset();
    });

    const entry = (page: number, index: number): CeremonyListEntry => ({
        requestId: `0x${page.toString(16).padStart(32, '0')}${index.toString(16).padStart(32, '0')}`,
        account: ACCOUNT,
        subject: `0x${'44'.repeat(64)}`,
        expiry: '2030-01-01T00:00:00.000Z',
        createdAt: '2029-12-01T00:00:00.000Z',
        chains: [],
    });

    /** A backend serving pages of these sizes, each page's cursor naming the next and the last none. */
    function serve(sizes: number[]) {
        const pages = sizes.map((size, page) => Array.from({ length: size }, (_, index) => entry(page, index)));
        vi.mocked(restCall).mockImplementation((async (_route: string, _method: string, query: { before?: string }) => {
            const page = query.before === undefined ? 0 : Number(query.before);
            return { ceremonies: pages[page], nextCursor: page + 1 < pages.length ? String(page + 1) : null };
        }) as never);
        return pages.flat();
    }

    it('returns every entry of every page in order, one request per page, up to the page cap', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.array(fc.integer({ min: 0, max: 50 }), { minLength: 1, maxLength: MAX_CEREMONY_LIST_PAGES }),
                async (sizes) => {
                    vi.mocked(restCall).mockClear();
                    const all = serve(sizes);

                    expect(await listAllCeremonies(ACCOUNT, { pending: true })).toEqual(all);
                    expect(restCall).toHaveBeenCalledTimes(sizes.length);
                }
            ),
            { numRuns: 50 }
        );
    });

    it('fails after the page cap rather than answer with part of a longer list', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.array(fc.integer({ min: 0, max: 5 }), {
                    minLength: MAX_CEREMONY_LIST_PAGES + 1,
                    maxLength: MAX_CEREMONY_LIST_PAGES + 10,
                }),
                async (sizes) => {
                    vi.mocked(restCall).mockClear();
                    serve(sizes);

                    await expect(listAllCeremonies(ACCOUNT, { pending: true })).rejects.toMatchObject({ code: -32603 });
                    expect(restCall).toHaveBeenCalledTimes(MAX_CEREMONY_LIST_PAGES);
                }
            ),
            { numRuns: 20 }
        );
    });
});

/**
 * The commitments `SignatureRecoveryProvider.verify` can ever accept an
 * approval from, written from the Solidity rather than from the validator:
 *
 *     if (commitment.length == 32) {
 *         uint256 word = uint256(abi.decode(commitment, (bytes32)));
 *         if (word == 0 || word > type(uint160).max) revert InvalidCommitment();
 *     } else if (commitment.length == 64) {
 *         // WebAuthn.verify against the P-256 point (x, y)
 *     } else revert InvalidCommitment();
 *
 * A 64-byte value verifies only when it is a point on P-256, checked here with
 * the curve equation y² = x³ − 3x + b (mod p).
 */
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function providerCanVerify(commitment: Hex): boolean {
    const length = (commitment.length - 2) / 2;
    const value = BigInt(commitment);
    if (length === 32) return value !== 0n && value < 2n ** 160n;
    if (length === 64) {
        const x = value >> 256n;
        const y = value & (2n ** 256n - 1n);
        if (x >= P256_P || y >= P256_P) return false;
        return (y * y - (x * x * x - 3n * x + P256_B)) % P256_P === 0n;
    }
    return false;
}

const word = (bytes: number) => hexBytes(bytes, bytes);
/** Real P-256 public keys, as `abi.encode(x, y)`. */
const p256Key = fc.bigInt({ min: 1n, max: P256_N - 1n }).map((privateKey) => {
    const { x, y } = P256.getPublicKey({ privateKey: numberToHex(privateKey, { size: 32 }) });
    return concat([numberToHex(x, { size: 32 }), numberToHex(y, { size: 32 })]);
});
/** A 32-byte value with one dirty byte in its upper 12, or none. */
const dirtyPadded = fc
    .tuple(paddedAddress, fc.integer({ min: 0, max: 11 }), fc.integer({ min: 1, max: 255 }))
    .map(
        ([padded, at, byte]) =>
            `0x${padded.slice(2, 2 + at * 2)}${byte.toString(16).padStart(2, '0')}${padded.slice(4 + at * 2)}` as Hex
    );
const zeroWord = fc.constantFrom(`0x${'00'.repeat(32)}` as Hex, `0x${'00'.repeat(64)}` as Hex);
/** A real key with one byte changed: almost never still on the curve. */
const nudgedKey = fc
    .tuple(p256Key, fc.integer({ min: 0, max: 63 }), fc.integer({ min: 1, max: 255 }))
    .map(([key, at, delta]) => {
        const bytes = [...hexToBytes(key)];
        bytes[at] = (bytes[at] + delta) % 256;
        return toHex(new Uint8Array(bytes));
    });

describe('the commitments a recovery may name', () => {
    const anyCommitment = fc.oneof(paddedAddress, word(32), dirtyPadded, zeroWord, p256Key, word(64), nudgedKey);

    it('are exactly those the signature provider can verify an approval from', () => {
        fc.assert(
            fc.property(anyCommitment, (c) => {
                expect(recoveryCommitmentProblem(c) === undefined).toBe(providerCanVerify(c));
            })
        );
    });

    it('include every padded non-zero address and every real P-256 key, as wallet_setupRecovery reads them', () => {
        fc.assert(
            fc.property(fc.oneof(paddedAddress, p256Key), (c) => {
                fc.pre(BigInt(c) !== 0n);
                const [method] = normalizeSetupRecoveryParams([
                    { recoveries: [{ commitment: c, delay: 60 }], threshold: 1 },
                ]).recoveries;
                expect(method.commitment).toBe(c);
            })
        );
    });

    it('never include a 32-byte value with a dirty upper byte, nor a 64-byte value off the curve, in wallet_setupRecovery', () => {
        fc.assert(
            fc.property(fc.oneof(dirtyPadded, word(64), nudgedKey, zeroWord), (c) => {
                fc.pre(!providerCanVerify(c));
                expect(() =>
                    normalizeSetupRecoveryParams([{ recoveries: [{ commitment: c, delay: 60 }], threshold: 1 }])
                ).toThrow(/commitment must/);
            })
        );
    });

    it('are padded from a 20-byte address the same way toOwnerBytes pads it', () => {
        fc.assert(
            fc.property(address, (a) => {
                fc.pre(BigInt(a) !== 0n);
                const [method] = normalizeSetupRecoveryParams([
                    { recoveries: [{ commitment: a, delay: 60 }], threshold: 1 },
                ]).recoveries;
                expect(method.commitment).toBe(toOwnerBytes(a));
            })
        );
    });
});

describe('the short code of a recovery request', () => {
    const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

    /** The top 30 bits of the hash, as one number, by a shift of the whole 256-bit value. */
    const top30 = (requestId: Hex) => BigInt(keccak256(requestId)) >> 226n;

    it('is six Crockford symbols in two groups of three, with no I, L, O or U', () => {
        fc.assert(
            fc.property(bytes32, (id) => {
                expect(recoveryRequestCode(id)).toMatch(/^[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}$/);
            })
        );
    });

    it('encodes the top 30 bits of keccak256(requestId), five bits per symbol, most significant first', () => {
        fc.assert(
            fc.property(bytes32, (id) => {
                const symbols = recoveryRequestCode(id).replace('-', '');
                const decoded = [...symbols].reduce(
                    (value, symbol) => value * 32n + BigInt(CROCKFORD.indexOf(symbol)),
                    0n
                );
                expect(decoded).toBe(top30(id));
            })
        );
    });

    it('is the same for the request id written in either case', () => {
        fc.assert(
            fc.property(bytes32, (id) => {
                expect(recoveryRequestCode(id.toUpperCase().replace('0X', '0x') as Hex)).toBe(recoveryRequestCode(id));
            })
        );
    });
});
