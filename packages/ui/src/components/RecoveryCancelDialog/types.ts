import type { Ceremony, RecoveryCancelNetwork, RecoveryCancelResult } from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import type { RecoveryRequestProblem } from '../../hooks/useRecoveryRequest';
import type { RecoveryNetworkCancelOutcome } from '../../utils/recoveryRequest';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';

/**
 * A cancel sent as a transaction from the account on one network: on its way (`sending`), or where
 * it left the request there (`recoveryNetworkCancelOutcome`). Only `done` says the request is
 * cancelled there. A cancel that `failed` carries why, in `recoveryErrorCopy`'s words. Every
 * outcome but `done` and `completed` offers to send it again.
 */
export interface RecoveryNetworkCancel {
  chainId: number;
  state: 'sending' | RecoveryNetworkCancelOutcome;
  failure?: RecoveryFailureView | null;
}

export interface RecoveryCancelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;

  /** Requesting dApp origin */
  origin: string;
  appName?: string;
  appLogoUrl?: string | null;
  apiKey?: string;
  /** Ethereum mainnet RPC: names are shown from mainnet. */
  mainnetRpcUrl: string;

  /** The request as the backend holds it (`useRecoveryRequest`); null until the first read lands. */
  ceremony: Ceremony | null;
  /** The last read failed. */
  failed?: boolean;
  /**
   * The reads stopped on a failure that will not pass (`useRecoveryReadFailure`): said in place of
   * the promise to try again.
   */
  readFailure?: RecoveryFailureView | null;
  /** The request can't be shown: the backend has none by this id, or what came back is not it. */
  problem?: RecoveryRequestProblem | null;
  /**
   * The key that signs the cancel, as the account's owners hold it (a passkey's public key). The
   * review reads, per network, whether it owns the account there, as core does before it signs.
   * Undefined when this device doesn't know it: then no network counts as owned.
   */
  ownerKey: Hex | undefined;
  /**
   * The account the cancel is signed for. A request for another account is shown as that, with no
   * cancel: only that account's owner can cancel it, and core refuses it (-32602). Absent, the
   * request is reviewed as this account's.
   */
  account?: Address;

  // The flow: review → sign → outcome per network
  /** Cancel the request on screen (`Account.cancelRecovery`); also "Cancel again" on the outcome. */
  onConfirm: () => void;
  /** The cancel is being signed and relayed. */
  isCancelling: boolean;
  /** What the cancel returned; shows the outcome per network. */
  result?: RecoveryCancelResult | null;
  /** Why the last cancel failed, shown on the screen it was started from. */
  error?: string;
  /**
   * The last cancel's failure, in `recoveryErrorCopy`'s words, with the one action it allows,
   * shown on the screen it was started from. While it is shown, the cancel button is off: the
   * notice's own button is the way to send again.
   */
  failure?: RecoveryFailureView | null;
  /** Not now, and the close button before anything is signed. */
  onCancel: () => void;
  /**
   * Done on the outcome screen, or closing it, with the latest status per network and whether
   * every network that had the request reads cancelled.
   */
  onDone: (result: RecoveryCancelResult, outcome: { cancelledEverywhere: boolean }) => void;
  /**
   * Called with true while the screen, after the app has its answer, offers something the user
   * can do now ("Cancel again", or a cancel by transaction), and false once it doesn't, so a host
   * that closes a held screen on a timer waits for them and no longer.
   */
  onAwaitingUserChange?: (waiting: boolean) => void;

  // Cancelling where the relay cannot: a transaction from the account on that network
  /**
   * Cancel the request with a transaction from the account on one network
   * (`Account.cancelRecoveryOnNetwork`), for a network where it can still complete while a relayed
   * cancel can't reach it: recovery is paused there, or the request isn't listed for it. Called
   * with that network and every network as the screen last showed it. Absent, the screen offers no
   * such cancel.
   */
  onCancelOnNetwork?: (chainId: number, shown: RecoveryCancelNetwork[]) => void;
  /**
   * Whether the screen can send a transaction on a network now. Elsewhere it says to connect on
   * that network instead. When absent, only `connectedChainId` can.
   */
  canCancelOnNetwork?: (chainId: number) => boolean;
  /** The network the screen is connected on. */
  connectedChainId?: number;
  /** The last cancel sent as a transaction, while it is on screen. */
  networkCancel?: RecoveryNetworkCancel | null;
  /**
   * The network fee of a cancel sent as a transaction on a network, in that network's own coin, as
   * a decimal string: `Account.calculateGasCost([buildCancelRecoveryRequestCall(requestId)])` with
   * the account there. Shown in the fee row the transaction screens use. Absent, the offer only
   * says the transaction has a network fee.
   */
  estimateCancelOnNetwork?: (chainId: number) => Promise<string>;
  /** Whether the app's paymaster pays the network fee of a transaction on a network. */
  sponsoredOn?: (chainId: number) => boolean;
}
