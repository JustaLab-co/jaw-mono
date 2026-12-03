'use client';

import type { Hex } from 'viem';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { RecoveryNotice, chainNames } from '../RecoveryDialog/Sections';
import {
  recoveryWarningSaysCancel,
  recoveryWarningText,
  sortRecoveryWarnings,
  type PendingRecovery,
} from '../../utils/recoveryRequest';

export interface RecoveryWarningProps {
  /** The account's requests that can still complete (`usePendingRecoveries`), in any order. */
  requests: PendingRecovery[];
  /** "Review and cancel": the cancel screen for the request shown, the most pressing one. */
  onReview: (requestId: Hex) => void;
  /** The last check failed: these are what the check before it found. */
  stale?: boolean;
  /** The requests the backend lists as open could not all be read (`pendingIncomplete`): there may be more. */
  pendingIncomplete?: boolean;
  /** The recent requests could not all be read (`recentIncomplete`): one a network holds may be missing. */
  recentIncomplete?: boolean;
  /** Read the account's requests again (`usePendingRecoveries().retry`), offered when the read did not cover everything. */
  onRetry?: () => void;
}

/**
 * The owner's warning while someone is recovering the account: shown where the owner signs in, so
 * a request they did not start is seen the next time they open an app. The app sends no other
 * alert. With several requests, the one that can complete soonest is the one described and opened,
 * and the title counts them all. When the read did not cover everything (`pendingIncomplete`,
 * `recentIncomplete`), `RecoveryCheckIncomplete` says so under it, and alone when it lists nothing.
 */
export function RecoveryWarning({
  requests,
  onReview,
  stale = false,
  pendingIncomplete = false,
  recentIncomplete = false,
  onRetry,
}: RecoveryWarningProps) {
  const [first] = sortRecoveryWarnings(requests);
  const gap =
    pendingIncomplete || recentIncomplete ? (
      <RecoveryCheckIncomplete
        pendingIncomplete={pendingIncomplete}
        recentIncomplete={recentIncomplete}
        onRetry={onRetry}
      />
    ) : null;
  if (!first) return gap;

  return (
    <div className="flex flex-col gap-2">
      <div role="alert">
        <RecoveryNotice
          tone="destructive"
          title={
            requests.length === 1
              ? 'Someone is recovering this account'
              : `${requests.length} recovery requests are open for this account`
          }
          action={
            <Button
              variant="destructive"
              onClick={() => onReview(first.requestId)}
              className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
            >
              Review and cancel
            </Button>
          }
        >
          {requests.length > 1 && 'The most urgent one: '}
          {recoveryWarningText(first, chainNames)}
          {!recoveryWarningSaysCancel(first) && ' If this wasn’t you, cancel it now.'}
          {stale && ' We couldn’t check again just now, so this is what the last check found.'}
        </RecoveryNotice>
      </div>
      {gap}
    </div>
  );
}

export interface RecoveryCheckIncompleteProps {
  /** The requests the backend lists as open could not all be read: there may be more than those shown. */
  pendingIncomplete?: boolean;
  /** The recent requests could not all be read. */
  recentIncomplete?: boolean;
  /** Read the account's requests again (`usePendingRecoveries().retry`); no button without it. */
  onRetry?: () => void;
  /** A read is on its way. */
  checking?: boolean;
}

/**
 * Where the owner's warning says the read of the account's requests did not cover everything, so
 * nobody can say every open request is shown, or that none is open.
 */
export function RecoveryCheckIncomplete({
  pendingIncomplete = false,
  recentIncomplete = false,
  onRetry,
  checking = false,
}: RecoveryCheckIncompleteProps) {
  return (
    <div role="alert">
      <RecoveryNotice
        tone="warning"
        action={
          onRetry && (
            <Button
              variant="secondary"
              onClick={onRetry}
              disabled={checking}
              className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
            >
              {checking && <Spinner className="size-4" />}
              Try again
            </Button>
          )
        }
      >
        {pendingIncomplete && 'There may be more requests than we could read. '}
        {recentIncomplete && 'We couldn’t check every recent recovery request for this account. '}
        Try again.
      </RecoveryNotice>
    </div>
  );
}

/**
 * Where the owner's warning will be while the account's requests are being checked: the account's
 * address is still being looked up, or its requests read. Nothing is said about them yet.
 */
export function RecoveryChecking() {
  return (
    <div role="status" className="text-muted-foreground text-body-sm flex items-center gap-2 px-1">
      <Spinner className="size-3.5" />
      Checking this account for recovery requests…
    </div>
  );
}

export interface RecoveryCheckFailedProps {
  /** Read the account's requests again (`usePendingRecoveries().retry`). */
  onRetry: () => void;
  /** A read is on its way. */
  checking?: boolean;
}

/**
 * Where the owner's warning would be when the account's requests could not be read: nobody can
 * say none are open, so the screen says it could not check.
 */
export function RecoveryCheckFailed({ onRetry, checking = false }: RecoveryCheckFailedProps) {
  return (
    <div role="alert">
      <RecoveryNotice
        tone="warning"
        action={
          <Button
            variant="secondary"
            onClick={onRetry}
            disabled={checking}
            className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
          >
            {checking && <Spinner className="size-4" />}
            Try again
          </Button>
        }
      >
        We couldn’t check for recovery requests on this account. Try again.
      </RecoveryNotice>
    </div>
  );
}
