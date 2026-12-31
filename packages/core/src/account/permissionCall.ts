import type { Address, Hex } from 'viem';
import { buildExecuteAsCall, type StoredGrant } from '../rpc/grants.js';
import type { Permission } from '../rpc/permissions.js';
import { buildPermissionManagerCall } from './smartAccount.js';

const isStoredGrant = (permission: Permission | StoredGrant): permission is StoredGrant =>
    (permission as Partial<StoredGrant> | undefined)?.grant !== undefined;

/**
 * The one call that spends through a permission. The send, the gas estimate and the ERC-20 fee
 * estimate all build it here, so what is sized is what goes out. The permission picks the contract,
 * not the spender's account: either version can spend a permission of the other.
 */
export function buildPermissionCall(
    permission: Permission | StoredGrant,
    calls: Array<{ to: Address; value?: bigint; data?: Hex }>
): { to: Address; value: bigint; data: Hex } {
    return isStoredGrant(permission)
        ? buildExecuteAsCall(permission, calls)
        : buildPermissionManagerCall(permission, calls);
}
