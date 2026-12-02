'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  isFirstRecoverySetup,
  minimumRecoveryDelay,
  planRecoveryChanges,
  type RecoveryNetworksPlan,
  type RecoverySetupResult,
  type RecoverySkippedNetwork,
  type RecoverySyncPlan,
} from '@jaw.id/core';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Spinner } from '../ui/spinner';
import { ShellDialog } from '../ShellDialog';
import { ProcessingScreen } from '../ProcessingScreen';
import { DialogAppHeader } from '../DialogAppHeader';
import { NetworkFeeRow } from '../NetworkFeeRow';
import { AppAvatar } from '../AppAvatar';
import { RecoveryErrorNotice } from '../RecoveryErrorNotice';
import { useChainIconURI, useFeeTokenPrice } from '../../hooks';
import { useRecoveryRelayBatches, useRecoveryRelayStatus } from '../../hooks/useRecoveryRelayStatus';
import { useChainIcons } from '../../hooks/useChainIcons';
import { resolveFeeBlock } from '../../utils/transactionFailure';
import {
  RECOVERY_NETWORK_NOTE_TEXT,
  RECOVERY_SETUP_PROBLEM_TEXT,
  RECOVERY_UNAVAILABLE_TEXT,
  formatRecoveryApprovals,
  recoveryDriftedNetworks,
  recoveryGuardianRows,
  recoveryNetworkNote,
  recoveryRelayState,
  recoverySetupOutcome,
  recoverySetupOutcomeTitle,
  recoverySyncActionText,
  recoverySyncConfirmationsText,
  recoverySyncOffer,
  recoveryUnavailable,
  recoveryUnreachableNetworkIds,
} from '../../utils/recoverySetup';
import type { RecoveryDialogProps, RecoverySyncOutcome } from './types';
import {
  Badge,
  GuardianIdentity,
  GuardianList,
  NetworkFeesRow,
  NetworkIcon,
  NetworkStatusList,
  RecoveryNetworks,
  RecoveryNotice,
  RecoveryRefreshNote,
  RecoveryTerms,
  SectionHeading,
  UnrecognizedMethodIdentity,
  chainName,
  chainNames,
} from './Sections';

/** What the screen shows while it waits on the networks around an activation. */
const CHECKING_TEXT = 'Checking';

/**
 * The recovery screen works like the permission screen: the app passes the end state, the screen
 * shows it and the user approves or declines. Nothing on it is editable (R16).
 *
 * The guardians are one list (the team's option 1): the end state with what is new marked, then
 * what the change removes, struck through, and how many must approve. A first setup and an edit
 * are the same one signature, relayed to every network that can take it, and JAW pays; the
 * Networks section shows, before the user confirms, every network the account is on and whether
 * the change reaches it, with why when it doesn't. A network that is behind or holds different
 * guardians can be brought into line as its own action, which only the user starts. When no
 * network can take a change yet, the screen offers the one transaction that fixes that on the
 * connected network, with its fee.
 */
export const RecoveryDialog = ({
  open,
  onOpenChange,
  accountAddress,
  origin,
  appName,
  appLogoUrl,
  config,
  plan,
  isLoadingConfig = false,
  problem,
  networkName,
  chainId,
  chainIcon,
  apiKey,
  onConfirm,
  onActivate,
  onCancel,
  onDone,
  onRetry,
  onSync,
  onRefreshNetworks,
  isSyncing = false,
  syncOutcome,
  onSyncDone,
  ownersSection,
  isProcessing,
  isActivating = false,
  isCheckingActivation = false,
  status,
  failure,
  result,
  gasFee,
  gasFeeLoading = false,
  gasEstimationError = '',
  sponsored = false,
  feeTokens,
  feeTokensLoading,
  selectedFeeToken,
  onFeeTokenSelect,
  showFeeTokenSelector,
  isPayingWithErc20,
  mainnetRpcUrl,
  nativeCurrencySymbol,
}: RecoveryDialogProps) => {
  const [zeroDelayConfirmed, setZeroDelayConfirmed] = useState(false);
  // The repair's own screen, and the networks it is for: every one that differs, or those the
  // last change left behind.
  const [repair, setRepair] = useState<{ chainIds?: number[] } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const defaultChainIcon = useChainIconURI(chainId || 1, apiKey, 24);
  const displayChainIcon = chainIcon || defaultChainIcon;

  const nativeToken = feeTokens?.find((t) => t.isNative);
  const nativeSymbol = nativeToken?.symbol || nativeCurrencySymbol || 'ETH';
  const nativeTokenPrice = useFeeTokenPrice(nativeSymbol);

  // Inside a Radix modal a nested container's wheel events get eaten — drive scrollTop manually.
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollHeight <= el.clientHeight) return;
      el.scrollTop += e.deltaY;
      e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isProcessing, isActivating, result, isLoadingConfig, repair, syncOutcome]);

  // The change is planned from the base network; with none, nothing holds a config yet.
  const base = plan?.base ?? null;
  const isFirstSetup = !base || isFirstRecoverySetup(base);
  const minimumDelay = minimumRecoveryDelay(config.recoveries, config.threshold);

  const rows = useMemo(
    () => recoveryGuardianRows(isFirstSetup ? null : base, config.recoveries),
    [isFirstSetup, base, config.recoveries]
  );
  const approvals = {
    from: isFirstSetup || !base ? undefined : { threshold: base.threshold, count: base.recoveries.length },
    to: { threshold: config.threshold, count: config.recoveries.length },
  };

  const ready = plan && !isLoadingConfig && !problem ? plan : null;

  // No network can take the change yet: why, and whether one transaction here fixes it.
  const unavailable = ready ? recoveryUnavailable(ready, chainId ?? 0) : null;
  const canActivate = unavailable === 'deploy' || unavailable === 'enable';

  // Networks that are behind or hold different guardians, and the repair for them, if core can
  // plan one. Offered on screen; nothing is signed until the user confirms it.
  const drifted = ready ? recoveryDriftedNetworks(ready) : [];
  const syncOffer = useMemo(() => (ready ? recoverySyncOffer(ready) : null), [ready]);

  // The account already holds exactly this on the base network: nothing to sign (the planner,
  // which is what gets signed, has no change). The answer is Account's own for an edit that
  // changes nothing.
  const alreadyInPlace = useMemo(
    () => !isLoadingConfig && !problem && !isFirstSetup && !!base && planRecoveryChanges(base, config).length === 0,
    [isLoadingConfig, problem, isFirstSetup, base, config]
  );

  // Same fee rules as the transaction and permission screens, for the activation transaction
  // only: a change is relayed.
  const { blockReason: feeBlock, hasSelectablePaymentOption } = resolveFeeBlock({
    feeTokens,
    gasEstimationError,
    sponsored,
    isPayingWithErc20: !!isPayingWithErc20,
    pending: gasFeeLoading,
  });
  const blockReason = canActivate ? feeBlock : null;
  const erc20CannotPay =
    canActivate && isPayingWithErc20 && (!selectedFeeToken?.gasCostMaxFormatted || !selectedFeeToken?.isSelectable);
  // What is missing, and where, when the fee can't be paid.
  const shortfall = `This account doesn’t hold enough ${nativeSymbol}, or a token the fee can be paid in, on ${networkName} to pay the network fee.`;

  const busy = isProcessing || isActivating || isCheckingActivation || isSyncing;
  const canActivateNow = canActivate && !busy && !gasFeeLoading && !blockReason && !erc20CannotPay;
  // A failure on screen offers its own next step: the buttons that sign wait until it is cleared.
  const canConfirm =
    !isLoadingConfig && !problem && !!base && !busy && !failure && (minimumDelay !== 0 || zeroDelayConfirmed);

  const hasError = !!status && status.includes('Error');
  const errorLine = (failure || hasError) && (
    <>
      {failure && <RecoveryErrorNotice failure={failure} />}
      {hasError && (
        <div className="bg-destructive/10 rounded-box p-3">
          <p className="text-destructive text-body">{status}</p>
        </div>
      )}
    </>
  );

  const header = (title: string) => (
    <div className="flex-none px-6 pt-6">
      <DialogAppHeader
        appName={appName}
        appLogoUrl={appLogoUrl}
        origin={origin}
        chainName={networkName}
        chainIcon={displayChainIcon}
      />
      <h2 className="text-foreground text-title-xl mt-4">{title}</h2>
    </div>
  );

  const appAvatar = <AppAvatar appName={appName} appLogoUrl={appLogoUrl} />;

  // From the outcome: read the networks again so the repair is planned from the change just made.
  const openRepair = async (chainIds?: number[]) => {
    if (onRefreshNetworks) {
      setRefreshing(true);
      try {
        await onRefreshNetworks();
      } finally {
        setRefreshing(false);
      }
    }
    setRepair({ chainIds });
  };

  const repairNotice = syncOffer && ready && (
    <RecoveryNotice
      tone="warning"
      title="Not every network has these guardians"
      action={
        <Button
          variant="secondary"
          onClick={() => setRepair({})}
          disabled={busy}
          className="rounded-box text-button h-11 px-4 font-semibold"
        >
          {recoverySyncActionText(ready, syncOffer, chainNames)}
        </Button>
      }
    >
      {drifted.map((network) => recoveryNetworkNote(network, chainName(network.chainId))).join(' ')}
    </RecoveryNotice>
  );

  const renderReview = () => (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(isFirstSetup ? 'Set up recovery' : 'Update recovery')}

      <div ref={scrollRef} className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
        {problem && !failure && (
          <RecoveryNotice tone="destructive" title={RECOVERY_SETUP_PROBLEM_TEXT[problem].text}>
            {RECOVERY_SETUP_PROBLEM_TEXT[problem].detail}
          </RecoveryNotice>
        )}

        {isLoadingConfig ? (
          <div className="flex min-h-[200px] items-center justify-center">
            <Spinner className="size-5" />
          </div>
        ) : (
          <>
            {alreadyInPlace && (
              <div className="bg-success/10 text-success rounded-box text-body-sm p-3 font-medium">
                {drifted.length === 0
                  ? 'Already set up. Recovery on this account matches what this app asks for.'
                  : `Already set up on ${chainNames(
                      (plan?.networks ?? []).filter((n) => n.status === 'ready').map((n) => n.chainId)
                    )}.`}
              </div>
            )}
            {unavailable && plan && (
              <RecoveryNotice
                tone={canActivate ? 'warning' : 'destructive'}
                title={RECOVERY_UNAVAILABLE_TEXT[unavailable].text}
              >
                {RECOVERY_UNAVAILABLE_TEXT[unavailable].detail(
                  unavailable === 'unreachable' ? chainNames(recoveryUnreachableNetworkIds(plan)) : networkName
                )}
              </RecoveryNotice>
            )}
            {canActivate && blockReason === 'funds' && (
              <RecoveryNotice tone="destructive" title={`Not enough to pay the fee on ${networkName}`}>
                {shortfall}
              </RecoveryNotice>
            )}
            <GuardianList rows={rows} approvals={approvals} chainId={chainId} mainnetRpcUrl={mainnetRpcUrl} />
            {!alreadyInPlace && <RecoveryTerms minimumDelay={minimumDelay} />}
            {base && plan && (!alreadyInPlace || drifted.length > 0) && (
              <RecoveryNetworks networks={plan.networks} connectedChainId={chainId} apiKey={apiKey} />
            )}
            {repairNotice}
            {ownersSection}
          </>
        )}

        {!alreadyInPlace && minimumDelay === 0 && (
          <label className="border-destructive/40 rounded-box flex cursor-pointer items-start gap-2 border p-3">
            <Checkbox
              checked={zeroDelayConfirmed}
              onCheckedChange={(checked) => setZeroDelayConfirmed(checked === true)}
              disabled={busy}
              className="mt-0.5"
            />
            <span className="text-destructive text-body-sm">
              I understand recovery can complete instantly, with no chance to cancel.
            </span>
          </label>
        )}

        {errorLine}
      </div>

      <div className="border-border/40 flex-none space-y-2 border-t px-6 pb-5 pt-3">
        {canActivate && (
          <NetworkFeeRow
            blockReason={blockReason}
            fundsShortfallDetail={shortfall}
            gasFee={gasFee}
            gasFeeLoading={gasFeeLoading}
            sponsored={sponsored}
            nativeSymbol={nativeSymbol}
            nativeTokenPrice={nativeTokenPrice}
            networkName={networkName}
            chainId={chainId}
            chainIcon={displayChainIcon}
            feeTokens={feeTokens}
            feeTokensLoading={feeTokensLoading}
            selectedFeeToken={selectedFeeToken}
            onFeeTokenSelect={onFeeTokenSelect}
            showFeeTokenSelector={showFeeTokenSelector}
            isPayingWithErc20={isPayingWithErc20}
            hasSelectablePaymentOption={hasSelectablePaymentOption}
            disabled={busy}
          />
        )}
        {canActivate && (
          <Button
            onClick={onActivate}
            disabled={!canActivateNow}
            className="rounded-box text-button h-10 w-full font-semibold focus-visible:ring-1"
          >
            {isCheckingActivation ? (
              <>
                <Spinner className="size-4" />
                {CHECKING_TEXT}
              </>
            ) : blockReason === 'funds' ? (
              `Not enough funds on ${networkName}`
            ) : (
              `Activate on ${networkName}`
            )}
          </Button>
        )}

        <div className="flex gap-2">
          <Button
            variant="secondary"
            onClick={onCancel}
            disabled={busy}
            className="rounded-box text-button h-10 flex-[44] font-semibold focus-visible:ring-1"
          >
            Cancel
          </Button>
          {alreadyInPlace ? (
            <Button
              onClick={() => onDone({ door: 'relay', chains: [] })}
              disabled={busy}
              className="rounded-box text-button h-10 flex-[56] font-semibold focus-visible:ring-1"
            >
              Done
            </Button>
          ) : (
            <Button
              onClick={onConfirm}
              disabled={!canConfirm}
              className="rounded-box text-button h-10 flex-[56] font-semibold focus-visible:ring-1"
            >
              {isFirstSetup ? 'Set up recovery' : 'Confirm changes'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );

  const repairOffer = repair && ready ? recoverySyncOffer(ready, repair.chainIds) : null;

  return (
    <ShellDialog
      open={open}
      onOpenChange={onOpenChange}
      dismissable={!busy}
      onClose={onCancel}
      contentClassName="min-h-[510px]"
    >
      {isActivating ? (
        <ProcessingScreen
          seedAddress={accountAddress}
          appAvatar={appAvatar}
          title={`Activating on ${networkName}`}
          subtitle="Confirm with your passkey"
        />
      ) : isProcessing ? (
        <ProcessingScreen
          seedAddress={accountAddress}
          appAvatar={appAvatar}
          title={isFirstSetup ? 'Setting up recovery' : 'Updating recovery'}
          subtitle="Confirm with your passkey"
        />
      ) : isSyncing ? (
        <ProcessingScreen
          seedAddress={accountAddress}
          appAvatar={appAvatar}
          title="Bringing networks in line"
          subtitle="Confirm with your passkey"
        />
      ) : syncOutcome ? (
        <RepairDone
          outcome={syncOutcome}
          header={header}
          apiKey={apiKey}
          onDone={() => {
            setRepair(null);
            onSyncDone?.();
          }}
        />
      ) : repairOffer && ready ? (
        <RepairReview
          plan={ready}
          offer={repairOffer}
          header={header}
          chainId={chainId}
          mainnetRpcUrl={mainnetRpcUrl}
          error={errorLine}
          onBack={() => setRepair(null)}
          onConfirm={() => onSync?.(repair?.chainIds)}
          disabled={busy}
          confirmDisabled={!!failure}
        />
      ) : result ? (
        <RecoveryDone
          result={result}
          isFirstSetup={isFirstSetup}
          header={header}
          apiKey={apiKey}
          error={errorLine}
          busy={busy || refreshing}
          retryDisabled={!!failure}
          onRetry={onRetry}
          onRepair={onSync ? openRepair : undefined}
          onDone={onDone}
        />
      ) : (
        renderReview()
      )}
    </ShellDialog>
  );
};

/** The skipped networks of a change, each as the sentence that says why. */
function SkippedLines({ skipped }: { skipped: readonly RecoverySkippedNetwork[] }) {
  if (skipped.length === 0) return null;
  return (
    <RecoveryNotice tone="warning" title="Not changed on every network">
      {skipped.map(({ chainId, reason }) => RECOVERY_NETWORK_NOTE_TEXT[reason](chainName(chainId))).join(' ')}
    </RecoveryNotice>
  );
}

/**
 * A·05: the outcome per network. Every change is relayed, so its networks are polled until none
 * can still move. The title says recovery is on only once a network holds the change; when none
 * took it, it says so, each network with its reason, and offers to try again. Networks the change
 * was not relayed to are named with why, and the ones a repair can fix are offered it. Done is
 * always enabled: the work carries on in the background, and the result the dApp gets carries the
 * latest statuses.
 */
function RecoveryDone({
  result,
  isFirstSetup,
  header,
  apiKey,
  error,
  busy,
  retryDisabled = false,
  onRetry,
  onRepair,
  onDone,
}: {
  result: RecoverySetupResult;
  isFirstSetup: boolean;
  header: (title: string) => ReactNode;
  apiKey?: string;
  error?: ReactNode;
  busy: boolean;
  /** A failure on screen offers its own next step: Try again waits until it is cleared. */
  retryDisabled?: boolean;
  onRetry?: () => void;
  onRepair?: (chainIds: number[]) => void;
  onDone: (result: RecoverySetupResult) => void;
}) {
  const {
    chains,
    timedOut,
    missing,
    failed,
    error: stoppedWith,
  } = useRecoveryRelayStatus(result.batchId, result.chains, apiKey);
  const outcome = recoverySetupOutcome(chains);
  const skipped = result.skipped ?? [];
  const fixable = skipped.filter(({ reason }) => reason === 'behind' || reason === 'out-of-sync');
  const states = chains.map((chain) => recoveryRelayState(chain.status));
  const onItsWay = states.includes('updating');
  const someFailed = states.includes('failed') || states.includes('paused');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(recoverySetupOutcomeTitle(outcome, isFirstSetup))}

      <div className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
        {chains.length > 0 && <NetworkStatusList chains={chains} apiKey={apiKey} />}
        {outcome === 'not-applied' ? (
          <p className="text-destructive dark:text-negative text-body-sm">
            {chains.length > 0
              ? 'No network took this change. Each network above says why. Try again, or close this and try later.'
              : 'This change didn’t go to any network. Try again, or close this and try later.'}
          </p>
        ) : (
          <p className="text-muted-foreground text-body-sm">
            {timedOut
              ? 'Still updating. This screen keeps checking while it’s open.'
              : onItsWay
                ? 'This screen updates as each network confirms it.'
                : someFailed
                  ? 'A network that didn’t go through can be updated again from recovery settings.'
                  : 'Each network above holds the change.'}
          </p>
        )}
        {missing && (
          <p className="text-muted-foreground text-body-sm">
            This change can no longer be looked up. The statuses above are the last ones read.
          </p>
        )}
        <RecoveryRefreshNote failed={failed} stopped={!!stoppedWith} />
        <SkippedLines skipped={skipped} />
        {error}
      </div>

      <div className="border-border/40 flex-none space-y-2 border-t px-6 pb-5 pt-3">
        {fixable.length > 0 && onRepair && (
          <Button
            variant="secondary"
            onClick={() => onRepair(fixable.map(({ chainId }) => chainId))}
            disabled={busy}
            className="rounded-box text-button h-10 w-full font-semibold focus-visible:ring-1"
          >
            {fixable.every(({ reason }) => reason === 'behind')
              ? `Set up on ${chainNames(fixable.map(({ chainId }) => chainId))}`
              : `Bring ${chainNames(fixable.map(({ chainId }) => chainId))} in line`}
          </Button>
        )}
        <div className="flex gap-2">
          {outcome === 'not-applied' && onRetry && (
            <Button
              variant="secondary"
              onClick={onRetry}
              disabled={busy || retryDisabled}
              className="rounded-box text-button h-10 flex-[44] font-semibold focus-visible:ring-1"
            >
              Try again
            </Button>
          )}
          <Button
            onClick={() => onDone({ ...result, chains })}
            className="rounded-box text-button h-10 flex-[56] font-semibold focus-visible:ring-1"
          >
            Done
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * The repair before it is signed: which networks get the base network's guardians, what changes
 * on each, how many confirmations it takes and that JAW pays. Nothing is signed until Confirm.
 */
function RepairReview({
  plan,
  offer,
  header,
  chainId,
  mainnetRpcUrl,
  error,
  disabled,
  confirmDisabled = false,
  onBack,
  onConfirm,
}: {
  plan: RecoveryNetworksPlan;
  offer: RecoverySyncPlan;
  header: (title: string) => ReactNode;
  chainId?: number;
  mainnetRpcUrl: string;
  error?: ReactNode;
  disabled: boolean;
  /** A failure on screen offers its own next step: Confirm waits until it is cleared. */
  confirmDisabled?: boolean;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const base = offer.base;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(recoverySyncActionText(plan, offer, chainNames))}

      <div className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
        {base && (
          <p className="text-muted-foreground text-body-sm">
            {`These networks get the same guardians as ${chainName(base.chainId)}. Nothing else in the account changes.`}
          </p>
        )}
        {offer.groups.map((group) => {
          const target = plan.networks.find((network) => network.chainId === group.chainIds[0])?.config;
          const rows =
            base && target?.status === 'OK'
              ? recoveryGuardianRows(target, base.recoveries).filter((row) => row.change !== null)
              : [];
          const threshold = base && target?.status === 'OK' && target.threshold !== base.threshold;
          return (
            <div key={group.chainIds.join(',')} className="flex flex-col gap-2">
              <SectionHeading label={chainNames(group.chainIds)} />
              <div className="border-border rounded-box overflow-hidden border">
                {rows.map(({ method, change, fromDelay, recognized }) => (
                  <div
                    key={`${method.provider}:${method.commitment}`}
                    className={`border-border/40 flex items-center gap-2 border-t px-3 py-2 first:border-t-0${
                      recognized ? '' : 'bg-destructive/10 items-start'
                    }`}
                  >
                    {recognized ? (
                      <GuardianIdentity
                        commitment={method.commitment}
                        chainId={chainId}
                        mainnetRpcUrl={mainnetRpcUrl}
                        struck={change === 'removed'}
                        full
                      />
                    ) : (
                      <UnrecognizedMethodIdentity provider={method.provider} struck={change === 'removed'} />
                    )}
                    {change === 'added' && <Badge tone="success">Added</Badge>}
                    {change === 'removed' && <Badge tone="destructive">Removed</Badge>}
                    {change === 'delay' && fromDelay !== undefined && <Badge tone="warning">New wait</Badge>}
                  </div>
                ))}
                {threshold && base && (
                  <div className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2 first:border-t-0">
                    <span className="text-foreground text-body-sm font-medium">
                      {formatRecoveryApprovals(base.threshold, base.recoveries.length)}
                    </span>
                    <Badge tone="warning">Changed</Badge>
                  </div>
                )}
              </div>
            </div>
          );
        })}
        <div className="border-border rounded-box overflow-hidden border">
          <div className="flex min-h-11 items-center justify-between gap-3 px-3 py-2">
            <span className="text-muted-foreground text-body-sm">Confirmations</span>
            <span className="text-foreground text-body-sm font-semibold">
              {recoverySyncConfirmationsText(offer.groups.length)}
            </span>
          </div>
          <NetworkFeesRow />
        </div>
        <SkippedLines skipped={offer.skipped} />
        {error}
      </div>

      <div className="border-border/40 flex flex-none gap-2 border-t px-6 pb-5 pt-3">
        <Button
          variant="secondary"
          onClick={onBack}
          disabled={disabled}
          className="rounded-box text-button h-10 flex-[44] font-semibold focus-visible:ring-1"
        >
          Back
        </Button>
        <Button
          onClick={onConfirm}
          disabled={disabled || confirmDisabled}
          className="rounded-box text-button h-10 flex-[56] font-semibold focus-visible:ring-1"
        >
          Confirm
        </Button>
      </div>
    </div>
  );
}

/**
 * The repair's outcome, per network: the groups sent, polled until none can still move, and the
 * networks a later confirmation that was refused or failed never reached.
 */
function RepairDone({
  outcome,
  header,
  apiKey,
  onDone,
}: {
  outcome: RecoverySyncOutcome;
  header: (title: string) => ReactNode;
  apiKey?: string;
  onDone: () => void;
}) {
  const icons = useChainIcons(apiKey);
  const { chains, timedOut, missing, failed, error: stoppedWith } = useRecoveryRelayBatches(outcome.batches, apiKey);
  const state = recoverySetupOutcome(chains);
  const sent = outcome.batches.flatMap((batch) => batch.chainIds);
  const title =
    state === 'applied'
      ? 'Networks brought in line'
      : state === 'in-flight'
        ? 'Bringing networks in line'
        : 'Networks weren’t changed';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(title)}

      <div className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
        {chains.length > 0 && <NetworkStatusList chains={chains} apiKey={apiKey} />}
        {outcome.notSent.length > 0 && (
          <div className="border-border rounded-box overflow-hidden border">
            {outcome.notSent.map((chainId) => (
              <div
                key={chainId}
                className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2 first:border-t-0"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <NetworkIcon icon={icons[chainId]} />
                  <span className="text-foreground text-body-sm font-medium">{chainName(chainId)}</span>
                </span>
                <span className="text-destructive dark:text-negative text-body-sm font-medium">Not sent</span>
              </div>
            ))}
          </div>
        )}
        {outcome.notSent.length > 0 && (
          <p className="text-destructive dark:text-negative text-body-sm">
            {`${sent.length > 0 ? `Sent to ${chainNames(sent)}. ` : ''}Not sent to ${chainNames(outcome.notSent)}: ${
              outcome.stopped === 'refused' ? 'the confirmation for them was refused.' : 'it couldn’t be sent.'
            } Nothing changed there.`}
          </p>
        )}
        {timedOut && (
          <p className="text-muted-foreground text-body-sm">
            Still updating. This screen keeps checking while it’s open.
          </p>
        )}
        {missing && (
          <p className="text-muted-foreground text-body-sm">
            This change can no longer be looked up. The statuses above are the last ones read.
          </p>
        )}
        <RecoveryRefreshNote failed={failed} stopped={!!stoppedWith} />
        <SkippedLines skipped={outcome.skipped} />
      </div>

      <div className="border-border/40 flex-none border-t px-6 pb-5 pt-3">
        <Button onClick={onDone} className="rounded-box text-button h-10 w-full font-semibold focus-visible:ring-1">
          Done
        </Button>
      </div>
    </div>
  );
}

// The recovery screens' notice and section label, for a host that builds a recovery page around them.
export { RecoveryNotice, SectionHeading } from './Sections';
export * from './types';
