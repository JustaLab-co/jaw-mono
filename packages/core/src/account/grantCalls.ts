import type { Address, Hex } from 'viem';
import { ruleCreateCalls } from '../callRules/grant.js';
import { buildGrantPermissionCall, feeRefillPermissions, type PermissionsDetail } from '../rpc/permissions.js';
import { spenderPrefundCall, type GrantPermissionsOptions } from './spenderPrefund.js';

/**
 * The calls a grant sends, in order: the prefund, a `CallRules.create` per distinct rule of both
 * permissions, the approval asked for and the one for network fees. `Account.grantPermissions` sends
 * these and hosts estimate the fee over them. A paymaster's token approval is not included, and the
 * salt and start of each approval are made again when it is sent.
 *
 * @throws -32602 for a rule or a `feeRefill` the grant refuses.
 */
export function buildGrantCalls(
    account: Address,
    spender: Address,
    expiry: number,
    permissions: PermissionsDetail,
    options: Pick<GrantPermissionsOptions, 'prefund' | 'feeRefill'> = {}
): Array<{ to: Address; value?: bigint; data: Hex }> {
    const granted = [permissions];
    if (options.feeRefill != null) granted.push(feeRefillPermissions(spender, permissions, options.feeRefill));

    const approvals = granted.map((each) => buildGrantPermissionCall(account, spender, expiry, each));
    const creates = ruleCreateCalls({ calls: granted.flatMap((each) => each.calls ?? []) });
    return [...(options.prefund ? [spenderPrefundCall(options.prefund)] : []), ...creates, ...approvals];
}
