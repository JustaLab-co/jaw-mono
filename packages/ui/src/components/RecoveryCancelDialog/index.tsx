'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  minimumRecoveryDelay,
  type Ceremony,
  type RecoveryCancelNetwork,
  type RecoveryCancelSkipReason,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { ShellDialog } from '../ShellDialog';
import { ProcessingScreen } from '../ProcessingScreen';
import { DialogAppHeader } from '../DialogAppHeader';
import { AppAvatar } from '../AppAvatar';
import { SuccessCheck } from '../SuccessCheck';
import {
  Badge,
  NetworkFeesRow,
  NetworkGroup,
  NetworkIcon,
  RecoveryFact,
  RecoveryNotice,
  RecoveryRefreshNote,
  SectionHeading,
  chainName,
  chainNames,
} from '../RecoveryDialog/Sections';
import { RecoveryScreen } from '../RecoveryStartDialog/RecoveryScreen';
import { RecoveryErrorNotice, type RecoveryFailureView } from '../RecoveryErrorNotice';
import { NetworkFeeRow } from '../NetworkFeeRow';
import { useRecoveryName } from '../GuardianApproveDialog/GuardianApproval';
import { cn } from '../../lib/utils';
import { getDisplayAddress } from '../../utils';
import { resolveNativeSymbol } from '../../utils/nativeSymbol';
import { useChainIcons } from '../../hooks/useChainIcons';
import { useFeeTokenPrice } from '../../hooks/useFeeTokenPrice';
import { useRecoveryRelayStatus } from '../../hooks/useRecoveryRelayStatus';
import { formatRecoveryDelay, recoveryMethodAddress } from '../../utils/recoverySetup';
import {
  RECOVERY_DETAILS_UNREAD_TEXT,
  RECOVERY_REQUEST_ENDING_TEXT,
  ceremonyDetailsKnown,
  formatRecoveryCouldFinish,
  formatRecoveryDueAt,
  formatRecoveryOpened,
  recoveryCanComplete,
  recoveryCancelAgainChainIds,
  recoveryCancelHeadline,
  recoveryCancelOutcomes,
  recoveryCancelPausedChainIds,
  recoveryClosedOnChainIds,
  recoveryClosedOnText,
  recoveryLiveOnChain,
  recoveryNetworkCancelRetryable,
  recoveryNetworkCancelText,
  recoveryNothingToCancel,
  recoveryRequestForAnotherAccount,
  recoveryRequestStage,
  type RecoveryCancelNetworkOutcome,
  type RecoveryCancelOutcome,
} from '../../utils/recoveryRequest';
import { useCancelReview } from './useCancelReview';
import type { RecoveryCancelDialogProps, RecoveryNetworkCancel } from './types';

/** Why a network is left out of the cancel, as its row says it. */
const LEFT_OUT_TEXT: Record<RecoveryCancelSkipReason, string> = {
  'not-owner': 'This passkey isn’t an owner here',
  'switched-off': 'Recovery is paused here',
  'nothing-to-cancel': 'Nothing to cancel here',
  unreachable: 'Couldn’t be reached',
};

/** Each network after the cancel was relayed, as its row says it. */
const OUTCOME_TEXT: Record<RecoveryCancelOutcome, string> = {
  cancelled: 'Cancelled',
  'on-its-way': 'On its way…',
  'nothing-there': 'Nothing to cancel',
  'went-through': 'Already went through',
  'not-cancelled': 'Didn’t go through',
  paused: 'Paused, not cancelled',
  'not-sent': 'Not sent',
};

const HEADLINE_TEXT = {
  cancelled: 'Recovery cancelled',
  'on-its-way': 'Cancel on its way',
  'not-everywhere': 'Not cancelled everywhere',
  nothing: 'Nothing left to cancel',
} as const;

/** A failure's words and Details, without a button of its own: the offer's button sends again. */
const wordsOnly = (failure: RecoveryFailureView): RecoveryFailureView => ({
  copy: { ...failure.copy, action: { kind: 'none' }, check: false },
  details: failure.details,
});

/**
 * The network fee of a cancel sent as a transaction on one network, in the fee row the transaction
 * screens use: estimated when the offer shows, and again on its Retry.
 */
function NetworkCancelFee({
  chainId,
  estimate,
  sponsored,
  icon,
}: {
  chainId: number;
  estimate: (chainId: number) => Promise<string>;
  sponsored: boolean;
  icon?: string;
}) {
  const symbol = resolveNativeSymbol({ chainId });
  const price = useFeeTokenPrice(symbol);
  const [fee, setFee] = useState<{ gasFee?: string; failed?: boolean } | null>(null);
  const [round, setRound] = useState(0);
  // The host's latest estimate: a new function on each render does not estimate again.
  const estimateRef = useRef(estimate);
  estimateRef.current = estimate;
  useEffect(() => {
    let live = true;
    setFee(null);
    estimateRef.current(chainId).then(
      (gasFee) => live && setFee({ gasFee }),
      () => live && setFee({ failed: true })
    );
    return () => {
      live = false;
    };
  }, [chainId, round]);

  // A coin this SDK doesn't know is never labelled or priced as another.
  if (!symbol) return null;
  return (
    <div className="w-full">
      <NetworkFeeRow
        blockReason={fee?.failed ? 'estimation-failed' : null}
        onRetryEstimation={() => setRound((value) => value + 1)}
        gasFee={fee?.gasFee}
        gasFeeLoading={fee === null}
        sponsored={sponsored}
        nativeSymbol={symbol}
        nativeTokenPrice={price}
        networkName={chainName(chainId)}
        chainId={chainId}
        chainIcon={<NetworkIcon icon={icon} />}
        hasSelectablePaymentOption={false}
      />
    </div>
  );
}

/**
 * The owner's cancel: someone asked to add a new passkey to the account, and the owner, still
 * holding a key, stops it. One signature, relayed to every network where the request can still
 * complete, and JAW pays.
 *
 * Before the owner signs, the review reads what core reads before it signs and lists every
 * network of the request as the cancel will treat it: in the cancel, or left out and why. A
 * network where the request can still complete but the cancel can't be sent says so in red. The
 * outcome reads cancelled only once every network that had the request does.
 *
 * Where the request can still complete but a relayed cancel can't reach it (recovery is paused
 * there, or the request isn't listed for that network), the screen offers a cancel sent as a
 * transaction from the account on that network, with its network fee, when the host can send one
 * there, and otherwise says to connect on that network. That cancel reads cancelled only once the
 * manager there no longer holds the request; otherwise the screen says what happened and offers to
 * send it again, unless the recovery already completed there.
 *
 * What is signed is the cancel of the request this screen shows, by its id. A request for another
 * account than the one the cancel is signed for (`account`) is shown as that, with no cancel.
 */
export const RecoveryCancelDialog = ({
  open,
  onOpenChange,
  origin,
  appName,
  appLogoUrl,
  apiKey,
  mainnetRpcUrl,
  ceremony,
  failed,
  readFailure,
  problem,
  ownerKey,
  account,
  onConfirm,
  isCancelling,
  result,
  error,
  failure,
  onCancel,
  onDone,
  onAwaitingUserChange,
  onCancelOnNetwork,
  canCancelOnNetwork,
  connectedChainId,
  networkCancel,
  estimateCancelOnNetwork,
  sponsoredOn,
}: RecoveryCancelDialogProps) => {
  const { name: owner, avatar } = useRecoveryName(ceremony?.account, mainnetRpcUrl);
  const icons = useChainIcons(apiKey);
  // Another account's request: nothing here can cancel it, so nothing is read for a cancel.
  const foreign = recoveryRequestForAnotherAccount(ceremony, account);
  // Read only while the review is on screen: once a cancel was relayed, the outcome follows it.
  const review = useCancelReview(problem || result || foreign ? null : ceremony, ownerKey, apiKey);
  const relay = useRecoveryRelayStatus(result?.batchId, result?.chains ?? [], apiKey);

  // The review lists the request's networks when the backend names one, or when a manager holds
  // the request on a network the backend lists as not part of it. Otherwise it lists none.
  const listsNetworks =
    !!ceremony &&
    !problem &&
    (recoveryRequestStage(ceremony) !== 'unknown' ||
      (review.state === 'ready' && (recoveryLiveOnChain(review.onChain).length > 0 || review.unlisted.length > 0)));
  // The networks the cancel is sent to are exactly the ones the review lists as included.
  const included =
    listsNetworks && review.state === 'ready' ? review.networks.filter((n) => n.status === 'cancel-requested') : [];
  // A failure on screen offers its own next step: the cancel button waits until it is cleared.
  const canConfirm = included.length > 0 && !isCancelling && !failure;
  // An earlier cancel ended there without landing: the request is still live, and a new cancel
  // goes there too.
  const undelivered = ceremony
    ? ceremony.chains.filter((chain) => chain.status === 'CANCEL_NOT_DELIVERED').map((chain) => chain.chainId)
    : [];

  // What the last review found, kept once the outcome is on screen: the networks as shown, and
  // those holding the request that it doesn't list.
  const [lastReview, setLastReview] = useState<{
    networks: RecoveryCancelNetwork[];
    onChain: RecoveryRequestOnChain[];
    unlisted: RecoveryRequestOnChain[];
  }>({ networks: [], onChain: [], unlisted: [] });
  const readyNetworks = review.state === 'ready' ? review.networks : null;
  const readyOnChain = review.state === 'ready' ? review.onChain : null;
  const readyUnlisted = review.state === 'ready' ? review.unlisted : null;
  useEffect(() => {
    if (readyNetworks && readyOnChain && readyUnlisted) {
      setLastReview({ networks: readyNetworks, onChain: readyOnChain, unlisted: readyUnlisted });
    }
  }, [readyNetworks, readyOnChain, readyUnlisted]);
  // A cancel sent as a transaction that landed: the networks are read again to show where it stands.
  const landedOn = networkCancel?.state === 'done' ? networkCancel.chainId : null;
  const readAgain = useRef(review.retry);
  readAgain.current = review.retry;
  useEffect(() => {
    if (landedOn !== null) readAgain.current();
  }, [landedOn]);

  const outcomes = result ? recoveryCancelOutcomes(result.networks, relay.chains, ceremony) : [];
  const headline = recoveryCancelHeadline(outcomes);

  // A network the host can send a transaction on now.
  const actsOn = (chainId: number) => (canCancelOnNetwork ? canCancelOnNetwork(chainId) : chainId === connectedChainId);
  // A cancel sent as a transaction left nothing more to send there: the request is gone, or the
  // recovery already completed.
  const settledOnNetwork = (chainId: number) =>
    networkCancel?.chainId === chainId && (networkCancel.state === 'done' || networkCancel.state === 'completed');
  // The last cancel sent as a transaction may not have stopped the request: it is offered again.
  const networkCancelRetryable =
    !!networkCancel && networkCancel.state !== 'sending' && recoveryNetworkCancelRetryable(networkCancel.state);
  // The networks a relayed cancel can't reach where the request can still complete, after the
  // outcome: paused there, or held there without being listed.
  const unreachableByRelay: Array<{ chainId: number; why: 'paused' | 'unlisted' }> = [
    ...recoveryCancelPausedChainIds(outcomes).map((chainId) => ({ chainId, why: 'paused' as const })),
    ...lastReview.unlisted
      .filter((entry) => !outcomes.some((network) => network.chainId === entry.chainId))
      .map((entry) => ({ chainId: entry.chainId, why: 'unlisted' as const })),
  ];
  // Before any relayed cancel: the networks the review showed paused, and those held unlisted.
  const reviewUnreachable = [
    ...lastReview.networks
      .filter((network) => network.status === 'skipped' && network.reason === 'switched-off')
      .map((network) => network.chainId),
    ...lastReview.unlisted.map((entry) => entry.chainId),
  ];
  // The outcome offers "Cancel again" only while a relayed cancel can reach a network now.
  const offersCancelAgain = !!result && recoveryCancelAgainChainIds(outcomes).length > 0;
  // Once the app has its answer the screen waits on the user only while it offers something they
  // can do now: a hold must not keep it open for what can only be tried later.
  const offersTransaction =
    !!onCancelOnNetwork &&
    (result ? unreachableByRelay.map((network) => network.chainId) : reviewUnreachable).some(
      (chainId) => actsOn(chainId) && !settledOnNetwork(chainId)
    );
  const answered = !!result || networkCancel?.state === 'done';
  const awaitingUser =
    networkCancel?.state === 'sending' ||
    (answered && (offersCancelAgain || offersTransaction || !!error || !!failure || networkCancelRetryable));
  useEffect(() => {
    onAwaitingUserChange?.(awaitingUser);
  }, [awaitingUser, onAwaitingUserChange]);
  const finish = () => {
    if (result) onDone({ ...result, chains: relay.chains }, { cancelledEverywhere: headline === 'cancelled' });
  };

  const header = (title: string) => (
    <div className="flex-none px-6 pt-6">
      <DialogAppHeader appName={appName} appLogoUrl={appLogoUrl} origin={origin} />
      <h2 className="text-foreground text-title-xl mt-4">{title}</h2>
    </div>
  );

  const errorLine = failure ? (
    <RecoveryErrorNotice failure={failure} />
  ) : (
    error && (
      <div className="bg-destructive/10 rounded-box p-3">
        <p className="text-destructive dark:text-negative text-body">{error}</p>
      </div>
    )
  );

  /**
   * What the screen offers for a network where the request can still complete while a relayed
   * cancel can't reach it: a cancel sent as a transaction from the account there, with its network
   * fee, when the host can send one now; otherwise where to go to send it. Null when the host sends
   * none. After one was sent: cancelled only once the request is gone there, the recovery already
   * completed once its new passkey owns the account there, and otherwise what happened, with the
   * button to send it again.
   */
  const transactionOffer = (chainId: number, shown: RecoveryCancelNetwork[]): ReactNode => {
    if (!onCancelOnNetwork) return null;
    const name = chainName(chainId);
    const state: RecoveryNetworkCancel | null = networkCancel?.chainId === chainId ? networkCancel : null;
    if (state?.state === 'done' || state?.state === 'completed') {
      return (
        <p
          key={`tx-${chainId}`}
          className={cn(
            'text-body-sm font-medium',
            state.state === 'done' ? 'text-success' : 'text-destructive dark:text-negative'
          )}
        >
          {recoveryNetworkCancelText(state.state, name)}
        </p>
      );
    }
    if (!actsOn(chainId)) {
      return (
        <p key={`tx-${chainId}`} className="text-foreground text-body-sm">
          {`Connect on ${name} to cancel it there.`}
        </p>
      );
    }
    const sending = state?.state === 'sending';
    const outcome = state && state.state !== 'sending' ? state.state : null;
    const sponsored = sponsoredOn?.(chainId) ?? false;
    return (
      <div key={`tx-${chainId}`} className="flex w-full flex-col gap-2">
        {outcome && (
          <p className="text-destructive dark:text-negative text-body-sm font-medium">
            {recoveryNetworkCancelText(outcome, name)}
          </p>
        )}
        {outcome === 'failed' && state?.failure && <RecoveryErrorNotice failure={wordsOnly(state.failure)} />}
        <p className="text-muted-foreground text-body-sm">
          {sponsored
            ? `This is a transaction on ${name}. Its network fee is paid by this app.`
            : `This is a transaction on ${name} with a network fee.`}
        </p>
        {estimateCancelOnNetwork && (
          <NetworkCancelFee
            chainId={chainId}
            estimate={estimateCancelOnNetwork}
            sponsored={sponsored}
            icon={icons[chainId]}
          />
        )}
        <Button
          variant="destructive"
          onClick={() => onCancelOnNetwork(chainId, shown)}
          disabled={sending || networkCancel?.state === 'sending' || isCancelling}
          className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
        >
          {sending && <Spinner className="size-4" />}
          {`Cancel on ${name} with a transaction`}
        </Button>
      </div>
    );
  };

  const renderLoad = () => {
    if (problem === 'not-found') {
      return (
        <RecoveryNotice tone="destructive" title="This request doesn’t exist or is no longer available">
          Check the link you were given.
        </RecoveryNotice>
      );
    }
    if (problem === 'unverified') {
      return (
        <RecoveryNotice tone="destructive" title="This request couldn’t be verified">
          What came back for it isn’t the request its link names, so nothing can be cancelled from here.
        </RecoveryNotice>
      );
    }
    // The reads stopped for good: why, in place of a promise to try again.
    if (readFailure) return <RecoveryErrorNotice failure={readFailure} />;
    if (failed) {
      return (
        <RecoveryNotice tone="destructive" title="This request couldn’t be loaded">
          Check your connection. This screen tries again on its own.
        </RecoveryNotice>
      );
    }
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <Spinner className="size-5" />
      </div>
    );
  };

  /**
   * The networks where the request is closed although the backend may still report it open there,
   * each said once: "Cancelled on <network>" where this screen's own cancel on that network landed
   * and no line offering that cancel shows any more, and "Closed on <network>" where the backend
   * reports the request waiting out its delay while the manager there holds none
   * (`recoveryClosedOnChainIds`).
   *
   * @param offered - Whether a line offering a cancel on the network shows: it says the outcome itself
   */
  const closedLines = (
    request: Ceremony,
    onChain: RecoveryRequestOnChain[],
    offered: (chainId: number) => boolean
  ): { cancelledHere: number | null; lines: ReactNode } => {
    const cancelledHere = landedOn !== null && !offered(landedOn) ? landedOn : null;
    const closed = recoveryClosedOnChainIds(request, onChain).filter((chainId) => chainId !== cancelledHere);
    return {
      cancelledHere,
      lines: (
        <>
          {cancelledHere !== null && (
            <p className="text-success text-body-sm font-medium">
              {recoveryNetworkCancelText('done', chainName(cancelledHere))}
            </p>
          )}
          {closed.length > 0 && (
            <p className="text-muted-foreground text-body-sm">{recoveryClosedOnText(closed, chainNames)}</p>
          )}
        </>
      ),
    };
  };

  const renderNothingToCancel = (request: Ceremony, onChain: RecoveryRequestOnChain[]) => {
    const stage = recoveryRequestStage(request, onChain);
    const closed = closedLines(request, onChain, () => false);
    if (stage === 'collecting' || stage === 'held') {
      const delay = ceremonyDetailsKnown(request) ? minimumRecoveryDelay(request.guardians, request.threshold) : null;
      const then =
        delay === null
          ? 'Then it waits before it can complete, and you can cancel it during that wait.'
          : delay === 0
            ? 'Then it can complete right away, with no time to cancel.'
            : `Then it waits ${formatRecoveryDelay(delay)} before it can complete, and you can cancel it during that wait.`;
      return (
        <RecoveryNotice tone="warning" title="Nothing to cancel yet">
          {stage === 'held'
            ? 'Enough guardians approved, but a daily limit is holding the request, so it hasn’t reached any network. It goes out if a guardian approves again later today.'
            : 'The request reaches the networks only once enough guardians approve.'}{' '}
          {stage === 'held' ? '' : `${then} `}If it wasn’t you, tell your guardians not to approve it
          {stage === 'held' ? ' again' : ''}.
        </RecoveryNotice>
      );
    }
    return (
      <>
        <RecoveryNotice tone="info" title="Nothing to cancel">
          {stage === 'recovered'
            ? 'The recovery already went through.'
            : stage === 'closed'
              ? `${RECOVERY_REQUEST_ENDING_TEXT.closed.title} ${RECOVERY_REQUEST_ENDING_TEXT.closed.detail}`
              : stage === 'cancelled' || stage === 'expired' || stage === 'failed'
                ? RECOVERY_REQUEST_ENDING_TEXT[stage].detail
                : null}
        </RecoveryNotice>
        {closed.lines}
      </>
    );
  };

  /**
   * A network where the request can still complete while the cancel can't be sent there: said in
   * red, with what the owner can do about it.
   */
  const stillOpenLine = (
    request: Ceremony,
    network: Extract<RecoveryCancelNetwork, { status: 'skipped' }>,
    onChain: RecoveryRequestOnChain[],
    shown: RecoveryCancelNetwork[]
  ) => {
    const chain = request.chains.find((entry) => entry.chainId === network.chainId);
    if (!chain || network.reason === 'nothing-to-cancel') return null;
    const { canComplete, executeAt } = recoveryCanComplete(
      chain,
      onChain.find((entry) => entry.chainId === network.chainId)
    );
    if (!canComplete) return null;
    const name = chainName(network.chainId);
    const after = `This request can still complete on ${name} after ${
      executeAt ? formatRecoveryDueAt(executeAt) : 'its waiting period'
    }.`;
    // Paused there: the relay refuses a cancel naming it, so a transaction from the account is the way.
    const offer = network.reason === 'switched-off' ? transactionOffer(network.chainId, shown) : null;
    if (offer) {
      return (
        <RecoveryNotice key={network.chainId} tone="destructive" action={offer}>
          {`${after} Recovery is paused there, so a cancel can’t be sent there the usual way.`}
        </RecoveryNotice>
      );
    }
    const next =
      network.reason === 'not-owner'
        ? `Sign in with a passkey that controls the account on ${name}, then cancel it there.`
        : network.reason === 'switched-off'
          ? 'Try again later.'
          : 'Try again in a moment.';
    return (
      <RecoveryNotice key={network.chainId} tone="destructive">
        {`${after} A cancel can’t be sent there right now. ${next}`}
      </RecoveryNotice>
    );
  };

  /**
   * A network the request doesn't list whose manager holds it anyway: it can complete there, and
   * a relayed cancel can't name it.
   */
  const unlistedLine = (held: RecoveryRequestOnChain, shown: RecoveryCancelNetwork[]) => {
    const name = chainName(held.chainId);
    const offer = transactionOffer(held.chainId, shown);
    return (
      <RecoveryNotice key={`unlisted-${held.chainId}`} tone="destructive" action={offer ?? undefined}>
        {`This request can still complete on ${name} after ${
          held.executeAt ? formatRecoveryDueAt(held.executeAt) : 'its waiting period'
        }. It isn’t listed for ${name}, so a cancel can’t be sent there the usual way.${
          offer ? '' : ' A cancel can’t be sent there from this screen.'
        }`}
      </RecoveryNotice>
    );
  };

  const renderNetworks = (request: Ceremony) => {
    if (review.state === 'checking') {
      return (
        <div className="text-muted-foreground text-body-sm flex items-center gap-2 px-3">
          <Spinner className="size-3.5" />
          Checking each network…
        </div>
      );
    }
    if (review.state === 'failed') {
      return (
        <RecoveryNotice
          tone="warning"
          title="We couldn’t check where this request stands"
          action={
            <Button
              variant="secondary"
              onClick={review.retry}
              className="rounded-box text-button h-11 px-4 font-semibold"
            >
              Try again
            </Button>
          }
        >
          Nothing is cancelled until it can be checked. Try again.
        </RecoveryNotice>
      );
    }

    if (included.length === 0 && review.unlisted.length === 0 && recoveryNothingToCancel(request, review.onChain)) {
      return renderNothingToCancel(request, review.onChain);
    }

    const leftOut = review.networks.filter(
      (network): network is Extract<RecoveryCancelNetwork, { status: 'skipped' }> => network.status === 'skipped'
    );
    const stillOpen = leftOut
      .map((network) => stillOpenLine(request, network, review.onChain, review.networks))
      .filter(Boolean);
    const unchecked = leftOut.filter((network) => network.reason === 'unreachable').map((network) => network.chainId);
    // Where `stillOpenLine` or `unlistedLine` offers a cancel with a transaction, which says its own outcome.
    const offered = (chainId: number) =>
      review.unlisted.some((held) => held.chainId === chainId) ||
      leftOut.some((network) => {
        const chain = request.chains.find((entry) => entry.chainId === chainId);
        return (
          network.chainId === chainId &&
          network.reason === 'switched-off' &&
          !!chain &&
          recoveryCanComplete(
            chain,
            review.onChain.find((entry) => entry.chainId === chainId)
          ).canComplete
        );
      });
    const closed = closedLines(request, review.onChain, offered);

    return (
      <>
        <div className="flex flex-col gap-2">
          <SectionHeading label="Networks" />
          <div className="border-border rounded-box overflow-hidden border">
            {included.length > 0 && (
              <NetworkGroup
                rows={included.map((network) => ({
                  network,
                  note: undelivered.includes(network.chainId) ? 'Earlier cancel didn’t go through' : undefined,
                }))}
                icons={icons}
                status={<span className="text-foreground text-body-sm flex-none">Included</span>}
              />
            )}
            {leftOut.map((network) => (
              <NetworkGroup
                key={network.chainId}
                rows={[{ network, note: LEFT_OUT_TEXT[network.reason] }]}
                icons={icons}
                status={<Badge tone="warning">Not included</Badge>}
              />
            ))}
            {included.length > 0 && <NetworkFeesRow />}
          </div>
        </div>

        {stillOpen}
        {review.unlisted.map((held) => unlistedLine(held, review.networks))}
        {closed.lines}

        {unchecked.length > 0 && (
          <RecoveryNotice
            tone="warning"
            title={`We couldn’t check ${chainNames(unchecked)}`}
            action={
              <Button
                variant="secondary"
                onClick={review.retry}
                className="rounded-box text-button h-11 px-4 font-semibold"
              >
                Try again
              </Button>
            }
          >
            A cancel goes only where the request could be checked. Try again to check it there.
          </RecoveryNotice>
        )}

        {included.length === 0 &&
          stillOpen.length === 0 &&
          review.unlisted.length === 0 &&
          unchecked.length === 0 &&
          closed.cancelledHere === null && (
            <RecoveryNotice
              tone="warning"
              title="A cancel can’t be sent right now"
              action={
                <Button
                  variant="secondary"
                  onClick={review.retry}
                  className="rounded-box text-button h-11 px-4 font-semibold"
                >
                  Try again
                </Button>
              }
            >
              Where this request stands is changing. Try again in a moment.
            </RecoveryNotice>
          )}
      </>
    );
  };

  const renderReview = () => (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(foreign ? 'Recovery request' : 'Cancel this recovery?')}

      <RecoveryScreen
        className="pt-4"
        footer={
          foreign ? (
            <Button
              variant="secondary"
              onClick={onCancel}
              className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1"
            >
              Close
            </Button>
          ) : (
            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={onCancel}
                disabled={isCancelling}
                className="rounded-box text-button h-11 flex-[44] font-semibold focus-visible:ring-1"
              >
                Not now
              </Button>
              <Button
                variant="destructive"
                onClick={onConfirm}
                disabled={!canConfirm}
                className="rounded-box text-button h-11 flex-[56] font-semibold focus-visible:ring-1"
              >
                {undelivered.length > 0 ? 'Cancel again' : 'Cancel recovery'}
              </Button>
            </div>
          )
        }
      >
        {!ceremony || problem ? (
          renderLoad()
        ) : foreign ? (
          <RecoveryNotice tone="destructive" title="This request is for another account">
            It asks to add a new passkey to {owner}. Only that account’s owner can cancel it.
          </RecoveryNotice>
        ) : !listsNetworks ? (
          <RecoveryNotice
            tone="destructive"
            title="This request couldn’t be loaded"
            action={
              <Button
                variant="secondary"
                onClick={review.retry}
                className="rounded-box text-button h-11 px-4 font-semibold"
              >
                Try again
              </Button>
            }
          >
            No network is listed for it. This screen tries again on its own.
          </RecoveryNotice>
        ) : (
          <>
            <p className="text-muted-foreground text-body">
              Someone asked to add a new passkey to {owner}. If it wasn’t you, cancel it.
            </p>

            <div className="flex flex-col gap-2">
              <SectionHeading label="Request" />
              <div className="border-border rounded-box overflow-hidden border">
                <RecoveryFact label="Requested">{formatRecoveryOpened(ceremony.createdAt)}</RecoveryFact>
                <RecoveryFact label="New passkey">
                  <span className="text-body-xs font-mono font-medium">
                    {getDisplayAddress(undefined, recoveryMethodAddress(ceremony.subject) ?? ceremony.subject)}
                  </span>
                </RecoveryFact>
                <RecoveryFact label="Approvals">
                  {ceremonyDetailsKnown(ceremony)
                    ? `${ceremony.collected} of ${ceremony.threshold}`
                    : RECOVERY_DETAILS_UNREAD_TEXT}
                </RecoveryFact>
                <RecoveryFact label="Could finish">
                  {formatRecoveryCouldFinish(
                    ceremony,
                    ceremonyDetailsKnown(ceremony)
                      ? minimumRecoveryDelay(ceremony.guardians, ceremony.threshold)
                      : null,
                    undefined,
                    review.state === 'ready' ? [...review.onChain, ...review.unlisted] : null
                  )}
                </RecoveryFact>
              </div>
            </div>

            {undelivered.length > 0 && (
              <RecoveryNotice
                tone="warning"
                title={`An earlier cancel didn’t go through on ${chainNames(undelivered)}`}
              >
                The request is still open there. Cancel again to stop it.
              </RecoveryNotice>
            )}

            {renderNetworks(ceremony)}
            {errorLine}
          </>
        )}
      </RecoveryScreen>
    </div>
  );

  return (
    <ShellDialog
      open={open}
      onOpenChange={(next) => {
        // Closing the outcome is Done: the cancel already happened.
        if (!next && result) finish();
        else onOpenChange(next);
      }}
      dismissable={!isCancelling}
      onClose={result ? finish : onCancel}
      contentClassName="min-h-[510px]"
    >
      {isCancelling ? (
        <ProcessingScreen
          seedAddress={ceremony?.account ?? ''}
          avatarUrl={avatar}
          appAvatar={<AppAvatar appName={appName} appLogoUrl={appLogoUrl} />}
          title="Cancelling recovery"
          subtitle="Confirm with your passkey"
        />
      ) : result ? (
        <RecoveryCancelled
          outcomes={outcomes}
          headline={headline}
          timedOut={relay.timedOut}
          missing={relay.missing}
          refresh={{ failed: relay.failed, stopped: !!relay.error }}
          header={header}
          apiKey={apiKey}
          error={errorLine}
          onCancelAgain={onConfirm}
          onDone={finish}
          canCancelAgain={offersCancelAgain}
          unreachable={unreachableByRelay.map(({ chainId, why }) => ({
            chainId,
            why,
            offer: transactionOffer(chainId, result.networks),
          }))}
        />
      ) : (
        renderReview()
      )}
    </ShellDialog>
  );
};

/**
 * The outcome per network. The cancel is relayed, so the relayer's status per network is polled,
 * and the request itself is read again until every network that had it reads cancelled. Where it
 * did not go through, "Cancel again" sends a new cancel to wherever it is still open.
 */
function RecoveryCancelled({
  outcomes,
  headline,
  timedOut,
  missing,
  refresh,
  header,
  apiKey,
  error,
  onCancelAgain,
  onDone,
  canCancelAgain,
  unreachable,
}: {
  outcomes: RecoveryCancelNetworkOutcome[];
  headline: keyof typeof HEADLINE_TEXT;
  timedOut: boolean;
  /** The relayed cancel can no longer be looked up: its last statuses stay on screen. */
  missing: boolean;
  /** The last poll of the relayed cancel failed, and whether polling stopped for good. */
  refresh: { failed: boolean; stopped: boolean };
  header: (title: string) => ReactNode;
  apiKey?: string;
  error?: ReactNode;
  onCancelAgain: () => void;
  onDone: () => void;
  /** A relayed cancel sent now could reach a network where this one did not go through. */
  canCancelAgain: boolean;
  /**
   * The networks a relayed cancel can't reach where the request can still complete (paused there,
   * or held there without being listed), each with what the screen offers there; null offers
   * nothing, and the network is to be tried again later.
   */
  unreachable: Array<{ chainId: number; why: 'paused' | 'unlisted'; offer: ReactNode }>;
}) {
  const icons = useChainIcons(apiKey);
  const where = (...kinds: RecoveryCancelOutcome[]) =>
    outcomes.filter((network) => kinds.includes(network.outcome)).map((network) => network.chainId);
  const notSent = (reason: RecoveryCancelSkipReason) =>
    outcomes.filter((network) => network.outcome === 'not-sent' && network.reason === reason).map((n) => n.chainId);

  const stillOpen = where('not-cancelled', 'paused', 'not-sent');
  const wentThrough = where('went-through');
  // Paused, or held without being listed, with nothing to press now.
  const pausedLater = unreachable
    .filter((network) => network.offer === null && network.why === 'paused')
    .map((network) => network.chainId);
  const unlistedLater = unreachable
    .filter((network) => network.offer === null && network.why === 'unlisted')
    .map((network) => network.chainId);
  const offers = unreachable.filter((network) => network.offer !== null);
  const notOwner = notSent('not-owner');
  const retryable = [...where('not-cancelled'), ...notSent('unreachable')];

  const lines: string[] = [];
  if (headline === 'cancelled') {
    lines.push(
      'That new passkey can’t be added now. Anyone trying again has to start a new request, and your guardians would have to approve it again.'
    );
  } else if (headline === 'on-its-way') {
    lines.push(
      timedOut
        ? 'Still on its way. This screen keeps checking while it’s open.'
        : 'Your cancel is on its way. This screen updates as each network confirms it.'
    );
  } else if (headline === 'nothing') {
    lines.push('There was no request left to cancel on any network.');
  } else {
    if (stillOpen.length > 0) {
      lines.push(`It didn’t go through on ${chainNames(stillOpen)}. The request is still open there.`);
    }
    if (wentThrough.length > 0) lines.push(`The recovery already went through on ${chainNames(wentThrough)}.`);
    if (retryable.length > 0) lines.push(`Cancel again now to stop it on ${chainNames(retryable)}.`);
    if (pausedLater.length > 0) lines.push(`Recovery is paused on ${chainNames(pausedLater)}. Try again later.`);
    if (unlistedLater.length > 0) {
      lines.push(
        `The request isn’t listed for ${chainNames(unlistedLater)}, so a cancel can’t be sent there from this screen.`
      );
    }
    if (notOwner.length > 0) {
      lines.push(`To cancel it on ${chainNames(notOwner)}, sign in with a passkey that controls the account there.`);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(HEADLINE_TEXT[headline])}

      <RecoveryScreen
        footer={
          canCancelAgain ? (
            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={onDone}
                className="rounded-box text-button h-11 flex-[44] font-semibold focus-visible:ring-1"
              >
                Done
              </Button>
              <Button
                variant="destructive"
                onClick={onCancelAgain}
                className="rounded-box text-button h-11 flex-[56] font-semibold focus-visible:ring-1"
              >
                Cancel again
              </Button>
            </div>
          ) : (
            <Button onClick={onDone} className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1">
              Done
            </Button>
          )
        }
      >
        <div className="border-border rounded-box overflow-hidden border">
          {outcomes.map((network) => (
            <div
              key={network.chainId}
              className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2 first:border-t-0"
            >
              <span className="flex min-w-0 items-center gap-2">
                <NetworkIcon icon={icons[network.chainId]} />
                <span className="flex min-w-0 flex-col">
                  <span className="text-foreground text-body-sm font-medium">{chainName(network.chainId)}</span>
                  {network.reason && (
                    <span className="text-muted-foreground text-body-xs">{LEFT_OUT_TEXT[network.reason]}</span>
                  )}
                </span>
              </span>
              <span
                className={cn(
                  'text-body-sm flex flex-none items-center gap-1.5 font-medium',
                  network.outcome === 'cancelled' || network.outcome === 'nothing-there'
                    ? 'text-success'
                    : network.outcome === 'on-its-way'
                      ? 'text-muted-foreground'
                      : network.outcome === 'paused'
                        ? 'text-warning'
                        : 'text-destructive dark:text-negative'
                )}
              >
                {network.outcome === 'on-its-way' && <Spinner className="size-3.5" />}
                {network.outcome === 'cancelled' && <SuccessCheck size={16} />}
                {OUTCOME_TEXT[network.outcome]}
              </span>
            </div>
          ))}
        </div>
        {lines.map((line) => (
          <p
            key={line}
            className={cn(
              'text-body-sm',
              headline === 'not-everywhere' ? 'text-destructive dark:text-negative' : 'text-muted-foreground'
            )}
          >
            {line}
          </p>
        ))}
        {offers.map(({ chainId, why, offer }) => (
          <div key={chainId} className="flex flex-col gap-2">
            <p className="text-destructive dark:text-negative text-body-sm">
              {why === 'paused'
                ? `Recovery is paused on ${chainName(chainId)}, so the cancel didn’t reach it there.`
                : `The request isn’t listed for ${chainName(chainId)}, so the cancel didn’t reach it there.`}
            </p>
            {offer}
          </div>
        ))}
        {missing && (
          <p className="text-muted-foreground text-body-sm">
            This cancel can no longer be looked up. The statuses above are the last ones read.
          </p>
        )}
        <RecoveryRefreshNote failed={refresh.failed} stopped={refresh.stopped} />
        {error}
      </RecoveryScreen>
    </div>
  );
}

export * from './types';
