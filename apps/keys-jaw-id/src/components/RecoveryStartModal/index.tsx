'use client';

import {
  RecoveryStartDialog,
  RemoveOldPasskey,
  isPasskeyCancel,
  recoveryFailure,
  recoveryNotSetUpError,
  type RecoveryFailure,
  type RecoveryStartRefusal,
} from '@jaw.id/ui';
import {
  Account,
  JAW_RPC_URL,
  RecoveryPasskeyNotLinkedError,
  UIError,
  isRecoveryApproveUrl,
  normalizeStartRecoveryParams,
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
import { WEBAUTHN_IFRAME_UNSUPPORTED_EVENT, isWebAuthnIframeUnsupportedError } from '../../lib/embedded-ui';

/** The guardian page on this keys deployment; the request id is appended as a path segment. */
export const RECOVERY_APPROVE_PATH = '/recover/approve';

/**
 * The page guardians open: the one the SDK sent (the app's `recoveryApproveUrl`), else this keys
 * deployment's own guardian page. The page sent is held to core's `isRecoveryApproveUrl`, the rule
 * core holds the app's preference to, applied again here: a page can post to keys without going
 * through the SDK.
 * @throws -32602 when the request names a page a shared link may not point at
 */
export function recoveryApproveUrl(sent?: unknown): string {
  if (sent === undefined || sent === null || sent === '') {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://keys.jaw.id';
    return `${origin}${RECOVERY_APPROVE_PATH}`;
  }
  if (!isRecoveryApproveUrl(sent)) {
    throw standardErrors.rpc.invalidParams(
      'wallet_startRecovery: approveUrl must be an absolute https URL (http is accepted only on localhost and 127.0.0.1), with no user name or password, a host written in plain ASCII (an internationalized name in its xn-- form), and no query string or fragment'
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
   * The start failed (a dismissed passkey prompt is no failure). The screen says why in
   * `recoveryErrorCopy`'s words; a request that opened although the start failed is followed on
   * screen (`onRequestOpen`).
   */
  onFailed?: (error: unknown) => void;
  /** A start failed after its request opened: the screen follows that request, for `account`. */
  onRequestOpen: (requestId: Hex, account: Address) => void;
  /**
   * True when a start goes ahead (the passkey prompt is about to open, and a request may open after
   * it), false when it ends having opened nothing: the passkey prompt was dismissed, or the start
   * moved to a popup. A start that opens its request or fails is reported by `onStarted` or
   * `onFailed` instead.
   */
  onStartActive?: (active: boolean) => void;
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
  openAccountFailure?: RecoveryFailure | null;
  /** The offer to remove the old passkey, once the new passkey signed in to the recovered account. */
  oldPasskey?: ReactNode;
  /** "Continue" on the completion screen once the new passkey signed in here. */
  onContinue?: () => void;
  /** The refusal the screen shows, and null once it shows none: see `RecoveryStartDialogProps.onRefusalChange`. */
  onRefusalChange?: (refusal: RecoveryStartRefusal | null) => void;
}

/**
 * The recovering user's screens in keys' conventions, shared by `wallet_startRecovery` and the
 * connect screen's "Lost your passkey?": find the account, create the new passkey and open the
 * request, then follow it. What an answer, a failure and Done mean is the caller's.
 *
 * The new passkey is made with keys' own rpId (this page's hostname), never the dApp's: it is a
 * keys passkey, like one made at sign-up. The account the review screen shows is exactly the one
 * `Account.startRecovery` gets. The guardian link's host is shown above the link, so the user sees
 * where their guardians will be sent. A browser that cannot create a passkey inside the embedded
 * dialog continues in a popup, as sign-up does.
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
  onStartActive,
  onBack,
  onClose,
  onDone,
  onStartAgain,
  onOpenAccount,
  isOpeningAccount,
  openAccountFailure,
  oldPasskey,
  onContinue,
  onRefusalChange,
}: RecoveryStartFlowProps) {
  const [isStarting, setIsStarting] = useState(false);
  // Why the last start failed, until the next one.
  const [failure, setFailure] = useState<RecoveryFailure | null>(null);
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
      setFailure(null);
      onStartActive?.(true);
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
        // A dismissed passkey prompt leaves the screen as it was: nothing failed, nothing opened.
        if (isPasskeyCancel(startError)) {
          onStartActive?.(false);
          return;
        }
        // This browser or extension cannot create a passkey inside the embedded dialog: as at
        // sign-up, the shell continues in a popup, and nothing was started here.
        if (isWebAuthnIframeUnsupportedError(startError) && typeof window !== 'undefined') {
          onStartActive?.(false);
          window.dispatchEvent(new Event(WEBAUTHN_IFRAME_UNSUPPORTED_EVENT));
          return;
        }
        setFailure(recoveryFailure(startError, { viewer: 'recovering', step: 'start' }));
        if (startError instanceof RecoveryPasskeyNotLinkedError)
          onRequestOpen(startError.requestId, startError.account);
        onFailed?.(startError);
      } finally {
        submittingRef.current = false;
        setIsStarting(false);
      }
    },
    [chainId, apiKey, onStarted, onFailed, onRequestOpen, onStartActive]
  );

  const handleClose = useCallback(() => {
    // isStarting commits a render late: a same-tick close must not report "rejected" while the
    // passkey is being made and the request opened.
    if (submittingRef.current) return;
    if (requestId) onDone();
    else onClose();
  }, [requestId, onDone, onClose]);

  const shown = openAccountFailure ?? failure;
  return (
    <RecoveryStartDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
      account={account}
      approveUrl={approveUrl}
      origin={origin}
      appName={appName}
      appLogoUrl={appLogoUrl}
      apiKey={apiKey}
      mainnetRpcUrl={mainnetRpcUrl}
      onStart={handleStart}
      isStarting={isStarting}
      failure={shown && { copy: shown.copy, details: shown.details }}
      requestId={requestId}
      onBack={onBack}
      onClose={handleClose}
      onDone={onDone}
      onStartAgain={
        onStartAgain &&
        (() => {
          setFailure(null);
          onStartAgain();
        })
      }
      onOpenAccount={onOpenAccount}
      isOpeningAccount={isOpeningAccount}
      oldPasskey={oldPasskey}
      onContinue={onContinue}
      chainId={chainId}
      onRefusalChange={onRefusalChange}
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
  /** The request ends in an error: answered once, with the error the screen closed on. */
  onError: (error: unknown) => void;
  /** A start failed and its failure is held on screen, to be answered on close. */
  onFailed?: (error: unknown) => void;
  /** Whether a start is going ahead: see `RecoveryStartFlowProps.onStartActive`. */
  onStartActive?: (active: boolean) => void;
}

/**
 * The CrossPlatform host for `wallet_startRecovery`: the SDK's RecoveryStartDialogWrapper in keys'
 * conventions, as RecoveryModal is RecoveryDialogWrapper.
 *
 * The user recovering has no account on this device, so nothing here needs one (select-screen
 * never sends this request to onboarding). The dApp gets the request the moment it exists; the
 * status stays on screen until Done. A start that fails stays on screen with why, and closing it
 * answers with that failure; a dismissed passkey prompt leaves the screen as it was, and closing
 * then is the user's no. Closed while the screen says recovery isn't set up for the account, it
 * answers with core's own -32602 for that.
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
  onFailed,
  onStartActive,
}: RecoveryStartModalProps) => {
  const { mutateAsync: passkeyLogin, isPending: isLoggingIn } = usePasskeyLogin();
  const { refetchAccounts, restoreAccount } = usePasskeys({ apiKey });
  const [created, setCreated] = useState<CreatedCeremony | null>(null);
  // A request that opened although the start failed: followed on screen, answered on close.
  const [following, setFollowing] = useState<Hex | null>(null);
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  // The recovered account, signed in here with the new passkey: it can remove the old one.
  const [opened, setOpened] = useState<Account | null>(null);
  const [isOpening, setIsOpening] = useState(false);
  const [openAccountFailure, setOpenAccountFailure] = useState<RecoveryFailure | null>(null);
  // The refusal the screen shows, while it shows one: closing then answers with it.
  const [refusal, setRefusal] = useState<RecoveryStartRefusal | null>(null);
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
    onError(invalid);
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

  // Held, not answered: the failure stays on screen, and the app hears of it when it closes, or
  // when another request takes the screen first.
  const handleFailed = useCallback(
    (error: unknown) => {
      if (settledRef.current) return;
      setFailure({ error });
      onFailed?.(error);
    },
    [onFailed]
  );

  const handleClose = useCallback(() => {
    if (created) return onDone();
    if (settledRef.current) return;
    settledRef.current = true;
    // The screen says recovery isn't set up for the account: core's own refusal, not the user's no.
    if (refusal) return onError(recoveryNotSetUpError());
    // The last start failed and nothing went through since: say so, not that the user declined.
    if (failure) return onError(failure.error);
    // User rejected request (EIP-1193 code 4001)
    onError(UIError.userRejected());
  }, [created, refusal, failure, onDone, onError]);

  // The recovery executed while the screen was open: sign in with the new passkey here, so the
  // app's next connect finds the account on this device. Signed in to the recovered account, the
  // screen then offers to remove the old passkey, and Continue closes it; signed in to any other,
  // it closes. A sign-in that fails says why on the screen.
  const handleOpenAccount = useCallback(async () => {
    setIsOpening(true);
    setOpenAccountFailure(null);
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
      // Said on the status screen; a dismissed prompt leaves it as it was.
      if (!isPasskeyCancel(error)) {
        setOpenAccountFailure(recoveryFailure(error, { viewer: 'recovering', step: 'status' }));
      }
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
      onRequestOpen={(requestId) => setFollowing(requestId)}
      onStartActive={onStartActive}
      onClose={handleClose}
      onDone={handleClose}
      onOpenAccount={handleOpenAccount}
      isOpeningAccount={isOpening || isLoggingIn}
      openAccountFailure={openAccountFailure}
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
      onRefusalChange={setRefusal}
    />
  );
};
