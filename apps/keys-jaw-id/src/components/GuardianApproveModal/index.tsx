'use client';

import {
  GuardianApproveDialog,
  checkRecoveryApproval,
  guardianApprovalBlock,
  guardianApprovalRefusal,
  isNotFound,
  isPasskeyCancel,
  recoveryApprovalFrom,
  recoveryFailure,
  recoveryApprovalUnknownCopy,
  recoveryNotThereCopy,
  useRecoveryName,
  usePendingRecoveries,
  useRecoveryReadFailure,
  useRecoveryRequest,
  type GuardianApprovalBlock,
  type RecoveryFailure,
} from '@jaw.id/ui';
import {
  JAW_RPC_URL,
  UIError,
  normalizeRecoveryRequestParams,
  standardErrors,
  type Ceremony,
  type CeremonyApproval,
  type Chain,
} from '@jaw.id/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Address } from 'viem';
import { useAuth, useSessionAccount } from '../../hooks';
import { apiKeyFromChain } from '../../lib/api-key';

export interface GuardianApproveModalProps {
  /** The dApp's params: the request id to approve, validated again here. */
  params?: unknown;
  chain?: Chain;
  apiKey: string | undefined;
  origin?: string;
  appName?: string;
  appLogoUrl?: string;
  /** The approval was posted: the dApp gets it now. */
  onApproved: (result: CeremonyApproval) => void;
  /** Done on the approved screen, after the dApp already has its answer. */
  onDone: () => void;
  /** The request ends in an error: answered once, with the error the screen closed on. */
  onError: (error: unknown) => void;
}

/** What the app is told when it closes a request this guardian can't approve, in core's words (-32602). */
function blockedRequestError(block: GuardianApprovalBlock | null, notFound: boolean): Error {
  return standardErrors.rpc.invalidParams({
    message: notFound
      ? 'This recovery request does not exist'
      : block === 'unverified' || block === null
        ? 'This recovery request could not be verified'
        : block === 'not-guardian'
          ? 'This account is not a guardian of this recovery request'
          : block === 'unreadable'
            ? 'The guardians of this recovery request could not be read; try again'
            : block === 'expired'
              ? 'This recovery request has expired'
              : 'This recovery request no longer takes approvals',
  });
}

/**
 * The CrossPlatform host for `wallet_approveRecovery`: the SDK's GuardianApproveDialogWrapper in
 * keys' conventions. The guardian signed in first (select-screen sends a signed-out request to
 * onboarding), and the signed-in keys account approves.
 *
 * The request shown is the one its id names: the hook checks it before anything renders. What is
 * signed is that request as the screen shows it: Approve hands core the very object on screen,
 * which core checks against the id, its expiry and this key before the prompt. A signed-in key
 * that is none of the request's guardians is refused before any prompt.
 *
 * An approval that fails stays on screen in `recoveryErrorCopy`'s words, with the one action they
 * allow; one whose answer never arrived is looked for on the request first. The app is answered
 * once: with the approval, or with the failure when the screen closes.
 */
export const GuardianApproveModal = ({
  params,
  chain,
  apiKey,
  origin,
  appName,
  appLogoUrl,
  onApproved,
  onDone,
  onError,
}: GuardianApproveModalProps) => {
  // Single hook handles session lookup + account restoration
  const { account, walletAddress } = useSessionAccount({ origin, chain, apiKey });
  // The signed-in key, known here: a key that is no guardian of the request is refused before
  // any prompt, and an approval whose answer never arrived is looked for under it.
  const { publicKey } = useAuth({ origin });

  const [isApproving, setIsApproving] = useState(false);
  const [approval, setApproval] = useState<CeremonyApproval | null>(null);
  // Core refused the approval before any prompt (-32602): the screen says why, and closing
  // answers with core's own error.
  const [refusal, setRefusal] = useState<{ block: GuardianApprovalBlock; error: unknown } | null>(null);
  // The backend no longer has the request: the screen says so, and nothing can be approved.
  const [gone, setGone] = useState(false);
  // Anything else that failed: said on screen in `recoveryErrorCopy`'s words, and the app is
  // answered with it when the screen closes.
  const [failure, setFailure] = useState<RecoveryFailure | null>(null);
  // The request as it was signed: what a look reads against, and what is sent again.
  const [signed, setSigned] = useState<Ceremony | null>(null);
  const [checking, setChecking] = useState(false);
  // Synchronous re-entry guard: one tap, one approval.
  const submittingRef = useRef(false);
  // The request is answered once: the approved screen stays up after the answer.
  const settledRef = useRef(false);

  const extractedApiKey = useMemo(() => apiKeyFromChain(apiKey, chain?.rpcUrl), [apiKey, chain?.rpcUrl]);

  // Compute mainnet RPC URL for JustaName SDK (ENS resolution)
  const mainnetRpcUrl = useMemo(() => {
    return extractedApiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${extractedApiKey}` : `${JAW_RPC_URL}?chainId=1`;
  }, [extractedApiKey]);

  // The request id the app sent, validated again with the SDK's own normalizer: a page can post
  // to keys without going through the SDK.
  const request = useMemo(() => {
    try {
      return normalizeRecoveryRequestParams(params, 'wallet_approveRecovery');
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }, [params]);
  const invalid = request instanceof Error ? request : null;
  const requestId = request instanceof Error ? null : request.requestId;

  const read = useRecoveryRequest(requestId, extractedApiKey);
  const { ceremony, failed } = read;
  const readFailure = useRecoveryReadFailure(read, { viewer: 'guardian', step: 'approve' });
  const problem = gone ? 'not-found' : read.problem;
  const pending = usePendingRecoveries(ceremony?.account, extractedApiKey);
  const { name: owner } = useRecoveryName(ceremony?.account, mainnetRpcUrl);
  const block = refusal ? refusal.block : ceremony ? guardianApprovalBlock(ceremony, publicKey ?? undefined) : null;
  // Guardians that could not be read may load on the next read of the request: that read decides
  // again, as the screen says it will.
  useEffect(() => {
    setRefusal((current) => (current?.block === 'unreadable' ? null : current));
  }, [ceremony]);

  // An invalid request id has nothing to show: refused once, before anything renders.
  useEffect(() => {
    if (!invalid || settledRef.current) return;
    settledRef.current = true;
    onError(invalid);
  }, [invalid, onError]);

  // The approval is in: the app gets it now, and the count stays on screen until Done.
  const approved = useCallback(
    (result: CeremonyApproval) => {
      settledRef.current = true;
      onApproved(result);
      setFailure(null);
      setApproval(result);
    },
    [onApproved]
  );

  // An approval whose answer never arrived: the request is read again before anything is sent
  // again. Found there, it is the approval; not there, the screen offers to send it again.
  const check = useCallback(
    async (shown: Ceremony, current: RecoveryFailure) => {
      if (!requestId) return;
      setChecking(true);
      try {
        const { recorded, ceremony: fresh } = await checkRecoveryApproval({
          requestId,
          guardian: publicKey ?? undefined,
          apiKey: extractedApiKey,
        });
        if (recorded) return approved(recoveryApprovalFrom(fresh));
        setFailure({
          ...current,
          copy: recorded === false ? recoveryNotThereCopy('approve', true) : recoveryApprovalUnknownCopy(true),
        });
      } catch (readError) {
        // The look itself failed: the failure stays, with its offer to look again.
        console.error('Checking the recovery approval failed:', readError);
      } finally {
        setChecking(false);
      }
    },
    [requestId, publicKey, extractedApiKey, approved]
  );

  // `shown` is the request the screen displays when Approve is pressed: it is what gets signed.
  const handleApprove = useCallback(
    async (shown: Ceremony) => {
      if (submittingRef.current || settledRef.current || block || problem || !requestId) return;
      submittingRef.current = true;
      setIsApproving(true);
      setFailure(null);
      setSigned(shown);
      let failedWith: RecoveryFailure | null = null;
      try {
        if (!account) {
          throw new Error('Account not initialized. Please try again.');
        }
        // Core signs this object as it is, after checking it against the request id and its
        // expiry, and that this key is one of its guardians, before the prompt.
        const result = await account.approveRecovery(requestId, shown);
        // Answered now: the approval is posted, so nothing after it may report a rejection.
        approved(result);
      } catch (error) {
        console.error('Recovery approval failed:', error);
        const refused = guardianApprovalRefusal(error);
        // A dismissed passkey prompt goes back to the review as it was: nothing failed.
        if (isPasskeyCancel(error)) return;
        if (refused) setRefusal({ block: refused, error });
        else if (isNotFound(error)) setGone(true);
        else {
          failedWith = recoveryFailure(error, { viewer: 'guardian', step: 'approve', ownerName: owner });
          setFailure(failedWith);
        }
      } finally {
        submittingRef.current = false;
        setIsApproving(false);
      }
      if (failedWith?.copy.check) await check(shown, failedWith);
    },
    [account, block, problem, requestId, owner, approved, check]
  );

  const handleClose = useCallback(() => {
    // isApproving commits a render late: a same-tick close must not report "rejected" while the
    // approval is being signed and posted.
    if (submittingRef.current) return;
    // The dApp already has its approval: this only closes the screen.
    if (approval) return onDone();
    if (settledRef.current) return;
    settledRef.current = true;
    // A request this account can't approve answers with why, as core would.
    if (refusal) return onError(refusal.error);
    if (problem || block) return onError(blockedRequestError(block, problem === 'not-found'));
    // The last approval failed and nothing went through since: the app gets that failure.
    if (failure) return onError(failure.error);
    // User rejected request (EIP-1193 code 4001)
    onError(UIError.userRejected());
  }, [approval, refusal, problem, block, failure, onDone, onError]);

  // Signed in is a precondition of this screen (select-screen); the address lands with the auth read.
  if (!requestId || !walletAddress) return null;

  return (
    <GuardianApproveDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
      origin={origin || ''}
      appName={appName}
      appLogoUrl={appLogoUrl}
      mainnetRpcUrl={mainnetRpcUrl}
      ceremony={ceremony}
      failed={failed}
      readFailure={readFailure}
      problem={problem}
      openRequests={pending.status === 'pending' ? pending.requests : null}
      guardian={walletAddress as Address}
      block={block}
      onApprove={handleApprove}
      isApproving={isApproving}
      approval={approval}
      failure={
        failure && {
          copy: failure.copy,
          details: failure.details,
          onRetry: signed ? () => void handleApprove(signed) : undefined,
          onCheck: signed ? () => void check(signed, failure) : undefined,
          checking,
        }
      }
      onCancel={handleClose}
      onDone={handleClose}
    />
  );
};
