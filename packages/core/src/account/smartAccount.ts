import {
    Address,
    type BaseError,
    Client,
    getAddress,
    Hash,
    Hex,
    isAddress,
    pad,
    Transport,
    Chain as ViemChain,
    formatUnits,
    http,
    createPublicClient,
    LocalAccount,
    encodeFunctionData,
    decodeFunctionData,
    decodeFunctionResult,
    defineChain,
    isAddressEqual,
} from 'viem';
import { call, getCode, getGasPrice, multicall, readContract } from 'viem/actions';
import {
    abi,
    factoryAbi,
    JustanAccountImplementation,
    toJustanAccount,
    type ToJustanAccountReturnType,
} from './toJustanAccount.js';
import { isDelegatedToImplementation } from './delegation.js';
import { type AccountRecord, accountRecordFactoryData } from './accountRecord.js';
import { waitForOperationReceipt } from './userOperationReceipt.js';
import { createPaymasterFunctions } from './paymaster.js';
import {
    BundlerClient,
    SmartAccount,
    createBundlerClient,
    createPaymasterClient,
    formatUserOperationRequest,
    getUserOperationError,
    getUserOperationHash,
    type UserOperation,
    WebAuthnAccount,
} from 'viem/account-abstraction';
import { Chain } from '../store/index.js';
import {
    arbitrum,
    arbitrumSepolia,
    avalancheFuji,
    base,
    baseSepolia,
    celo,
    celoSepolia,
    linea,
    mainnet,
    optimism,
    flare,
    polygon,
    optimismSepolia,
    sepolia,
    avalanche,
    bsc,
    ink,
    gnosis,
    arcTestnet,
    arc as arcBase,
    hyveChain as hyveChainBase,
    robinhood,
    soneium,
    unichain,
    monad,
    citrea,
    adi as adiBase,
} from 'viem/chains';
import { PERMISSIONS_MANAGER_ADDRESS, RECOVERY_MANAGER_ADDRESS, FACTORY_ADDRESS, JAW_PROXY_URL } from '../constants.js';
import { jawHttp } from '../utils/jawHttp.js';
import { standardErrors } from '../errors/errors.js';
import {
    getPermissionFromRelay,
    relayPermissionToPermission,
    encodeExecuteBatchWithPermission,
    type Permission,
} from '../rpc/permissions.js';
import { notifyReceiptReceived } from '../analytics/index.js';

export type FindOwnerIndexParams = {
    /**
     * The address of the account to get the owner index for
     */
    address: `0x${string}`;
    /**
     * The client to use to get the code and read the contract
     */
    client: Client;
    /**
     * The public key of the owner
     */
    publicKey: Hex;
};

export type BundledTransactionResult = {
    /**
     * The user operation hash
     */
    id: Hash;
    /**
     * The chain id
     */
    chainId: number;
};

/**
 * HyveChain (7847) and Arc (5042) come from viem like every other chain here,
 * with one field put back on top: neither export carries `blockTime`, so viem
 * assumes 12s and clamps the receipt poll to 4s. createClientForChain reads
 * blockTime off SUPPORTED_CHAINS to set that interval (see
 * store/chain-clients/utils.ts), so without these wrappers fast receipts
 * silently regress. Both values are measured: HyveChain alternates
 * 3s/4s blocks and Arc is flat at 500ms.
 */
const hyveChain = /*#__PURE__*/ defineChain({ ...hyveChainBase, blockTime: 3500 });
const arc = /*#__PURE__*/ defineChain({ ...arcBase, blockTime: 500 });

// viem names chain 36900 "ADI_Chain", and chain.name is what the wallet UI shows.
const adi = /*#__PURE__*/ defineChain({ ...adiBase, name: 'ADI Chain' });

/**
 * The chain lists are annotated rather than inferred on purpose. Without the
 * annotation TypeScript keeps the full literal type of every viem chain, down
 * to each explorer URL, which is not a contract we want to publish: it made the
 * api-extractor report 14988 lines, of which these four exports were 90%, and
 * any viem minor that edits chain metadata rewrote thousands of report lines on
 * a PR that changed nothing here.
 *
 * `readonly` because these are module-level constants shared by every consumer,
 * so pushing to or splicing a list would corrupt chain resolution process-wide.
 * It is shallow: the chain objects inside are typed as viem's Chain, and a field
 * such as `chain.name` or `chain.rpcUrls.default` still compiles as assignable.
 */
export const MAINNET_CHAINS: readonly ViemChain[] = [
    mainnet,
    base,
    optimism,
    arbitrum,
    linea,
    avalanche,
    bsc,
    celo,
    flare,
    polygon,
    ink,
    gnosis,
    robinhood,
    soneium,
    hyveChain,
    arc,
    unichain,
    monad,
    citrea,
    adi,
];

export const TESTNET_CHAINS: readonly ViemChain[] = [
    sepolia,
    baseSepolia,
    optimismSepolia,
    arbitrumSepolia,
    celoSepolia,
    avalancheFuji,
    arcTestnet,
];

export const SUPPORTED_CHAINS: readonly ViemChain[] = [...MAINNET_CHAINS, ...TESTNET_CHAINS];

/**
 * Get supported chains based on testnet preference.
 *
 * @param showTestnets - Whether to include testnet chains (default: false)
 * @returns Array of supported chains
 */
export function getSupportedChains(showTestnets = false): readonly ViemChain[] {
    return showTestnets ? SUPPORTED_CHAINS : MAINNET_CHAINS;
}

/**
 * Gets or creates a bundler client for a chain using lazy loading.
 * Clients are cached in the store and created only when first accessed.
 *
 * @param chain - The chain to get the bundler client for
 * @param paymasterUrlOverride - Optional paymaster URL that takes priority over chain.paymasterUrl.
 *                               Used when wallet_sendCalls includes a paymasterService capability.
 * @param paymasterContextOverride - Optional paymaster context that takes priority over chain.paymasterContext.
 *                                   Used when wallet_sendCalls includes paymaster context in capabilities.
 * @returns The bundler client for the specified chain
 * @throws Error if the chain is not supported or client creation fails
 */
export const getBundlerClient = (
    chain: Chain,
    paymasterUrlOverride?: string,
    paymasterContextOverride?: Record<string, unknown>
): BundlerClient<Transport, ViemChain> => {
    const viemChain = SUPPORTED_CHAINS.find((c) => c.id === chain.id);

    // Deliberately no `batch: { multicall: true }` here, unlike the store's client in
    // store/chain-clients/utils.ts. That option folds eth_calls that happen to be issued
    // in the same tick, and nothing on this path fans out that way: the account
    // implementation and scanOwnerIndex read through the bundler client below, and this
    // one is asked for estimateFeesPerGas/getGasPrice. scanOwnerIndex does aggregate its
    // owner reads, but it calls the multicall action outright rather than relying on the
    // scheduler, so the option would buy nothing and would add a Multicall3 hop and a
    // setTimeout(0) defer to the userOp path.
    //
    // It does still matter that `viemChain` carries the Multicall3 address, which is why
    // scanOwnerIndex reads it off the chain and falls back when it is missing: an
    // unlisted chain resolves to `undefined` here.
    const publicClient = createPublicClient({
        chain: viemChain,
        transport: jawHttp(chain.rpcUrl),
    });

    // Priority: overrides (from capabilities) > chain config (from SDK config).
    // The url decides for the pair. Resolving the two independently lets them
    // come from different sources: a caller passing only a url override, on an
    // account configured with `paymasterContext`, would send that context to the
    // other paymaster. A context belongs to the paymaster it was written for.
    const fromOverride = paymasterUrlOverride !== undefined;
    const effectivePaymasterUrl = fromOverride ? paymasterUrlOverride : chain.paymaster?.url;
    const effectivePaymasterContext = fromOverride ? paymasterContextOverride : chain.paymaster?.context;

    // If no paymaster URL, return bundler client without paymaster
    if (!effectivePaymasterUrl) {
        return createBundlerClient({
            client: publicClient,
            transport: jawHttp(chain.rpcUrl),
        });
    }

    const paymasterClient = createPaymasterClient({
        // A paymaster can be another company's server, and which dApp the user is
        // on is not theirs to learn. Ours is the only one told.
        transport: effectivePaymasterUrl.startsWith(JAW_PROXY_URL)
            ? jawHttp(effectivePaymasterUrl)
            : http(effectivePaymasterUrl),
    });

    // Use shared paymaster functions that handle gas price fetching and v0.8 gas limits
    return createBundlerClient({
        client: publicClient,
        paymaster: createPaymasterFunctions(publicClient, paymasterClient, chain.id, effectivePaymasterContext),
        transport: jawHttp(chain.rpcUrl),
    });
};

type PreparedCalls = {
    calls: Array<{ to: Address; value: bigint; data: Hex }>;
    authorization?: Awaited<ReturnType<ToJustanAccountReturnType['signAuthorization']>>;
};

/**
 * The owners a send adds to an account whose starting owners lack them, before
 * its calls. A passkey account needs none: its record holds every owner.
 * - `eip7702`: an EOA delegated to the implementation. The delegation is signed
 *   when missing, and the permissions manager, the recovery manager and the
 *   account's own address are added. The recovery manager checks an owner proof
 *   against the registered owners, and the EOA is not one until added.
 * - `localKey`: a factory account owned by a local key. Its address is computed
 *   from its starting owners with no stored record, so those can't change
 *   without moving it; the recovery manager is added instead.
 */
export type OwnerSetup = { kind: 'eip7702'; localAccount: LocalAccount } | { kind: 'localKey' };

type StateOverride = NonNullable<Parameters<typeof call>[1]['stateOverride']>;

/** The owners `calls` add to `account` through `addOwnerAddress` self-calls. */
function ownersAddedBy(calls: PreparedCalls['calls'], account: Address): Set<Address> {
    const added = new Set<Address>();
    for (const { to, data } of calls) {
        if (!isAddressEqual(to, account)) continue;
        try {
            const { functionName, args } = decodeFunctionData({ abi, data });
            if (functionName === 'addOwnerAddress') added.add(getAddress(args[0]));
        } catch {
            /* not a call this ABI knows: adds no owner */
        }
    }
    return added;
}

/**
 * `addOwnerAddress` self-calls for each of `owners` the account doesn't hold
 * yet and `calls` don't add themselves (a second add of the same owner reverts
 * the send), in the order given. The reads run in parallel. An account with no
 * code holds none, so the send that deploys it adds them all; a failed read
 * counts as not an owner, as it always has for the permissions manager.
 */
async function missingOwnerCalls(
    chain: Chain,
    account: Address,
    owners: Address[],
    calls: PreparedCalls['calls'],
    stateOverride?: StateOverride
): Promise<PreparedCalls['calls']> {
    const alreadyAdded = ownersAddedBy(calls, account);
    owners = owners.filter((owner) => !alreadyAdded.has(getAddress(owner)));
    if (owners.length === 0) return [];

    const publicClient = createPublicClient({
        chain: SUPPORTED_CHAINS.find((c) => c.id === chain.id),
        transport: jawHttp(chain.rpcUrl),
    });

    const owned = await Promise.all(
        owners.map(async (owner) => {
            try {
                const { data } = await call(publicClient, {
                    to: account,
                    data: encodeFunctionData({ abi, functionName: 'isOwnerAddress', args: [owner] }),
                    ...(stateOverride ? { stateOverride } : {}),
                });
                return data ? decodeFunctionResult({ abi, functionName: 'isOwnerAddress', data }) : false;
            } catch {
                return false;
            }
        })
    );

    return owners
        .filter((_, i) => !owned[i])
        .map((owner) => ({
            to: getAddress(account),
            value: 0n,
            data: encodeFunctionData({ abi, functionName: 'addOwnerAddress', args: [owner] }),
        }));
}

/**
 * Prepares calls for EIP-7702 execution by checking delegation status
 * and prepending owner setup if needed.
 */
async function prepareEip7702Calls(
    smartAccount: SmartAccount,
    localAccount: LocalAccount,
    calls: Array<{ to: Address; value: bigint; data: Hex }>,
    chain: Chain
): Promise<PreparedCalls> {
    // No multicall batching: the implementation read gates the delegation check,
    // which gates how the owners are read.
    const publicClient = createPublicClient({
        chain: SUPPORTED_CHAINS.find((c) => c.id === chain.id),
        transport: jawHttp(chain.rpcUrl),
    });

    const implementationAddress = await readContract(publicClient, {
        address: FACTORY_ADDRESS as Address,
        abi: factoryAbi,
        functionName: 'getImplementation',
    });

    const delegated = await isDelegatedToImplementation(publicClient, localAccount.address, implementationAddress);

    // Sign authorization if not yet delegated to our implementation
    const authorization = !delegated
        ? await (smartAccount as ToJustanAccountReturnType).signAuthorization()
        : undefined;

    // When not delegated, the owners are read against the delegation code through
    // a state override, so storage is read even if the EOA has no code yet (it
    // persists across a cleared delegation, so a re-delegated EOA may hold some).
    const ownerCalls = await missingOwnerCalls(
        chain,
        localAccount.address,
        [PERMISSIONS_MANAGER_ADDRESS, RECOVERY_MANAGER_ADDRESS, localAccount.address],
        calls,
        delegated
            ? undefined
            : [{ address: localAccount.address, code: `0xef0100${implementationAddress.slice(2)}` as Hex }]
    );

    return { calls: [...ownerCalls, ...calls], authorization };
}

/** The calls and authorization a send goes out with, after the owner setup `ownerSetup` asks for. */
async function prepareOwnerSetup(
    smartAccount: SmartAccount,
    calls: Array<{ to: Address; value: bigint; data: Hex }>,
    chain: Chain,
    ownerSetup?: OwnerSetup
): Promise<PreparedCalls> {
    if (!ownerSetup) return { calls };
    if (ownerSetup.kind === 'eip7702') {
        return prepareEip7702Calls(smartAccount, ownerSetup.localAccount, calls, chain);
    }
    const ownerCalls = await missingOwnerCalls(chain, smartAccount.address, [RECOVERY_MANAGER_ADDRESS], calls);
    return { calls: [...ownerCalls, ...calls] };
}

/**
 * Formats raw calls and applies the owner setup the account needs, if any.
 */
export async function prepareCallsForExecution(
    smartAccount: SmartAccount,
    calls: Array<{ to: Address; value?: bigint; data?: Hex }>,
    chain: Chain,
    ownerSetup?: OwnerSetup
): Promise<PreparedCalls> {
    const formatted = calls.map((call) => ({
        to: getAddress(call.to),
        value: call.value ?? 0n,
        data: (call.data ?? '0x') as Hex,
    }));

    return prepareOwnerSetup(smartAccount, formatted, chain, ownerSetup);
}

export async function sendTransaction(
    smartAccount: SmartAccount,
    calls: Array<{
        to: Address;
        value?: bigint;
        data?: Hex;
    }>,
    chain: Chain,
    paymasterUrlOverride?: string,
    paymasterContextOverride?: Record<string, unknown>,
    apiKey?: string,
    ownerSetup?: OwnerSetup
): Promise<Hash> {
    return (
        await sendTransactionForResult(
            smartAccount,
            calls,
            chain,
            paymasterUrlOverride,
            paymasterContextOverride,
            apiKey,
            ownerSetup
        )
    ).transactionHash;
}

/**
 * What `sendTransaction` does, answering also whether the operation succeeded
 * (a reverted operation lands in a transaction like a successful one) and the
 * block the transaction landed in.
 *
 * @param callGasHeadroom - Call gas to ask for on top of the bundler's estimate. The operation is
 * estimated first and sent with the estimate's call gas limit plus this; the other limits are the
 * bundler's own. For a call the bundler is known to underestimate; none when omitted.
 */
export async function sendTransactionForResult(
    smartAccount: SmartAccount,
    calls: Array<{
        to: Address;
        value?: bigint;
        data?: Hex;
    }>,
    chain: Chain,
    paymasterUrlOverride?: string,
    paymasterContextOverride?: Record<string, unknown>,
    apiKey?: string,
    ownerSetup?: OwnerSetup,
    callGasHeadroom?: bigint
): Promise<{ transactionHash: Hash; success: boolean; blockNumber: bigint }> {
    const bundlerClient = getBundlerClient(chain, paymasterUrlOverride, paymasterContextOverride);

    const { calls: finalCalls, authorization } = await prepareCallsForExecution(smartAccount, calls, chain, ownerSetup);

    // Set before the paymaster signs, so its signature covers the limit that is sent.
    const callGasLimit =
        callGasHeadroom === undefined
            ? undefined
            : (
                  await bundlerClient.estimateUserOperationGas({
                      account: smartAccount,
                      calls: finalCalls,
                      ...(authorization ? { authorization } : {}),
                  })
              ).callGasLimit + callGasHeadroom;

    const userOpHash = await bundlerClient.sendUserOperation({
        account: smartAccount,
        calls: finalCalls,
        ...(authorization ? { authorization } : {}),
        ...(callGasLimit === undefined ? {} : { callGasLimit }),
    });

    const receipt = await waitForOperationReceipt(bundlerClient, userOpHash);
    if (!receipt) {
        throw new Error(`User operation ${userOpHash} was sent but is not on chain yet`);
    }

    // Fire-and-forget notification to proxy, keyless callers included.
    notifyReceiptReceived({
        userOpHash,
        transactionHash: receipt.receipt.transactionHash,
        success: receipt.success,
        apiKey,
    });

    return {
        transactionHash: receipt.receipt.transactionHash,
        success: receipt.success,
        blockNumber: receipt.receipt.blockNumber,
    };
}

type OnUserOpSigned = (userOpHash: Hash) => void | Promise<void>;

// Three steps rather than viem's one, so the caller has the hash even when the
// answer to eth_sendUserOperation is lost after the bundler took the op.
async function submitUserOperation(
    bundlerClient: BundlerClient<Transport, ViemChain>,
    smartAccount: SmartAccount,
    chainId: number,
    calls: Array<{ to: Address; value: bigint; data: Hex }>,
    authorization: PreparedCalls['authorization'],
    onSigned?: OnUserOpSigned
): Promise<Hash> {
    // The union over entry point versions does not narrow here; viem casts the same way.
    const prepared = (await bundlerClient.prepareUserOperation({
        account: smartAccount,
        calls,
        ...(authorization ? { authorization } : {}),
    })) as UserOperation;
    const userOperation = { ...prepared, signature: await smartAccount.signUserOperation(prepared) };
    const { address, version } = smartAccount.entryPoint;
    await onSigned?.(
        getUserOperationHash({ chainId, entryPointAddress: address, entryPointVersion: version, userOperation })
    );
    // Sent as signed: viem's sendUserOperation would prepare it again when the client has an account.
    try {
        return await bundlerClient.request(
            { method: 'eth_sendUserOperation', params: [formatUserOperationRequest(userOperation), address] },
            { retryCount: 0 }
        );
    } catch (err) {
        throw getUserOperationError(err as BaseError, userOperation);
    }
}

export async function sendCalls(
    smartAccount: SmartAccount,
    calls: Array<{
        to: Address;
        value?: bigint;
        data?: Hex;
    }>,
    chain: Chain,
    paymasterUrlOverride?: string,
    paymasterContextOverride?: Record<string, unknown>,
    ownerSetup?: OwnerSetup,
    onSigned?: OnUserOpSigned
): Promise<BundledTransactionResult> {
    const bundlerClient = getBundlerClient(chain, paymasterUrlOverride, paymasterContextOverride);

    const { calls: finalCalls, authorization } = await prepareCallsForExecution(smartAccount, calls, chain, ownerSetup);

    const userOpHash = await submitUserOperation(
        bundlerClient,
        smartAccount,
        chain.id,
        finalCalls,
        authorization,
        onSigned
    );

    return {
        id: userOpHash,
        chainId: chain.id,
    };
}

/**
 * Wrap calls into the single permission-manager call a permission send executes:
 * `PERMISSIONS_MANAGER.executeBatchWithPermission(permission, calls)`.
 *
 * Exported because the ERC-20 paymaster approval has to be sized over the userOp
 * that actually goes out. The wrapper's signature verification and spend
 * accounting cost gas the raw calls do not, so sizing over the raw calls puts the
 * ceiling being approved under what the paymaster then charges. Callers build the
 * wrapper with this, size the approval over it, and hand it back to
 * `sendCallsWithPermission` as `permissionCall`, so the shape cannot drift and
 * the permission is still fetched only once.
 *
 * @param permission - The permission to execute under
 * @param calls - Array of calls to execute
 * @returns The spender-level call to the permission manager
 */
export function buildPermissionManagerCall(
    permission: Permission,
    calls: Array<{
        to: Address;
        value?: bigint;
        data?: Hex;
    }>
): { to: Address; value: bigint; data: Hex } {
    const formattedCalls = calls.map((call) => ({
        target: getAddress(call.to),
        value: call.value ?? 0n,
        data: call.data ?? ('0x' as Hex),
    }));

    return {
        to: getAddress(PERMISSIONS_MANAGER_ADDRESS),
        value: 0n,
        data: encodeExecuteBatchWithPermission(permission, formattedCalls),
    };
}

/**
 * Send multiple calls using a permission.
 * This encodes the calls and sends them through the JustaPermissionManager contract's executeBatch function.
 *
 * @param smartAccount - The smart account to send from
 * @param calls - Array of calls to execute
 * @param chain - The chain to send on
 * @param permissionId - The ID (hash) of the permission to use
 * @param apiKey - API key for fetching permission from relay
 * @param permissionCall - The already-encoded permission-manager call, when the
 *        caller built one to size the paymaster approval. Skips a second relay
 *        fetch, and guarantees the userOp that was sized is the one sent.
 * @returns The bundled transaction result with userOpHash and chainId
 */
export async function sendCallsWithPermission(
    smartAccount: SmartAccount,
    calls: Array<{
        to: Address;
        value?: bigint;
        data?: Hex;
    }>,
    chain: Chain,
    permissionId: Hex,
    apiKey: string | undefined,
    paymasterUrlOverride?: string,
    paymasterContextOverride?: Record<string, unknown>,
    ownerSetup?: OwnerSetup,
    approvalCall?: { to: Address; value?: bigint; data: Hex },
    permissionCall?: { to: Address; value: bigint; data: Hex },
    onSigned?: OnUserOpSigned
): Promise<BundledTransactionResult> {
    // A caller that sized an ERC-20 paymaster approval already built this call to
    // size it over; reuse it rather than fetching the permission a second time and
    // re-encoding, which is also what keeps the sized userOp and the sent one identical.
    const managerCall =
        permissionCall ??
        buildPermissionManagerCall(
            relayPermissionToPermission(await getPermissionFromRelay(permissionId, apiKey)),
            calls
        );

    // Build the spender-level calls: optional paymaster approval + permission manager call.
    // The approval must be at this level (not inside the permission batch) because the
    // permission manager validates each call's selector against the permission.
    const spenderCalls: Array<{ to: Address; value: bigint; data: Hex }> = [];

    if (approvalCall) {
        spenderCalls.push({
            to: approvalCall.to,
            value: approvalCall.value ?? 0n,
            data: approvalCall.data,
        });
    }

    spenderCalls.push(managerCall);

    // Owner setup (and the EIP-7702 delegation) goes at the spender level too
    const { calls: finalCalls, authorization } = await prepareOwnerSetup(smartAccount, spenderCalls, chain, ownerSetup);

    const bundlerClient = getBundlerClient(chain, paymasterUrlOverride, paymasterContextOverride);

    const userOpHash = await submitUserOperation(
        bundlerClient,
        smartAccount,
        chain.id,
        finalCalls,
        authorization,
        onSigned
    );

    return {
        id: userOpHash,
        chainId: chain.id,
    };
}

export async function estimateUserOpGas(
    smartAccount: SmartAccount,
    calls: Array<{
        to: Address;
        value?: bigint;
        data?: Hex;
    }>,
    chain: Chain,
    paymasterUrlOverride?: string
): Promise<bigint> {
    const bundlerClient = getBundlerClient(chain, paymasterUrlOverride);

    const gasEstimate = await bundlerClient.estimateUserOperationGas({
        account: smartAccount,
        calls: calls.map((call) => ({
            to: call.to,
            value: call.value ?? 0n,
            data: call.data ?? '0x',
        })),
    });

    return gasEstimate.callGasLimit + gasEstimate.preVerificationGas + gasEstimate.verificationGasLimit;
}

/**
 * Estimate gas for a user operation using a permission.
 * This estimates gas for calls routed through the JustaPermissionManager contract's executeBatch function.
 *
 * @param smartAccount - The smart account to estimate for
 * @param calls - Array of calls to execute
 * @param chain - The chain to estimate on
 * @param permissionId - The ID (hash) of the permission to use
 * @param apiKey - API key for fetching permission from relay
 * @returns The estimated gas amount
 */
export async function estimateUserOpGasWithPermission(
    smartAccount: SmartAccount,
    calls: Array<{
        to: Address;
        value?: bigint;
        data?: Hex;
    }>,
    chain: Chain,
    permissionId: Hex,
    apiKey?: string
): Promise<bigint> {
    // Built the same way the send builds it, so what is estimated stays the shape
    // that goes out.
    const permissionCall = buildPermissionManagerCall(
        relayPermissionToPermission(await getPermissionFromRelay(permissionId, apiKey)),
        calls
    );

    const bundlerClient = getBundlerClient(chain);

    const gasEstimate = await bundlerClient.estimateUserOperationGas({
        account: smartAccount,
        calls: [permissionCall],
    });

    return gasEstimate.callGasLimit + gasEstimate.preVerificationGas + gasEstimate.verificationGasLimit;
}

/**
 * @param record - The account's stored record. When given, its address,
 * factory and createAccount calldata are used as they are, and nothing is
 * derived; `account` only signs.
 */
export async function createSmartAccount(
    account: WebAuthnAccount | LocalAccount,
    bundlerClient: JustanAccountImplementation['client'],
    record?: AccountRecord
): Promise<SmartAccount> {
    if (record) {
        const ownerBytes: Hex = account.type === 'webAuthn' ? account.publicKey : pad(account.address);
        const ownerIndex = await findOwnerIndex({
            address: record.address,
            client: bundlerClient,
            publicKey: ownerBytes,
        });

        return await toJustanAccount({
            client: bundlerClient,
            owners: [account, PERMISSIONS_MANAGER_ADDRESS],
            ownerIndex,
            address: record.address,
            factoryAddress: record.factory,
            factoryData: accountRecordFactoryData(record),
        });
    }

    // First create a temporary smart account to get the predicted address
    const tempSmartAccount = await toJustanAccount({
        client: bundlerClient,
        owners: [account, PERMISSIONS_MANAGER_ADDRESS],
    });

    // Get the predicted smart account address
    const smartAccountAddress = await tempSmartAccount.getAddress();

    // Determine the owner bytes to search for based on account type
    // WebAuthn accounts use publicKey, LocalAccounts use padded address
    const ownerBytes: Hex = account.type === 'webAuthn' ? account.publicKey : pad(account.address);

    // Find the actual owner index for this account
    const ownerIndex = await findOwnerIndex({
        address: smartAccountAddress,
        client: bundlerClient,
        publicKey: ownerBytes,
    });

    // Create the smart account with the correct owner index
    return await toJustanAccount({
        client: bundlerClient,
        owners: [account, PERMISSIONS_MANAGER_ADDRESS],
        ownerIndex,
    });
}

/**
 * Owner slots read per aggregate.
 *
 * The scan is bounded by `nextOwnerIndex`, which is a value an account we were
 * handed reports about itself: `resolveSmartAccount` takes the address straight
 * off `from`/`options.address`, so a dapp picks it. Building the whole scan up
 * front would let that number decide how much we allocate, and a window keeps
 * both the allocation and the request body bounded no matter what comes back.
 *
 * 256 is sized off the request rather than picked round: one window encodes to
 * roughly 112 KB of JSON-RPC body, and it covers any account anyone has in one
 * request.
 */
const OWNER_SCAN_WINDOW = 256;

/**
 * Scan the owner slots of an account for `publicKey`, lowest index first.
 *
 * Bounded by `nextOwnerIndex`, not by `ownerCount`. `MultiOwnable` derives the
 * count as `nextOwnerIndex - removedOwnersCount` and never reuses or compacts a
 * removed slot, so after any removal the highest owners sit past the count.
 * Removed slots read back empty and simply do not match, which is a `delete` on
 * the `s_ownerAtIndex` mapping (MultiOwnable.sol:304) rather than a revert, so
 * the aggregate below can run with `allowFailure: false`.
 *
 * Reads a window at a time, aggregated where the chain has Multicall3. An
 * account that has rotated owners often has far more slots than live owners, and
 * this runs on every signing path, so the sequential read it replaces cost one
 * round-trip per slot.
 *
 * @returns the index of the owner, or undefined if it holds none.
 */
async function scanOwnerIndex({ address, client, publicKey }: FindOwnerIndexParams): Promise<number | undefined> {
    const nextOwnerIndex = await readContract(client, {
        address,
        abi,
        functionName: 'nextOwnerIndex',
    });

    const slots = Number(nextOwnerIndex);
    const formatted = formatPublicKey(publicKey).toLowerCase();

    // Multicall3 is not deployed everywhere, and getBundlerClient builds its
    // public client from `SUPPORTED_CHAINS.find(...)`, which is undefined for a
    // chain the SDK does not know. Rather than turn an unknown chain into a
    // failure, fall back to the sequential read below.
    const multicallAddress = client.chain?.contracts?.multicall3?.address;

    for (let start = 0; start < slots; start += OWNER_SCAN_WINDOW) {
        const length = Math.min(OWNER_SCAN_WINDOW, slots - start);
        const contracts = Array.from(
            { length },
            (_, i) =>
                ({
                    address,
                    abi,
                    functionName: 'ownerAtIndex',
                    args: [BigInt(start + i)],
                }) as const
        );

        if (multicallAddress) {
            const owners = await multicall(client, {
                contracts,
                allowFailure: false,
                multicallAddress,
                // viem chunks by calldata size, 1024 bytes by default, and one
                // `ownerAtIndex` call is 36 of them, so left alone it would send
                // a full window as ten requests. The window is already the
                // bound, so send it as one.
                batchSize: 0,
            });

            const hit = owners.findIndex((owner) => owner.toLowerCase() === formatted);
            if (hit !== -1) {
                return start + hit;
            }
            continue;
        }

        for (const [i, contract] of contracts.entries()) {
            const owner = await readContract(client, contract);

            if (owner.toLowerCase() === formatted) {
                return start + i;
            }
        }
    }

    return undefined;
}

export async function findOwnerIndex({ address, client, publicKey }: FindOwnerIndexParams): Promise<number> {
    const code = await getCode(client, {
        address,
    });

    // If no code deployed, return 0
    if (!code) {
        return 0;
    }

    // Deliberately not wrapped in a try/catch. The `!code` guard above is what
    // the old catch was really covering, and everything that reaches here is a
    // live RPC failure. Swallowing one and returning 0 wraps the signature for
    // whoever holds slot 0, which the account rejects on chain with an opaque
    // revert. Letting it propagate makes it a diagnosable error at the call site.
    return (await scanOwnerIndex({ address, client, publicKey })) ?? 0;
}

/**
 * Formats 20 byte addresses to 32 byte public keys. Contract uses 32 byte keys for owners.
 * @param publicKey - The public key to format
 * @returns The formatted public key
 */
export function formatPublicKey(publicKey: Hex): Hex {
    if (isAddress(publicKey)) {
        return pad(publicKey);
    }
    return publicKey;
}

/**
 * Create a temporary SmartAccount instance for signing on behalf of a different account.
 * Verifies the signer is a registered owner on the target account.
 */
export async function createSmartAccountForAddress(
    targetAddress: Address,
    account: WebAuthnAccount | LocalAccount,
    bundlerClient: JustanAccountImplementation['client']
): Promise<SmartAccount> {
    const ownerBytes: Hex = account.type === 'webAuthn' ? account.publicKey : account.address;

    const code = await getCode(bundlerClient, { address: targetAddress });
    if (!code) {
        throw standardErrors.rpc.invalidParams(`Account ${targetAddress} is not deployed`);
    }

    const ownerIndex = await scanOwnerIndex({
        address: targetAddress,
        client: bundlerClient,
        publicKey: ownerBytes,
    });

    if (ownerIndex === undefined) {
        throw standardErrors.rpc.invalidParams(`Signer is not an owner on account ${targetAddress}`);
    }

    return await toJustanAccount({
        client: bundlerClient,
        owners: [account, PERMISSIONS_MANAGER_ADDRESS],
        ownerIndex,
        address: targetAddress,
    });
}

export async function createSmartAccountEip7702(
    localAccount: LocalAccount,
    bundlerClient: JustanAccountImplementation['client']
): Promise<SmartAccount> {
    return await toJustanAccount({
        client: bundlerClient,
        owners: [localAccount, PERMISSIONS_MANAGER_ADDRESS],
        eip7702Account: localAccount,
    });
}

export async function calculateGas(chain: Chain, gas: bigint, paymasterUrlOverride?: string): Promise<string> {
    const bundlerClient = getBundlerClient(chain, paymasterUrlOverride);
    const gasPrice = await getGasPrice(bundlerClient);
    const result = formatUnits(gas * gasPrice, 18);
    return result;
}
