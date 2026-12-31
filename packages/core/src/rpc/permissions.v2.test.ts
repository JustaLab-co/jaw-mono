/**
 * Granting on a v2 account. The bundler and the chain are faked: the chain answers from a small
 * model of the account, and what is sent is compared with the `cast` calldata (vectors/README.md).
 */
import {
    BaseError,
    RpcRequestError,
    concat,
    createClient,
    custom,
    decodeFunctionData,
    encodeAbiParameters,
    encodeErrorResult,
    encodeEventTopics,
    getAbiItem,
    pad,
    parseAbiParameters,
    toFunctionSelector,
    zeroAddress,
    type Hex,
} from 'viem';
import { entryPoint08Abi, entryPoint08Address } from 'viem/account-abstraction';
import { getTransactionReceipt } from 'viem/actions';
import { base, baseSepolia } from 'viem/chains';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { softPasskey } from '../../testing/softPasskey.js';
import { accountVectors, permissionVectors, RECIPE, signatureVectors, toGrant } from '../../testing/v2Vectors.js';
import { jawAccountAbi } from '../account/abi/jawAccount.js';
import { permissionModuleAbi } from '../account/abi/permissionModule.js';
import { deriveAccountRecordV3 } from '../account/accountRecord.js';
import { getBundlerClient, sendForReceipt, type OperationReceipt } from '../account/smartAccount.js';
import { toJawAccount } from '../account/toJawAccount.js';
import type { Chain } from '../store/index.js';
import { restCall } from '../api/index.js';
import { grantIdOf } from './grants.js';
import {
    buildGrantPermissionCall,
    buildGrantPermissionCalls,
    grantOnModule,
    grantPermissions,
    revokeOnModule,
    revokePermission,
} from './permissions.js';

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));
vi.mock('../account/smartAccount.js', () => ({ sendForReceipt: vi.fn(), getBundlerClient: vi.fn() }));
vi.mock('viem/actions', async (original) => ({
    ...(await original<typeof import('viem/actions')>()),
    getTransactionReceipt: vi.fn(),
}));

const [{ owner, address: ACCOUNT }] = accountVectors.accounts;
const { module, grants, calls: expected, permissionIds } = permissionVectors;
const [{ spender, grant, hash }] = grants;
const CHAIN = { id: baseSepolia.id, rpcUrl: 'https://rpc.test' } as Chain;
const TX: Hex = `0x${'fe'.repeat(32)}`;
const OP: Hex = `0x${'0a'.repeat(32)}`;

/** What the chain holds for the account. */
let chain: { deployed: boolean; validator: boolean; executor: boolean; grantNonce: bigint };
/** Whether the executor is there at the block of the grant. */
let atGrant: () => Hex;
const bool = (value: boolean) => encodeAbiParameters([{ type: 'bool' }], [value]);
const client = createClient({
    chain: baseSepolia,
    transport: custom({
        async request({ method, params }) {
            if (params[1] === '0x7') return atGrant();
            if (method === 'eth_getCode') return chain.deployed ? '0x01' : '0x';
            const [{ to, data }] = params;
            if (to === module) return encodeAbiParameters([{ type: 'uint64' }], [chain.grantNonce]);
            const { functionName, args } = decodeFunctionData({ abi: jawAccountAbi, data });
            if (functionName === 'isGrantActive') return bool(true);
            return bool(args[0] === 1n ? chain.validator : chain.executor);
        },
    }),
});
const accountParameters = {
    client,
    owner: softPasskey(signatureVectors.testKeys.passkey),
    ownerIndex: 0,
    ownerValidator: RECIPE.ownerValidator,
    record: deriveAccountRecordV3(owner, RECIPE),
};
const account = await toJawAccount(accountParameters);

/** The vector's first grant, as an app asks for it. */
const permissions = {
    calls: grant.calls.map(({ target, selector }) => ({ target, selector })),
    spends: [{ token: grant.spends[0].token, allowance: grant.spends[0].allowance, unit: 'day', multiplier: 1 }],
} as never;

/** Runs it without waiting for the pauses between two reads. */
async function settled<T>(start: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
        const work = start();
        const done = Promise.allSettled([work]);
        await vi.runAllTimersAsync();
        await done;
        return await work;
    } finally {
        vi.useRealTimers();
    }
}

/** What the EntryPoint logs last for an operation. */
const endOf = (userOpHash: Hex, sender = ACCOUNT) => ({
    address: entryPoint08Address,
    topics: encodeEventTopics({
        abi: entryPoint08Abi,
        eventName: 'UserOperationEvent',
        args: { userOpHash, sender, paymaster: zeroAddress },
    }),
    data: encodeAbiParameters(parseAbiParameters('uint256, bool, uint256, uint256'), [0n, true, 0n, 0n]),
});

/** The receipt of a transaction in which the account's grant got the counter `grantNonce`. */
function receiptOf(grantNonce: bigint): OperationReceipt {
    const grantId = grantIdOf(grantNonce, hash);
    const { inputs } = getAbiItem({ abi: permissionModuleAbi, name: 'hashGrant' });
    const logs = [
        {
            address: module,
            topics: encodeEventTopics({
                abi: permissionModuleAbi,
                eventName: 'GrantStored',
                args: { account: ACCOUNT, grantId },
            }),
            data: encodeAbiParameters(inputs, [toGrant(grant)]),
        },
        {
            address: ACCOUNT,
            topics: encodeEventTopics({ abi: jawAccountAbi, eventName: 'GrantCreated', args: { module, grantId } }),
            data: encodeAbiParameters([{ type: 'uint256' }], [0n]),
        },
        endOf(OP),
    ];
    return { transactionHash: TX, userOpHash: OP, success: true, blockNumber: 7n, logs } as unknown as OperationReceipt;
}
/** What viem throws when the bundler answers with an error. */
const bundlerError = (message: string) =>
    new BaseError('execution failed', {
        cause: new RpcRequestError({ body: {}, error: { code: -32521, message }, url: 'https://bundler.test' }),
    });
const EMPTY = {
    transactionHash: TX,
    userOpHash: OP,
    success: true,
    blockNumber: 7n,
    logs: [],
} as unknown as OperationReceipt;
const sent = (time = 0) => vi.mocked(sendForReceipt).mock.calls[time][1];
const run = (options = {}) => grantOnModule(account, grant.end, spender, permissions, CHAIN, options);

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(grant.start * 1000);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    atGrant = () => bool(true);
    chain = { deployed: true, validator: true, executor: true, grantNonce: 0n };
    vi.mocked(getBundlerClient).mockReturnValue({} as never);
    vi.mocked(sendForReceipt).mockResolvedValue(receiptOf(0n));
    vi.mocked(getTransactionReceipt).mockResolvedValue(EMPTY as never);
});

describe('grantOnModule', () => {
    const wanted = permissionIds.find((id) => id.chainId === baseSepolia.id && id.account === ACCOUNT)!;
    const store = { to: ACCOUNT, data: expected.grant };

    const [validator, executor] = [expected.installValidator, expected.installExecutor].map((data) => ({
        to: ACCOUNT,
        data,
    }));
    const revokeAll = { to: ACCOUNT, data: expected.revokeAll };

    // Not installed, whether it never was or the owner uninstalled it: this grant is their approval to have it.
    it.each([
        ['nothing, with both parts there', {}, []],
        ['both parts, on an account that is not deployed', { deployed: false }, [validator, executor]],
        ['both parts, when neither is there', { validator: false, executor: false }, [validator, executor]],
        ['the validator, when only that is missing', { validator: false }, [validator]],
        [
            'the executor, when only that is missing, and ends the old permissions first',
            { executor: false },
            [revokeAll, executor],
        ],
    ])('installs %s, right before the grant', async (_, state, installs) => {
        Object.assign(chain, state);
        const approval = { to: grant.calls[0].target, data: '0xabcd' as Hex };
        await run({ prepend: [approval] });
        expect(sent()).toEqual([approval, ...installs, store]);
        expect(sendForReceipt).toHaveBeenCalledOnce();
    });

    describe('when another operation changes the modules first', () => {
        const wrapped = (inner: Hex) =>
            encodeErrorResult({ abi: jawAccountAbi, errorName: 'JawAccount_ExecuteError', args: [0n, inner] });
        const alreadyInstalled = wrapped(
            encodeErrorResult({
                abi: jawAccountAbi,
                errorName: 'JawAccount_ModuleAlreadyInstalled',
                args: [1n, module],
            })
        );
        const uninstalled = wrapped(
            encodeErrorResult({ abi: jawAccountAbi, errorName: 'JawAccount_NotSessionValidator', args: [module] })
        );
        const failedOnChain = (sender = ACCOUNT, revertReason = alreadyInstalled) =>
            ({
                transactionHash: TX,
                userOpHash: OP,
                success: false,
                logs: [
                    {
                        address: entryPoint08Address,
                        topics: encodeEventTopics({
                            abi: entryPoint08Abi,
                            eventName: 'UserOperationRevertReason',
                            args: { userOpHash: OP, sender },
                        }),
                        data: encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [0n, revertReason]),
                    },
                    endOf(OP, sender),
                ],
            }) as unknown as OperationReceipt;
        const ALREADY_DEPLOYED = 'AA10 sender already constructed';
        const BOTH = { deployed: true, validator: true, executor: true };
        const NONE = { deployed: true, validator: false, executor: false };
        const refusal = (reason: Hex) => `UserOperation reverted during simulation with reason: ${reason}`;
        const refuse = (message: string) => () => {
            throw bundlerError(message);
        };
        /** The first send fails, and the chain is then `after`. */
        const loseTheRace = (fail: () => OperationReceipt, after: Partial<typeof chain> = BOTH) =>
            vi.mocked(sendForReceipt).mockImplementationOnce(async () => {
                Object.assign(chain, after);
                return fail();
            });

        beforeEach(() => {
            vi.useFakeTimers();
            Object.assign(chain, NONE);
        });
        afterEach(() => vi.useRealTimers());
        const settle = async <T>(work: Promise<T>) => {
            const done = Promise.allSettled([work]);
            await vi.runAllTimersAsync();
            await done;
            return work;
        };

        it.each<[string, () => OperationReceipt, Partial<typeof chain>, Partial<typeof chain>, unknown[]]>([
            ['a grant installed the module, seen at the estimate', refuse(refusal(alreadyInstalled)), NONE, BOTH, []],
            ['a grant installed the module, seen on chain', () => failedOnChain(), NONE, BOTH, []],
            ['a grant deployed the account', refuse(ALREADY_DEPLOYED), { deployed: false }, BOTH, []],
            [
                'a payment deployed the account',
                refuse(ALREADY_DEPLOYED),
                { deployed: false },
                NONE,
                [validator, executor],
            ],
        ])('sends the grant once more with what it needs now: %s', async (_, fail, before, after, installs) => {
            Object.assign(chain, before);
            loseTheRace(fail, after);
            vi.mocked(sendForReceipt).mockResolvedValue(receiptOf(1n));
            expect(await settle(run())).toMatchObject({ grantNonce: 1n });
            expect(sent(1)).toEqual([...installs, store]);
            expect(sendForReceipt).toHaveBeenCalledTimes(2);
        });

        // The owner turned permissions off after approving this grant. Only a new approval may turn them on.
        it.each<[string, Hex, Partial<typeof chain>, Partial<typeof chain>]>([
            ['the module', uninstalled, BOTH, NONE],
            ['only the executor', uninstalled, BOTH, { executor: false }],
            [
                'the validator, after the executor',
                wrapped(concat([toFunctionSelector('JawPermissionModule_NotInstalled(address)'), pad(ACCOUNT)])),
                { ...BOTH, executor: false },
                NONE,
            ],
        ])('asks again when the owner uninstalled %s meanwhile', async (_, reason, before, after) => {
            Object.assign(chain, before);
            loseTheRace(refuse(refusal(reason)), after);
            await expect(settle(run())).rejects.toThrow('Try again');
            // Also from a node that is behind, which still says it is there.
            loseTheRace(refuse(refusal(reason)), before);
            await expect(settle(run())).rejects.toThrow('Try again');
            expect(sendForReceipt).toHaveBeenCalledTimes(2);
        });

        it('waits when the reads come from nodes at different heights', async () => {
            loseTheRace(refuse(refusal(alreadyInstalled)), { validator: true });
            setTimeout(() => Object.assign(chain, BOTH), 1_500);
            vi.mocked(sendForReceipt).mockResolvedValue(receiptOf(1n));
            await settle(run());
            expect(sent(1)).toEqual([store]);
        });

        it('waits for a node that is behind the refusal, and keeps the paymaster', async () => {
            loseTheRace(refuse(refusal(alreadyInstalled)), {});
            setTimeout(() => Object.assign(chain, BOTH), 1_500);
            vi.mocked(sendForReceipt).mockResolvedValue(receiptOf(1n));
            const paid = { paymasterUrl: 'https://paymaster.test', paymasterContext: { token: spender } };
            await settle(run(paid));
            expect(sent(1)).toEqual([store]);
            const [first, second] = vi.mocked(sendForReceipt).mock.calls;
            expect(second.slice(2)).toEqual(first.slice(2)); // The same paymaster pays for both.
        });

        // It was installed when it refused us, so the owner uninstalled it since.
        it('asks again when the module is gone after it was already installed', async () => {
            loseTheRace(refuse(refusal(alreadyInstalled)), NONE);
            await expect(settle(run())).rejects.toThrow('Try again');
            expect(sendForReceipt).toHaveBeenCalledOnce();
        });

        it('stops after the second try', async () => {
            vi.mocked(sendForReceipt).mockImplementation(async () => refuse(ALREADY_DEPLOYED)());
            await expect(settle(run())).rejects.toThrow('Try again');
            expect(sendForReceipt).toHaveBeenCalledTimes(2);
        });

        // Sending again after any of these could grant twice, or ask a user who said no.
        it.each([
            ['the user says no', new Error('User rejected the request')],
            ['there is no answer', new Error('User operation 0xab was sent but is not on chain yet')],
        ])('does not send again when %s', async (_, error) => {
            loseTheRace(() => {
                throw error;
            });
            await expect(settle(run())).rejects.toThrow(error.message);
            expect(sendForReceipt).toHaveBeenCalledOnce();
        });

        it.each([
            ['another account', failedOnChain(spender)],
            ['another reason', failedOnChain(ACCOUNT, '0xdeadbeef')],
        ])('does not send again when the operation that failed was for %s', async (_, receipt) => {
            loseTheRace(() => receipt);
            await expect(settle(run())).rejects.toThrow(TX);
            expect(sendForReceipt).toHaveBeenCalledOnce();
        });
    });

    it('says when it ended the other permissions of the account', async () => {
        chain.executor = false;
        expect(await run()).toMatchObject({ endedOthers: true });
        chain.validator = false;
        expect(await run()).toMatchObject({ endedOthers: false });
    });

    // The account takes a grant without the executor, and a node that is behind still says it is there.
    it('throws when the executor was gone at the block of the grant', async () => {
        atGrant = () => bool(false);
        await expect(settled(run)).rejects.toThrow(wanted.expected);
        expect(sendForReceipt).toHaveBeenCalledOnce();
    });

    it('still says the executor is gone when it cannot ask again', async () => {
        const answers = [bool(false), bool(false)]; // One check reads the code and the module.
        atGrant = () => {
            const answer = answers.shift();
            if (!answer) throw new Error('too many requests');
            return answer;
        };
        await expect(settled(run)).rejects.toThrow(wanted.expected);
    });

    it('asks again before it says the executor is gone, because the first node can be behind', async () => {
        const answers = [false, false];
        atGrant = () => bool(answers.shift() ?? true);
        await expect(settled(run)).resolves.toMatchObject({ grantNonce: 0n });
    });

    it('says in the error too that the other permissions ended', async () => {
        chain.executor = false;
        atGrant = () => bool(false);
        await expect(settled(run)).rejects.toThrow('also ended the other permissions');
        vi.mocked(sendForReceipt).mockResolvedValue(EMPTY);
        await expect(settled(run)).rejects.toThrow('also ended the other permissions');
    });

    // The latest block of a node that is behind can be from before the install.
    it('does not check the executor when the bundler left the block out', async () => {
        Object.assign(chain, { validator: false, executor: false });
        vi.mocked(sendForReceipt).mockResolvedValue({ ...receiptOf(0n), blockNumber: null } as never);
        expect(await run()).toMatchObject({ grantNonce: 0n });
    });

    it('gives the id when the executor cannot be checked', async () => {
        vi.useFakeTimers();
        atGrant = () => {
            throw new Error('header not found');
        };
        const granting = run();
        await vi.runAllTimersAsync();
        vi.useRealTimers();
        await expect(granting).resolves.toMatchObject({ grantNonce: 0n });
    });

    // The module always comes from the SDK. An app only picks what the grant holds.
    it('sends nothing on a chain without the v2 contracts', async () => {
        const bare = createClient({
            chain: base,
            transport: custom({ request: async () => '0x' }),
        });
        const there = await toJawAccount({ ...accountParameters, client: bare });
        const granting = grantOnModule(there, grant.end, spender, permissions, { ...CHAIN, id: base.id });
        await expect(granting).rejects.toThrow('returned no data');
        expect(sendForReceipt).not.toHaveBeenCalled();
    });

    it('returns the id for apps, the contract id and its counter', async () => {
        expect(await run()).toEqual({
            permissionId: wanted.expected,
            account: ACCOUNT,
            module,
            grantId: wanted.grantId,
            grantNonce: 0n,
            grant: toGrant(grant),
            transactionHash: TX,
            endedOthers: false,
        });
    });

    it('takes the id from the receipt when another device granted in between', async () => {
        chain.grantNonce = 4n;
        vi.mocked(sendForReceipt).mockResolvedValue(receiptOf(6n));
        expect(await run()).toMatchObject({ grantNonce: 6n, grantId: grantIdOf(6n, hash) });
    });

    it('reads the receipt again from the node when the bundler left the logs out', async () => {
        vi.mocked(sendForReceipt).mockResolvedValue(EMPTY);
        vi.mocked(getTransactionReceipt).mockResolvedValue(receiptOf(0n) as never);
        expect(await run()).toMatchObject({ grantNonce: 0n });
    });

    // Two equal grants in one second have the same hash, and a bundle can hold both.
    it('takes the id its own operation got when a bundle holds two equal grants', async () => {
        const other: Hex = `0x${'0b'.repeat(32)}`;
        const [first, second] = [receiptOf(0n), receiptOf(1n)].map(({ logs }) => logs.slice(0, 2));
        const bundle = (mine: object[]) =>
            ({ ...EMPTY, logs: [...first, endOf(other), ...mine, endOf(OP)] }) as unknown as OperationReceipt;
        vi.mocked(sendForReceipt).mockResolvedValue(bundle(second));
        expect(await run()).toMatchObject({ grantNonce: 1n });

        // Ours failed: the other one's id is not ours.
        vi.mocked(sendForReceipt).mockResolvedValue(bundle([]));
        vi.mocked(getTransactionReceipt).mockResolvedValue(bundle([]) as never);
        await expect(run()).rejects.toThrow(TX);
    });

    it('says nothing was granted when the operation failed', async () => {
        chain.executor = false; // So the operation would have ended the other permissions.
        vi.mocked(sendForReceipt).mockResolvedValue({ ...EMPTY, success: false } as never);
        const error = await run().catch((e: Error) => e.message);
        expect(error).toContain('nothing was granted');
        expect(error).not.toMatch(/may be active|ended the other/);
    });

    it('does not call it failed when the bundler left the result out', async () => {
        vi.mocked(sendForReceipt).mockResolvedValue({ ...EMPTY, success: undefined });
        await expect(run()).rejects.toThrow('may be active');
    });

    // Said to have worked, but no receipt shows the grant.
    it('throws, with the transaction, when nothing was granted', async () => {
        vi.mocked(sendForReceipt).mockResolvedValue(EMPTY);
        await expect(run()).rejects.toThrow(TX);
    });

    it('refuses before anything is sent', async () => {
        const own = { calls: [{ target: ACCOUNT, selector: '0xa9059cbb' }] } as never;
        await expect(grantOnModule(account, grant.end, spender, own, CHAIN)).rejects.toThrow('must not be the account');
        expect(sendForReceipt).not.toHaveBeenCalled();
    });
});

describe('revokeOnModule', () => {
    const { grantId } = permissionIds[0];
    const revoke = { to: ACCOUNT, data: expected.revoke };
    const revoked = {
        transactionHash: TX,
        userOpHash: OP,
        success: true,
        logs: [
            {
                address: ACCOUNT,
                topics: encodeEventTopics({ abi: jawAccountAbi, eventName: 'GrantRevoked', args: { module, grantId } }),
                data: '0x',
            },
            endOf(OP),
        ],
    } as unknown as OperationReceipt;

    it('sends the revoke after the calls it is given', async () => {
        vi.mocked(sendForReceipt).mockResolvedValue(revoked);
        const approval = { to: grant.calls[0].target, data: '0xabcd' as Hex };
        const result = await revokeOnModule(account, { module, grantId }, CHAIN, { prepend: [approval] });
        expect(result).toEqual({ transactionHash: TX });
        expect(sent()).toEqual([approval, revoke]);
    });

    it('reads the receipt again from the node when the bundler left the logs out', async () => {
        vi.mocked(sendForReceipt).mockResolvedValue(EMPTY);
        vi.mocked(getTransactionReceipt).mockResolvedValue(revoked as never);
        await expect(revokeOnModule(account, { module, grantId }, CHAIN)).resolves.toEqual({ transactionHash: TX });
    });

    describe('when no receipt has the log', () => {
        beforeEach(() => {
            vi.mocked(sendForReceipt).mockResolvedValue(EMPTY);
            vi.mocked(getTransactionReceipt).mockRejectedValue(new Error('node down'));
        });
        const revoking = () => settled(() => revokeOnModule(account, { module, grantId }, CHAIN));

        it('asks the account, and is done when the permission is off', async () => {
            atGrant = () => bool(false);
            await expect(revoking()).resolves.toEqual({ transactionHash: TX });
        });

        // With too little gas the operation is on chain and the permission is still active.
        it('throws when the account says it is still active', async () => {
            await expect(revoking()).rejects.toThrow('did not revoke');
        });

        // Either node can be the one that is behind, so this is no proof that it is off.
        it.each([[[true, false]], [[true, true, false]]])(
            'says it does not know when nodes answer %s',
            async (said) => {
                const answers = [...said];
                atGrant = () => bool(answers.shift() ?? false);
                await expect(revoking()).rejects.toThrow('could not be read');
            }
        );

        it('says it does not know when the account cannot be asked', async () => {
            atGrant = () => {
                throw new Error('node down');
            };
            await expect(revoking()).rejects.toThrow('could not be read');
        });

        describe('and the operation failed', () => {
            const failed = { ...EMPTY, success: false };

            it.each([
                ['the account cannot be asked', failed],
                ['the block is unknown', { ...failed, blockNumber: null }],
            ])('says it did not revoke when %s', async (_, receipt) => {
                atGrant = () => {
                    throw new Error('node down');
                };
                vi.mocked(sendForReceipt).mockResolvedValue(receipt as never);
                await expect(revoking()).rejects.toThrow('the operation failed, so it did not revoke');
            });

            it('is done when the permission was already off', async () => {
                atGrant = () => bool(false);
                vi.mocked(sendForReceipt).mockResolvedValue(failed as never);
                await expect(revoking()).resolves.toEqual({ transactionHash: TX });
            });
        });

        // The latest block of a node that is behind can be from before the revoke, or before the grant.
        it.each([true, false])('does not know when the block is unknown and a node says active: %s', async (active) => {
            atGrant = () => bool(active);
            vi.mocked(sendForReceipt).mockResolvedValue({ ...EMPTY, blockNumber: null } as never);
            await expect(revoking()).rejects.toThrow('could not be read');
        });
    });
});

describe('until the relay can keep v2 permissions', () => {
    it('grantPermissions refuses a v2 account, with nothing sent or stored', async () => {
        const granting = grantPermissions(account, grant.end, spender, permissions, CHAIN, 'key');
        await expect(granting).rejects.toThrow('cannot grant permissions yet');
        expect(sendForReceipt).not.toHaveBeenCalled();
        expect(restCall).not.toHaveBeenCalled();
    });

    it('revokePermission refuses a v2 account, with no record read or deleted', async () => {
        const revoking = revokePermission(account, permissionIds[0].expected, CHAIN, 'key');
        await expect(revoking).rejects.toThrow('cannot revoke permissions yet');
        expect(sendForReceipt).not.toHaveBeenCalled();
        expect(restCall).not.toHaveBeenCalled();
    });
});

describe('buildGrantPermissionCalls', () => {
    it('gives the calls that grantOnModule sends', async () => {
        for (const installed of [true, false]) {
            Object.assign(chain, { validator: installed, executor: installed });
            const sized = await buildGrantPermissionCalls(account, spender, grant.end, permissions);
            await run();
            expect(sized).toHaveLength(installed ? 1 : 3);
            expect(sized).toEqual(sent(installed ? 0 : 1));
        }
    });

    it('gives the one v1 call for a v1 account', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const v1 = { address: ACCOUNT } as never;
        expect(await buildGrantPermissionCalls(v1, spender, grant.end, permissions)).toEqual([
            buildGrantPermissionCall(ACCOUNT, spender, grant.end, permissions),
        ]);
    });
});
