'use client';

import {
  RecoveryDialog,
  RemoveOldPasskey,
  isPasskeyCancel,
  loadFeeTokenOptions,
  recoveryActivationCalls,
  recoveryFailure,
  recoveryNotThereCopy,
  recoveryPlanStillHolds,
  recoverySyncOffer,
  recoverySyncStillHolds,
  recoveryUnavailable,
  resolvePaymaster,
  useGasEstimation,
  useRecoveryNetworks,
  type FeeTokenOption,
  type RecoveryFailure,
  type RecoverySyncOutcome,
} from '@jaw.id/ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Address } from 'viem';
import { getChainNameFromId } from '../../lib/chain-handlers';
import { useSessionAccount } from '../../hooks';
import {
  type Chain,
  type RecoveryConfig,
  type RecoveryNetworksPlan,
  type RecoverySetupResult,
  UIError,
  buildErc20PaymasterContext,
  normalizeSetupRecoveryParams,
  isFirstRecoverySetup,
  planRecoveryChanges,
  jawPaymasterUrl,
  JAW_RPC_URL,
  SUPPORTED_CHAINS,
  handleGetCapabilitiesRequest,
} from '@jaw.id/core';
import { apiKeyFromChain } from '../../lib/api-key';

// After the activation transaction lands, the networks are read again until one can take the
// change: the read is live, and a node a block behind can still answer with the old state.
const ACTIVATION_READS = 5;
const ACTIVATION_READ_INTERVAL_MS = 2_000;

/** What the screen says when the networks changed between showing a plan and signing it. */
export const RECOVERY_PLAN_CHANGED_TEXT =
  'Error: Recovery settings changed since this screen opened. Check the change above and confirm again.';

/**
 * Why the activation failed, for its error line. A fee that could not be paid says what is
 * missing and where; anything else keeps its own message. The same words as the SDK's own
 * recovery screen.
 */
function activationFailure(
  error: unknown,
  networkName: string,
  feeToken: FeeTokenOption | null | undefined,
  nativeSymbol = 'ETH'
): string {
  const message = error instanceof Error ? error.message : String(error);
  const unpaid =
    message.includes('AA21') ||
    message.includes("didn't pay prefund") ||
    message.toLowerCase().includes('insufficient') ||
    message.includes('exceeds balance');
  if (!unpaid) return message;
  const symbol = feeToken && !feeToken.isNative ? feeToken.symbol : nativeSymbol;
  return `This account doesn’t hold enough ${symbol} on ${networkName} to pay the network fee. Add ${symbol} there, or pick another token to pay with, and try again.`;
}

export interface RecoveryModalProps {
  /** The dApp's params: the config to show, validated again here, and its capabilities. */
  params?: unknown;
  chain?: Chain;
  apiKey: string;
  origin?: string;
  appName?: string;
  appLogoUrl?: string;
  /** The change was relayed, or there was nothing to change: the dApp gets this now, once. */
  onSetUp: (result: RecoverySetupResult) => void;
  /** Done on the last screen, after the dApp has its answer: closes the screen. */
  onDone: () => void;
  /** The request ends in an error: answered once, with the error the screen closed on. */
  onError: (error: unknown) => void;
}

/**
 * The CrossPlatform host for `wallet_setupRecovery`: the SDK's RecoveryDialogWrapper in keys'
 * conventions, as PermissionModal is PermissionDialogWrapper.
 *
 * The app sends the end state and the screen shows it for approval, as PermissionModal does
 * (R16): nothing on it is editable. The params are validated again here with the SDK's own
 * normalizer, since a page can post to keys without going through the SDK, and an invalid
 * config is refused with -32602 before anything is shown.
 *
 * What is signed is what the screen shows. Confirm reads the networks again and signs only when
 * that read plans the same change for the same networks as the plan on screen; when it doesn't,
 * the screen shows the new plan and asks again, and nothing is signed. A first setup and an edit
 * are both one signature, relayed by JAW to every network that can take it. Once relayed, the
 * dApp gets its answer at once and the screen shows the outcome per network until Done. When no
 * network can take a change yet, the screen offers one transaction on the connected network, then
 * reads the networks again; a network that is behind or holds other guardians can be brought
 * into line as its own action, which only the user starts.
 *
 * A change or a repair that fails stays on screen in `recoveryErrorCopy`'s words, with the one
 * action they allow, and the app is answered with that failure when the screen closes. One whose
 * answer never arrived is looked for on the networks first, so it is not signed twice.
 */
export const RecoveryModal = ({
  params,
  chain,
  apiKey,
  origin,
  appName,
  appLogoUrl,
  onSetUp,
  onDone,
  onError,
}: RecoveryModalProps) => {
  // Single hook handles session lookup + account restoration
  const {
    account,
    isLoading: isAccountLoading,
    error: restoreError,
    walletAddress,
  } = useSessionAccount({
    origin,
    chain,
    apiKey,
  });

  const [status, setStatus] = useState<string>('');
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isActivating, setIsActivating] = useState<boolean>(false);
  const [isCheckingActivation, setIsCheckingActivation] = useState<boolean>(false);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [feeTokens, setFeeTokens] = useState<FeeTokenOption[]>([]);
  const [feeTokensLoading, setFeeTokensLoading] = useState<boolean>(true);
  const [result, setResult] = useState<RecoverySetupResult | null>(null);
  const [syncOutcome, setSyncOutcome] = useState<RecoverySyncOutcome | null>(null);
  // Why the last change or repair failed, until the next one is sent.
  const [failure, setFailure] = useState<{
    failed: RecoveryFailure;
    retry: () => void;
    step: 'setup' | 'repair';
  } | null>(null);
  const [checking, setChecking] = useState(false);
  // The networks as a read made at Confirm found them, shown in place of the first read when they
  // no longer plan the change the screen showed. Any later read replaces it.
  const [refreshed, setRefreshed] = useState<RecoveryNetworksPlan | null>(null);
  // Synchronous re-entry guard: isProcessing disables the buttons only after a
  // re-render, which is too soft a gate for a change to who can take over the account.
  const submittingRef = useRef(false);
  // The request is answered once: the outcome stays up after the answer, a retry from it answers
  // nothing again, and neither does Done.
  const answeredRef = useRef(false);

  const extractedApiKey = useMemo(() => apiKeyFromChain(apiKey, chain?.rpcUrl), [apiKey, chain?.rpcUrl]);

  // Compute mainnet RPC URL for JustaName SDK (ENS resolution)
  const mainnetRpcUrl = useMemo(() => {
    return extractedApiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${extractedApiKey}` : `${JAW_RPC_URL}?chainId=1`;
  }, [extractedApiKey]);

  // The config the app sent, shown and signed as it is; an error when it is not one.
  const request = useMemo(() => {
    try {
      return normalizeSetupRecoveryParams(params);
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }, [params]);
  const invalid = request instanceof Error ? request : null;
  const desired = useMemo<RecoveryConfig | null>(
    () => (request instanceof Error ? null : { recoveries: request.recoveries, threshold: request.threshold }),
    [request]
  );
  const capabilities = request instanceof Error ? undefined : request.capabilities;

  // The paymaster the request names, else the chain's: one url and its own context, as a pair.
  const { url: effectivePaymasterUrl, context: effectivePaymasterContext } = useMemo(
    () => resolvePaymaster(capabilities?.paymasterService, chain?.paymaster),
    [capabilities?.paymasterService, chain?.paymaster]
  );

  // Recovery is account-level: the request carries the connected chain, where an activation
  // transaction would go.
  const chainId = chain?.id;
  const viemChain = useMemo(() => (chainId ? SUPPORTED_CHAINS.find((c) => c.id === chainId) : undefined), [chainId]);
  const networkName = chainId ? getChainNameFromId(chainId) : 'Ethereum Mainnet';

  // Check if this is a sponsored transaction (paymaster provided)
  const isSponsored = !!effectivePaymasterUrl;

  const accountAddress = (walletAddress ?? undefined) as Address | undefined;

  const networks = useRecoveryNetworks({ account });
  const { loading: isLoadingConfig, problem, error: readError, reload: readNetworks } = networks;
  // The networks could not be read: why, in `recoveryErrorCopy`'s words.
  const readFailure = useMemo(
    () => (readError ? recoveryFailure(readError, { viewer: 'owner', step: 'setup' }) : null),
    [readError]
  );
  // The plan on screen, and so the one that is signed.
  const plan = refreshed ?? networks.plan;
  const reload = useCallback(async () => {
    const fresh = await readNetworks();
    setRefreshed(null);
    return fresh;
  }, [readNetworks]);
  const isFirstSetup = !plan?.base || isFirstRecoverySetup(plan.base);
  const unavailable = plan && chainId !== undefined ? recoveryUnavailable(plan, chainId) : null;
  const needsActivation = unavailable === 'deploy' || unavailable === 'enable';

  // The activation transaction, priced and sent as one object: a keys screen signs what it
  // rendered. A recovery change is relayed and costs the user nothing.
  const transactionCalls = useMemo(
    () => (needsActivation && accountAddress ? recoveryActivationCalls(accountAddress) : []),
    [needsActivation, accountAddress]
  );

  // Use the gas estimation hook for both ETH and ERC-20 cost estimation
  const {
    gasFee,
    gasFeeLoading,
    gasEstimationError,
    tokenEstimates,
    selectedFeeToken,
    setSelectedFeeToken,
    isPayingWithErc20,
  } = useGasEstimation({
    account,
    transactionCalls,
    chainId: chainId || 1,
    apiKey: extractedApiKey,
    feeTokens,
    // Nothing to price unless the activation transaction is on screen.
    isSponsored: isSponsored || transactionCalls.length === 0,
    address: accountAddress,
    onFeeTokensUpdate: setFeeTokens,
  });

  // Compute paymaster URL based on fee token selection (for ERC-20 paymaster)
  const computedPaymasterUrl = useMemo(() => {
    // If already sponsored via capabilities or config, use that
    if (effectivePaymasterUrl) return effectivePaymasterUrl;

    // If user selected an ERC-20 token (non-native), use ERC-20 paymaster.
    // No chain is no paymaster, as in PermissionModal.
    if (selectedFeeToken && !selectedFeeToken.isNative && chainId !== undefined) {
      return jawPaymasterUrl(chainId, extractedApiKey);
    }

    // Native ETH - no paymaster needed
    return undefined;
  }, [effectivePaymasterUrl, selectedFeeToken, chainId, extractedApiKey]);

  // Compute paymaster context based on fee token selection
  const computedPaymasterContext = useMemo(() => {
    // If using ERC-20 paymaster, include token address and gas amount in context
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      // Use the actual estimate from tokenEstimates if available
      const estimate = tokenEstimates.find(
        (e) => e.tokenAddress.toLowerCase() === selectedFeeToken.address.toLowerCase()
      );

      if (estimate) {
        return buildErc20PaymasterContext(estimate);
      }

      // No estimate yet: omit `gas` so Account.createErc20ApprovalCall estimates
      // the worst-case ceiling itself, instead of a client-side USD guess that
      // ignores the exchange rate and can under-approve.
      return { token: selectedFeeToken.address };
    }
    return effectivePaymasterContext;
  }, [selectedFeeToken, effectivePaymasterContext, tokenEstimates]);

  // The fee tokens the activation can pay with: the loader the SDK's own screens use.
  useEffect(() => {
    let isMounted = true;

    const fetchFeeTokensData = async () => {
      if (!viemChain || !chainId || !accountAddress || effectivePaymasterUrl) {
        setFeeTokensLoading(false);
        return;
      }

      try {
        setFeeTokensLoading(true);
        // Keyless, the capabilities come back on the origin, as in PermissionModal.
        const capabilitiesResponse = await handleGetCapabilitiesRequest(
          { method: 'wallet_getCapabilities', params: [] },
          extractedApiKey,
          true // showTestnets
        );

        const chainIdHex = `0x${chainId.toString(16)}` as `0x${string}`;
        const feeTokenCap = capabilitiesResponse?.[chainIdHex]?.feeToken;
        if (!feeTokenCap?.supported) return;

        const rpcUrl = chain?.rpcUrl || viemChain.rpcUrls?.default?.http?.[0] || `https://eth.llamarpc.com`;
        const tokensWithBalances = await loadFeeTokenOptions({
          capability: feeTokenCap,
          account: accountAddress,
          chainId,
          rpcUrl,
          apiKey: extractedApiKey,
          showTestnets: true,
        });

        if (isMounted) setFeeTokens(tokensWithBalances);
      } catch (error) {
        console.warn('[RecoveryModal] Failed to fetch fee tokens:', error);
      } finally {
        if (isMounted) setFeeTokensLoading(false);
      }
    };

    fetchFeeTokensData();

    return () => {
      isMounted = false;
    };
  }, [chain?.rpcUrl, chainId, extractedApiKey, viemChain, accountAddress, effectivePaymasterUrl]);

  // A change whose answer never arrived: the networks are read again before anything is signed
  // again. Holding the change already, the screen shows it as in place; otherwise it says the
  // change isn't there yet, and offers to send it again.
  const check = useCallback(
    async (failed: RecoveryFailure, retry: () => void, step: 'setup' | 'repair') => {
      setChecking(true);
      try {
        const fresh = await reload();
        if (!fresh || !desired) return;
        const inPlace =
          step === 'setup'
            ? !!fresh.base && planRecoveryChanges(fresh.base, desired).length === 0
            : !recoverySyncOffer(fresh);
        if (inPlace) setFailure(null);
        else setFailure({ failed: { ...failed, copy: recoveryNotThereCopy(step) }, retry, step });
      } finally {
        setChecking(false);
      }
    },
    [reload, desired]
  );

  // A failure of a change or a repair, kept on screen with the one action its words allow. One
  // whose outcome is not known is looked up first.
  const fail = useCallback(
    async (error: unknown, step: 'setup' | 'repair', retry: () => void) => {
      const failed = recoveryFailure(error, { viewer: 'owner', step });
      setFailure({ failed, retry, step });
      if (failed.copy.check) await check(failed, retry, step);
    },
    [check]
  );

  // Sign and relay the config the screen shows, for the networks the screen shows. `retry` is the
  // outcome's "Try again": the dApp already has its answer, so it is not answered again. A failure
  // stays on screen; the app is answered with it only when the screen closes.
  const submit = useCallback(
    async (retry: boolean): Promise<void> => {
      if (submittingRef.current || !account || !desired || !plan) return;
      if (answeredRef.current && !retry) return;
      submittingRef.current = true;
      setIsProcessing(true);
      setFailure(null);
      setStatus(isFirstSetup ? 'Setting up recovery...' : 'Updating recovery...');
      let failedWith: unknown = undefined;
      try {
        // Account plans again from its own read when it signs. Sign only when a read made now
        // plans the change and the networks this screen showed; otherwise show what the networks
        // hold now and ask again, so nothing is signed that the user did not see.
        const fresh = await account.getRecoveryNetworks();
        if (!recoveryPlanStillHolds(plan, fresh, desired)) {
          setRefreshed(fresh);
          setStatus(RECOVERY_PLAN_CHANGED_TEXT);
          return;
        }

        // The config the screen rendered, relayed.
        const setup = await account.setupRecovery(desired);
        // Answered now: once the change has landed, closing the window must not report a
        // rejection. The outcome stays up until Done; a relayed batch is the dApp's to poll with
        // `getAdminBatch`.
        if (!answeredRef.current) {
          answeredRef.current = true;
          onSetUp(setup);
        }
        setStatus('');
        setResult(setup);
      } catch (error) {
        console.error('Recovery setup failed:', error);
        setStatus('');
        // A dismissed passkey prompt goes back to the screen it came from: nothing failed.
        if (!isPasskeyCancel(error)) failedWith = error;
      } finally {
        submittingRef.current = false;
        setIsProcessing(false);
      }
      if (failedWith !== undefined) await fail(failedWith, 'setup', () => void submit(retry));
    },
    [account, desired, plan, isFirstSetup, onSetUp, fail]
  );

  // The repair the screen showed, signed only when the user confirms it: one confirmation per
  // group of networks, in turn, so a refusal or a failure part-way leaves the groups before it
  // sent and says which networks were not.
  const handleSync = useCallback(
    async (chainIds?: number[]): Promise<void> => {
      if (submittingRef.current || !account || !plan) return;
      const shown = recoverySyncOffer(plan, chainIds);
      if (!shown) return;

      submittingRef.current = true;
      setIsSyncing(true);
      setFailure(null);
      setStatus('');
      let failedWith: unknown = undefined;
      try {
        const fresh = await account.getRecoveryNetworks();
        if (!recoverySyncStillHolds(shown, recoverySyncOffer(fresh, chainIds))) {
          setStatus('Error: Recovery settings changed since this screen opened. Close this and try again.');
          return;
        }
        const outcome: RecoverySyncOutcome = { batches: [], notSent: [], skipped: shown.skipped };
        for (const [index, group] of shown.groups.entries()) {
          try {
            const synced = await account.syncRecovery({ chainIds: group.chainIds });
            outcome.batches.push(...synced.batches);
          } catch (error) {
            // Nothing was sent yet: the review says why, and nothing changed.
            if (index === 0) throw error;
            console.error('Recovery repair stopped:', error);
            outcome.notSent = shown.groups.slice(index).flatMap((rest) => rest.chainIds);
            outcome.stopped = isPasskeyCancel(error) ? 'refused' : 'failed';
            break;
          }
        }
        setSyncOutcome(outcome);
      } catch (error) {
        console.error('Recovery repair failed:', error);
        if (isPasskeyCancel(error)) setStatus('Error: The confirmation was refused. Nothing was changed.');
        else failedWith = error;
      } finally {
        submittingRef.current = false;
        setIsSyncing(false);
      }
      if (failedWith !== undefined) await fail(failedWith, 'repair', () => void handleSync(chainIds));
    },
    [account, plan, fail]
  );

  // Read the networks until one can take a change, or the reads run out. Each read is live.
  const readUntilReady = useCallback(async () => {
    for (let read = 1; read <= ACTIVATION_READS; read++) {
      const fresh = await reload();
      if (fresh?.base || read === ACTIVATION_READS) return;
      await new Promise((resolve) => setTimeout(resolve, ACTIVATION_READ_INTERVAL_MS));
    }
  }, [reload]);

  // The one transaction that lets the connected network take a change. It answers nothing: the
  // request stays open, and a failure stays on screen for another try or Cancel. Pressed, it first
  // reads the networks again: when an activation is no longer needed, it only refreshes the
  // screen. After it lands, the button stays disabled while the networks are read again, so a
  // second fee can't be paid by accident.
  const handleActivate = useCallback(async () => {
    if (submittingRef.current || answeredRef.current || !account || chainId === undefined) return;
    submittingRef.current = true;
    setIsCheckingActivation(true);
    setStatus('');
    try {
      const current = await reload();
      const still = current ? recoveryUnavailable(current, chainId) : null;
      if (still !== 'deploy' && still !== 'enable') return;

      setIsCheckingActivation(false);
      setIsActivating(true);
      try {
        await account.sendTransaction(transactionCalls, computedPaymasterUrl, computedPaymasterContext);
      } finally {
        setIsActivating(false);
      }
      setIsCheckingActivation(true);
      await readUntilReady();
    } catch (error) {
      console.error('Recovery activation failed:', error);
      setStatus(`Error: ${activationFailure(error, networkName, selectedFeeToken, viemChain?.nativeCurrency?.symbol)}`);
    } finally {
      submittingRef.current = false;
      setIsActivating(false);
      setIsCheckingActivation(false);
    }
  }, [
    account,
    chainId,
    reload,
    readUntilReady,
    transactionCalls,
    computedPaymasterUrl,
    computedPaymasterContext,
    networkName,
    selectedFeeToken,
    viemChain,
  ]);

  // Done on the last screen. After a change the dApp already has its answer and this only closes
  // the screen; a config already in place reaches here unsigned, and this is its answer.
  const handleDone = useCallback(
    (latest: RecoverySetupResult) => {
      if (!answeredRef.current) {
        answeredRef.current = true;
        onSetUp(latest);
      }
      onDone();
    },
    [onSetUp, onDone]
  );

  // After the repair: from the outcome of a change the app already has, Done closes the screen;
  // from the review, it goes back there with the networks read again.
  const handleSyncDone = useCallback(() => {
    setSyncOutcome(null);
    setStatus('');
    if (result) return handleDone(result);
    void reload();
  }, [result, handleDone, reload]);

  // An invalid config has nothing to show: refused once, before anything renders.
  useEffect(() => {
    if (!invalid || answeredRef.current) return;
    answeredRef.current = true;
    onError(invalid);
  }, [invalid, onError]);

  const handleCancel = useCallback(() => {
    // isProcessing commits a render late; a same-tick cancel must not report
    // "rejected" while the signed change proceeds and lands on chain.
    if (submittingRef.current) return;
    // Closing the outcome screen is Done: the change already happened.
    if (result) return handleDone(result);
    if (answeredRef.current) return onDone();
    answeredRef.current = true;
    // The last change failed, or the networks could not be read, and nothing went through since:
    // the app gets that failure. Otherwise the user declined (EIP-1193 code 4001).
    const failed = failure?.failed ?? readFailure;
    onError(failed ? failed.error : UIError.userRejected());
    setStatus('');
  }, [result, failure, readFailure, handleDone, onDone, onError]);

  if (!desired) return null;

  return (
    <RecoveryDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) handleCancel();
      }}
      accountAddress={walletAddress ?? ''}
      origin={origin || ''}
      appName={appName}
      appLogoUrl={appLogoUrl}
      config={desired}
      plan={plan}
      isLoadingConfig={(isLoadingConfig && !restoreError) || isAccountLoading}
      problem={restoreError ? 'lookup-failed' : problem}
      networkName={networkName}
      chainId={chainId}
      apiKey={extractedApiKey}
      onConfirm={() => void submit(false)}
      onRetry={() => void submit(true)}
      onActivate={() => void handleActivate()}
      onSync={(chainIds) => void handleSync(chainIds)}
      onRefreshNetworks={reload}
      isSyncing={isSyncing}
      syncOutcome={syncOutcome}
      onSyncDone={handleSyncDone}
      ownersSection={
        account && !isLoadingConfig ? (
          <RemoveOldPasskey
            account={account}
            chainId={chainId ?? 1}
            networkName={networkName}
            sponsored={isSponsored}
          />
        ) : null
      }
      onCancel={handleCancel}
      onDone={handleDone}
      isProcessing={isProcessing}
      isActivating={isActivating}
      isCheckingActivation={isCheckingActivation}
      status={status}
      failure={
        failure
          ? {
              copy: failure.failed.copy,
              details: failure.failed.details,
              onRetry: failure.retry,
              onCheck: () => void check(failure.failed, failure.retry, failure.step),
              checking,
            }
          : readFailure && {
              copy: readFailure.copy,
              details: readFailure.details,
              onRetry: () => void reload(),
            }
      }
      result={result}
      gasFee={gasFee}
      gasFeeLoading={gasFeeLoading}
      gasEstimationError={gasEstimationError}
      sponsored={isSponsored}
      mainnetRpcUrl={mainnetRpcUrl}
      // Fee token props for ERC-20 paymaster
      feeTokens={feeTokens}
      feeTokensLoading={feeTokensLoading}
      selectedFeeToken={selectedFeeToken}
      onFeeTokenSelect={setSelectedFeeToken}
      showFeeTokenSelector={!isSponsored && feeTokens.length > 0}
      isPayingWithErc20={isPayingWithErc20}
      nativeCurrencySymbol={viemChain?.nativeCurrency?.symbol}
    />
  );
};
