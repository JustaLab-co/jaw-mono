import {
  AccountNotOnNetworkError,
  RecoveryNotFinishedError,
  RecoveryPasskeyNotLinkedError,
  standardErrorCodes,
} from '@jaw.id/core';
import { isPasskeyCancel } from '@jaw.id/ui';
import { getChainNameFromId } from './chain-handlers';

/**
 * The code a failed recovery approval or veto answers with, as the App-Specific dialogs answer:
 * a cancelled passkey prompt or wallet is the user's no (4001), core refusing the request before
 * any prompt keeps its -32602 (not a guardian, or a request that no longer matches its id), and
 * anything else is internal.
 */
export function recoveryErrorCode(error: unknown): number {
  const code = (error as { code?: unknown } | null)?.code;
  if (
    (error instanceof Error && error.name === 'NotAllowedError') ||
    code === standardErrorCodes.provider.userRejectedRequest
  ) {
    return standardErrorCodes.provider.userRejectedRequest;
  }
  if (code === standardErrorCodes.rpc.invalidParams) return standardErrorCodes.rpc.invalidParams;
  return standardErrorCodes.rpc.internal;
}

/** What a recovery screen says when the recovery backend answered with an error it has no words for. */
export const RECOVERY_BACKEND_FAILURE_TEXT = 'Something went wrong on our side. Try again in a moment.';

/**
 * Whether the recovery backend answered the call with an error, which then carries the HTTP status,
 * rather than the call never reaching it (the network, say).
 */
export function backendAnswered(error: unknown): boolean {
  const failure = error as { status?: unknown; response?: { status?: unknown } } | null;
  return typeof failure?.status === 'number' || typeof failure?.response?.status === 'number';
}

/**
 * Why a recovery start failed, as the start screen says it. The request can be open even though
 * the start failed: then the screen says so, and what that means for signing in.
 */
export function recoveryStartFailureText(error: unknown): string {
  if (error instanceof RecoveryPasskeyNotLinkedError) {
    return 'Your request is open and your guardians can approve it, but your new passkey couldn’t be linked to the account. Signing in with it won’t find the account until it is linked.';
  }
  if (backendAnswered(error)) return RECOVERY_BACKEND_FAILURE_TEXT;
  return `Error: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Why signing in with the new passkey after a recovery failed, as the status screen says it; null
 * for a passkey prompt the user dismissed, which leaves the screen as it was.
 */
export function recoverySignInFailureText(error: unknown): string | null {
  if (isPasskeyCancel(error)) return null;
  if (error instanceof AccountNotOnNetworkError) {
    return `Your account isn’t on ${getChainNameFromId(error.chainId)}, so your new passkey can’t sign in to it there.`;
  }
  if (error instanceof RecoveryNotFinishedError) {
    return `Your new passkey can’t sign for the account on ${getChainNameFromId(error.chainId)}: the recovery hasn’t finished there.`;
  }
  if (backendAnswered(error)) return RECOVERY_BACKEND_FAILURE_TEXT;
  return 'Couldn’t sign in with this passkey. Check your connection and try again.';
}
