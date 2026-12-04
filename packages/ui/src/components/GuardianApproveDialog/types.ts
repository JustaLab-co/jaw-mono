import type { Ceremony, CeremonyApproval, CeremonyListEntry } from '@jaw.id/core';
import type { Address } from 'viem';
import type { RecoveryRequestProblem } from '../../hooks/useRecoveryRequest';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';
import type { GuardianApprovalBlock } from '../../utils/recoveryRequest';

export interface GuardianApproveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;

  /** Requesting dApp origin */
  origin: string;
  appName?: string;
  appLogoUrl?: string | null;
  /** Ethereum mainnet RPC: names are shown from mainnet. */
  mainnetRpcUrl: string;

  /**
   * The request as the backend holds it (`useRecoveryRequest`), checked against its id; null
   * until the first read lands.
   */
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
   * The account's requests that can still complete (`usePendingRecoveries`). More than one is
   * said, with when each was opened and its code.
   */
  openRequests?: CeremonyListEntry[] | null;
  /** The signed-in guardian, approving. */
  guardian: Address;
  /**
   * What stops this guardian approving (`guardianApprovalBlock`, or core refusing the approval);
   * null when nothing does. A blocked request shows why and offers only Close.
   */
  block?: GuardianApprovalBlock | null;

  // The flow: review → approve → approved
  /**
   * Sign the approval for the request on screen (`Account.approveRecovery`), handed the very
   * object the screen shows, so what is signed is what the guardian read.
   */
  onApprove: (ceremony: Ceremony) => void;
  isApproving: boolean;
  /** What the approval returned; shows the approved screen with the count. */
  approval?: CeremonyApproval | null;
  /** Why the last approval failed, shown on the review screen; Approve stays to try again. */
  error?: string;
  /**
   * The last approval's failure, in `recoveryErrorCopy`'s words, with the one action it allows.
   * While it is shown, Approve is off: the notice's own button is the way to send again.
   */
  failure?: RecoveryFailureView | null;
  /** Cancel, the close button, and Close on a request this guardian can't approve. */
  onCancel: () => void;
  /** Done on the approved screen. */
  onDone: () => void;
}
