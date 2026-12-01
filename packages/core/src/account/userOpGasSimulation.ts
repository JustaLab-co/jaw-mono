import { Address, Client, Hex, encodeFunctionData, erc20Abi, hexToBigInt, size } from 'viem';
import { readContract, simulateBlocks } from 'viem/actions';
import {
    entryPoint08Abi,
    getInitCode,
    toPackedUserOperation,
    type SmartAccount,
    type UserOperation,
} from 'viem/account-abstraction';
import { abi as accountAbi } from './toJustanAccount.js';

/** Gas actually consumed by the userOp phases, measured via eth_simulateV1. */
export interface MeasuredUserOpGas {
    verificationGasUsed: bigint;
    executionGasUsed: bigint;
}

const senderCreatorAbi = [
    {
        type: 'function',
        name: 'createSender',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'initCode', type: 'bytes' }],
        outputs: [{ name: 'sender', type: 'address' }],
    },
] as const;

// Any hash works: the stub signature fails the full (gas-representative) WebAuthn check regardless.
const DUMMY_USER_OP_HASH = `0x${'11'.repeat(32)}` as Hex;

/**
 * Transaction intrinsic gas (21k + calldata). eth_simulateV1 bills it per call;
 * the EntryPoint covers it once via preVerificationGas, so each measured phase
 * subtracts it. Un-floored (pre-EIP-7623) so it can never over-subtract.
 */
export function intrinsicGas(data: Hex): bigint {
    const body = data.slice(2);
    let calldataGas = 0n;
    for (let i = 0; i < body.length; i += 2) {
        calldataGas += body.slice(i, i + 2) === '00' ? 4n : 16n;
    }
    return 21_000n + calldataGas;
}

/** One call of an eth_simulateV1 block. */
export interface SimulatedCall {
    account: Address;
    to: Address;
    data: Hex;
}

/**
 * The userOp's state changes as the EntryPoint makes them, so the AA sender
 * guards pass: the deploy through SenderCreator.createSender when the account is
 * undeployed, then the callData. A caller places its own calls around them.
 */
export async function entryPointReplay(
    client: Client,
    entryPointAddress: Address,
    userOp: Pick<UserOperation<'0.8'>, 'sender' | 'factory' | 'factoryData' | 'callData'>
): Promise<{ deploy?: SimulatedCall; execute: SimulatedCall }> {
    const execute = { account: entryPointAddress, to: userOp.sender, data: userOp.callData };
    if (!userOp.factory) return { execute };

    const senderCreator = await readContract(client, {
        address: entryPointAddress,
        abi: entryPoint08Abi,
        functionName: 'senderCreator',
    });
    const deploy = {
        account: entryPointAddress,
        to: senderCreator,
        data: encodeFunctionData({
            abi: senderCreatorAbi,
            functionName: 'createSender',
            args: [getInitCode(userOp)],
        }),
    };
    return { deploy, execute };
}

// Below this a phase did no real work (sender looked codeless) — not representative.
const MIN_PHASE_GAS = 1_000n;

/**
 * Measures the userOp's real gas by replaying its phases in one eth_simulateV1
 * batch, each call made from the EntryPoint so the AA sender guards pass:
 * optional deploy via SenderCreator.createSender (undeployed accounts; gas counts
 * as verification, matching EntryPoint billing), validateUserOp with the stub
 * signature, then the callData verbatim. Per-call intrinsic gas is subtracted.
 *
 * Best-effort: returns null (caller falls back to the gas limits) on any revert,
 * sanity-floor breach, or RPC error. Pass a client with bounded retries/timeout.
 */
export async function simulateUserOpGasUsage(
    client: Client,
    userOp: UserOperation<'0.8'>,
    entryPointAddress: Address
): Promise<MeasuredUserOpGas | null> {
    try {
        const packed = toPackedUserOperation(userOp);
        const validateData = encodeFunctionData({
            abi: accountAbi,
            functionName: 'validateUserOp',
            args: [packed, DUMMY_USER_OP_HASH, 0n],
        });

        const { deploy: deployCall, execute } = await entryPointReplay(client, entryPointAddress, userOp);

        const [block] = await simulateBlocks(client, {
            blocks: [
                {
                    calls: [
                        ...(deployCall ? [deployCall] : []),
                        { account: entryPointAddress, to: userOp.sender, data: validateData },
                        execute,
                    ],
                },
            ],
        });

        // JustanAccount doesn't revert on a bad signature — any failure is a genuine revert.
        if (block.calls.some((call) => call.status !== 'success')) return null;

        const [validation, execution] = block.calls.slice(deployCall ? 1 : 0);
        let verificationGasUsed = validation.gasUsed - intrinsicGas(validateData);
        if (deployCall) verificationGasUsed += block.calls[0].gasUsed - intrinsicGas(deployCall.data);
        const executionGasUsed = execution.gasUsed - intrinsicGas(userOp.callData);
        if (verificationGasUsed < MIN_PHASE_GAS || executionGasUsed < MIN_PHASE_GAS) return null;

        return { verificationGasUsed, executionGasUsed };
    } catch {
        return null;
    }
}

// How viem marks the first userOp of an EIP-7702 account, in place of a factory.
const EIP7702_FACTORIES = ['0x7702', '0x7702000000000000000000000000000000000000'];

/**
 * Each token's `balanceOf(sender)` once the account's calls have run, in one
 * eth_simulateV1 block after the EntryPoint replay.
 *
 * Best-effort: the map is empty when the replay reverts, the RPC fails, the
 * EntryPoint is not v0.8, or the sender is a 7702 account not yet delegated,
 * whose deploy the replay cannot make. A token whose read fails or answers
 * anything but one word, as a codeless address does, is left out.
 */
export async function balancesAfterCalls(
    client: Client,
    account: SmartAccount,
    calls: Array<{ to: Address; value: bigint; data: Hex }>,
    tokens: Address[]
): Promise<Map<Address, bigint>> {
    const balances = new Map<Address, bigint>();
    try {
        if (account.entryPoint.version !== '0.8') return balances;
        // No factory once the account has code, which a delegated 7702 account has.
        const factoryArgs = await account.getFactoryArgs();
        if (factoryArgs.factory && EIP7702_FACTORIES.includes(factoryArgs.factory)) return balances;

        const { deploy, execute } = await entryPointReplay(client, account.entryPoint.address, {
            sender: account.address,
            ...factoryArgs,
            callData: await account.encodeCalls(calls),
        });
        const replay = deploy ? [deploy, execute] : [execute];
        // Raw data, decoded here: viem decodes every call of the block at once, so
        // one token answering garbage would lose the reads of all the others.
        const balanceOf = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
        const reads = tokens.map((token) => ({ to: token, data: balanceOf }));

        const [block] = await simulateBlocks(client, { blocks: [{ calls: [...replay, ...reads] }] });
        if (block.calls.slice(0, replay.length).some((call) => call.status !== 'success')) return balances;

        block.calls.slice(replay.length).forEach((call, i) => {
            if (call.status === 'success' && size(call.data) === 32) balances.set(tokens[i], hexToBigInt(call.data));
        });
        return balances;
    } catch {
        return new Map();
    }
}
