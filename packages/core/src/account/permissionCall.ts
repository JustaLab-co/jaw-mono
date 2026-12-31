import type { Address, Hex } from 'viem';
import type { Permission } from '../rpc/permissions.js';
import { buildPermissionManagerCall } from './smartAccount.js';

/**
 * The one call that spends through a permission. The send, the gas estimate and the ERC-20 fee
 * estimate all build it here, so what is sized is what goes out.
 */
export function buildPermissionCall(
    permission: Permission,
    calls: Array<{ to: Address; value?: bigint; data?: Hex }>
): { to: Address; value: bigint; data: Hex } {
    return buildPermissionManagerCall(permission, calls);
}
