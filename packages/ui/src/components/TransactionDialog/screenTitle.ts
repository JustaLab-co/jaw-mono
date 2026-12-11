// Owners say "swap" for a bridge too, so every swap and bridge reads "Swap" and no title names a provider.
const SWAP = 'Swap';
const SWAP_WORD = /(?<![a-z])(swap|swaps|swapping|bridge|bridges|bridging)(?![a-z])/i;

export type TitleInput = {
  /** The bridge reader read one transfer in the batch. */
  transfer: boolean;
  nativeSend: boolean;
  /** A lone call to a contract an account calls to bridge or swap, read or not. */
  singleBridgeCall: boolean;
  /** The clear-signed intent, else the decoded function name. */
  callName: string | null;
};

export function screenTitle({ transfer, nativeSend, singleBridgeCall, callName }: TitleInput): string {
  if (transfer || singleBridgeCall) return SWAP;
  if (nativeSend) return "You're Sending";
  if (!callName) return 'Review Transaction';
  return SWAP_WORD.test(callName) ? SWAP : callName;
}
