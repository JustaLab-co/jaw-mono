import type { ReactNode } from 'react';
import type { Address, Hex } from 'viem';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';

export interface RecoveryStartDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;

  /** The account the app named. Absent, the first screen asks for a name or an address. */
  account?: Address;
  /**
   * The page guardians open; the request id is appended as a path segment. Absent, the app set no
   * page of its own, and the status asks the user to get the link from the app.
   */
  approveUrl?: string;
  /**
   * Shows the link's host on its own line above the link, for a page the screen's host did not
   * choose itself: the user sees where their guardians will be sent.
   */
  showApproveHost?: boolean;
  /** The requesting app's origin. Given, every screen opens with the app's name and host. */
  origin?: string;
  appName?: string;
  appLogoUrl?: string | null;
  apiKey?: string;
  /** Ethereum mainnet RPC: names are resolved and shown from mainnet. */
  mainnetRpcUrl: string;

  // The flow: find the account → review → create the passkey → status
  /**
   * Create the new passkey and open the request (`Account.startRecovery`), for exactly the account
   * the review screen shows. `username` names the new passkey: the account's name, else its short
   * address.
   */
  onStart: (account: Address, username: string) => void;
  /** The passkey is being created and the request opened. */
  isStarting: boolean;
  /** Why the last start, or the last sign-in with the new passkey, failed: shown on the screen it came from. */
  error?: string;
  /**
   * The last start's or sign-in's failure, in `recoveryErrorCopy`'s words, with the one action it
   * allows, shown on the screen it came from. While it is shown on the review, Create is off: the
   * notice's own button starts again (without its own `onRetry`, it starts for the account shown).
   */
  failure?: RecoveryFailureView | null;
  /**
   * The request to follow: set once started, or when a passkey a recovery added signs in before
   * it finished. Shows its status instead of the start screens.
   */
  requestId?: Hex | null;

  /** Back to where the user came from (the sign-in screen). Absent, the first screen has no Back. */
  onBack?: () => void;
  /** The close button, and Cancel on the review screen when there is no Back. */
  onClose: () => void;
  /** Done on the status screen. */
  onDone: () => void;
  /** "Start again" after an ending. Absent, an ending offers Done. */
  onStartAgain?: () => void;
  /** "Open my account" once the recovery executed: sign in with the new passkey. */
  onOpenAccount: () => void;
  /**
   * "Already started? Sign in with your new passkey": sign in with a passkey a recovery made, which
   * shows where its request stands. Absent, the line is text alone.
   */
  onSignIn?: () => void;
  isOpeningAccount?: boolean;
  /**
   * Shown on the completion screen once the new passkey signed in here: the offer to remove the
   * old passkey. Absent, the screen says the old passkey still works in a sentence.
   */
  oldPasskey?: ReactNode;
  /** "Continue" on the completion screen once the new passkey signed in here. */
  onContinue?: () => void;
  /**
   * The network "Open my account" signs in on. A request that executed only on other networks
   * shows those networks instead of a way in.
   */
  chainId?: number;
}
