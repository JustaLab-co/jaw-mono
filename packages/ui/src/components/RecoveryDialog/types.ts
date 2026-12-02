import { ReactElement, ReactNode } from 'react';
import type {
  AdminBatchChain,
  RecoveryConfig,
  RecoveryNetworksPlan,
  RecoverySetupResult,
  RecoverySkippedNetwork,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import { FeeTokenOption } from '../FeeTokenSelector';
import type { RecoverySetupProblem } from '../../utils/recoverySetup';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';

/**
 * What a repair did: the batches relayed, one per confirmation given, and the networks it did not
 * reach. A repair of several groups is confirmed group by group, so when a later confirmation is
 * refused or fails, the groups before it are already sent.
 */
export interface RecoverySyncOutcome {
  /** One per group sent, in the order they were confirmed */
  batches: Array<{ batchId: Hex; chainIds: number[]; chains: AdminBatchChain[] }>;
  /** The networks of the groups after the one that stopped: nothing was sent there */
  notSent: number[];
  /** Why the repair stopped before every group: the confirmation was refused, or it failed */
  stopped?: 'refused' | 'failed';
  /** The networks a relayed repair can't reach: this passkey isn't an owner there, or it didn't answer */
  skipped: RecoverySkippedNetwork[];
}

export interface RecoveryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;

  /** The account being protected. */
  accountAddress: string;
  origin: string; // Requesting dApp origin
  appName?: string;
  appLogoUrl?: string | null;

  /** What the app asked for: the end state, shown for approval as it is. */
  config: RecoveryConfig;

  // Where the change goes, from `Account.getRecoveryNetworks`
  /**
   * The networks the change is relayed to and why the others don't take it. Its base config is
   * what the change is planned from: a first setup when it holds no method, else an edit.
   */
  plan: RecoveryNetworksPlan | null;
  /** The networks read is still in flight. */
  isLoadingConfig?: boolean;
  /** A named reason this setup can't go ahead, resolved from the networks read. Blocks approval. */
  problem?: RecoverySetupProblem | null;

  // Network info
  networkName: string;
  chainId?: number;
  chainIcon?: ReactElement;
  apiKey?: string;

  // The flow: review → (activate) → sign → done
  /** Sign and send `config`. */
  onConfirm: () => void;
  /**
   * Send the one transaction that lets the connected network take a change, when no network can
   * yet. The screen reads the networks again once it lands.
   */
  onActivate?: () => void;
  onCancel: () => void;
  /** Done on the last screen, with the latest status per network; also the answer to a no-op. */
  onDone: (result: RecoverySetupResult) => void;
  /** Sign and send `config` again, from an outcome where no network took the change. */
  onRetry?: () => void;

  // The repair: bringing networks that are behind or out of sync into line with the base
  /**
   * Sign the repair the screen shows, one confirmation per group of networks: for `chainIds`, or
   * for every network that differs when omitted. Only the user starts it.
   */
  onSync?: (chainIds?: number[]) => void;
  /** Read the networks again before the repair is shown from the outcome, so it is planned from the change just made. */
  onRefreshNetworks?: () => Promise<unknown>;
  /** The repair is being signed or relayed. */
  isSyncing?: boolean;
  /** What the repair did; shows its outcome. */
  syncOutcome?: RecoverySyncOutcome | null;
  /** Done on the repair's outcome. */
  onSyncDone?: () => void;

  /** The section that lists the account's other passkeys and offers to remove one, when the account has one. */
  ownersSection?: ReactNode;

  // Status
  isProcessing: boolean;
  /** The activation transaction is being signed or landing. */
  isActivating?: boolean;
  /** The networks are being read again around an activation: whether one is still needed, or whether it took. */
  isCheckingActivation?: boolean;
  status?: string;
  /**
   * The last setup's or repair's failure, in `recoveryErrorCopy`'s words, with the one action it
   * allows, shown on the screen it was started from. While it is shown, the buttons that sign are
   * off: the notice's own button is the way to send again.
   */
  failure?: RecoveryFailureView | null;
  /** What the setup returned; shows the done screen. */
  result?: RecoverySetupResult | null;

  // Gas estimation props (the activation transaction only: every change is relayed, and JAW pays)
  gasFee?: string;
  gasFeeLoading?: boolean;
  gasEstimationError?: string;
  sponsored?: boolean;

  // Fee token selection (for ERC-20 paymaster)
  feeTokens?: FeeTokenOption[];
  feeTokensLoading?: boolean;
  selectedFeeToken?: FeeTokenOption | null;
  onFeeTokenSelect?: (token: FeeTokenOption) => void;
  showFeeTokenSelector?: boolean;
  isPayingWithErc20?: boolean;

  // RPC configuration
  mainnetRpcUrl: string;

  // Native currency symbol for the chain (e.g., 'FLR' for Flare, 'ETH' for Ethereum)
  nativeCurrencySymbol?: string;
}
