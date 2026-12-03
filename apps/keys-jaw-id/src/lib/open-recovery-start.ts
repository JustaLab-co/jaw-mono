import { standardErrorCodes } from '@jaw.id/core';
import type { PendingRequest } from '../utils/types';
import { recoveryAnswer } from './recovery-error';

/** Sends an answer for one request and nothing else: no lock is let go, no window closed. */
export type StartAnswer = (code: number, message: string, data?: unknown) => Promise<void> | void;

/** The message the app gets when another of its requests takes the screen of a start it had open. */
export const RECOVERY_START_INTERRUPTED_MESSAGE =
  'wallet_startRecovery was interrupted: another request from this app took the screen before a recovery request was opened';

/**
 * The recovery start on screen, until it is answered, so that a request arriving while it is open
 * never replaces it silently. keys serves every encrypted request it gets, so such a request takes
 * the screen; the start is answered first (`interrupt`): with the failure it holds when its request
 * opened although the start failed, which names that request, else with a clear error that it was
 * interrupted. A start already answered (its request exists and the app has it) is left as it is.
 */
export interface OpenRecoveryStart {
  /**
   * The pending request to put on screen: its answers mark the start answered, and any answer
   * after the first, from a screen that kept going after it was replaced, is dropped.
   */
  pending: PendingRequest;
  /** Answers the start, once, when another request takes its screen. */
  interrupt: () => Promise<void>;
}

/**
 * Tracks a recovery start's pending request.
 *
 * @param pending - The start as it would go on screen
 * @param answer - Sends the start's failure without letting go of the lock or closing the window
 */
export function openRecoveryStart(pending: PendingRequest, answer: StartAnswer): OpenRecoveryStart {
  let answered = false;
  let heldFailure: { error: unknown } | null = null;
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
    },
    interrupt: async () => {
      if (answered) return;
      answered = true;
      if (heldFailure) {
        const { code, message, data } = recoveryAnswer(heldFailure.error);
        await answer(code, message, data);
        return;
      }
      await answer(standardErrorCodes.rpc.internal, RECOVERY_START_INTERRUPTED_MESSAGE);
    },
  };
}
