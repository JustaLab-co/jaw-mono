/**  Constants **/
export {
    JAW_BASE_URL,
    JAW_RPC_URL,
    JAW_PAYMASTER_URL,
    jawPaymasterUrl,
    JAW_WALLET_ICON,
    JAW_WALLET_NAME,
    JAW_WALLET_ID,
    JAW_WALLET_RDNS,
    PERMISSIONS_MANAGER_ADDRESS,
    RECOVERY_MANAGER_ADDRESS,
    SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
} from './constants.js';

/**  SDK Info **/
export { SDK_VERSION, SDK_NAME } from './sdk-info.js';

/** SDK exports **/
export { create, JAW, type CreateJAWSDKOptions } from './sdk/index.js';

/** Transport layer (keys communication) **/
export { Communicator, type CommunicatorOptions } from './communicator/index.js';

/**  RPC types and utilities **/
export {
    // Capability types
    type SignInWithEthereumCapabilityRequest,
    type SignInWithEthereumCapabilityResponse,
    type SubnameTextRecordCapabilityRequest,
    type SubnameTextRecordCapabilityResponse,
    // Wallet connect types
    type WalletConnectCapabilities,
    type WalletConnectRequest,
    type WalletConnectResponse,
    // Viem RPC types
    type ViemRPCParams,
    type ViemRPCReturnType,
    // Permission types (used with Account.grantPermissions/revokePermission)
    type Permission,
    type SpendPeriod,
    type SpendPermissionDetail,
    type CallPermissionDetail,
    type PermissionsDetail,
    type PaymasterServiceCapability,
    type RequestCapabilities,
    type WalletGrantPermissionsRequest,
    type WalletGrantPermissionsResponse,
    type WalletGetPermissionsResponse,
    type WalletRevokePermissionsRequest,
    type RevokePermissionApiResponse,
    // Permission utilities for UI (fetching permission details without Account instance)
    type StorePermissionApiResponse,
    getPermissionFromRelay,
    // The note a grant carries, as a host shows and stores it
    normalizePermissionNote,
    // Permission call builders (for gas estimation)
    buildGrantPermissionCall,
    buildRevokePermissionCall,
    // RPC handlers
    handleGetAssetsRequest,
    handleGetCallsHistoryRequest,
    handleGetPermissionsRequest,
    handleGetCapabilitiesRequest,
    peekCapabilities,
    clearCapabilitiesCache,
    type CapabilitiesResult,
    type ChainCapabilities,
    type ChainMetadataCapability,
    type RecoveryCapability,
    // Permission selector constants
    ANY_TARGET,
    ANY_FN_SEL,
    EMPTY_CALLDATA_FN_SEL,
    // Asset types (EIP-7811 wallet_getAssets)
    type AssetType,
    type AssetMetadata,
    type Asset,
    type AssetFilterEntry,
    type AssetFilter,
    type WalletGetAssetsParams,
    type WalletGetAssetsResponse,
    // Calls history types
    type WalletGetCallsHistoryParams,
    type WalletGetCallsHistoryResponse,
    // Recovery: types, chain-free digests, admin ops, the account's own manager calls, backend client
    type AdminOp,
    type RecoveryMethod,
    type RecoveryChainConfig,
    type ReachableRecoveryChainConfig,
    type UnreachableRecoveryChainConfig,
    type RecoveryNetwork,
    type RecoveryNetworkStatus,
    type RecoveryNetworksPlan,
    type RecoveryBaseChoice,
    type RecoveryBaseOption,
    type RecoveryConfigResponse,
    type RecoveryMethodInput,
    type RecoveryConfig,
    type AdminBatchStatus,
    type AdminBatchChain,
    type AdminBatch,
    type SubmitAdminBatchRequest,
    type CeremonyChainStatus,
    type CeremonyGuardian,
    type CeremonyChain,
    type Ceremony,
    type CeremonyListEntry,
    type CeremonyListResponse,
    type CeremonyListFilter,
    type CreateCeremonyRequest,
    type CreatedCeremony,
    type ApproveCeremonyRequest,
    type CeremonyApproval,
    type StartedRecovery,
    type RecoveryGuardianSigner,
    type ApproveRecoveryParams,
    type RecoveryAdminMessage,
    type RecoverMessage,
    type RecoverySetupResult,
    type RecoverySkippedNetwork,
    type RecoverySyncGroup,
    type RecoverySyncPlan,
    type RecoverySyncResult,
    type RecoveryCancelSkipReason,
    type RecoveryCancelNetwork,
    type RecoveryCancelResult,
    type RecoveryRequestOnChain,
    type PendingRecoveryRequest,
    type ClosedRecoveryRequest,
    type RecoveryRequests,
    type RecoveryState,
    type RecoveryChange,
    type RecoverySetupPlan,
    type RecoveryApprovalsInForce,
    type RecoveryOpenableRequest,
    type RecoveryShownBatch,
    type RecoverySetupOptions,
    type RecoverySyncOptions,
    type RecoveryConfigMismatch,
    type RecoveryAcknowledgement,
    type RecoveryNetworkCancelResult,
    type WalletSetupRecoveryRequest,
    type WalletCancelRecoveryRequest,
    type WalletGetRecoveryRequest,
    type WalletStartRecoveryRequest,
    type WalletApproveRecoveryRequest,
    type WalletGetRecoveryStatusRequest,
    type NormalizedSetupRecoveryParams,
    type NormalizedCancelRecoveryParams,
    type NormalizedStartRecoveryParams,
    type NormalizedRecoveryRequestParams,
    AdminOpType,
    DEFAULT_RECOVERY_ADMIN_EXPIRY_SECONDS,
    DEFAULT_RECOVERY_CANCEL_EXPIRY_SECONDS,
    MAX_RECOVERY_ADMIN_OPS,
    MAX_RECOVERY_ADMIN_CHAINS,
    MAX_RECOVERY_APPROVAL_EXPIRY_SECONDS,
    RECOVERY_APPROVAL_LIFETIME_SECONDS,
    MAX_RECENT_REQUEST_PAGES,
    MAX_RECOVERY_APPROVER_READS,
    RECOVERY_ADMIN_TYPES,
    RECOVER_TYPES,
    RecoveryListIncompleteError,
    RecoveryConfigMismatchError,
    RecoverySyncIncompleteError,
    RecoveryNetworkCancelError,
    toOwnerBytes,
    computeRecoveryId,
    computeRequestId,
    recoveryRequestCode,
    assertCeremonyForRequest,
    randomSalt,
    recoveryAdminTypedData,
    recoverTypedData,
    addRecoveryOp,
    removeRecoveryOp,
    setThresholdOp,
    cancelRequestOp,
    diffRecoveryConfig,
    planRecoveryChanges,
    isFirstRecoverySetup,
    planRecoveryNetworks,
    planRecoverySync,
    planRecoverySetup,
    recoveryOpenableRequests,
    minimumRecoveryDelay,
    buildEnrollRecoveryCall,
    buildAddRecoveryCall,
    buildRemoveRecoveryCall,
    buildSetRecoveryThresholdCall,
    buildCancelRecoveryRequestCall,
    getRecoveryConfig,
    submitAdminBatch,
    getAdminBatch,
    createCeremony,
    approveCeremony,
    getCeremony,
    listCeremonies,
    listAllCeremonies,
    readRecoveryRequest,
    readRecoveryRequestNetworks,
    readRecoveryRequests,
    recoveryCancelNetworks,
    recoveryCancelOwnershipChainIds,
    approveRecovery,
    normalizeSetupRecoveryParams,
    normalizeCancelRecoveryParams,
    normalizeStartRecoveryParams,
    normalizeRecoveryRequestParams,
    handleGetRecoveryRequest,
    handleGetRecoveryStatusRequest,
    computeAdminBatchId,
    isRecoveryApprovalRecorded,
    // The guardian page a shared recovery link may point at, and its host as a screen shows it
    isRecoveryApproveUrl,
    buildRecoveryApproveLink,
    recoveryApproveUrlHost,
    // Recovery errors: what a failed call means, and whether to send it again
    describeRecoveryError,
    decideRecoveryRetry,
    type RecoveryErrorDescription,
    type RecoveryErrorKind,
    type RecoveryQuotaBucket,
    type RecoveryRetryDecision,
    RECOVERY_MANAGER_ABI,
    SIGNATURE_RECOVERY_PROVIDER_ABI,
} from './rpc/index.js';

/** Calls history types (from API routes) **/
export type { CallsHistoryItem } from './api/routes/index.js';

/**  Account exports **/
export * from './account/index.js';

/**  Error exports **/
export * from './errors/index.js';

/** Provider exports **/
export {
    type RequestArguments,
    type ProviderRpcError,
    type ProviderConnectInfo,
    type ProviderInterface,
    type AppMetadata,
    type JawProviderPreference,
    type ModeType,
    type ProviderEventCallback,
    Mode,
    JAWProvider,
    createJAWProvider,
    type CreateProviderOptions,
} from './provider/index.js';

/** Passkey exports (used with Account class) **/
export {
    PasskeyManager,
    lookupPasskeyFromBackend,
    type PasskeyLookupResponse,
    type PasskeyAccount,
    type PasskeyAuthenticatorInfo,
    type NativePasskeyGetFn,
    type NativePasskeyCreateFn,
    type NativeCredentialResult,
    type PasskeyOwnershipProof,
} from './passkey-manager/index.js';

/** Storage exports (used with AccountConfig.storage for React Native) **/
export { type SyncStorage, createMemoryStorage } from './storage-manager/index.js';

/** Key Manager exports **/
export { KeyManager } from './key-manager/index.js';

/** Messages exports **/
export * from './messages/index.js';

/** Utils exports **/
export * from './utils/index.js';

/** Store exports **/
export { type Chain, type FeeToken, type FeeTokenCapability } from './store/index.js';

/** Analytics exports **/
export {
    logAccountIssuance,
    logSignature,
    type LogAccountIssuanceParams,
    type LogSignatureParams,
    type IssuanceType,
} from './analytics/index.js';

/** UI Handler exports (for app-specific mode) **/
export type {
    UIHandler,
    UIHandlerConfig,
    UIRequest,
    UIResponse,
    UIRequestType,
    ConnectUIRequest,
    SignatureUIRequest,
    TypedDataUIRequest,
    TransactionUIRequest,
    PermissionUIRequest,
    RevokePermissionUIRequest,
    SetupRecoveryUIRequest,
    CancelRecoveryUIRequest,
    StartRecoveryUIRequest,
    ApproveRecoveryUIRequest,
    SendTransactionUIRequest,
    WalletSignUIRequest,
    AddFundsUIRequest,
    UIHandlerOptions,
    BaseUIRequest,
    PermissionsCapability,
    PaymasterConfig,
    PersonalSignRequestData,
    TypedDataRequestData,
} from './ui/interface.js';

export { UIError, UIErrorCode } from './ui/interface.js';

/** Theme types **/
export type { JawTheme, JawThemeColors, JawThemeMode, JawBorderRadius, JawFontStack } from './ui/theme.js';

/** Method policy (silent vs interactive RPC classification) **/
export { SILENT_METHODS, INTERACTIVE_METHODS, isSilentMethod, requiresInteraction } from './method-policy.js';

/**
 * Symbols the published surface already reached but could not name.
 *
 * `standardErrors` is exported below and every one of its members returns an
 * `EthereumRpcError` built from an `EthErrorsArg` or a `ServerErrorOptions`, so
 * a consumer typing a catch or a wrapper was already holding these. They had no
 * importable name, and api-extractor recorded each one as a warning carrying
 * `src/errors/errors.ts:<line>`. Those coordinates put the committed report at
 * the mercy of edits that change no API at all: a doc comment above the
 * declaration shifts the line and reddens `api-check`, which trains everyone to
 * regenerate the report without reading it.
 *
 * Exporting them removes the coordinates and makes the commitment explicit
 * rather than accidental. The two classes ship runtime, so `instanceof` on them
 * is now something we support.
 */
export {
    type EthereumErrorOptions,
    type EthErrorsArg,
    type ServerErrorOptions,
    type CustomErrorArg,
    EthereumRpcError,
    EthereumProviderError,
} from './errors/errors.js';
export type { CallPermission, SpendLimit } from './rpc/permissions.js';

/** Add Funds (wallet_addFunds) **/
export type { NormalizedAddFundsParams } from './rpc/addFundsParams.js';
export { normalizeAddFundsParams } from './rpc/addFundsParams.js';
export { resolveDestination } from './addFunds/destination.js';
export type { SendCallsVersion } from './rpc/sendCallsParams.js';
export type { Address } from './provider/interface.js';
