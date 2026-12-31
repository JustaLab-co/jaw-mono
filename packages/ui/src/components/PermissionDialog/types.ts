import { ReactElement } from 'react';
import type { RuleText } from '../../utils/ruleText';
import { FeeTokenOption } from '../FeeTokenSelector';
import type { RevocationProblem } from '../../utils/permissionExecution';

export interface SpendPermission {
  /** Scaled by the token's decimals, or raw base units when `decimalsUnknown`. */
  amount: string;
  amountUsd?: string;
  token: string;
  tokenAddress: string;
  duration: string;
  limit: string;
  /**
   * The token's `decimals()` couldn't be read, so `amount` is unscaled. The row must say so —
   * a guessed 18 would render a 100 USDC cap as "0.0000000001".
   */
  decimalsUnknown?: boolean;
}

/**
 * The transfer to the spender a grant sends alongside the permission, as the grant screen shows
 * it. `below-one-operation` is the decline the user can act on: the limit is under what one
 * transaction costs, so the spender is not funded.
 */
export type SpenderPrefundDisplay =
  | { kind: 'transfer'; amount: string; symbol: string }
  | { kind: 'below-one-operation'; operationCost: string; symbol: string };

export interface CallPermission {
  target: string;
  selector?: string;
  functionSignature: string;
  /** Contract the manager asks to approve each matching call. Absent or zero means none. */
  checker?: string;
  /**
   * The CallRules rule the grant makes `checker` from, when the request carries one. The screen
   * states it in words only when `checker` is the address it makes.
   */
  rule?: string;
}

/**
 * What the screen says about a call's checker once it has read it: a CallRules rule in words, a
 * rule that can never pass, or a custom check it can't state. Undefined while that is still unknown.
 */
export type CheckerView = RuleText;

export interface PermissionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;

  // Mode: grant for new permissions, revoke for existing
  mode: 'grant' | 'revoke';

  // Permission details
  permissionId?: string; // Only for revoke mode
  /**
   * Revoke only: a named reason this revocation would revert or achieve nothing, resolved from the
   * fetched permission. The mirror of the transaction screen's `permissionProblem`.
   */
  revocationProblem?: RevocationProblem | null;
  spenderAddress: string;
  /** The granting account — shown as "From", and seeds the processing screen's avatar. */
  accountAddress?: string;
  origin: string; // Requesting dApp origin
  appName?: string;
  appLogoUrl?: string | null;

  // Arrays of permissions
  spends?: SpendPermission[];
  calls?: CallPermission[];
  /**
   * Symbol/decimals for token addresses appearing in spends or call targets. `decimals: null`
   * means the read failed — only `symbol` is consumed here, but the shape matches the resolver's.
   */
  tokenMeta?: Record<string, { symbol: string; decimals?: number | null }>;

  /** Grant only: what the grant also sends to the spender right away. */
  prefund?: SpenderPrefundDisplay | null;
  /** Grant only: the prefund is still being sized, so Confirm waits for it. */
  prefundLoading?: boolean;
  /**
   * Grant only: the second permission of the same grant, which can only send the spender up to
   * this much a month for its network fees. From `feeRefillPermissions` of core.
   */
  feeRefill?: SpendPermission;
  /** Grant only: the one token the requester says swaps under this permission may buy. */
  swapDestination?: string;

  // Period and expiry
  expiryDate: string; // Formatted expiry date
  /** Formatted grant date (revoke only) — the stored permission's `start`. */
  grantedDate?: string;
  /**
   * What the app that asked for the permission said it is for: from the request on grant, as
   * stored on revoke. Already checked and trimmed by `normalizePermissionNote`. Not signed.
   */
  note?: string;

  // Network info
  networkName: string;
  chainId?: number;
  chainIcon?: ReactElement;
  apiKey?: string;

  // Actions
  onConfirm: () => void;
  onCancel: () => void;

  // Status
  isProcessing: boolean;
  /**
   * The grant was made: the dialog shows the success tick until the host closes it. Set only
   * once there is a result to deliver.
   */
  isSuccess?: boolean;
  status?: string;
  isLoadingTokenInfo?: boolean;

  // Gas estimation props
  gasFee?: string;
  gasFeeLoading?: boolean;
  gasEstimationError?: string;
  /** Re-runs fee estimation; offered when estimation failed rather than the balance falling short. */
  onRetryEstimation?: () => void | Promise<void>;
  /** A fee-token estimation is running; Retry waits for it. */
  estimatingTokenCosts?: boolean;
  sponsored?: boolean;

  // Fee token selection (for ERC-20 paymaster)
  feeTokens?: FeeTokenOption[];
  feeTokensLoading?: boolean;
  selectedFeeToken?: FeeTokenOption | null;
  onFeeTokenSelect?: (token: FeeTokenOption) => void;
  showFeeTokenSelector?: boolean;

  // ERC-20 payment indicator (when user selected non-native token)
  isPayingWithErc20?: boolean;

  // RPC configuration
  mainnetRpcUrl: string;

  // Native currency symbol for the chain (e.g., 'FLR' for Flare, 'ETH' for Ethereum)
  nativeCurrencySymbol?: string;
}
