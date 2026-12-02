'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { RecoveryNotice } from '../RecoveryDialog/Sections';
import {
  recoveryFailure,
  type RecoveryErrorAction,
  type RecoveryErrorContext,
  type RecoveryErrorCopy,
} from '../../utils/recoveryErrorCopy';

/**
 * A recovery failure as a screen holds it: the words (`recoveryErrorCopy`), the code for the
 * Details disclosure, and what the screen does when the person acts on it.
 */
export interface RecoveryFailureView {
  copy: RecoveryErrorCopy;
  /** The code behind the failure, for support (`recoveryErrorDetails`); shown only under Details. */
  details?: string | null;
  /** Sends the same request again: "Try again", once a wait has passed. */
  onRetry?: () => void;
  /** Looks whether the last request went through, when that is not known. */
  onCheck?: () => void;
  /** The look is on its way. */
  checking?: boolean;
}

/**
 * A request's reads that stopped for good (`useRecoveryRequest`'s `stopped`), in
 * `recoveryErrorCopy`'s words for the viewer; null while the reads go on.
 */
export function useRecoveryReadFailure(
  read: { stopped: boolean; error: unknown },
  { viewer, step }: Pick<RecoveryErrorContext, 'viewer' | 'step'>
): RecoveryFailureView | null {
  const { stopped, error } = read;
  return useMemo(() => {
    if (!stopped) return null;
    const failed = recoveryFailure(error, { viewer, step });
    return { copy: failed.copy, details: failed.details };
  }, [stopped, error, viewer, step]);
}

/** Whole seconds left of a wait that started when `afterMs` was set; 0 once it has passed. */
export function useRetryCountdown(afterMs: number | null): number {
  const [left, setLeft] = useState(() => (afterMs ? Math.ceil(afterMs / 1000) : 0));
  useEffect(() => {
    if (!afterMs) {
      setLeft(0);
      return;
    }
    const until = Date.now() + afterMs;
    setLeft(Math.ceil(afterMs / 1000));
    const timer = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setLeft(remaining);
      if (remaining === 0) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [afterMs]);
  return left;
}

/** Whether a failure's action lets the person send the same request again from this screen now. */
export function recoveryActionAllowsRetry(action: RecoveryErrorAction): boolean {
  return action.kind === 'retry-now' || action.kind === 'retry-after' || action.kind === 'fix-and-retry';
}

const buttonClass = 'rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1';

/**
 * A recovery failure on screen: what happened and what to do, in `recoveryErrorCopy`'s words, and
 * the one button its action allows. A retry that has a wait counts down before it turns on; a
 * limit that resets with time shows a button that stays off; an outcome that is not known offers
 * the look first. The code shows only under Details, for support.
 */
export function RecoveryErrorNotice({ failure }: { failure: RecoveryFailureView }) {
  const { copy, details, onRetry, onCheck, checking = false } = failure;
  const wait = copy.action.kind === 'retry-after' ? copy.action.afterMs : null;
  const left = useRetryCountdown(wait);

  const button = (() => {
    // Whether it went through is not known: the look comes first, and nothing is sent again from
    // here until it is done.
    if (copy.check && onCheck) {
      return (
        <Button variant="secondary" onClick={onCheck} disabled={checking} className={buttonClass}>
          {checking && <Spinner className="size-4" />}
          Check where it stands
        </Button>
      );
    }
    switch (copy.action.kind) {
      case 'retry-now':
      case 'fix-and-retry':
        return onRetry ? (
          <Button variant="secondary" onClick={onRetry} className={buttonClass}>
            Try again
          </Button>
        ) : null;
      case 'retry-after':
        return onRetry ? (
          <Button variant="secondary" onClick={onRetry} disabled={left > 0} className={buttonClass}>
            {left > 0 ? `Try again in ${left}s` : 'Try again'}
          </Button>
        ) : null;
      case 'try-later':
        return (
          <Button variant="secondary" disabled className={buttonClass}>
            Try again later
          </Button>
        );
      case 'close':
      case 'none':
        return null;
    }
  })();

  return (
    <div role={copy.failed ? 'alert' : 'status'}>
      <RecoveryNotice
        tone={copy.failed ? 'destructive' : 'info'}
        title={copy.title}
        action={
          button || details ? (
            <>
              {button}
              {details && (
                <details className="text-body-xs">
                  <summary className="cursor-pointer">Details</summary>
                  <span className="font-mono">{details}</span>
                </details>
              )}
            </>
          ) : undefined
        }
      >
        {copy.body}
      </RecoveryNotice>
    </div>
  );
}
