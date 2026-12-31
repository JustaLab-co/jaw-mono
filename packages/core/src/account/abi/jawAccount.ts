import { parseAbi, parseAbiParameters, zeroHash, type Hex } from 'viem';

export const jawAccountAbi = parseAbi([
    'function execute(bytes32 mode, bytes executionCalldata) payable',
    'function installModule(uint256 moduleTypeId, address module, bytes initData) payable',
    'function uninstallModule(uint256 moduleTypeId, address module, bytes deInitData) payable',
    'function isModuleInstalled(uint256 moduleTypeId, address module, bytes additionalContext) view returns (bool)',
    'function grant(address module, bytes grantData) returns (bytes32 grantId)',
    'function revoke(address module, bytes32 grantId)',
    'function revokeAllGrants()',
    'function isGrantActive(address module, bytes32 grantId) view returns (bool)',
    'event GrantCreated(address indexed module, bytes32 indexed grantId, uint256 epoch)',
    'event GrantRevoked(address indexed module, bytes32 indexed grantId)',
    'error JawAccount_ExecuteError(uint256 index, bytes returnData)',
    'error JawAccount_RecoveryModuleAlreadyInstalled(address current)',
    'error JawAccount_ModuleAlreadyInstalled(uint256 moduleTypeId, address module)',
    'error JawAccount_NotSessionValidator(address module)',
    'error JawAccount_InsufficientGasForCallback()',
    'error JawAccount_Denied(address target)',
]);

/** The v2 account factory. */
export const jawAccountFactoryAbi = parseAbi([
    'function createAccount(bytes[] initialOwners, uint256 index, address upgradeTo, bytes upgradeData) payable returns (address)',
    'function getAddress(bytes[] initialOwners, uint256 index) view returns (address)',
    'function initCodeHash() view returns (bytes32)',
]);

/** ERC-7579 execution modes: one packed call, or an array of `EXECUTIONS`. Both revert when a call fails. */
export const MODE_SINGLE: Hex = zeroHash;
export const MODE_BATCH: Hex = `0x01${'00'.repeat(31)}`;
export const EXECUTIONS = parseAbiParameters('(address target, uint256 value, bytes callData)[]');
