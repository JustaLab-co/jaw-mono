import { parseAbi } from 'viem';

/** The v2 permission module. An account keeps its grants itself, through this module. */
export const permissionModuleAbi = parseAbi([
    'struct CallPermission { address target; bytes4 selector; address checker; }',
    'struct SpendLimit { address token; uint160 allowance; uint8 unit; uint16 multiplier; }',
    'struct PaymentLimit { address token; uint160 cap; uint16 count; uint8 unit; uint16 multiplier; uint8 standard; }',
    'struct Execution { address target; uint256 value; bytes callData; }',
    'struct PeriodSpend { uint48 periodStart; uint160 spent; }',
    'struct Grant { address verifier; bytes grantee; uint48 start; uint48 end; CallPermission[] calls; SpendLimit[] spends; address[] feePaymasters; PaymentLimit[] payments; }',
    'function executeAs(address account, bytes32 grantId, Grant grant, bytes32 mode, Execution[] calls) returns (bytes[])',
    'function spendOf(address account, bytes32 grantId, uint256 spendIndex) view returns (PeriodSpend)',
    'function hashGrant(Grant grant) pure returns (bytes32)',
    'function grantNonceOf(address account) view returns (uint64)',
    'event GrantStored(address indexed account, bytes32 indexed grantId, Grant grant)',
    // Granting
    'error JawPermissionModule_NotInstalled(address account)',
    'error JawPermissionModule_InvalidGrantee()',
    'error JawPermissionModule_InvalidTimeWindow(uint256 start, uint256 end)',
    'error JawPermissionModule_EmptyGrant()',
    'error JawPermissionModule_ZeroTarget()',
    'error JawPermissionModule_ZeroSelector()',
    'error JawPermissionModule_CannotTargetAccountOrModule(address target)',
    'error JawPermissionModule_CheckerHasNoCode(address checker)',
    'error JawPermissionModule_ZeroToken()',
    'error JawPermissionModule_ZeroAllowance()',
    'error JawPermissionModule_ZeroMultiplier()',
    'error JawPermissionModule_DuplicateSpendLimit()',
    // Spending
    'error JawPermissionModule_GrantNotStored(address account, bytes32 grantId)',
    'error JawPermissionModule_GrantNotActive(address account, bytes32 grantId)',
    'error JawPermissionModule_NotGrantee(address caller)',
    'error JawPermissionModule_OutsideGrantWindow(uint256 start, uint256 end)',
    'error JawPermissionModule_UnsupportedExecutionMode(bytes32 mode)',
    'error JawPermissionModule_NoCalls()',
    'error JawPermissionModule_CallNotAllowed()',
    'error JawPermissionModule_SpendNotAllowed()',
    'error JawPermissionModule_BalanceNotReadable(address token)',
]);
