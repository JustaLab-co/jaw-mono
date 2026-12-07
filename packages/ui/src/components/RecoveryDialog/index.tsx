'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  isFirstRecoverySetup,
  minimumRecoveryDelay,
  planRecoveryChanges,
  type RecoveryBaseOption,
  type RecoveryChange,
  type RecoveryNetworksPlan,
  type RecoveryOpenableRequest,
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
import { cn } from '../../lib/utils';
import { resolveFeeBlock } from '../../utils/transactionFailure';
import {
  RECOVERY_NETWORK_NOTE_TEXT,
  RECOVERY_SETUP_PROBLEM_TEXT,
  RECOVERY_UNAVAILABLE_TEXT,
  RECOVERY_UNREAD_REQUESTS_TEXT,
  formatRecoveryApprovals,
  recoveryAcknowledgements,
  recoveryChangeRows,
  recoveryDriftedNetworks,
  recoveryFewerApprovalsText,
  recoveryGuardianRows,
  recoveryNetworkNote,
  recoveryOpenableRequestLines,
  recoveryOpenableRequestsGoAhead,
  recoveryOpenableRequestsTitle,
  recoveryOpeningChange,
  recoveryRelayState,
  recoverySetupOutcome,
  recoverySetupOutcomeTitle,
  recoverySyncActionText,
  recoverySyncConfirmationsText,
  recoverySyncOffer,
  recoveryUnavailable,
  recoveryUnreachableNetworkIds,
  unrecognizedRecoveryMethods,
  type RecoveryOpeningChange,
} from '../../utils/recoverySetup';
import { formatRecoveryDateTime, formatRecoveryOpenedAt } from '../../utils/recoveryRequest';
import type { RecoveryDialogProps, RecoverySyncOutcome } from './types';
import { useRequestsStarted } from './useRequestsStarted';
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
  setupPlan,
  isLoadingConfig = false,
  problem,
  networkName,
  chainId,
  chainIcon,
  apiKey,
  canEditGuardians = false,
  onConfirm,
  onActivate,
  onCancel,
  onDone,
  onRetry,
  onSync,
  onPlanRepair,
  syncPlan,
  syncNetworks,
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
  // The repair's own screen, the networks it is for (every one that differs, or those the last
  // change left behind), and the network whose guardian list the user picked to keep, if they did.
  const [repair, setRepair] = useState<{ chainIds?: number[]; baseChainId?: number } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // What a change would let be opened, shown in place of the confirm step, as the plan on screen
  // named it when the step opened: the requests, whether some couldn't be checked, and what the
  // change does on the networks it writes to. For the setup, or for the repair of `chainIds`. Only
  // "Add anyway" goes ahead from it, acknowledging exactly what it shows.
  const [prompt, setPrompt] = useState<{
    kind: 'setup' | 'repair';
    requests: RecoveryOpenableRequest[];
    unread: boolean;
    writes: OpeningWrite[];
    chainIds?: number[];
  } | null>(null);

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
  }, [isProcessing, isActivating, result, isLoadingConfig, repair, syncOutcome, prompt]);

  // The change is planned from the base network; with none, nothing holds a config yet. Given the
  // plan core signs, the base is that plan's, so the list marks what is signed.
  const planned = setupPlan !== undefined;
  const base = planned ? (setupPlan?.base ?? null) : (plan?.base ?? null);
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
    () =>
      !isLoadingConfig &&
      !problem &&
      !isFirstSetup &&
      !!base &&
      (setupPlan ? setupPlan.changes.length === 0 : !planned && planRecoveryChanges(base, config).length === 0),
    [isLoadingConfig, problem, isFirstSetup, base, config, setupPlan, planned]
  );
  // The base is another network's when the connected one holds another list: the screen says so
  // above the guardians, "most" only when more than half of the networks with guardians hold the
  // base's list, how many of them when it is only the list held most, else naming the network the
  // change is planned from, and offers the repair for it like any other.
  const connected = plan?.networks.find((network) => network.chainId === chainId);
  const connectedDiffers =
    !!plan?.base &&
    plan.connectedIsBase === false &&
    (connected?.status === 'behind' || connected?.status === 'out-of-sync');
  const baseHeldBy = plan?.base && recoveryListShare(plan.baseOptions ?? [], plan.base.chainId);
  const baseNote =
    connectedDiffers && plan?.base
      ? plan.baseChoice === 'majority'
        ? `These are the guardians most of your networks have. ${chainName(chainId ?? 0)} has a different list.`
        : plan.baseChoice === 'plurality' && baseHeldBy
          ? `These are the guardians ${baseHeldBy.held} of your ${baseHeldBy.of} networks have. ${chainName(chainId ?? 0)} has a different list.`
          : `These are the guardians ${chainName(plan.base.chainId)} has. ${chainName(chainId ?? 0)} has a different list.`
      : null;

  // The guardian lists the networks hold, when they hold more than one: the repair asks which to
  // keep before it shows what changes. With a list more than half of them hold, that one is picked
  // to start with; otherwise none is. Picking needs the repair to be read again, so only with
  // `onPlanRepair`, and only a list with guardians can be the one a repair copies.
  const baseOptions = (ready?.baseOptions ?? []).filter((option) => option.config.recoveries.length > 0);
  const choosing = !!onPlanRepair && baseOptions.length > 1;
  const majority = ready?.baseChoice === 'majority';
  const pickedBase = repair?.baseChainId ?? (majority ? baseOptions[0]?.chainIds[0] : undefined);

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
  // A change that would let a request be opened, or that could let one that couldn't be checked be
  // opened, asks first; anything else is signed at once.
  const confirm = () => {
    const requests = setupPlan?.openableRequests ?? [];
    const unread = setupPlan?.unreadRequests === true;
    if (setupPlan && (requests.length > 0 || unread)) {
      // One change, planned from the base, which every network it goes to holds.
      const writes = [
        { chainIds: setupPlan.chainIds, change: recoveryOpeningChange(setupPlan.changes, setupPlan.base) },
      ];
      setPrompt({ kind: 'setup', requests, unread, writes });
    } else onConfirm();
  };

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

  // The repair's review. From the outcome, the networks are read again first, so the repair is
  // planned from the change just made; then the repair itself is read, as core will sign it.
  const openRepair = async (chainIds?: number[], refresh = true) => {
    if ((refresh && onRefreshNetworks) || onPlanRepair) {
      setRefreshing(true);
      try {
        if (refresh && onRefreshNetworks) await onRefreshNetworks();
        if (onPlanRepair) await onPlanRepair(chainIds);
      } finally {
        setRefreshing(false);
      }
    }
    setRepair({ chainIds });
  };

  // The list the user picked to keep: the repair is read again planned from that network, and its
  // review waits for it, so it never shows a repair planned from another list.
  const pickBase = async (baseChainId: number) => {
    if (!repair || !onPlanRepair) return;
    const { chainIds } = repair;
    setRepair({ chainIds, baseChainId });
    setRefreshing(true);
    try {
      await onPlanRepair(chainIds, { baseChainId });
    } finally {
      setRefreshing(false);
    }
  };

  const repairNotice = syncOffer && ready && (
    <RecoveryNotice
      tone="warning"
      title="Not every network has these guardians"
      action={
        <Button
          variant="secondary"
          onClick={() => void openRepair(undefined, false)}
          disabled={busy || refreshing}
          className="rounded-box text-button h-11 px-4 font-semibold"
        >
          {/* On a tie the networks the repair changes depend on the list picked on its screen. */}
          {choosing && !majority
            ? 'Choose the guardians to keep'
            : recoverySyncActionText(ready, syncOffer, chainNames)}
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
            {baseNote && <p className="text-muted-foreground text-body-sm">{baseNote}</p>}
            <GuardianList rows={rows} approvals={approvals} chainId={chainId} mainnetRpcUrl={mainnetRpcUrl} />
            {!alreadyInPlace && <RecoveryTerms minimumDelay={minimumDelay} />}
            {base && plan && (!alreadyInPlace || drifted.length > 0) && (
              <RecoveryNetworks
                networks={plan.networks}
                connectedChainId={chainId}
                includedChainIds={setupPlan?.chainIds}
                apiKey={apiKey}
              />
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
              onClick={confirm}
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

  // The repair under review: as core planned it when the screen read it, else planned here. With
  // lists to choose from, none until one is picked, and none while it is read.
  const repairOffer =
    repair && ready && (!choosing || (pickedBase !== undefined && !refreshing))
      ? onPlanRepair
        ? syncPlan && syncPlan.groups.length > 0
          ? syncPlan
          : null
        : recoverySyncOffer(ready, repair.chainIds)
      : null;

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
      ) : prompt ? (
        <OpenableRequestsPrompt
          requests={prompt.requests}
          unread={prompt.unread}
          writes={prompt.writes}
          apiKey={apiKey}
          canEditGuardians={canEditGuardians}
          header={header}
          onWait={() => {
            setPrompt(null);
            onCancel();
          }}
          onBack={() => {
            // Changing the guardians starts from the list; going back returns to the step before.
            setPrompt(null);
            if (canEditGuardians) setRepair(null);
          }}
          onAddAnyway={() => {
            setPrompt(null);
            const acknowledgeOpenableRequests = recoveryAcknowledgements(prompt.requests, prompt.unread);
            if (prompt.kind === 'setup') onConfirm({ acknowledgeOpenableRequests });
            else onSync?.(prompt.chainIds, { acknowledgeOpenableRequests });
          }}
        />
      ) : repair && ready && (repairOffer || choosing) ? (
        <RepairReview
          plan={syncNetworks ?? ready}
          offer={repairOffer}
          choice={
            choosing
              ? {
                  options: baseOptions,
                  majority,
                  picked: pickedBase,
                  reading: refreshing,
                  onPick: (baseChainId) => void pickBase(baseChainId),
                }
              : undefined
          }
          nothingToChange={
            choosing && pickedBase !== undefined && !refreshing && !!syncPlan && syncPlan.groups.length === 0
          }
          header={header}
          chainId={chainId}
          mainnetRpcUrl={mainnetRpcUrl}
          error={errorLine}
          onBack={() => setRepair(null)}
          onConfirm={() => {
            if (!repairOffer) return;
            const requests = repairOffer.openableRequests ?? [];
            const unread = repairOffer.unreadRequests === true;
            if (requests.length > 0 || unread) {
              const writes = repairWrites(repairOffer.groups, syncNetworks ?? ready);
              setPrompt({ kind: 'repair', requests, unread, writes, chainIds: repair.chainIds });
            } else onSync?.(repair.chainIds);
          }}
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
 * How many of the networks that hold a guardian list hold the one `chainId` holds; undefined when
 * no list names it.
 */
function recoveryListShare(
  options: readonly RecoveryBaseOption[],
  chainId: number
): { held: number; of: number } | undefined {
  const option = options.find((candidate) => candidate.chainIds.includes(chainId));
  if (!option) return undefined;
  return { held: option.chainIds.length, of: options.reduce((sum, candidate) => sum + candidate.chainIds.length, 0) };
}

/** The guardian lists a repair can keep, and which one is picked. */
type RepairBaseChoice = {
  /** Every list the networks hold, most held first (`RecoveryNetworksPlan.baseOptions`) */
  options: readonly RecoveryBaseOption[];
  /**
   * More than half of the networks hold the first list: it reads "On most of your networks".
   * Otherwise every list reads how many of them hold it.
   */
  majority: boolean;
  /** The lowest network of the list picked; none yet on a tie */
  picked?: number;
  /** The repair for the list picked is being read */
  reading: boolean;
  onPick: (baseChainId: number) => void;
};

/**
 * The guardian lists the networks hold, each with the networks that hold it, to pick the one the
 * repair keeps. Picked by the lowest network that holds it, which the repair is planned from.
 */
function RepairBaseChoiceList({
  choice,
  disabled,
  chainId,
  mainnetRpcUrl,
}: {
  choice: RepairBaseChoice;
  disabled: boolean;
  chainId?: number;
  mainnetRpcUrl: string;
}) {
  const networkCount = choice.options.reduce((sum, option) => sum + option.chainIds.length, 0);
  return (
    <div className="flex flex-col gap-2">
      <SectionHeading label="Guardians to keep" />
      <p className="text-muted-foreground text-body-sm">
        Your networks have different guardians. Pick the list to keep.
      </p>
      <div role="radiogroup" aria-label="Guardians to keep" className="flex flex-col gap-2">
        {choice.options.map((option, index) => {
          const value = option.chainIds[0];
          const checked = choice.picked === value;
          const unrecognized = unrecognizedRecoveryMethods(option.config);
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={disabled}
              onClick={() => choice.onPick(value)}
              className={cn(
                'rounded-box focus-visible:ring-ring flex w-full flex-col overflow-hidden border text-left focus-visible:outline-none focus-visible:ring-1 disabled:cursor-not-allowed',
                checked ? 'border-primary' : 'border-border'
              )}
            >
              <span className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2">
                <span className="text-foreground text-body-sm font-medium">{`On ${chainNames(option.chainIds)}`}</span>
                {choice.majority ? (
                  index === 0 && <Badge tone="muted">On most of your networks</Badge>
                ) : (
                  <Badge tone="muted">{`On ${option.chainIds.length} of your ${networkCount} networks`}</Badge>
                )}
              </span>
              {option.config.recoveries.map((method) => (
                <span
                  key={`${method.provider}:${method.commitment}`}
                  className="border-border/40 flex w-full items-center gap-2 border-t px-3 py-2"
                >
                  {unrecognized.includes(method) ? (
                    <UnrecognizedMethodIdentity provider={method.provider} />
                  ) : (
                    <GuardianIdentity commitment={method.commitment} chainId={chainId} mainnetRpcUrl={mainnetRpcUrl} />
                  )}
                </span>
              ))}
              <span className="border-border/40 text-foreground text-body-sm w-full border-t px-3 py-2 font-medium">
                {formatRecoveryApprovals(option.config.threshold, option.config.recoveries.length)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The repair before it is signed: which networks get the base network's guardians, what changes
 * on each, how many confirmations it takes and that JAW pays. A network left needing fewer
 * approvals than now says so on its row. When the networks hold different lists, the lists come
 * first, and what changes shows once one is picked. Nothing is signed until Confirm.
 */
function RepairReview({
  plan,
  offer,
  choice,
  nothingToChange,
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
  /** The repair to show; null while a list is still to be picked or read */
  offer: RecoverySyncPlan | null;
  choice?: RepairBaseChoice;
  /** The list picked is the one the networks asked about already hold */
  nothingToChange: boolean;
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
  const base = offer?.base;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(offer ? recoverySyncActionText(plan, offer, chainNames) : 'Choose the guardians to keep')}

      <div className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
        {choice && (
          <RepairBaseChoiceList
            choice={choice}
            disabled={disabled || choice.reading}
            chainId={chainId}
            mainnetRpcUrl={mainnetRpcUrl}
          />
        )}
        {choice?.reading && (
          <div className="flex min-h-[80px] items-center justify-center">
            <Spinner className="size-5" />
          </div>
        )}
        {nothingToChange && (
          <p className="text-muted-foreground text-body-sm">
            Nothing to change: these networks already have this list.
          </p>
        )}
        {base && (
          <p className="text-muted-foreground text-body-sm">
            {`These networks get the same guardians as ${chainName(base.chainId)}. Nothing else in the account changes.`}
          </p>
        )}
        {offer?.groups.map((group) => {
          // What the group's one signature does, as core planned it; a removal is named by the
          // guardian the network holds under that id.
          const target = plan.networks.find((network) => network.chainId === group.chainIds[0])?.config;
          const current = target?.status === 'OK' ? target : null;
          const planned = recoveryChangeRows(group.changes, current);
          const rows = planned.rows;
          const threshold =
            planned.threshold !== null && (!current || current.threshold !== planned.threshold)
              ? planned.threshold
              : null;
          // Each network of the group left needing fewer approvals than it needs now.
          const fewer =
            threshold === null
              ? []
              : group.chainIds.flatMap((id) => {
                  const held = plan.networks.find((network) => network.chainId === id)?.config;
                  return held?.status === 'OK' && held.threshold > threshold
                    ? [
                        recoveryFewerApprovalsText(
                          threshold,
                          held.threshold,
                          group.chainIds.length > 1 ? chainName(id) : undefined
                        ),
                      ]
                    : [];
                });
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
                {threshold !== null && base && (
                  <div className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2 first:border-t-0">
                    <span className="text-foreground text-body-sm font-medium">
                      {formatRecoveryApprovals(threshold, base.recoveries.length)}
                    </span>
                    <Badge tone="warning">Changed</Badge>
                  </div>
                )}
                {fewer.map((line) => (
                  <div
                    key={line}
                    className="border-border/40 text-warning text-body-sm flex min-h-11 items-center border-t px-3 py-2 font-medium"
                  >
                    {line}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
        {offer && (
          <div className="border-border rounded-box overflow-hidden border">
            <div className="flex min-h-11 items-center justify-between gap-3 px-3 py-2">
              <span className="text-muted-foreground text-body-sm">Confirmations</span>
              <span className="text-foreground text-body-sm font-semibold">
                {recoverySyncConfirmationsText(offer.groups.length)}
              </span>
            </div>
            <NetworkFeesRow />
          </div>
        )}
        {offer && <SkippedLines skipped={offer.skipped} />}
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
          disabled={disabled || confirmDisabled || !offer}
          className="rounded-box text-button h-10 flex-[56] font-semibold focus-visible:ring-1"
        >
          Confirm
        </Button>
      </div>
    </div>
  );
}

/** What a change does on some of the networks it writes to: see `recoveryOpeningChange`. */
type OpeningWrite = { chainIds: number[]; change: RecoveryOpeningChange };

/**
 * What a repair does on each network it writes to: each group's changes over the guardians that
 * network holds now, as `networks` read them.
 */
function repairWrites(
  groups: ReadonlyArray<{ chainIds: number[]; changes: RecoveryChange[] }>,
  networks: RecoveryNetworksPlan | null
): OpeningWrite[] {
  return groups.flatMap((group) =>
    group.chainIds.map((chainId) => {
      const held = networks?.networks.find((network) => network.chainId === chainId)?.config;
      return {
        chainIds: [chainId],
        change: recoveryOpeningChange(group.changes, held?.status === 'OK' ? held : null),
      };
    })
  );
}

/** What the writes on any of `chainIds` do, together; on none given, what every write does. */
function openingChangeOn(writes: readonly OpeningWrite[], chainIds?: readonly number[]): RecoveryOpeningChange {
  const on = chainIds ? writes.filter((write) => write.chainIds.some((id) => chainIds.includes(id))) : writes;
  return {
    addsGuardians: on.some((write) => write.change.addsGuardians),
    lowersApprovals: on.some((write) => write.change.lowersApprovals),
  };
}

/**
 * In place of the confirm step, for a change that would let a request be opened: a request whose
 * guardian approvals may still be valid could be opened on a network where the change adds the
 * same guardians or lowers the approvals needed, and when some requests couldn't be checked,
 * either could let one of them be opened. The title and each line say what the change does; each
 * request is named by its code and when it was started, read from the request itself. "Wait"
 * closes the screen; "Change guardians first" goes back to the list where the person can edit it,
 * else "Go back" returns to the step before; only the last button goes ahead ("Add anyway", or
 * "Lower anyway" for a change that only lowers the approvals needed).
 */
function OpenableRequestsPrompt({
  requests,
  unread,
  writes,
  apiKey,
  canEditGuardians,
  header,
  onWait,
  onBack,
  onAddAnyway,
}: {
  requests: readonly RecoveryOpenableRequest[];
  /** Some requests couldn't be checked: says so in its own notice */
  unread: boolean;
  /** What the change does on the networks it writes to */
  writes: readonly OpeningWrite[];
  apiKey?: string;
  canEditGuardians: boolean;
  header: (title: string) => ReactNode;
  onWait: () => void;
  onBack: () => void;
  onAddAnyway: () => void;
}) {
  const started = useRequestsStarted(
    requests.map((request) => request.requestId),
    apiKey
  );
  const lines = recoveryOpenableRequestLines(requests, chainNames, formatRecoveryDateTime, {
    change: (chainIds) => openingChangeOn(writes, chainIds),
    started: (requestId) => {
      const at = started[requestId.toLowerCase()];
      return at ? formatRecoveryOpenedAt(at) : null;
    },
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(recoveryOpenableRequestsTitle(openingChangeOn(writes)))}

      <div className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
        {lines.map((line) => (
          <RecoveryNotice key={line} tone="warning">
            {line}
          </RecoveryNotice>
        ))}
        {unread && <RecoveryNotice tone="warning">{RECOVERY_UNREAD_REQUESTS_TEXT}</RecoveryNotice>}
      </div>

      <div className="border-border/40 flex-none space-y-2 border-t px-6 pb-5 pt-3">
        <div className="flex gap-2">
          <Button
            variant="secondary"
            onClick={onWait}
            className="rounded-box text-button h-10 flex-1 font-semibold focus-visible:ring-1"
          >
            Wait
          </Button>
          <Button
            variant="secondary"
            onClick={onBack}
            className="rounded-box text-button h-10 flex-1 font-semibold focus-visible:ring-1"
          >
            {canEditGuardians ? 'Change guardians first' : 'Go back'}
          </Button>
        </div>
        <Button
          variant="destructive"
          onClick={onAddAnyway}
          className="rounded-box text-button h-10 w-full font-semibold focus-visible:ring-1"
        >
          {recoveryOpenableRequestsGoAhead(openingChangeOn(writes))}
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
export { useRecoverySetupPlan, type UseRecoverySetupPlanResult } from './useRecoverySetupPlan';
