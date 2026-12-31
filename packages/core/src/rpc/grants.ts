import {
    BaseError,
    RpcRequestError,
    decodeFunctionData,
    encodeAbiParameters,
    encodeFunctionData,
    erc20Abi,
    getAbiItem,
    getAddress,
    hexToBigInt,
    isAddressEqual,
    keccak256,
    maxUint160,
    parseEventLogs,
    toFunctionSelector,
    zeroAddress,
    type Address,
    type ContractFunctionArgs,
    type Hex,
    type TransactionReceipt,
} from 'viem';
import { entryPoint08Abi, entryPoint08Address, type BundlerClient, type SmartAccount } from 'viem/account-abstraction';
import { jawAccountAbi, MODE_BATCH } from '../account/abi/jawAccount.js';
import { isV2Account } from '../account/contracts.js';
import { permissionModuleAbi } from '../account/abi/permissionModule.js';
import { standardErrors } from '../errors/errors.js';
import { ANY_FN_SEL, ANY_TARGET, permissionToContractFormat, type Permission } from './permissions.js';

/** The v2 permission struct, as the contract takes it. */
export type Grant = ContractFunctionArgs<typeof permissionModuleAbi, 'pure', 'hashGrant'>[0];

type Call = { to: Address; data: Hex };

/** A v1 `Permission` as a v2 grant to a spender address. Units and `year` are converted as for v1. */
export function toAccountGrant(permission: Permission): Grant {
    const { spender, start, end, calls, spends } = permissionToContractFormat(permission);
    return {
        verifier: zeroAddress,
        grantee: encodeAbiParameters([{ type: 'address' }], [spender]),
        start,
        end,
        calls,
        spends,
        // The spender pays its own gas, so neither applies to it.
        feePaymasters: [],
        payments: [],
    };
}

const { inputs: GRANT } = getAbiItem({ abi: permissionModuleAbi, name: 'hashGrant' });

export const encodeGrant = (grant: Grant): Hex => encodeAbiParameters(GRANT, [grant]);

export const hashGrant = (grant: Grant): Hex => keccak256(encodeGrant(grant));

/** The contract's own id. `grantNonce` counts the account's grants, so the same grant twice has two ids. */
export const grantIdOf = (grantNonce: bigint, grantHash: Hex): Hex =>
    keccak256(encodeAbiParameters([{ type: 'uint64' }, { type: 'bytes32' }], [grantNonce, grantHash]));

/** The id apps and the relay use. Two users can have the same grant id: it has no chain or account in it. */
export const permissionIdV2 = (p: { chainId: number; module: Address; account: Address; grantId: Hex }): Hex =>
    keccak256(
        encodeAbiParameters(
            [{ type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'bytes32' }],
            [BigInt(p.chainId), p.module, p.account, p.grantId]
        )
    );

/** How far past `from` a grant's counter can be. Another device can grant between the read and the send. */
const GRANT_NONCE_WINDOW = 64n;

/** The counter a grant id was made with, or undefined when it is not one of the next 64 from `from`. */
export function findGrantNonce(grantId: Hex, grantHash: Hex, from: bigint): bigint | undefined {
    const wanted = grantId.toLowerCase();
    for (let nonce = from; nonce < from + GRANT_NONCE_WINDOW; nonce++) {
        if (grantIdOf(nonce, grantHash) === wanted) return nonce;
    }
    return undefined;
}

/** Refuses what the contracts would, plus an end in the past, before the user is asked to sign. */
export function checkAccountGrant(grant: Grant, account: Address, module: Address, now: number): void {
    const refuse = (reason: string) => {
        throw standardErrors.rpc.invalidParams(`wallet_grantPermissions: ${reason}`);
    };
    const own = (address: Address) => [account, module, entryPoint08Address].some((a) => isAddressEqual(address, a));

    if (hexToBigInt(grant.grantee) === 0n) refuse('spender must not be the zero address');
    if (grant.end <= grant.start || grant.end <= now) refuse('expiry must be in the future');
    if (grant.calls.length === 0) refuse('permissions.calls must have at least one call');
    grant.calls.forEach(({ target, selector, checker }, i) => {
        const at = `permissions.calls[${i}]`;
        if (isAddressEqual(target, zeroAddress)) refuse(`${at}.target must not be the zero address`);
        if (hexToBigInt(selector) === 0n) refuse(`${at}.selector must not be zero`);
        if (own(target)) refuse(`${at}.target must not be the account, its module or the EntryPoint`);
        if (own(checker)) refuse(`${at}.checker must not be the account, its module or the EntryPoint`);
    });
    const seen = new Set<string>();
    grant.spends.forEach(({ token, allowance, unit, multiplier }, i) => {
        const at = `permissions.spends[${i}]`;
        if (isAddressEqual(token, zeroAddress)) refuse(`${at}.token must not be the zero address`);
        if (allowance <= 0n || allowance > maxUint160) refuse(`${at}.allowance is out of range`);
        if (multiplier < 1 || multiplier > 65_535) refuse(`${at}.multiplier is out of range`);
        const key = [token.toLowerCase(), allowance, unit, multiplier].join();
        if (seen.has(key)) refuse(`${at} is the same as an earlier one`);
        seen.add(key);
    });
}

/** The call the account makes to itself. Its module has to be installed first (`permissionInstalls`). */
export function buildGrantCall(p: { account: Address; module: Address; grant: Grant }): Call {
    return {
        to: p.account,
        data: encodeFunctionData({
            abi: jawAccountAbi,
            functionName: 'grant',
            args: [p.module, encodeGrant(p.grant)],
        }),
    };
}

/** viem types the logs and topics as always there, but passes on what a bundler leaves out. */
const readableLogs = (receipt: TransactionReceipt) => (receipt.logs ?? []).filter((log) => log.topics);

/**
 * The id of the grant a receipt holds, or undefined when it holds none. Never guessed from the
 * counter: another device can grant in between. Both the module and the account have to log it.
 */
export function findGrantId(
    receipt: TransactionReceipt,
    p: { account: Address; module: Address; grantHash: Hex }
): Hex | undefined {
    const logs = readableLogs(receipt);
    const created = new Set(
        parseEventLogs({ abi: jawAccountAbi, eventName: 'GrantCreated', logs })
            .filter((log) => isAddressEqual(log.address, p.account) && isAddressEqual(log.args.module, p.module))
            .map((log) => log.args.grantId)
    );
    return parseEventLogs({ abi: permissionModuleAbi, eventName: 'GrantStored', logs }).find(
        ({ address, args }) =>
            isAddressEqual(address, p.module) &&
            isAddressEqual(args.account, p.account) &&
            hashGrant(args.grant) === p.grantHash &&
            created.has(args.grantId)
    )?.args.grantId;
}

/**
 * Why a grant was refused when another operation changed the account after we looked: the account is
 * `deployed` now, or the permission module is `installed` now, or it is `gone`.
 */
export type StaleInstall = 'deployed' | 'installed' | 'gone';

const STALE_INSTALLS = (
    [
        ['installed', 'JawAccount_ModuleAlreadyInstalled(uint256,address)'],
        ['gone', 'JawAccount_NotSessionValidator(address)'],
        ['gone', 'JawPermissionModule_NotInstalled(address)'],
    ] as const
).map(([reason, signature]) => ({ reason, selector: toFunctionSelector(signature).slice(2) }));

const staleInstallIn = (answer: string): StaleInstall | undefined =>
    STALE_INSTALLS.find(({ selector }) => answer.includes(selector))?.reason;

/**
 * From a send that threw. AA10 says the account is deployed now. Only from what the bundler
 * answered: viem's messages repeat the request, where an app chooses some of the bytes, and with no
 * answer the operation may be on its way.
 */
export function staleInstallOfError(error: unknown): StaleInstall | undefined {
    const answer = error instanceof BaseError && error.walk((e) => e instanceof RpcRequestError);
    if (!(answer instanceof RpcRequestError)) return undefined;
    // As a word: an address in the message can hold the same four characters.
    if (/\bAA10\b/.test(answer.details)) return 'deployed';
    return staleInstallIn(`${answer.details} ${JSON.stringify(answer.data)}`);
}

/**
 * The receipt with the logs of one operation only: a bundle can hold others of the same account.
 * An operation's logs end with its `UserOperationEvent`. None are left when that is not there.
 */
export function operationReceipt(receipt: TransactionReceipt, userOpHash: Hex): TransactionReceipt {
    const logs = readableLogs(receipt);
    const ends = logs.map((log) => {
        if (!isAddressEqual(log.address, entryPoint08Address)) return undefined;
        const [event] = parseEventLogs({ abi: entryPoint08Abi, eventName: 'UserOperationEvent', logs: [log] });
        return event?.args.userOpHash;
    });
    const end = ends.indexOf(userOpHash);
    const start = ends.slice(0, Math.max(end, 0)).reduce((last, hash, i) => (hash ? i + 1 : last), 0);
    return { ...receipt, logs: end === -1 ? [] : logs.slice(start, end + 1) };
}

/** From an operation that is on chain and failed. */
export function staleInstallOfReceipt(receipt: TransactionReceipt, account: Address): StaleInstall | undefined {
    const reverted = parseEventLogs({
        abi: entryPoint08Abi,
        eventName: 'UserOperationRevertReason',
        logs: readableLogs(receipt),
    }).filter(
        ({ address, args }) => isAddressEqual(address, entryPoint08Address) && isAddressEqual(args.sender, account)
    );
    return staleInstallIn(reverted.map(({ args }) => args.revertReason).join());
}

export function buildRevokeCall(p: { account: Address; module: Address; grantId: Hex }): Call {
    return {
        to: p.account,
        data: encodeFunctionData({ abi: jawAccountAbi, functionName: 'revoke', args: [p.module, p.grantId] }),
    };
}

/** Whether the account logged the revoke. An operation can be on chain and still have failed. */
export function wasRevoked(
    receipt: TransactionReceipt,
    p: { account: Address; module: Address; grantId: Hex }
): boolean {
    return parseEventLogs({ abi: jawAccountAbi, eventName: 'GrantRevoked', logs: readableLogs(receipt) }).some(
        ({ address, args }) =>
            isAddressEqual(address, p.account) &&
            isAddressEqual(args.module, p.module) &&
            args.grantId === p.grantId.toLowerCase()
    );
}

/**
 * What a revoke or an uninstall gets on top of the estimate. The account tells the module, and
 * reverts with less than 111,587 gas left at that point. An estimate can come out under it: the
 * operation is then on chain, and the permission still active.
 */
const CALLBACK_GAS = 160_000n;
const CALLBACK_SELECTORS = ['revoke(address,bytes32)', 'uninstallModule(uint256,address,bytes)'].map((signature) =>
    toFunctionSelector(signature)
);

type SizedCall = { to: Address; value?: bigint; data?: Hex };

/** Gas to add to an estimate of `calls`. Zero for a v1 account, whose permission manager has no callback. */
export function extraCallGas(account: SmartAccount, calls: readonly SizedCall[]): bigint {
    if (!isV2Account(account)) return 0n;
    const callbacks = calls.filter(
        ({ to, data = '0x' }) =>
            isAddressEqual(to, account.address) && CALLBACK_SELECTORS.includes(data.slice(0, 10).toLowerCase() as Hex)
    );
    return BigInt(callbacks.length) * CALLBACK_GAS;
}

/** The `callGasLimit` to send `calls` with, or nothing when the bundler's own estimate will do. */
export async function callGasFor(
    bundlerClient: BundlerClient,
    account: SmartAccount,
    calls: readonly SizedCall[]
): Promise<{ callGasLimit?: bigint }> {
    const extra = extraCallGas(account, calls);
    if (extra === 0n) return {};
    // With the paymaster's stub only. viem would also ask for its final data, here with a gas limit of
    // 0, and a paymaster that runs the calls refuses that. As `getPaymasterData` alone, viem asks once.
    const { paymaster } = bundlerClient;
    const stub = typeof paymaster === 'object' ? paymaster.getPaymasterStubData : undefined;
    const { callGasLimit } = await bundlerClient.estimateUserOperationGas({
        account,
        calls,
        ...(stub ? { paymaster: { getPaymasterData: stub } } : {}),
    });
    return { callGasLimit: callGasLimit + extra };
}

/** A v2 permission as it is spent: the module checks `grant` against the hash the account stored under `grantId`. */
export type StoredGrant = { account: Address; module: Address; grantId: Hex; grant: Grant };

/** The one call a spender's account makes to run `calls` as the account that granted. */
export function buildExecuteAsCall(
    { account, module, grantId, grant }: StoredGrant,
    calls: readonly SizedCall[]
): { to: Address; value: bigint; data: Hex } {
    const batch: SizedCall[] = [...calls, ...clearingCalls(grant, calls)];
    const executions = batch.map(({ to, value = 0n, data = '0x' }) => ({
        target: getAddress(to),
        value,
        callData: data,
    }));
    return {
        to: getAddress(module),
        value: 0n,
        data: encodeFunctionData({
            abi: permissionModuleAbi,
            functionName: 'executeAs',
            // The module takes batch mode only, also for one call.
            args: [account, grantId, grant, MODE_BATCH, executions],
        }),
    };
}

const APPROVE = toFunctionSelector('approve(address,uint256)');

/**
 * `approve(spender, 0)` for each approval the batch leaves standing. The v1 manager resets them
 * itself. The v2 module does not, and what is left would stay spendable after the permission ends.
 */
function clearingCalls(grant: Grant, calls: readonly SizedCall[]): Call[] {
    const standing = new Map<string, Call>();
    for (const { to, data = '0x' } of calls) {
        if (data.slice(0, 10).toLowerCase() !== APPROVE) continue;
        const [spender, amount] = decodeFunctionData({ abi: erc20Abi, data }).args as [Address, bigint];
        const key = `${to}:${spender}`.toLowerCase();
        standing.delete(key);
        if (amount === 0n) continue;
        const args = [spender, 0n] as const;
        standing.set(key, { to, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args }) });
    }
    return [...standing.values()].filter(({ to }) => {
        const checked = grant.calls.some(
            ({ target, selector, checker }) =>
                (isAddressEqual(target, to) || isAddressEqual(target, ANY_TARGET)) &&
                [APPROVE, ANY_FN_SEL].includes(selector.toLowerCase() as Hex) &&
                !isAddressEqual(checker, zeroAddress)
        );
        // A checker may refuse a zero amount, and one refused call reverts the batch.
        if (checked) console.warn(`The approval on ${to} stays after this batch: its permission has a checker.`);
        return !checked;
    });
}
