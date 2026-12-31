import {
    BaseError,
    concat,
    decodeAbiParameters,
    decodeFunctionData,
    encodeAbiParameters,
    encodeFunctionData,
    encodePacked,
    numberToHex,
    size,
    slice,
    type Address,
    type Hex,
    type LocalAccount,
} from 'viem';
import { readContract } from 'viem/actions';
import {
    entryPoint08Abi,
    entryPoint08Address,
    getUserOperationTypedData,
    toSmartAccount,
    type WebAuthnAccount,
} from 'viem/account-abstraction';
import { EXECUTIONS, jawAccountAbi, MODE_BATCH, MODE_SINGLE } from './abi/jawAccount.js';
import { accountRecordFactoryData, type AccountRecord } from './accountRecord.js';
import type { JawSmartAccount } from './contracts.js';
import {
    signTypedData,
    WEBAUTHN_STUB_SIGNATURE,
    wrapSignature,
    type JustanAccountImplementation,
} from './toJustanAccount.js';

const entryPoint = { abi: entryPoint08Abi, address: entryPoint08Address, version: '0.8' } as const;

export type ToJawAccountParameters = {
    client: JustanAccountImplementation['client'];
    owner: LocalAccount | WebAuthnAccount;
    /** The owner's index on the owner validator. 0 for the owner the account was created with. */
    ownerIndex: number;
    ownerValidator: Address;
    /** What the account is deployed from. */
    record: AccountRecord;
};

/** The `execute` calldata for `calls`: single mode for one call, batch mode for more. */
export function encodeExecute(calls: readonly { to: Address; value?: bigint; data?: Hex }[]): Hex {
    if (calls.length === 0) throw new BaseError('An operation needs at least one call.');
    if (calls.length === 1) {
        const [{ to, value = 0n, data = '0x' }] = calls;
        return encodeFunctionData({
            abi: jawAccountAbi,
            functionName: 'execute',
            args: [MODE_SINGLE, encodePacked(['address', 'uint256', 'bytes'], [to, value, data])],
        });
    }
    const executions = calls.map(({ to, value = 0n, data = '0x' }) => ({ target: to, value, callData: data }));
    return encodeFunctionData({
        abi: jawAccountAbi,
        functionName: 'execute',
        args: [MODE_BATCH, encodeAbiParameters(EXECUTIONS, [executions])],
    });
}

/** A v2 account as viem's `SmartAccount`: it deploys with its first operation, and signs with one owner. */
export async function toJawAccount(parameters: ToJawAccountParameters): Promise<JawSmartAccount> {
    const { client, owner, ownerIndex, ownerValidator, record } = parameters;
    const { address } = record;

    return toSmartAccount({
        client,
        entryPoint,
        extend: { contractLine: 'v2' as const },

        async encodeCalls(calls) {
            return encodeExecute(calls);
        },

        async decodeCalls(data) {
            const { functionName, args } = decodeFunctionData({ abi: jawAccountAbi, data });
            if (functionName !== 'execute') throw new BaseError(`Unable to decode calls for "${functionName}".`);
            const [mode, execution] = args;
            if (mode === MODE_SINGLE) {
                // address (20 bytes), value (32), then the call's data. viem cannot slice past the end.
                const callData = size(execution) > 52 ? slice(execution, 52) : '0x';
                return [{ to: slice(execution, 0, 20), value: BigInt(slice(execution, 20, 52)), data: callData }];
            }
            if (mode === MODE_BATCH) {
                const [executions] = decodeAbiParameters(EXECUTIONS, execution);
                return executions.map(({ target, value, callData }) => ({ to: target, value, data: callData }));
            }
            throw new BaseError(`Unsupported execution mode ${mode}.`);
        },

        async getAddress() {
            return address;
        },

        async getFactoryArgs() {
            return { factory: record.factory, factoryData: accountRecordFactoryData(record) };
        },

        /** The account reads the validator from the nonce key: its 20 bytes, then 4 left for the caller's key. */
        async getNonce(parameters) {
            const lane = (parameters?.key ?? BigInt(Date.now())) & 0xffffffffn;
            return readContract(client, {
                address: entryPoint.address,
                abi: entryPoint.abi,
                functionName: 'getNonce',
                args: [address, (BigInt(ownerValidator) << 32n) | lane],
            });
        },

        async getStubSignature() {
            // The v1 stub names owner 0. The validator reads the owner it names, so the estimate needs ours.
            const index = numberToHex(ownerIndex, { size: 32 });
            return concat([slice(WEBAUTHN_STUB_SIGNATURE, 0, 32), index, slice(WEBAUTHN_STUB_SIGNATURE, 64)]);
        },

        // Message signatures name the validator and use the v2 domain. They are ENGR-1913.
        async signMessage() {
            throw new BaseError('A v2 account cannot sign messages yet.');
        },

        async signTypedData() {
            throw new BaseError('A v2 account cannot sign typed data yet.');
        },

        /** The same hash as v1, and no validator address in front: the nonce already names it. */
        async signUserOperation({ chainId = client.chain!.id, ...userOperation }) {
            const typedData = getUserOperationTypedData({
                chainId,
                entryPointAddress: entryPoint.address,
                userOperation: { ...userOperation, sender: address },
            });
            return wrapSignature({ ownerIndex, signature: await signTypedData({ typedData, owner }) });
        },
    });
}
