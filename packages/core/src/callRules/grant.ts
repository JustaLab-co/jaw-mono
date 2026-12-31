import { encodeFunctionData, getAddress, type Address, type Hex } from 'viem';

import { CALL_RULES_ADDRESS } from '../constants.js';
import { standardErrors } from '../errors/errors.js';
import { isHexString, isRecord } from '../rpc/paramUtils.js';
import { predictRuleChecker, validateRule } from './rule.js';

const GRANT_METHOD = 'wallet_grantPermissions';

const CALL_RULES_ABI = [
    {
        type: 'function',
        name: 'create',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'rule', type: 'bytes' }],
        outputs: [{ name: 'checker', type: 'address' }],
    },
] as const;

/**
 * A call's `rule`, checked, with the checker it makes. Refused with -32602 when the rule is not hex
 * bytes, when CallRules would refuse it, or when the call's `checker` is some other address: the
 * batch makes the checker for the rule, so a permission naming anything else would approve a
 * contract the batch never made. Undefined when the call has no rule.
 */
export function optionalCallRule(call: unknown, index: number): { rule: Hex; checker: Address } | undefined {
    const { rule, checker } = (isRecord(call) ? call : {}) as { rule?: unknown; checker?: unknown };
    if (rule === undefined || rule === null) return undefined;

    const field = `permissions.calls[${index}].rule`;
    if (!isHexString(rule) || rule.length % 2 !== 0) {
        throw standardErrors.rpc.invalidParams(`${GRANT_METHOD}: ${field} must be hex bytes`);
    }
    const lower = rule.toLowerCase() as Hex;
    const result = validateRule(lower);
    if (!result.valid) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field} is not a rule CallRules accepts (invalid at byte ${result.at})`
        );
    }
    const predicted = predictRuleChecker(lower);
    if (checker !== undefined && checker !== null) {
        if (typeof checker !== 'string' || checker.toLowerCase() !== predicted.toLowerCase()) {
            throw standardErrors.rpc.invalidParams(
                `${GRANT_METHOD}: ${field} makes the checker ${predicted}, so permissions.calls[${index}].checker must be that address or left out`
            );
        }
    }
    return { rule: lower, checker: getAddress(predicted) };
}

/**
 * Refuses a grant that carries a rule on a chain where CallRules is not deployed: there
 * `create(rule)` would succeed and make nothing, and the `approve` naming the rule's checker would
 * revert with `CheckerHasNoCode` after the user signed. Read from the chain, so CallRules works on
 * a new chain as soon as it is deployed there. Code at CALL_RULES_ADDRESS can only be CallRules,
 * since the address comes from its init code through CREATE2.
 *
 * @param getCode Reads the code at an address on the grant's chain.
 * @throws -32602 when there is no code there; -32603 when the code can't be read, since nothing
 * then says the rule's checker can be made.
 */
export async function assertCallRulesDeployed(
    chainId: number,
    getCode: (address: Address) => Promise<Hex | undefined>
): Promise<void> {
    let code: Hex | undefined;
    try {
        code = await getCode(CALL_RULES_ADDRESS);
    } catch (cause) {
        throw standardErrors.rpc.internal({
            message: `${GRANT_METHOD}: could not check that call rules are available on chain ${chainId}: ${
                cause instanceof Error ? cause.message : String(cause)
            }`,
        });
    }
    if (!code || code === '0x') {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: call rules are not available on chain ${chainId}: CallRules is not deployed there`
        );
    }
}

/**
 * The `CallRules.create(rule)` calls a grant puts ahead of `approve`, one per distinct rule, in the
 * order the calls first name them. Added whether or not the checker exists: for one that does,
 * `create` checks the rule and the code there and returns it for about 10.6k gas, which saves a
 * read per rule before every grant. Anything else at the rule's address makes it revert, and the
 * whole grant with it.
 *
 * Hosts estimate the grant's fee over `[prefund?, ...ruleCreateCalls(permissions), approve]`,
 * the batch that is sent: an `approve` that names a checker with no code yet fails estimation. With
 * `feeRefill` that is `ruleCreateCalls` over the calls of both permissions, then both approvals.
 *
 * @throws -32602 for a call whose rule is not hex bytes, is refused by CallRules, or makes a checker other than the one the call names.
 */
export function ruleCreateCalls(permissions: { calls?: readonly unknown[] }): Array<{ to: Address; data: Hex }> {
    const seen = new Set<string>();
    const creates: Array<{ to: Address; data: Hex }> = [];
    (permissions.calls ?? []).forEach((call, index) => {
        const checked = optionalCallRule(call, index);
        if (!checked || seen.has(checked.rule)) return;
        seen.add(checked.rule);
        creates.push({
            to: CALL_RULES_ADDRESS,
            data: encodeFunctionData({ abi: CALL_RULES_ABI, functionName: 'create', args: [checked.rule] }),
        });
    });
    return creates;
}
