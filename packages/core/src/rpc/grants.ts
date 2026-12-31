import {
    encodeAbiParameters,
    getAbiItem,
    keccak256,
    zeroAddress,
    type Address,
    type ContractFunctionArgs,
    type Hex,
} from 'viem';
import { permissionModuleAbi } from '../account/abi/permissionModule.js';
import { permissionToContractFormat, type Permission } from './permissions.js';

/** The v2 permission struct, as the contract takes it. */
export type Grant = ContractFunctionArgs<typeof permissionModuleAbi, 'pure', 'hashGrant'>[0];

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
