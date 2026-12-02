import type { Ceremony, RecoveryCancelResult } from '@jaw.id/core';
import type { Hex } from 'viem';
import type { RecoveryRequestProblem } from '../../hooks/useRecoveryRequest';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';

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
   * Called with true while the outcome asks the user to act (it offers "Cancel again"), and false
   * once it doesn't, so a host that closes a held screen on a timer waits for them.
   */
  onAwaitingUserChange?: (waiting: boolean) => void;
}
