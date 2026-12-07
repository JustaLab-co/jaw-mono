// High-level Account API (recommended)
export {
    Account,
    type AccountConfig,
    type CreateAccountOptions,
    type StartRecoveryOptions,
    RecoveryNotFinishedError,
    AccountNotOnNetworkError,
    RecoveryPasskeyNotLinkedError,
    OwnerNotRemovedError,
    OwnerRemovalUnconfirmedError,
    OwnerNotListedError,
    SignerNotOwnerError,
    type TransactionCall,
    type SendCallsOptions,
    type AccountMetadata,
    type AccountOwner,
} from './Account.js';

// Call status types (EIP-5792)
export { type CallReceipt, type CallStatusResponse } from '../rpc/wallet_sendCalls.js';

// Chain configuration
export { SUPPORTED_CHAINS, MAINNET_CHAINS, TESTNET_CHAINS, getSupportedChains } from './smartAccount.js';

// Advanced: Low-level smart account creation (for custom implementations)
export { toJustanAccount, type ToJustanAccountParameters, type ToJustanAccountReturnType } from './toJustanAccount.js';

// What a passkey account was created from, as stored on PasskeyAccount.account, and the
// records a passkey's own key derives (the screens name a passkey guardian by its account)
export { type AccountRecord, deriveAccountRecordV1, deriveAccountRecordV2 } from './accountRecord.js';

// Advanced: Temporary smart account for signing on behalf of another account
export { createSmartAccountForAddress } from './smartAccount.js';

// EIP-7702 delegation utilities
export { isDelegatedToImplementation } from './delegation.js';

// Options for the grant, and the spender prefund a grant screen shows before it
export {
    spenderPrefundCall,
    type GrantPermissionsOptions,
    type SpenderPrefund,
    type SpenderPrefundQuote,
} from './spenderPrefund.js';

// ERC-20 Paymaster utilities
export {
    fetchTokenQuotes,
    estimateErc20PaymasterCosts,
    encodeApprovalCall,
    buildErc20PaymasterContext,
    calculateTokenCostFromGas,
    calculateDisplayTokenCost,
    computeEffectiveGasPrice,
    Erc20EstimationError,
    type Erc20EstimationPhase,
    type Erc20EstimationReason,
    type FeeAfterCalls,
    type TokenQuote,
    type TokenEstimate,
    type TokenInfo,
    type UserOpGasFields,
} from './erc20Paymaster.js';
