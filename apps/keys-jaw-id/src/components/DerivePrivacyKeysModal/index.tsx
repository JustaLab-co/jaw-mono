'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { bytesToHex } from 'viem';
import { DeriveKeyDialog, isPasskeyCancel } from '@jaw.id/ui';
import { standardErrorCodes, JAW_RPC_URL } from '@jaw.id/core';
import { normalizeDerivePrivacyKeysParams, PrfUnavailableError } from '@jaw.id/core/internal';
import { useAuth } from '../../hooks';
import { PasskeyService } from '../../lib/passkey-service';
import { privacyKeysLabel } from '../../lib/privacy-keys';

/** What the user reads when their passkey has no PRF. The app gets the error itself, with 4200. */
export const PRF_UNAVAILABLE_MESSAGE =
  "This passkey can't make keys: the password manager it is saved in doesn't support it. Nothing was shared. Close this window to go back to the app.";

export interface DerivePrivacyKeysModalProps {
  /** Origin for the session lookup, as the other modals pass it. */
  sessionOrigin?: string;
  /** The verified origin of this request: the key is bound to it. */
  requestOrigin: string;
  /** The request's params as received. Checked here: a page can post to keys without the SDK. */
  params: unknown;
  apiKey?: string;
  appName?: string;
  appLogoUrl?: string;
  isSuccess?: boolean;
  onSuccess: (key: `0x${string}`) => void;
  onError: (error: Error, errorCode?: number) => void;
  /**
   * The passkey has no PRF. Answer the app with 4200 now, but leave this screen up
   * so the user can read why: however the window then closes (Cancel, the window
   * itself, Escape), the app already has the answer, not the 4001 a dismissal gives.
   */
  onUnsupported: (error: Error) => void;
  /** Close after {@link onUnsupported} answered: nothing is left to send. */
  onClose: () => void;
}

/**
 * The keys side of wallet_derivePrivacyKeys: asks for consent, evaluates PRF on the
 * connected account's passkey, and returns one 32-byte key bound to the
 * requesting origin. The PRF output never leaves `derivePrfKeys`; only the
 * derived key is sent, encrypted, to that origin.
 */
export const DerivePrivacyKeysModal = ({
  sessionOrigin,
  requestOrigin,
  params,
  apiKey,
  appName,
  appLogoUrl,
  isSuccess,
  onSuccess,
  onError,
  onUnsupported,
  onClose,
}: DerivePrivacyKeysModalProps) => {
  const { credentialId, walletAddress, isLoading } = useAuth({ origin: sessionOrigin });

  // Checked before the consent screen shows anything: the params with the SDK's own
  // rule (a page can post to keys without the SDK), and the origin, which must be a
  // real web origin to get a key of its own.
  const request = useMemo(():
    | { ok: true; purpose: string; label: string }
    | { ok: false; error: Error; code: number } => {
    let purpose: string;
    try {
      purpose = normalizeDerivePrivacyKeysParams(params).purpose;
    } catch (error) {
      return { ok: false, error: error as Error, code: standardErrorCodes.rpc.invalidParams };
    }
    try {
      return { ok: true, purpose, label: privacyKeysLabel(requestOrigin, purpose) };
    } catch (error) {
      return { ok: false, error: error as Error, code: standardErrorCodes.provider.unauthorized };
    }
  }, [params, requestOrigin]);
  useEffect(() => {
    if (!request.ok) onError(request.error, request.code);
    // Once per request: the modal is keyed by request id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  // Set when this passkey cannot make keys at all. The app has its 4200 already; the
  // screen stays open with the reason until the user closes it.
  const [unsupported, setUnsupported] = useState(false);

  const mainnetRpcUrl = useMemo(
    () => (apiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=1`),
    [apiKey]
  );

  const approve = useCallback(async () => {
    if (!credentialId || !request.ok) return;
    const { label } = request;
    setIsProcessing(true);
    setErrorMessage('');
    try {
      const keys = await new PasskeyService({ apiKey }).derivePrfKeys(credentialId, [label]);
      const key = keys[label];
      const hex = bytesToHex(key);
      key.fill(0);
      onSuccess(hex);
    } catch (error) {
      setIsProcessing(false);
      if (isPasskeyCancel(error)) {
        onError(new Error('User rejected the request'), standardErrorCodes.provider.userRejectedRequest);
        return;
      }
      if (error instanceof PrfUnavailableError) {
        // Answered now, so the app gets 4200 however the window closes; the screen
        // stays for the user to read why. The same passkey cannot do better on a
        // retry, so Allow stays off.
        setUnsupported(true);
        setErrorMessage(PRF_UNAVAILABLE_MESSAGE);
        onUnsupported(error);
        return;
      }
      setErrorMessage(error instanceof Error ? error.message : 'Could not create the key');
    }
  }, [apiKey, credentialId, onError, onSuccess, onUnsupported, request]);

  const cancel = () => {
    if (isProcessing) return;
    if (unsupported) {
      // Already answered with 4200: only the window is left to close.
      onClose();
      return;
    }
    onError(new Error('User rejected the request'), standardErrorCodes.provider.userRejectedRequest);
  };

  if (!request.ok) return null;

  return (
    <DeriveKeyDialog
      open={true}
      onOpenChange={() => undefined}
      origin={requestOrigin}
      purpose={request.purpose}
      appName={appName}
      appLogoUrl={appLogoUrl}
      accountAddress={walletAddress ?? undefined}
      mainnetRpcUrl={mainnetRpcUrl}
      onApprove={approve}
      onCancel={cancel}
      isProcessing={isProcessing}
      isSuccess={isSuccess}
      errorMessage={errorMessage}
      canApprove={!isProcessing && !isLoading && !!credentialId && !unsupported}
    />
  );
};
