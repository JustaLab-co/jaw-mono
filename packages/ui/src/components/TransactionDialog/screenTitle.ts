import { SWAP_INTENTS } from './swapIntents';

// Owners say "swap" for a bridge too, so every swap and bridge reads "Swap" and no title names a provider.
const SWAP = 'Swap';

export type TitleInput = {
  /** The bridge reader read one transfer in the batch. */
  transfer: boolean;
  nativeSend: boolean;
  /** A lone call to a contract an account calls to bridge or swap, read or not, other than Relay's approval proxy. */
  singleBridgeCall: boolean;
  /** The clear-signed intent of a lone call. */
  intent: string | null;
  /** The clear-signed intent, else the decoded function name. */
  callName: string | null;
};

// A decoded function name comes from any contract, so it reads "Swap" only through singleBridgeCall.
export function screenTitle({ transfer, nativeSend, singleBridgeCall, intent, callName }: TitleInput): string {
  if (transfer || singleBridgeCall) return SWAP;
  if (nativeSend) return "You're Sending";
  if (intent && SWAP_INTENTS.has(intent)) return SWAP;
  return callName ?? 'Review Transaction';
}
