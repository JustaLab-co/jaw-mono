import type { OnrampClient } from '../../hooks/useBuyCrypto';

export interface AddFundsDialogProps {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * The destination, resolved by the wallet from the session. Never a value the
   * dapp supplied — see `resolveDestination` in core.
   */
  address: string;
  /** The chain the QR pins via EIP-681, unless `anyChain` is set. */
  chainId: number;
  /**
   * No chain or token was chosen, so `chainId` is only the first of `chains`, or
   * the wallet's default without them. The screen then pins and names no chain,
   * unless it takes deposits on testnets only.
   */
  anyChain?: boolean;
  /**
   * The chains the dapp accepts deposits on, narrowing the icon stack.
   *
   * Undefined when the dapp named none, which is not the same as an empty list:
   * the stack then shows every chain the account works on.
   */
  chains?: number[];
  /** Mainnet RPC for reverse-resolving the destination to an ENS name. */
  mainnetRpcUrl: string;
  apiKey?: string;
  /** The app requesting funds, for the header. */
  appName?: string;
  /** Nullable because the handler config carries an explicit "no logo" as null. */
  appLogoUrl?: string | null;
  origin?: string;
  /** Offers buying crypto. Absent, the screen only takes deposits. */
  onramp?: OnrampClient;
  /**
   * Told whether a purchase may still be paid or has a result to show, so the host can keep the
   * screen up. An unpaid order from an earlier screen does not count until it is opened from this one.
   */
  onPurchaseChange?: (running: boolean) => void;
  /** The only coin a purchase may be for. Never a default: absent unless the user chose one. */
  token?: string;
  /**
   * The user is done. Deposits land off-app, so this is a normal finish rather
   * than a rejection, and the request resolves null.
   */
  onDone: () => void;
}
