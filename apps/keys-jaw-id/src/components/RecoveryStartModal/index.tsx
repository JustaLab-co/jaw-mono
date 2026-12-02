'use client';

import { RecoveryStartDialog, RemoveOldPasskey } from '@jaw.id/ui';
import {
  Account,
  JAW_RPC_URL,
  RecoveryPasskeyNotLinkedError,
  normalizeStartRecoveryParams,
  standardErrorCodes,
  standardErrors,
  type Chain,
  type CreatedCeremony,
} from '@jaw.id/core';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Address, Hex } from 'viem';
import { usePasskeyLogin, usePasskeys } from '../../hooks';
import { apiKeyFromChain } from '../../lib/api-key';
import { getChainNameFromId } from '../../lib/chain-handlers';
import { debugLog } from '../../lib/debug-log';
import { recoveryErrorCode, recoverySignInFailureText, recoveryStartFailureText } from '../../lib/recovery-error';

/** The guardian page on this keys deployment; the request id is appended as a path segment. */
export const RECOVERY_APPROVE_PATH = '/recover/approve';

/**
 * Whether a guardian page URL is one a shared link may point at: absolute https, or http on
 * localhost or 127.0.0.1 for development. The rule core holds the app's `recoveryApproveUrl`
 * preference to, applied again here: a page can post to keys without going through the SDK.
 */
export function isRecoveryApproveUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

/**
 * The page guardians open: the one the SDK sent (the app's `recoveryApproveUrl`), else this keys
 * deployment's own guardian page.
 * @throws -32602 when the request names a page a shared link may not point at
 */
export function recoveryApproveUrl(sent?: unknown): string {
  if (sent === undefined || sent === null || sent === '') {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://keys.jaw.id';
    return `${origin}${RECOVERY_APPROVE_PATH}`;
  }
  if (!isRecoveryApproveUrl(sent)) {
    throw standardErrors.rpc.invalidParams(
      'wallet_startRecovery: approveUrl must be an absolute https URL (http is accepted only on localhost and 127.0.0.1)'
    );
  }
  return sent;
}

export interface RecoveryStartFlowProps {
  /** The account to recover, when the request or a sign-in names it. Absent, the first screen asks. */
  account?: Address;
  /** The request to follow: set once started, or when a passkey a recovery added signs in early. */
  requestId?: Hex | null;
  approveUrl: string;
  /** The network the flow runs on: the one "Open my account" signs in on. */
  chainId: number;
  apiKey?: string;
  /** The requesting app's origin, named at the top of every screen. */
  origin?: string;
  appName?: string;
  appLogoUrl?: string | null;
  /** The request exists: answer now. The status stays on screen until Done. */
  onStarted: (ceremony: CreatedCeremony) => void;
  /**
   * The start failed, with the code its answer carries. The screen says why either way; a request
   * that opened although the start failed is followed on screen (`onRequestOpen`).
   */
  onFailed?: (error: Error, errorCode: number) => void;
  /** A start failed after its request opened: the screen follows that request. */
  onRequestOpen: (requestId: Hex) => void;
  /** Back to the sign-in screen. Absent, the first screen has no Back. */
  onBack?: () => void;
  /** The close button before anything was started. */
  onClose: () => void;
  /** Done on the status screen, and the close button once there is a request. */
  onDone: () => void;
  /** "Start again" after an ending. Absent, an ending offers Done. */
  onStartAgain?: () => void;
  /** "Open my account" once the recovery executed: sign in with the new passkey. */
  onOpenAccount: () => void;
  isOpeningAccount?: boolean;
  /** Why signing in with the new passkey failed, shown on the status screen. */
  openAccountError?: string;
  /** The offer to remove the old passkey, once the new passkey signed in to the recovered account. */
  oldPasskey?: ReactNode;
  /** "Continue" on the completion screen once the new passkey signed in here. */
  onContinue?: () => void;
}

/**
 * The recovering user's screens in keys' conventions, shared by `wallet_startRecovery` and the
 * connect screen's "Lost your passkey?": find the account, create the new passkey and open the
 * request, then follow it. What an answer, a failure and Done mean is the caller's.
 *
 * The new passkey is made with keys' own rpId (this page's hostname), never the dApp's: it is a
 * keys passkey, like one made at sign-up. The account the review screen shows is exactly the one
 * `Account.startRecovery` gets. The guardian link's host is shown above the link, so the user sees
 * where their guardians will be sent.
 */
export function RecoveryStartFlow({
  account,
  requestId,
  approveUrl,
  chainId,
  apiKey,
  origin,
  appName,
  appLogoUrl,
  onStarted,
  onFailed,
  onRequestOpen,
  onBack,
  onClose,
  onDone,
  onStartAgain,
  onOpenAccount,
  isOpeningAccount,
  openAccountError,
  oldPasskey,
  onContinue,
}: RecoveryStartFlowProps) {
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState('');
  // Synchronous re-entry guard: one tap, one passkey and one request.
  const submittingRef = useRef(false);

  // Compute mainnet RPC URL for JustaName SDK (ENS resolution)
  const mainnetRpcUrl = useMemo(() => {
    return apiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=1`;
  }, [apiKey]);

  const handleStart = useCallback(
    async (target: Address, username: string) => {
      if (submittingRef.current) return;
      submittingRef.current = true;
      setIsStarting(true);
      setError('');
      try {
        const started = await Account.startRecovery(
          { chainId, apiKey, rpId: window.location.hostname, rpName: 'JAW' },
          { account: target, username }
        );
        // What wallet_startRecovery returns: the request as created, not the new passkey's details.
        onStarted({
          requestId: started.requestId,
          account: started.account,
          subject: started.subject,
          salt: started.salt,
          expiry: started.expiry,
        });
      } catch (startError) {
        console.error('Recovery start failed:', startError);
        const errorObj = startError instanceof Error ? startError : new Error(String(startError));
        const code = recoveryErrorCode(startError);
        // A dismissed passkey prompt leaves the screen as it was.
        if (code !== standardErrorCodes.provider.userRejectedRequest) setError(recoveryStartFailureText(startError));
        if (startError instanceof RecoveryPasskeyNotLinkedError) onRequestOpen(startError.requestId);
        onFailed?.(errorObj, code);
      } finally {
        submittingRef.current = false;
        setIsStarting(false);
      }
    },
    [chainId, apiKey, onStarted, onFailed, onRequestOpen]
  );

  const handleClose = useCallback(() => {
    // isStarting commits a render late: a same-tick close must not report "rejected" while the
    // passkey is being made and the request opened.
    if (submittingRef.current) return;
    if (requestId) onDone();
    else onClose();
  }, [requestId, onDone, onClose]);

  return (
    <RecoveryStartDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
      account={account}
      approveUrl={approveUrl}
      showApproveHost
      origin={origin}
      appName={appName}
      appLogoUrl={appLogoUrl}
      apiKey={apiKey}
      mainnetRpcUrl={mainnetRpcUrl}
      onStart={handleStart}
      isStarting={isStarting}
      error={error || openAccountError}
      requestId={requestId}
      onBack={onBack}
      onClose={handleClose}
      onDone={onDone}
      onStartAgain={
        onStartAgain &&
        (() => {
          setError('');
          onStartAgain();
        })
      }
      onOpenAccount={onOpenAccount}
      isOpeningAccount={isOpeningAccount}
      oldPasskey={oldPasskey}
      onContinue={onContinue}
      chainId={chainId}
    />
  );
}

export interface RecoveryStartModalProps {
  /** The dApp's params: the account it names, validated again here, and the guardian page. */
  params?: unknown;
  chain?: Chain;
  apiKey: string | undefined;
  /** The requesting dApp's origin, named on every screen. */
  origin?: string;
  appName?: string;
  appLogoUrl?: string;
  /** The request exists: the dApp gets it now. */
  onStarted: (ceremony: CreatedCeremony) => void;
  /** Done on the status screen, after the dApp already has its answer. */
  onDone: () => void;
  onError: (error: Error, errorCode?: number) => void;
}

/**
 * The CrossPlatform host for `wallet_startRecovery`: the SDK's RecoveryStartDialogWrapper in keys'
 * conventions, as RecoveryModal is RecoveryDialogWrapper.
 *
 * The user recovering has no account on this device, so nothing here needs one (select-screen
 * never sends this request to onboarding). The dApp gets the request the moment it exists; the
 * status stays on screen until Done. A start that fails stays on screen with why, and closing it
 * answers with that failure; a dismissed passkey prompt is the user's no at once.
 */
export const RecoveryStartModal = ({
  params,
  chain,
  apiKey,
  origin,
  appName,
  appLogoUrl,
  onStarted,
  onDone,
  onError,
}: RecoveryStartModalProps) => {
  const { mutateAsync: passkeyLogin, isPending: isLoggingIn } = usePasskeyLogin();
  const { refetchAccounts, restoreAccount } = usePasskeys({ apiKey });
  const [created, setCreated] = useState<CreatedCeremony | null>(null);
  // A request that opened although the start failed: followed on screen, answered on close.
  const [following, setFollowing] = useState<Hex | null>(null);
  const [failure, setFailure] = useState<{ error: Error; code: number } | null>(null);
  // The recovered account, signed in here with the new passkey: it can remove the old one.
  const [opened, setOpened] = useState<Account | null>(null);
  const [isOpening, setIsOpening] = useState(false);
  const [openAccountError, setOpenAccountError] = useState('');
  // The request is answered once: the status screen stays up after the answer.
  const settledRef = useRef(false);

  const extractedApiKey = useMemo(() => apiKeyFromChain(apiKey, chain?.rpcUrl), [apiKey, chain?.rpcUrl]);
  const chainId = chain?.id ?? 1;

  // The account the app named, validated again with the SDK's own normalizer, and the page its
  // guardians open, held to the rule core holds it to: a page can post to keys without going
  // through the SDK.
  const request = useMemo(() => {
    try {
      const normalized = normalizeStartRecoveryParams(params);
      const sent = Array.isArray(params) ? (params[0] as { approveUrl?: unknown } | undefined)?.approveUrl : undefined;
      return { ...normalized, approveUrl: recoveryApproveUrl(sent) };
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }, [params]);
  const invalid = request instanceof Error ? request : null;

  // An invalid account or guardian page has nothing to show: refused once, before anything renders.
  useEffect(() => {
    if (!invalid || settledRef.current) return;
    settledRef.current = true;
    onError(invalid, standardErrorCodes.rpc.invalidParams);
  }, [invalid, onError]);

  const handleStarted = useCallback(
    (ceremony: CreatedCeremony) => {
      if (settledRef.current) return;
      settledRef.current = true;
      setCreated(ceremony);
      // Answered now: the request exists, so nothing after it (closing the window, a crash on the
      // status screen) may report a rejection.
      onStarted(ceremony);
    },
    [onStarted]
  );

  const handleFailed = useCallback(
    (error: Error, errorCode: number) => {
      if (settledRef.current) return;
      if (errorCode === standardErrorCodes.provider.userRejectedRequest) {
        settledRef.current = true;
        onError(error, errorCode);
        return;
      }
      setFailure({ error, code: errorCode });
    },
    [onError]
  );

  const handleClose = useCallback(() => {
    if (created) return onDone();
    if (settledRef.current) return;
    settledRef.current = true;
    // The last start failed and nothing went through since: say so, not that the user declined.
    if (failure) return onError(failure.error, failure.code);
    // User rejected request (EIP-1193 code 4001)
    onError(new Error('User rejected the request'), standardErrorCodes.provider.userRejectedRequest);
  }, [created, failure, onDone, onError]);

  // The recovery executed while the screen was open: sign in with the new passkey here, so the
  // app's next connect finds the account on this device. Signed in to the recovered account, the
  // screen then offers to remove the old passkey, and Continue closes it; signed in to any other,
  // it closes. A sign-in that fails says why on the screen.
  const handleOpenAccount = useCallback(async () => {
    setIsOpening(true);
    setOpenAccountError('');
    try {
      const signedIn = await passkeyLogin({ apiKey: extractedApiKey, defaultChainId: chainId });
      debugLog('✅ Signed in with the recovered passkey');
      const recoveredAccount = created?.account ?? null;
      if (recoveredAccount && signedIn.address.toLowerCase() === recoveredAccount.toLowerCase()) {
        const stored = (await refetchAccounts()).data?.find((entry) => entry.credentialId === signedIn.credentialId);
        if (stored) {
          setOpened(
            await restoreAccount(
              { id: chainId, rpcUrl: chain?.rpcUrl ?? '', paymaster: chain?.paymaster },
              stored.credentialId,
              stored.publicKey,
              extractedApiKey
            )
          );
          return;
        }
      }
      handleClose();
    } catch (error) {
      console.error('Sign-in with the recovered passkey failed:', error);
      setOpenAccountError(recoverySignInFailureText(error) ?? '');
    } finally {
      setIsOpening(false);
    }
  }, [passkeyLogin, refetchAccounts, restoreAccount, extractedApiKey, chain, chainId, created, handleClose]);

  if (request instanceof Error) return null;

  return (
    <RecoveryStartFlow
      account={request.account}
      requestId={created?.requestId ?? following}
      approveUrl={request.approveUrl}
      chainId={chainId}
      apiKey={extractedApiKey}
      origin={origin}
      appName={appName}
      appLogoUrl={appLogoUrl}
      onStarted={handleStarted}
      onFailed={handleFailed}
      onRequestOpen={setFollowing}
      onClose={handleClose}
      onDone={handleClose}
      onOpenAccount={handleOpenAccount}
      isOpeningAccount={isOpening || isLoggingIn}
      openAccountError={openAccountError}
      oldPasskey={
        opened ? (
          <RemoveOldPasskey
            account={opened}
            chainId={chainId}
            networkName={getChainNameFromId(chainId)}
            sponsored={!!chain?.paymaster?.url}
          />
        ) : undefined
      }
      onContinue={opened ? handleClose : undefined}
    />
  );
};
