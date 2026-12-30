import { FeeTokenOption } from '../FeeTokenSelector';
import { AssetDelta } from '../../utils/assetPreview';
import { PermissionProblem } from '../../utils/permissionExecution';

export interface TransactionData {
  to: string;
  data?: string;
  value?: string;
  chainId: number;
  // To check if needed
  stepId?: string;
  description?: string;
  action?: string;
}

export interface TransactionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;

  // Transaction data
  transactions: TransactionData[];
  /** EIP-5792 capabilities of the request. */
  capabilities?: Record<string, unknown>;

  // Wallet info
  walletAddress: string;

  // Gas estimation
  gasFee: string;
  gasFeeLoading: boolean;
  gasEstimationError: string;
  /** Re-runs fee estimation; offered when estimation failed rather than the balance falling short. */
  onRetryEstimation?: () => void | Promise<void>;
  /** A fee-token estimation is running; Retry waits for it. */
  estimatingTokenCosts?: boolean;
  sponsored: boolean;

  // Asset preview (simulated balance changes). Display only: no gate reads it.
  assetsOut?: AssetDelta[];
  assetsIn?: AssetDelta[];
  assetPreviewError?: boolean;
  /** @deprecated Not read. A simulation that runs adds no warning, so its verdict is unused. */
  assetPreviewSimulated?: boolean;
  /** @deprecated Not read, for the same reason. */
  assetPreviewWillRevert?: boolean;

  /**
   * Permissioned execution (`capabilities.permissions.id`): the granter whose assets move, while
   * `walletAddress` is the spender that signs and pays the gas. Absent for an ordinary transaction.
   */
  onBehalfOf?: string;
  /** The granter is still being fetched — the row shows a placeholder rather than blocking. */
  onBehalfOfLoading?: boolean;
  /** A permission problem that makes this execution a certain revert. */
  permissionProblem?: PermissionProblem | null;

  // Actions
  onConfirm: () => Promise<void>;
  /** `refusal` is set when this screen refused the request: answer the app with it, not with a rejection. */
  onCancel: (refusal?: string) => void;
  isProcessing: boolean;
  /**
   * The transaction was sent: the dialog shows the success tick under "Transaction submitted"
   * until the host closes it. Set only once there is a result to deliver. It
   * says submitted, not confirmed: core does not report whether a mined operation reverted.
   */
  isSuccess?: boolean;

  // Display utilities
  networkName: string;
  apiKey?: string;

  /** Requesting dApp: the header names it when `origin` is set too, and the processing screen shows its logo. */
  appName?: string;
  appLogoUrl?: string | null;
  origin?: string;
  /** Replaces the host under the app name. */
  originLabel?: string;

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
