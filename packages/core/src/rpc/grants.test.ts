/** v2 permission encoding and ids, against `cast` and the deployed module's `hashGrant` (vectors/README.md). */
import {
    concat,
    decodeErrorResult,
    decodeFunctionData,
    encodeAbiParameters,
    encodeErrorResult,
    erc20Abi,
    encodeEventTopics,
    encodeFunctionData,
    getAbiItem,
    getAddress,
    http,
    slice,
    zeroAddress,
    type Address,
    type Hex,
    type TransactionReceipt,
} from 'viem';
import { createBundlerClient, entryPoint08Address } from 'viem/account-abstraction';
import { baseSepolia } from 'viem/chains';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountVectors, permissionVectors, toGrant, toPermission } from '../../testing/v2Vectors.js';
import { jawAccountAbi } from '../account/abi/jawAccount.js';
import { permissionModuleAbi } from '../account/abi/permissionModule.js';
import {
    buildExecuteAsCall,
    buildGrantCall,
    buildRevokeCall,
    extraCallGas,
    checkAccountGrant,
    encodeGrant,
    findGrantId,
    findGrantNonce,
    grantIdOf,
    hashGrant,
    staleInstallOfError,
    permissionIdV2,
    toAccountGrant,
    wasRevoked,
    type Grant,
} from './grants.js';

const ACCOUNT = accountVectors.accounts[0].address;
const { grants, permissionIds } = permissionVectors;

describe.each(grants)('a grant of $description', (vector) => {
    const { grant, encoded, hash, ids } = vector;

    it('comes from the permission an app asks for, with no salt', () => {
        const built = toAccountGrant(toPermission(vector, ACCOUNT));
        expect(built).toEqual(toGrant(grant));
        expect(encodeGrant(built)).toBe(encoded.toLowerCase());
    });

    it('has the hash the module gives', () => {
        expect(hashGrant(toGrant(grant))).toBe(hash);
    });

    it.each(ids)('has the contract id for counter $grantNonce', ({ grantNonce, grantId }) => {
        expect(grantIdOf(BigInt(grantNonce), hash)).toBe(grantId);
    });
});

it('turns a yearly limit into 12 months, as v1 does', () => {
    const permission = toPermission(grants[0], ACCOUNT);
    const [spend] = permission.spends;
    const { spends } = toAccountGrant({ ...permission, spends: [{ ...spend, unit: 'year', multiplier: 2 }] });
    expect(spends).toEqual([{ ...spend, unit: 4, multiplier: 24 }]);
});

describe('permissionIdV2', () => {
    it.each(permissionIds)('matches for chain $chainId and account $account', ({ expected, ...parts }) => {
        expect(permissionIdV2(parts)).toBe(expected);
    });

    it('keeps the same grant apart on another chain, account and module', () => {
        const [{ expected, ...parts }] = permissionIds;
        const others = [
            { ...parts, module: parts.account },
            ...permissionIds.slice(1).map(({ expected: _, ...other }) => other),
        ].map(permissionIdV2);
        expect(new Set([expected, ...others]).size).toBe(4);
    });
});

describe('findGrantNonce', () => {
    const [{ hash }] = grants;

    it('finds the counter when other grants came in between', () => {
        expect(findGrantNonce(grantIdOf(5n, hash), hash, 5n)).toBe(5n);
        expect(findGrantNonce(grantIdOf(9n, hash), hash, 5n)).toBe(9n);
        expect(findGrantNonce(grantIdOf(9n, hash).toUpperCase().replace('0X', '0x') as Hex, hash, 5n)).toBe(9n);
    });

    it('finds nothing for an earlier counter, one out of reach, or another grant', () => {
        expect(findGrantNonce(grantIdOf(4n, hash), hash, 5n)).toBeUndefined();
        expect(findGrantNonce(grantIdOf(69n, hash), hash, 5n)).toBeUndefined();
        expect(findGrantNonce(grantIdOf(5n, grants[1].hash), hash, 5n)).toBeUndefined();
    });
});

describe('buildGrantCall', () => {
    it('is the one call of the account to itself', () => {
        const { module, calls } = permissionVectors;
        const grant = toGrant(grants[0].grant);
        expect(buildGrantCall({ account: ACCOUNT, module, grant })).toEqual({ to: ACCOUNT, data: calls.grant });
    });
});

describe('checkAccountGrant', () => {
    const { module } = permissionVectors;
    const good = toGrant(grants[1].grant);
    const [call] = good.calls;
    const [spend] = good.spends;
    const ZERO: Address = `0x${'0'.repeat(40)}`;
    const check = (changes: Partial<Grant>) => () =>
        checkAccountGrant({ ...good, ...changes }, ACCOUNT, module, good.start);

    it.each(grants)('takes a grant of $description', ({ grant }) => {
        expect(() => checkAccountGrant(toGrant(grant), ACCOUNT, module, grant.start)).not.toThrow();
    });

    it.each<[string, Partial<Grant>, string]>([
        ['a zero spender', { grantee: `0x${'0'.repeat(64)}` }, 'spender must not be the zero address'],
        ['an end at the start', { end: good.start }, 'expiry must be in the future'],
        ['no calls', { calls: [] }, 'at least one call'],
        ['a zero target', { calls: [{ ...call, target: ZERO }] }, 'calls[0].target must not be the zero'],
        ['a zero selector', { calls: [call, { ...call, selector: '0x00000000' }] }, 'calls[1].selector'],
        ['the account as target', { calls: [{ ...call, target: ACCOUNT }] }, 'calls[0].target must not be the account'],
        ['the module as target', { calls: [{ ...call, target: module }] }, 'calls[0].target must not be the account'],
        ['the EntryPoint as target', { calls: [{ ...call, target: entryPoint08Address }] }, 'or the EntryPoint'],
        ['the account as checker', { calls: [{ ...call, checker: ACCOUNT }] }, 'calls[0].checker must not be'],
        ['a zero token', { spends: [{ ...spend, token: ZERO }] }, 'spends[0].token'],
        ['a zero allowance', { spends: [{ ...spend, allowance: 0n }] }, 'spends[0].allowance'],
        ['an allowance over uint160', { spends: [{ ...spend, allowance: 1n << 160n }] }, 'spends[0].allowance'],
        ['a zero multiplier', { spends: [{ ...spend, multiplier: 0 }] }, 'spends[0].multiplier'],
        ['a multiplier over uint16', { spends: [{ ...spend, multiplier: 65_536 }] }, 'spends[0].multiplier'],
        [
            'the same spend twice, in another case',
            { spends: [spend, { ...spend, token: spend.token.toLowerCase() as Address }] },
            'spends[1] is the same',
        ],
    ])('refuses %s', (_, changes, reason) => {
        expect(check(changes)).toThrow(reason);
    });

    it('refuses an end that has passed', () => {
        expect(() => checkAccountGrant(good, ACCOUNT, module, good.end)).toThrow('expiry must be in the future');
    });

    it('takes two limits on one token that differ', () => {
        expect(check({ spends: [spend, { ...spend, allowance: spend.allowance + 1n }] })).not.toThrow();
    });
});

describe('findGrantId', () => {
    const { module } = permissionVectors;
    const [{ grant, hash, ids }, other] = grants;
    const [{ grantId }, { grantId: secondId }] = ids;
    const { inputs } = getAbiItem({ abi: permissionModuleAbi, name: 'hashGrant' });

    const stored = (id: Hex, by = ACCOUNT, address = module, of = grant) => ({
        address,
        topics: encodeEventTopics({
            abi: permissionModuleAbi,
            eventName: 'GrantStored',
            args: { account: by, grantId: id },
        }),
        data: encodeAbiParameters(inputs, [toGrant(of)]),
    });
    const created = (id: Hex, address = ACCOUNT) => ({
        address,
        topics: encodeEventTopics({
            abi: jawAccountAbi,
            eventName: 'GrantCreated',
            args: { module, grantId: id },
        }),
        data: encodeAbiParameters([{ type: 'uint256' }], [0n]),
    });
    const find = (...logs: object[]) =>
        findGrantId({ logs } as unknown as TransactionReceipt, { account: ACCOUNT, module, grantHash: hash });

    it('reads the id both contracts logged', () => {
        expect(find(stored(secondId), created(secondId))).toBe(secondId);
    });

    // A bundle holds the operations of other accounts too.
    it('skips the grants of others in the same transaction', () => {
        const elsewhere = module;
        const logs = [stored(grantId, elsewhere), created(grantId, elsewhere)];
        expect(find(...logs)).toBeUndefined();
        expect(find(...logs, stored(secondId), created(secondId))).toBe(secondId);
    });

    it.each([
        ['nothing', []],
        ['only the module', [stored(grantId)]],
        ['only the account', [created(grantId)]],
        ['another contract posing as the module', [stored(grantId, ACCOUNT, ACCOUNT), created(grantId)]],
        ['another grant', [stored(grantId, ACCOUNT, module, other.grant), created(grantId)]],
    ])('finds none when %s logged it', (_, logs) => {
        expect(find(...logs)).toBeUndefined();
    });

    it('reads what a bundler gives when it leaves out logs or topics', () => {
        const grant = { account: ACCOUNT, module, grantHash: hash };
        expect(findGrantId({} as TransactionReceipt, grant)).toBeUndefined();
        expect(find({ address: ACCOUNT, data: '0x' }, stored(grantId), created(grantId))).toBe(grantId);
    });
});

describe('staleInstallOfError', () => {
    const refused = encodeErrorResult({
        abi: jawAccountAbi,
        errorName: 'JawAccount_ModuleAlreadyInstalled',
        args: [1n, permissionVectors.module],
    });
    /** What viem throws for one estimate of a grant whose spender is `spender`. */
    const errorOf = async (request: () => Promise<Response>, spender: Address) => {
        const client = createBundlerClient({
            chain: baseSepolia,
            transport: http('https://bundler.test', { retryCount: 0, fetchFn: request }),
        });
        return client
            .estimateUserOperationGas({
                sender: ACCOUNT,
                nonce: 0n,
                callData: concat(['0x12345678', spender]),
                signature: '0x',
                maxFeePerGas: 1n,
                maxPriorityFeePerGas: 1n,
                entryPointAddress: entryPoint08Address,
            } as never)
            .catch((error: Error) => error);
    };
    const answer = (error: object) => async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error }), {
            headers: { 'Content-Type': 'application/json' },
        });

    it.each([
        [
            'in the message',
            'installed',
            { code: -32521, message: `UserOperation reverted during simulation with reason: ${refused}` },
        ],
        ['in the data', 'installed', { code: -32521, message: 'execution reverted', data: { revertData: refused } }],
        [
            'because the account is deployed now',
            'deployed',
            { code: -32500, message: 'AA10 sender already constructed' },
        ],
    ])('reads it from what the bundler answered, %s', async (_, reason, error) => {
        expect(staleInstallOfError(await errorOf(answer(error), zeroAddress))).toBe(reason);
    });

    // A spender made of these bytes is in the request, which viem repeats in its message.
    it('is not fooled by bytes an app chose', async () => {
        const spender = concat([slice(refused, 0, 4), `0x${'11'.repeat(16)}`]);
        for (const request of [
            answer({ code: -32500, message: 'AA21 did not pay prefund' }),
            async () => Promise.reject(new Error('network down')),
            answer({ code: -32603 }),
            answer({ code: -32500, message: `AA31 paymaster 0x${'AA10'.repeat(10)} deposit too low` }),
            async () => new Response('busy', { status: 503 }),
        ]) {
            const error = (await errorOf(request, spender)) as Error;
            expect(error.message).toContain(slice(refused, 0, 4).slice(2));
            expect(staleInstallOfError(error)).toBeUndefined();
        }
    });
});

describe('revoke', () => {
    const { module, calls, permissionIds: ids } = permissionVectors;
    const permission = { account: ACCOUNT, module, grantId: ids[0].grantId };
    const revoke = buildRevokeCall(permission);

    it('is one call of the account to itself', () => {
        expect(revoke).toEqual({ to: ACCOUNT, data: calls.revoke });
    });

    const logged = (args: { module: Address; grantId: Hex }, address = ACCOUNT) =>
        wasRevoked(
            {
                logs: [
                    {
                        address,
                        topics: encodeEventTopics({ abi: jawAccountAbi, eventName: 'GrantRevoked', args }),
                        data: '0x',
                    },
                ],
            } as unknown as TransactionReceipt,
            permission
        );

    it('counts only when the account logged this permission', () => {
        expect(logged(permission)).toBe(true);
        expect(logged({ ...permission, grantId: grants[1].ids[0].grantId })).toBe(false);
        expect(logged({ ...permission, module: ACCOUNT })).toBe(false);
        expect(logged(permission, module)).toBe(false);
        expect(wasRevoked({ logs: [] } as unknown as TransactionReceipt, permission)).toBe(false);
        expect(wasRevoked({} as TransactionReceipt, permission)).toBe(false);
        expect(wasRevoked({ logs: [{ address: ACCOUNT }] } as never, permission)).toBe(false);
    });

    describe('extraCallGas', () => {
        const v2 = { address: ACCOUNT, contractLine: 'v2' } as never;
        const uninstall = {
            to: ACCOUNT,
            data: encodeFunctionData({ abi: jawAccountAbi, functionName: 'uninstallModule', args: [1n, module, '0x'] }),
        };

        it('adds 160,000 for each revoke and uninstall', () => {
            expect(extraCallGas(v2, [revoke])).toBe(160_000n);
            expect(extraCallGas(v2, [{ to: module, value: 1n }, revoke, revoke, uninstall])).toBe(480_000n);
        });

        it('adds nothing for other calls, or for the same call to another contract', () => {
            expect(extraCallGas(v2, [])).toBe(0n);
            expect(extraCallGas(v2, [{ to: ACCOUNT, data: calls.grant }, { to: ACCOUNT }])).toBe(0n);
            expect(extraCallGas(v2, [{ ...revoke, to: module }])).toBe(0n);
        });

        it('adds nothing for a v1 account', () => {
            expect(extraCallGas({ address: ACCOUNT } as never, [revoke])).toBe(0n);
        });
    });
});

describe('buildExecuteAsCall', () => {
    const { module, calls, permissionIds: ids } = permissionVectors;
    const { account, calls: given, expected } = calls.executeAs;
    const stored = { account, module, grantId: ids[0].grantId, grant: toGrant(grants[0].grant) };
    const TOKEN = grants[0].grant.calls[0].target;
    const [A, B]: Address[] = [`0x${'aa'.repeat(20)}`, `0x${'bb'.repeat(20)}`];

    const approve = (spender: Address, amount: bigint, to = TOKEN) => ({
        to,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
    });
    /** What the module is asked to run, for a permission with these call rules. */
    const run = (batch: Array<{ to: Address; data?: Hex }>, rules: Partial<Grant['calls'][number]>[] = [{}]) => {
        const grant = {
            ...stored.grant,
            calls: rules.map((rule) => ({ ...stored.grant.calls[0], selector: '0x095ea7b3' as Hex, ...rule })),
        };
        const { args } = decodeFunctionData({
            abi: permissionModuleAbi,
            data: buildExecuteAsCall({ ...stored, grant }, batch).data,
        });
        return (args as unknown as [unknown, unknown, unknown, Hex, { target: Address; callData: Hex }[]])[4].map(
            ({ target, callData }) => ({ to: target, data: callData })
        );
    };
    afterEach(() => vi.restoreAllMocks());

    it('gives the executeAs calldata, to the module', () => {
        const batch = given.map((call) => ({ ...call, value: BigInt(call.value) }));
        expect(buildExecuteAsCall(stored, batch)).toEqual({ to: module, value: 0n, data: expected });
    });

    it('uses batch mode for one call too', () => {
        const { args } = decodeFunctionData({
            abi: permissionModuleAbi,
            data: buildExecuteAsCall(stored, [{ to: A }]).data,
        });
        expect(args![3]).toBe(`0x01${'00'.repeat(31)}`);
    });

    it('clears an approval at the end of the batch', () => {
        const use = { to: B, data: '0x12345678' as Hex };
        expect(run([approve(A, 100n), use])).toEqual([approve(A, 100n), use, approve(A, 0n)].map(checksummed));
    });

    it('clears each token and spender once, and none the batch cleared itself', () => {
        const batch = [approve(A, 1n), approve(A, 2n), approve(B, 3n), approve(B, 0n), approve(A, 4n, module)];
        const added = run(batch).slice(batch.length);
        expect(added).toEqual([approve(A, 0n), approve(A, 0n, module)].map(checksummed));
    });

    it('clears an approval made again after it was cleared', () => {
        expect(run([approve(A, 1n), approve(A, 0n), approve(A, 5n)])).toHaveLength(4);
    });

    it.each([
        ['on approve', { checker: B }],
        ['on every function of the token', { checker: B, selector: '0x32323232' as Hex }],
        ['on every contract', { checker: B, target: `0x${'32'.repeat(20)}` as Address }],
    ])('leaves the approval, and warns, when there is a checker %s', (_, rule) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(run([approve(A, 1n)], [{}, rule])).toHaveLength(1);
        expect(warn).toHaveBeenCalledOnce();
    });

    it('clears it when the checker is on another function or contract', () => {
        const rules = [{}, { checker: B, selector: '0xa9059cbb' as Hex }, { checker: B, target: A }];
        expect(run([approve(A, 1n)], rules)).toHaveLength(2);
    });

    const checksummed = ({ to, data }: { to: Address; data: Hex }) => ({ to: getAddress(to), data });
});

describe('the errors of a refused spend', () => {
    // Name and selector from `cast sig` against the contract source.
    it.each([
        ['JawPermissionModule_CallNotAllowed', '0x845c3ea9'],
        ['JawPermissionModule_SpendNotAllowed', '0x82d0e730'],
        ['JawPermissionModule_BalanceNotReadable', '0xe2bd01d4'],
        ['JawPermissionModule_OutsideGrantWindow', '0x2ca71c2d'],
        ['JawPermissionModule_GrantNotActive', '0xbcbe7332'],
        ['JawPermissionModule_GrantNotStored', '0x46cd2de7'],
        ['JawPermissionModule_NotGrantee', '0x53b1c847'],
        ['JawPermissionModule_NoCalls', '0xa1aad385'],
    ] as const)('reads %s', (errorName, selector) => {
        const abi = permissionModuleAbi.filter((item) => item.type === 'error' && item.name === errorName);
        const [{ inputs }] = abi as unknown as [{ inputs: { type: string }[] }];
        const args = inputs.map(({ type }) =>
            type === 'uint256' ? 1n : type === 'address' ? ACCOUNT : permissionVectors.grants[0].hash
        );
        const data = encodeErrorResult({ abi: permissionModuleAbi, errorName, args } as never);
        expect(data.slice(0, 10)).toBe(selector);
        expect(decodeErrorResult({ abi: permissionModuleAbi, data }).errorName).toBe(errorName);
    });
});
