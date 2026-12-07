'use client';

import {
  RECOVERY_CANCEL_FOUND_COPY,
  RecoveryCancelDialog,
  isPasskeyCancel,
  recoveryCancelFound,
  recoveryCancelFoundResult,
  recoveryFailure,
  recoveryNetworkCancelOutcome,
  recoveryNetworkCancelResult,
  recoveryNewPasskeyIsOwner,
  recoveryNotForAccountError,
  recoveryNotThereCopy,
  recoveryRequestForAnotherAccount,
  useRecoveryReadFailure,
  useRecoveryRequest,
  type RecoveryFailure,
  type RecoveryNetworkCancelOutcome,
} from '@jaw.id/ui';
import {
  Account,
  JAW_RPC_URL,
  UIError,
  assertCeremonyForRequest,
  buildCancelRecoveryRequestCall,
  getCeremony,
  normalizeCancelRecoveryParams,
  readRecoveryRequestNetworks,
  type Chain,
  type RecoveryCancelNetwork,
  type RecoveryCancelResult,
} from '@jaw.id/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Address, Hex } from 'viem';
import { useAuth, useSessionAccount } from '../../hooks';
import { apiKeyFromChain } from '../../lib/api-key';

export interface RecoveryCancelFlowProps {
  requestId: Hex;
  /** The owner's account, ready to sign; nothing prompts before the cancel is signed. */
  openAccount: () => Promise<Account>;
  /**
   * The owner's account on another network, for a cancel sent as a transaction there. Absent, a
   * transaction can be sent only on `connectedChainId`, with `openAccount`.
   */
  openAccountOn?: (chainId: number) => Promise<Account>;
  /** The network `openAccount` acts on. */
  connectedChainId?: number;
  /** Whether the app's paymaster pays the network fee of a transaction on a network. */
  sponsoredOn?: (chainId: number) => boolean;
  /**
   * The key `openAccount` signs with, as the account's owners hold it: the review reads, per
   * network, whether it owns the account there, as core does before it signs.
   */
  ownerKey: Hex | undefined;
  /**
   * The account `openAccount` signs for. A request for another account is shown as that, with no
   * cancel, and closing answers with core's own refusal of it (-32602).
   */
  account?: Address;
  apiKey?: string;
  /** Requesting dApp origin, for the dialog header. */
  origin: string;
  appName?: string;
  appLogoUrl?: string | null;
  /** The first cancel went through (relayed, or sent as a transaction): answer now, while the screen stays. */
  onCancelled?: (result: RecoveryCancelResult) => void;
  /**
   * Not now, or the close button, before any cancel went through: with the error the last cancel
   * failed with, when one did, so the caller answers with it.
   */
  onClose: (failed?: unknown) => void;
  /** Done on the outcome screen, with the latest status per network and whether it cancelled everywhere. */
  onDone: (result: RecoveryCancelResult, outcome: { cancelledEverywhere: boolean }) => void;
}

/**
 * The owner's cancel in keys' conventions, shared by `wallet_cancelRecovery` and the connect
 * screen's warning: the SDK's RecoveryCancelFlow.
 *
 * Reads the request (checked against its id before it shows), lists every network as the cancel
 * will treat it, signs the cancel of exactly the request id it shows with the account
 * `openAccount` gives, and shows the outcome per network until Done, with "Cancel again" where a
 * relayed cancel can still reach it. Where the relay cannot (recovery paused there, or the request
 * not listed for that network), it offers a cancel sent as a transaction from the account on that
 * network, with its network fee, and answers the app with it only once the request is gone there.
 * A cancel that fails stays on screen in `recoveryErrorCopy`'s words; one whose answer
 * never arrived is looked up first, at the backend and on every network's chain, so it is not
 * signed twice. Where the account comes from, and what a cancel, a failure and Done answer, is the
 * caller's.
 */
export function RecoveryCancelFlow({
  requestId,
  openAccount,
  openAccountOn,
  connectedChainId,
  sponsoredOn,
  ownerKey,
  account,
  apiKey,
  origin,
  appName,
  appLogoUrl,
  onCancelled,
  onClose,
  onDone,
}: RecoveryCancelFlowProps) {
  const [isCancelling, setIsCancelling] = useState(false);
  const [result, setResult] = useState<RecoveryCancelResult | null>(null);
  // Why the last cancel failed, until another one is sent.
  const [failure, setFailure] = useState<RecoveryFailure | null>(null);
  const [checking, setChecking] = useState(false);
  // A cancel whose answer never arrived, found to have gone through: closing answers with it.
  const [found, setFound] = useState<RecoveryCancelResult | null>(null);
  // The last cancel sent as a transaction on one network, where it left the request, and what it
  // answered when it was the first to leave the request gone.
  const [networkCancel, setNetworkCancel] = useState<{
    chainId: number;
    state: 'sending' | RecoveryNetworkCancelOutcome;
    /** The networks as the screen showed them when it was sent. */
    shown: RecoveryCancelNetwork[];
    failure?: RecoveryFailure;
  } | null>(null);
  const [networkAnswer, setNetworkAnswer] = useState<RecoveryCancelResult | null>(null);
  // Synchronous re-entry guard: one tap, one signature.
  const submittingRef = useRef(false);
  // Set once a cancel was relayed: the caller has its answer, so a later "Cancel again" that fails
  // stays on screen instead of answering again.
  const answeredRef = useRef(false);
  const read = useRecoveryRequest(requestId, apiKey);
  const { ceremony, failed, problem } = read;
  const readFailure = useRecoveryReadFailure(read, { viewer: 'owner', step: 'cancel' });

  // Compute mainnet RPC URL for JustaName SDK (ENS resolution)
  const mainnetRpcUrl = useMemo(() => {
    return apiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=1`;
  }, [apiKey]);

  // A cancel whose answer never arrived: the request is read again, at the backend and on every
  // network's chain, before another is signed. Cancelled at the backend everywhere it was, with no
  // manager still holding it, the cancel went through; otherwise the screen says it isn't there
  // yet and offers to cancel again.
  const check = useCallback(
    async (current: RecoveryFailure) => {
      setChecking(true);
      try {
        const fresh = await getCeremony(requestId, apiKey);
        assertCeremonyForRequest(fresh, requestId);
        const onChain = await readRecoveryRequestNetworks(fresh, apiKey);
        const cancelled = recoveryCancelFound(fresh, onChain);
        setFound(cancelled ? recoveryCancelFoundResult(fresh) : null);
        setFailure({ ...current, copy: cancelled ? RECOVERY_CANCEL_FOUND_COPY : recoveryNotThereCopy('cancel') });
      } catch (readError) {
        // The look itself failed: the failure stays, with its offer to look again.
        console.error('Checking the recovery cancel failed:', readError);
      } finally {
        setChecking(false);
      }
    },
    [requestId, apiKey]
  );

  const handleConfirm = useCallback(async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsCancelling(true);
    setFailure(null);
    setFound(null);
    let failedWith: RecoveryFailure | null = null;
    try {
      const account = await openAccount();
      // The id of the request this screen shows, signed as is: core builds the cancel from it.
      const cancelled = await account.cancelRecovery(requestId);
      // Answered now: once the cancel is relayed, nothing after it (closing the window, a crash
      // on the outcome screen) may report a rejection.
      if (!answeredRef.current) onCancelled?.(cancelled);
      answeredRef.current = true;
      setResult(cancelled);
    } catch (cancelError) {
      console.error('Recovery cancel failed:', cancelError);
      // A dismissed passkey prompt goes back to where it was: nothing failed.
      if (!isPasskeyCancel(cancelError)) {
        failedWith = recoveryFailure(cancelError, { viewer: 'owner', step: 'cancel' });
        setFailure(failedWith);
      }
    } finally {
      submittingRef.current = false;
      setIsCancelling(false);
    }
    if (failedWith?.copy.check) await check(failedWith);
  }, [openAccount, requestId, onCancelled, check]);

  // The owner's account on a network a cancel can be sent on as a transaction; null where none can.
  const accountOn = useCallback(
    async (chainId: number): Promise<Account | null> =>
      openAccountOn ? await openAccountOn(chainId) : chainId === connectedChainId ? await openAccount() : null,
    [openAccount, openAccountOn, connectedChainId]
  );

  // A transaction from the account on one network, where the relay cannot reach the request: the
  // account on that network cancels it there (`Account.cancelRecoveryOnNetwork`). Whatever it came
  // to, the owners there are read: the request's new passkey among them means the recovery already
  // completed there.
  const subject = ceremony?.subject;
  const handleCancelOnNetwork = useCallback(
    async (chainId: number, shown: RecoveryCancelNetwork[]) => {
      if (submittingRef.current) return;
      submittingRef.current = true;
      setNetworkCancel({ chainId, state: 'sending', shown });
      let account: Account | null = null;
      const completed = async () => (account && subject ? await recoveryNewPasskeyIsOwner(account, subject) : null);
      try {
        account = await accountOn(chainId);
        if (!account) throw new Error(`No account on chain ${chainId} to cancel with`);
        const sent = await account.cancelRecoveryOnNetwork(requestId);
        // The first cancel to leave the request gone answers the app, as a relayed one does. A
        // request still held there, or not read again, is no answer yet.
        if (sent.gone === true && !answeredRef.current) {
          const answer = recoveryNetworkCancelResult(shown, chainId);
          onCancelled?.(answer);
          setNetworkAnswer(answer);
          answeredRef.current = true;
        }
        setNetworkCancel({ chainId, state: recoveryNetworkCancelOutcome(sent, await completed()), shown });
      } catch (cancelError) {
        console.error('Recovery cancel on a network failed:', cancelError);
        // A dismissed passkey prompt goes back to where it was: nothing failed.
        setNetworkCancel(
          isPasskeyCancel(cancelError)
            ? null
            : {
                chainId,
                state: recoveryNetworkCancelOutcome({ error: cancelError }, await completed()),
                shown,
                failure: recoveryFailure(cancelError, { viewer: 'owner', step: 'cancel' }),
              }
        );
      } finally {
        submittingRef.current = false;
      }
    },
    [accountOn, subject, requestId, onCancelled]
  );

  // The network fee of a cancel sent as a transaction on a network, with the account there.
  const estimateCancelOnNetwork = useCallback(
    async (chainId: number): Promise<string> => {
      const account = await accountOn(chainId);
      if (!account) throw new Error(`No account on chain ${chainId} to estimate with`);
      return await account.calculateGasCost([buildCancelRecoveryRequestCall(requestId)]);
    },
    [accountOn, requestId]
  );

  const handleClose = useCallback(() => {
    // isCancelling commits a render late: a same-tick close must not report "rejected" while the
    // signed cancel is being relayed.
    if (submittingRef.current) return;
    // Closing the outcome screen is Done: the cancel already happened. The dialog reports how it
    // stands itself; reached here, nothing says it went through everywhere.
    if (result) return onDone(result, { cancelledEverywhere: false });
    // A cancel found to have gone through after its answer was lost: the app gets that success.
    if (found) {
      if (!answeredRef.current) onCancelled?.(found);
      answeredRef.current = true;
      return onDone(found, { cancelledEverywhere: true });
    }
    // A cancel sent as a transaction already answered the app.
    if (networkAnswer) return onDone(networkAnswer, { cancelledEverywhere: false });
    // Another account's request, which the screen showed as such: core's own refusal of it.
    if (recoveryRequestForAnotherAccount(ceremony, account)) return onClose(recoveryNotForAccountError(requestId));
    onClose(failure?.error);
  }, [result, found, networkAnswer, ceremony, account, requestId, failure, onDone, onClose, onCancelled]);

  const canSendOn = useCallback(
    (chainId: number) => !!openAccountOn || chainId === connectedChainId,
    [openAccountOn, connectedChainId]
  );

  return (
    <RecoveryCancelDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
      origin={origin}
      appName={appName}
      appLogoUrl={appLogoUrl}
      apiKey={apiKey}
      mainnetRpcUrl={mainnetRpcUrl}
      ceremony={ceremony}
      failed={failed}
      readFailure={readFailure}
      problem={problem}
      ownerKey={ownerKey}
      account={account}
      onConfirm={handleConfirm}
      isCancelling={isCancelling}
      result={result}
      failure={
        failure && {
          copy: failure.copy,
          details: failure.details,
          onRetry: () => void handleConfirm(),
          onCheck: () => void check(failure),
          checking,
        }
      }
      onCancel={handleClose}
      onDone={onDone}
      onCancelOnNetwork={(chainId, shown) => void handleCancelOnNetwork(chainId, shown)}
      canCancelOnNetwork={canSendOn}
      connectedChainId={connectedChainId}
      networkCancel={
        networkCancel && {
          chainId: networkCancel.chainId,
          state: networkCancel.state,
          failure: networkCancel.failure && {
            copy: networkCancel.failure.copy,
            details: networkCancel.failure.details,
          },
        }
      }
      estimateCancelOnNetwork={estimateCancelOnNetwork}
      sponsoredOn={sponsoredOn}
    />
  );
}

export interface RecoveryCancelModalProps {
  /** The dApp's params: the request id to cancel, validated again here. */
  params?: unknown;
  chain?: Chain;
  apiKey: string | undefined;
  origin?: string;
  appName?: string;
  appLogoUrl?: string;
  /** The cancel was relayed: the dApp gets the outcome now. */
  onCancelled: (result: RecoveryCancelResult) => void;
  /** Done on the outcome screen, after the dApp already has its answer. */
  onDone: () => void;
  /** The request ends in an error: answered once, with the error the screen closed on. */
  onError: (error: unknown) => void;
}

/**
 * The CrossPlatform host for `wallet_cancelRecovery`: the SDK's RecoveryCancelDialogWrapper in
 * keys' conventions. The signed-in owner cancels the request the app names: one signature, relayed
 * by JAW to every network where the request can still complete. The review reads ownership with
 * the signed-in key, the one the cancel is signed with. Where the relay cannot reach the request,
 * the same passkey's account on that network cancels it with a transaction. A request for another
 * account is shown as that, with no cancel, and closing answers with core's own -32602 for it.
 */
export const RecoveryCancelModal = ({
  params,
  chain,
  apiKey,
  origin,
  appName,
  appLogoUrl,
  onCancelled,
  onDone,
  onError,
}: RecoveryCancelModalProps) => {
  // Single hook handles session lookup + account restoration
  const { account } = useSessionAccount({ origin, chain, apiKey });
  // The key the session's account signs with: the one whose ownership the review reads.
  const { publicKey, credentialId, walletAddress } = useAuth({ origin });
  // The request is answered once: the outcome screen stays up after the answer.
  const settledRef = useRef(false);

  const extractedApiKey = useMemo(() => apiKeyFromChain(apiKey, chain?.rpcUrl), [apiKey, chain?.rpcUrl]);

  // The request id the app sent, validated again with the SDK's own normalizer: a page can post
  // to keys without going through the SDK.
  const request = useMemo(() => {
    try {
      return normalizeCancelRecoveryParams(params);
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }, [params]);
  const invalid = request instanceof Error ? request : null;

  // An invalid request id has nothing to show: refused once, before anything renders.
  useEffect(() => {
    if (!invalid || settledRef.current) return;
    settledRef.current = true;
    onError(invalid);
  }, [invalid, onError]);

  const openAccount = useCallback(async () => {
    if (!account) throw new Error('Account not initialized. Please try again.');
    return account;
  }, [account]);

  // The session's passkey on another network, for a cancel sent as a transaction there: the same
  // account, or nothing is sent.
  const openAccountOn = useCallback(
    async (chainId: number): Promise<Account> => {
      if (chainId === chain?.id) return await openAccount();
      if (!credentialId || !publicKey) throw new Error('Account not initialized. Please try again.');
      const other = await Account.restore({ chainId, apiKey: extractedApiKey }, credentialId, publicKey);
      if (account && other.address.toLowerCase() !== account.address.toLowerCase()) {
        throw new Error('This passkey signs for another account on that network.');
      }
      return other;
    },
    [chain?.id, openAccount, credentialId, publicKey, extractedApiKey, account]
  );

  if (request instanceof Error) return null;

  return (
    <RecoveryCancelFlow
      requestId={request.requestId}
      openAccount={openAccount}
      openAccountOn={openAccountOn}
      connectedChainId={chain?.id}
      // Only the session's network has the app's paymaster: a transaction elsewhere pays its own fee.
      sponsoredOn={(chainId) => chainId === chain?.id && !!chain?.paymaster?.url}
      ownerKey={publicKey ?? undefined}
      // The session's account: the one core cancels for, and refuses another account's request as.
      account={(account?.address ?? walletAddress ?? undefined) as Address | undefined}
      apiKey={extractedApiKey}
      origin={origin || ''}
      appName={appName}
      appLogoUrl={appLogoUrl}
      onCancelled={(result) => {
        settledRef.current = true;
        onCancelled(result);
      }}
      onClose={(failed) => {
        if (settledRef.current) return;
        settledRef.current = true;
        // The last cancel failed and nothing went through since: the app gets that failure.
        // Otherwise the user declined (EIP-1193 code 4001).
        onError(failed === undefined ? UIError.userRejected() : failed);
      }}
      // The app already has its answer: this only closes the screen.
      onDone={() => onDone()}
    />
  );
};
