/** A v2 account's optional modules. Each is installed by the first action that needs it, in the same operation. */
import {
    BaseError,
    ContractFunctionRevertedError,
    encodeAbiParameters,
    encodeFunctionData,
    getAddress,
    isAddressEqual,
    keccak256,
    parseAbiParameters,
    size,
    slice,
    stringToHex,
    type Address,
    type Client,
    type Hex,
} from 'viem';
import { getCode, readContract, simulateContract } from 'viem/actions';
import { jawAccountAbi } from './abi/jawAccount.js';
import { isOwnerBytes } from './accountRecord.js';
import { recoveryModuleAbi } from './abi/recoveryModule.js';

export type ModuleCall = { to: Address; data: Hex };

export const MODULE_TYPE_VALIDATOR = 1n;
export const MODULE_TYPE_EXECUTOR = 2n;
export const MODULE_TYPE_RECOVERY = BigInt(keccak256(stringToHex('jaw.module.recovery')));

const RECOVERY_INIT = parseAbiParameters(
    '(address verifier, bytes signer, uint32 delay)[] guardians, uint256 threshold'
);

const installCall = (account: Address, type: bigint, module: Address, initData: Hex): ModuleCall => ({
    to: account,
    data: encodeFunctionData({ abi: jawAccountAbi, functionName: 'installModule', args: [type, module, initData] }),
});

/** Nothing is installed on an account with no code. */
export async function isModuleInstalled(
    client: Client,
    account: Address,
    type: bigint,
    module: Address,
    blockNumber?: bigint
): Promise<boolean> {
    if (!(await getCode(client, { address: account, blockNumber }))) return false;
    return readContract(client, {
        address: account,
        abi: jawAccountAbi,
        functionName: 'isModuleInstalled',
        args: [type, module, '0x'],
        blockNumber,
    });
}

/** Ends every grant of the account. */
export const REVOKE_ALL = encodeFunctionData({ abi: jawAccountAbi, functionName: 'revokeAllGrants' });

/**
 * What a grant needs in front of it: nothing once the module is both a validator and an executor.
 * If the owner uninstalled it, the new grant is their approval to have it again, but not to have
 * the old permissions again. Uninstalling the validator ends those. Uninstalling only the executor
 * stops them until it is back, so all grants are revoked first. The account has no narrower way: a
 * session key's grant, which needs no executor, ends too. The SDK makes none of those. Callers can
 * look for `REVOKE_ALL` in these calls before they send.
 */
export async function permissionInstalls(client: Client, account: Address, module: Address): Promise<ModuleCall[]> {
    const install = (type: bigint) => installCall(account, type, module, '0x');
    const [validator, executor] = await Promise.all([
        isModuleInstalled(client, account, MODULE_TYPE_VALIDATOR, module),
        isModuleInstalled(client, account, MODULE_TYPE_EXECUTOR, module),
    ]);
    return [
        ...(validator ? [] : [install(MODULE_TYPE_VALIDATOR)]),
        ...(validator && !executor ? [{ to: account, data: REVOKE_ALL }] : []),
        ...(executor ? [] : [install(MODULE_TYPE_EXECUTOR)]),
    ];
}

export type Guardian = {
    /** The owner validator that checks the guardian's signature. */
    verifier: Address;
    /**
     * A passkey's 64-byte public key, or the address of a plain key padded to 32 bytes. Not a smart
     * account: the verifier only recovers a key and never asks a contract, so it could not approve.
     */
    signer: Hex;
    /** Seconds between a request this guardian approves and the recovery. */
    delay: number;
};

const isDelegated = (code: Hex) => /^0xef0100[0-9a-f]{40}$/i.test(code);

/** Refuses a guardian the verifier could never accept a signature of. The module itself takes any. */
async function checkGuardian(client: Client, account: Address, { signer }: Guardian): Promise<void> {
    if (!isOwnerBytes(signer)) {
        throw new Error('A guardian must be a 64-byte public key or an address padded to 32 bytes');
    }
    if (size(signer) === 64) return;
    // Another smart account that is not deployed on this chain has no code yet and cannot be told apart.
    const address = getAddress(slice(signer, 12));
    const code = await getCode(client, { address });
    if (isAddressEqual(address, account) || (code && !isDelegated(code))) {
        throw new Error(
            `The guardian ${address} is a smart account, which cannot approve a recovery. Use a plain key.`
        );
    }
}

/**
 * Whether the install works. False when the module is there after all, because the node that said it
 * is not was behind. Throws when the account has another one: it holds one, and has no getter for it.
 */
async function canInstallRecovery(client: Client, account: Address, module: Address, initData: Hex): Promise<boolean> {
    if (!(await getCode(client, { address: account }))) return true;
    const args = [MODULE_TYPE_RECOVERY, module, initData] as const;
    try {
        const functionName = 'installModule';
        await simulateContract(client, { account, address: account, abi: jawAccountAbi, functionName, args });
        return true;
    } catch (error) {
        const revert = error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError);
        const data = revert instanceof ContractFunctionRevertedError ? revert.data : undefined;
        if (data?.errorName !== 'JawAccount_RecoveryModuleAlreadyInstalled') throw error;
        const [current] = data.args as [Address];
        if (isAddressEqual(current, module)) return false;
        throw new Error(`The account uses another recovery module, ${current}. Uninstall that one first.`);
    }
}

/**
 * The calls that add guardians, all for one operation. When the account has no recovery it is one
 * install that holds them all, with a threshold of 1, which is what the module sets for a first
 * guardian. Pass every guardian of the operation at once: a second install would revert.
 */
export async function buildAddGuardianCalls(
    client: Client,
    account: Address,
    module: Address,
    guardians: readonly Guardian[]
): Promise<ModuleCall[]> {
    if (guardians.length === 0) throw new Error('There is no guardian to add');
    await Promise.all(guardians.map((guardian) => checkGuardian(client, account, guardian)));
    const initData = encodeAbiParameters(RECOVERY_INIT, [guardians, 1n]);
    const isMissing = !(await isModuleInstalled(client, account, MODULE_TYPE_RECOVERY, module));
    if (isMissing && (await canInstallRecovery(client, account, module, initData))) {
        return [installCall(account, MODULE_TYPE_RECOVERY, module, initData)];
    }
    return guardians.map((guardian) => ({
        to: module,
        data: encodeFunctionData({ abi: recoveryModuleAbi, functionName: 'addGuardian', args: [guardian] }),
    }));
}
