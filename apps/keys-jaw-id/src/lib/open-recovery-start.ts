import { standardErrorCodes } from '@jaw.id/core';
import type { PendingRequest } from '../utils/types';
import { recoveryAnswer } from './recovery-error';

/** Sends an answer for one request and nothing else: no lock is let go, no window closed. */
export type StartAnswer = (code: number, message: string, data?: unknown) => Promise<void> | void;

/**
 * The message the app gets when another of its requests takes the screen of a start it had open
 * while a start was going ahead, with no failure held: a start goes on after its screen is
 * replaced and can still open its request, so a request may be open.
 */
export const RECOVERY_START_INTERRUPTED_MESSAGE =
  'A recovery request may already be open. Sign in with the new passkey to check.';

/**
 * The message the app gets when another of its requests takes the screen of a start it had open
 * before any start went ahead there, or after the last one ended having opened nothing: no
 * request was opened from it.
 */
export const RECOVERY_START_INTERRUPTED_UNOPENED_MESSAGE =
  'wallet_startRecovery was interrupted: another request from this app took the screen before a recovery request was opened';

/**
 * The recovery start on screen, until it is answered, so that a request arriving while it is open
 * never replaces it silently. keys serves every encrypted request it gets, so such a request takes
 * the screen; the start is answered first (`interrupt`): with the failure it holds, else with an
 * error that a request may already be open while a start is going ahead, or that none was opened
 * when none is. A start already answered (its request exists and the app has it), or moved to a
 * popup that answers it, is left as it is.
 */
export interface OpenRecoveryStart {
  /**
   * The pending request to put on screen: its answers mark the start answered, and any answer
   * after the first, from a screen that kept going after it was replaced, is dropped.
   */
  pending: PendingRequest;
  /** Answers the start, once, when another request takes its screen. */
  interrupt: () => Promise<void>;
  /**
   * The start continues in a popup, where the SDK sends the same request and the popup answers
   * it: nothing here answers it any more, and a request that takes this screen sends nothing for it.
   */
  moved: () => void;
}

/**
 * Tracks a recovery start's pending request.
 *
 * @param pending - The start as it would go on screen
 * @param answer - Sends the start's failure without letting go of the lock or closing the window
 */
export function openRecoveryStart(pending: PendingRequest, answer: StartAnswer): OpenRecoveryStart {
  // Answered here, or handed to the popup that answers it.
  let answered = false;
  let heldFailure: { error: unknown } | null = null;
  // A start going ahead, which may open a request.
  let active = false;
  const once =
    <A extends unknown[]>(send: (...args: A) => Promise<void>) =>
    async (...args: A) => {
      if (answered) return;
      answered = true;
      await send(...args);
    };
  return {
    pending: {
      ...pending,
      onApprove: once(pending.onApprove),
      onReject: once(pending.onReject),
      onRecoveryStartFailed: (error) => {
        heldFailure = { error };
      },
      onRecoveryStartActive: (going) => {
        active = going;
      },
    },
    interrupt: async () => {
      if (answered) return;
      answered = true;
      if (heldFailure) {
        const { code, message, data } = recoveryAnswer(heldFailure.error);
        await answer(code, message, data);
        return;
      }
      await answer(
        standardErrorCodes.rpc.internal,
        active ? RECOVERY_START_INTERRUPTED_MESSAGE : RECOVERY_START_INTERRUPTED_UNOPENED_MESSAGE
      );
    },
    moved: () => {
      answered = true;
    },
  };
}
