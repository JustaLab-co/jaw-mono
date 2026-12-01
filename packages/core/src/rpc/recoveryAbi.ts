/**
 * The ABIs of the recovery contracts, as `jaw-recovery` @ 7058c23 compiles
 * them (`out/JustaRecoveryManager.sol/JustaRecoveryManager.json` and
 * `out/SignatureRecoveryProvider.sol/SignatureRecoveryProvider.json`).
 * recovery.fixtures.test.ts checks every selector against the contracts'.
 */

const ADMIN_OP_COMPONENTS = [
    { name: 'opType', type: 'uint8' },
    { name: 'data', type: 'bytes' },
] as const;

const RECOVERY_COMPONENTS = [
    { name: 'provider', type: 'address' },
    { name: 'commitment', type: 'bytes' },
    { name: 'delay', type: 'uint32' },
] as const;

/** EIP-5267 `eip712Domain()`. Both contracts answer fields 0x0b: name, version and verifyingContract, no chainId. */
const EIP712_DOMAIN_OUTPUTS = [
    { name: 'fields', type: 'bytes1' },
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
    { name: 'salt', type: 'bytes32' },
    { name: 'extensions', type: 'uint256[]' },
] as const;

/**
 * ABI for the JustaRecoveryManager contract: every function, event and custom
 * error it declares, including the `Reentrancy()` error it inherits, so a
 * revert decodes by name.
 */
export const RECOVERY_MANAGER_ABI = [
    {
        type: 'function',
        name: 'addRecovery',
        stateMutability: 'nonpayable',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'provider', type: 'address' },
            { name: 'commitment', type: 'bytes' },
            { name: 'delay', type: 'uint32' },
        ],
        outputs: [{ name: 'recoveryId', type: 'bytes32' }],
    },
    {
        type: 'function',
        name: 'ADMIN_OP_TYPEHASH',
        stateMutability: 'view',
        inputs: [],
        outputs: [{ name: '', type: 'bytes32' }],
    },
    {
        type: 'function',
        name: 'cancelRecoveryRequest',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'requestId', type: 'bytes32' }],
        outputs: [],
    },
    {
        type: 'function',
        name: 'computeRecoveryId',
        stateMutability: 'pure',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'provider', type: 'address' },
            { name: 'commitment', type: 'bytes' },
        ],
        outputs: [{ name: '', type: 'bytes32' }],
    },
    { type: 'function', name: 'eip712Domain', stateMutability: 'view', inputs: [], outputs: EIP712_DOMAIN_OUTPUTS },
    {
        type: 'function',
        name: 'executeRecoveryAdmin',
        stateMutability: 'nonpayable',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'ops', type: 'tuple[]', components: ADMIN_OP_COMPONENTS },
            { name: 'salt', type: 'bytes32' },
            { name: 'expiry', type: 'uint256' },
            { name: 'ownerBytes', type: 'bytes' },
            { name: 'proof', type: 'bytes' },
        ],
        outputs: [],
    },
    {
        type: 'function',
        name: 'executeRecoveryRequest',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'requestId', type: 'bytes32' }],
        outputs: [],
    },
    {
        type: 'function',
        name: 'getRecoveries',
        stateMutability: 'view',
        inputs: [{ name: 'account', type: 'address' }],
        outputs: [{ name: 'recoveries', type: 'tuple[]', components: RECOVERY_COMPONENTS }],
    },
    {
        type: 'function',
        name: 'getRecovery',
        stateMutability: 'view',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'recoveryId', type: 'bytes32' },
        ],
        outputs: [{ name: '', type: 'tuple', components: RECOVERY_COMPONENTS }],
    },
    {
        type: 'function',
        name: 'hasRecovery',
        stateMutability: 'view',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'recoveryId', type: 'bytes32' },
        ],
        outputs: [{ name: '', type: 'bool' }],
    },
    {
        type: 'function',
        name: 'isAdminSaltUsed',
        stateMutability: 'view',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'salt', type: 'bytes32' },
        ],
        outputs: [{ name: '', type: 'bool' }],
    },
    {
        type: 'function',
        name: 'isSaltUsed',
        stateMutability: 'view',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'salt', type: 'bytes32' },
        ],
        outputs: [{ name: '', type: 'bool' }],
    },
    {
        type: 'function',
        name: 'RECOVERY_ADMIN_TYPEHASH',
        stateMutability: 'view',
        inputs: [],
        outputs: [{ name: '', type: 'bytes32' }],
    },
    {
        type: 'function',
        name: 'recoveryAdminDigest',
        stateMutability: 'view',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'ops', type: 'tuple[]', components: ADMIN_OP_COMPONENTS },
            { name: 'salt', type: 'bytes32' },
            { name: 'expiry', type: 'uint256' },
        ],
        outputs: [{ name: '', type: 'bytes32' }],
    },
    {
        type: 'function',
        name: 'recoveryCount',
        stateMutability: 'view',
        inputs: [{ name: 'account', type: 'address' }],
        outputs: [{ name: '', type: 'uint256' }],
    },
    {
        type: 'function',
        name: 'recoveryRequest',
        stateMutability: 'view',
        inputs: [{ name: 'requestId', type: 'bytes32' }],
        outputs: [
            {
                name: '',
                type: 'tuple',
                components: [
                    { name: 'account', type: 'address' },
                    { name: 'executeAt', type: 'uint64' },
                    { name: 'subject', type: 'bytes' },
                ],
            },
        ],
    },
    {
        type: 'function',
        name: 'recoveryThreshold',
        stateMutability: 'view',
        inputs: [{ name: 'account', type: 'address' }],
        outputs: [{ name: '', type: 'uint256' }],
    },
    {
        type: 'function',
        name: 'removeRecovery',
        stateMutability: 'nonpayable',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'recoveryId', type: 'bytes32' },
        ],
        outputs: [],
    },
    {
        type: 'function',
        name: 'requestRecovery',
        stateMutability: 'nonpayable',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'subject', type: 'bytes' },
            { name: 'salt', type: 'bytes32' },
            { name: 'expiry', type: 'uint256' },
            {
                name: 'approvals',
                type: 'tuple[]',
                components: [
                    { name: 'recoveryId', type: 'bytes32' },
                    { name: 'proof', type: 'bytes' },
                ],
            },
        ],
        outputs: [{ name: 'requestId', type: 'bytes32' }],
    },
    {
        type: 'function',
        name: 'setRecoveryThreshold',
        stateMutability: 'nonpayable',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'threshold', type: 'uint256' },
        ],
        outputs: [],
    },
    {
        type: 'event',
        name: 'RecoveryAdded',
        inputs: [
            { name: 'account', type: 'address', indexed: true },
            { name: 'delay', type: 'uint32', indexed: false },
            { name: 'recoveryId', type: 'bytes32', indexed: true },
        ],
    },
    {
        type: 'event',
        name: 'RecoveryAdminExecuted',
        inputs: [
            { name: 'account', type: 'address', indexed: true },
            { name: 'salt', type: 'bytes32', indexed: false },
            { name: 'opsCount', type: 'uint256', indexed: false },
        ],
    },
    {
        type: 'event',
        name: 'RecoveryRemoved',
        inputs: [
            { name: 'account', type: 'address', indexed: true },
            { name: 'recoveryId', type: 'bytes32', indexed: true },
        ],
    },
    {
        type: 'event',
        name: 'RecoveryRequestCancelled',
        inputs: [
            { name: 'account', type: 'address', indexed: true },
            { name: 'requestId', type: 'bytes32', indexed: true },
        ],
    },
    {
        type: 'event',
        name: 'RecoveryRequested',
        inputs: [
            { name: 'account', type: 'address', indexed: true },
            { name: 'requestId', type: 'bytes32', indexed: true },
            { name: 'recoveryIds', type: 'bytes32[]', indexed: false },
            { name: 'subject', type: 'bytes', indexed: false },
            { name: 'executeAt', type: 'uint64', indexed: false },
        ],
    },
    {
        type: 'event',
        name: 'RecoveryRequestExecuted',
        inputs: [
            { name: 'account', type: 'address', indexed: true },
            { name: 'requestId', type: 'bytes32', indexed: true },
            { name: 'subject', type: 'bytes', indexed: false },
        ],
    },
    {
        type: 'event',
        name: 'RecoveryThresholdChanged',
        inputs: [
            { name: 'account', type: 'address', indexed: true },
            { name: 'oldThreshold', type: 'uint256', indexed: false },
            { name: 'newThreshold', type: 'uint256', indexed: false },
        ],
    },
    { type: 'error', name: 'JustaRecoveryManager_AccountHasNoCode', inputs: [{ name: 'account', type: 'address' }] },
    {
        type: 'error',
        name: 'JustaRecoveryManager_DuplicateRecovery',
        inputs: [{ name: 'recoveryId', type: 'bytes32' }],
    },
    { type: 'error', name: 'JustaRecoveryManager_EmptyAdminOps', inputs: [] },
    { type: 'error', name: 'JustaRecoveryManager_EmptyCommitment', inputs: [] },
    { type: 'error', name: 'JustaRecoveryManager_InvalidAdminOp', inputs: [{ name: 'opType', type: 'uint8' }] },
    {
        type: 'error',
        name: 'JustaRecoveryManager_InvalidApprovalCount',
        inputs: [
            { name: 'submitted', type: 'uint256' },
            { name: 'required', type: 'uint256' },
        ],
    },
    { type: 'error', name: 'JustaRecoveryManager_InvalidOwnerProof', inputs: [] },
    {
        type: 'error',
        name: 'JustaRecoveryManager_InvalidProviderResponse',
        inputs: [{ name: 'provider', type: 'address' }],
    },
    { type: 'error', name: 'JustaRecoveryManager_InvalidSubject', inputs: [{ name: 'subject', type: 'bytes' }] },
    { type: 'error', name: 'JustaRecoveryManager_InvalidSubjectLength', inputs: [{ name: 'length', type: 'uint256' }] },
    {
        type: 'error',
        name: 'JustaRecoveryManager_InvalidThreshold',
        inputs: [
            { name: 'requested', type: 'uint256' },
            { name: 'recoveryCount', type: 'uint256' },
        ],
    },
    {
        type: 'error',
        name: 'JustaRecoveryManager_ManagerNotAccountOwner',
        inputs: [{ name: 'account', type: 'address' }],
    },
    {
        type: 'error',
        name: 'JustaRecoveryManager_NotAccount',
        inputs: [
            { name: 'caller', type: 'address' },
            { name: 'account', type: 'address' },
        ],
    },
    { type: 'error', name: 'JustaRecoveryManager_ProofsExpired', inputs: [{ name: 'expiry', type: 'uint256' }] },
    {
        type: 'error',
        name: 'JustaRecoveryManager_ProviderNotContract',
        inputs: [{ name: 'provider', type: 'address' }],
    },
    {
        type: 'error',
        name: 'JustaRecoveryManager_RecoveryAlreadyAdded',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'recoveryId', type: 'bytes32' },
        ],
    },
    {
        type: 'error',
        name: 'JustaRecoveryManager_RecoveryNotRegistered',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'recoveryId', type: 'bytes32' },
        ],
    },
    {
        type: 'error',
        name: 'JustaRecoveryManager_RemovalBelowThreshold',
        inputs: [
            { name: 'newCount', type: 'uint256' },
            { name: 'threshold', type: 'uint256' },
        ],
    },
    { type: 'error', name: 'JustaRecoveryManager_RequestNotPending', inputs: [{ name: 'requestId', type: 'bytes32' }] },
    {
        type: 'error',
        name: 'JustaRecoveryManager_RequestNotReady',
        inputs: [
            { name: 'requestId', type: 'bytes32' },
            { name: 'executeAt', type: 'uint64' },
        ],
    },
    {
        type: 'error',
        name: 'JustaRecoveryManager_SaltAlreadyUsed',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'salt', type: 'bytes32' },
        ],
    },
    {
        type: 'error',
        name: 'JustaRecoveryManager_SignerNotAccountOwner',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'ownerBytes', type: 'bytes' },
        ],
    },
    { type: 'error', name: 'JustaRecoveryManager_SubjectAlreadyOwner', inputs: [{ name: 'subject', type: 'bytes' }] },
    { type: 'error', name: 'JustaRecoveryManager_ZeroProvider', inputs: [] },
    { type: 'error', name: 'Reentrancy', inputs: [] },
] as const;

/**
 * ABI for the SignatureRecoveryProvider contract: every function and custom
 * error it declares. `verify` returns its own selector when a proof holds.
 */
export const SIGNATURE_RECOVERY_PROVIDER_ABI = [
    { type: 'function', name: 'eip712Domain', stateMutability: 'view', inputs: [], outputs: EIP712_DOMAIN_OUTPUTS },
    {
        type: 'function',
        name: 'RECOVER_TYPEHASH',
        stateMutability: 'view',
        inputs: [],
        outputs: [{ name: '', type: 'bytes32' }],
    },
    {
        type: 'function',
        name: 'recoverDigest',
        stateMutability: 'view',
        inputs: [
            { name: 'manager', type: 'address' },
            { name: 'account', type: 'address' },
            { name: 'subject', type: 'bytes' },
            { name: 'salt', type: 'bytes32' },
            { name: 'expiry', type: 'uint256' },
        ],
        outputs: [{ name: '', type: 'bytes32' }],
    },
    {
        type: 'function',
        name: 'verify',
        stateMutability: 'nonpayable',
        inputs: [
            { name: 'account', type: 'address' },
            { name: 'subject', type: 'bytes' },
            { name: 'salt', type: 'bytes32' },
            { name: 'expiry', type: 'uint256' },
            { name: 'commitment', type: 'bytes' },
            { name: 'proof', type: 'bytes' },
        ],
        outputs: [{ name: 'magicValue', type: 'bytes4' }],
    },
    { type: 'error', name: 'SignatureRecoveryProvider_InvalidCommitment', inputs: [] },
    { type: 'error', name: 'SignatureRecoveryProvider_InvalidSignature', inputs: [] },
] as const;
