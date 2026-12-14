import { SWAP_INTENTS } from './swapIntents';

// Owners say "swap" for a bridge too, so every swap and bridge reads "Swap" and no title names a provider.
const SWAP = 'Swap';

export type TitleInput = {
  /** The bridge reader read one transfer in the batch. */
  transfer: boolean;
  nativeSend: boolean;
  /** The clear-signed intent of a lone call. */
  intent: string | null;
  /** The clear-signed intent, else the decoded function name. */
  callName: string | null;
};

// "Swap" only for what a reader proved: a transfer it read or a reviewed swap intent. A decoded
// function name or a pinned target proves nothing, so the call keeps its own title.
export function screenTitle({ transfer, nativeSend, intent, callName }: TitleInput): string {
  if (transfer) return SWAP;
  if (nativeSend) return "You're Sending";
  if (intent && SWAP_INTENTS.has(intent)) return SWAP;
  return callName ?? 'Review Transaction';
}
