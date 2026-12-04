'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getAddress } from 'viem';
import { PrivacyAccountDialog, isPasskeyCancel } from '@jaw.id/ui';
import { standardErrorCodes, JAW_RPC_URL } from '@jaw.id/core';
import { normalizeGetPrivacyAccountParams, PrfUnavailableError } from '@jaw.id/core/internal';
import { useAuth } from '../../hooks';
import { PasskeyService } from '../../lib/passkey-service';
import { privacyKeysLabel } from '../../lib/privacy-keys';
import { derivePrivacyAccount, PRIVACY_POOLS_PURPOSE, type PrivacyAccount } from '../../lib/privacy-account';

export interface PrivacyAccountModalProps {
  /** Origin for the session lookup, as the other modals pass it. */
  sessionOrigin?: string;
  /** The verified origin of this request: the private account is bound to it. */
  requestOrigin: string;
  /** The request's params as received. Checked here: a page can post to keys without the SDK. */
  params: unknown;
  apiKey?: string;
  appName?: string;
  appLogoUrl?: string;
  isSuccess?: boolean;
  onSuccess: (account: PrivacyAccount) => void;
  onError: (error: Error, errorCode?: number) => void;
}

/**
 * The keys side of wallet_getPrivacyAccount. After consent, it evaluates PRF on
 * the connected account's passkey for this site, derives the Privacy Pools keys
 * here, and returns read access to the account: the viewing and nullifying keys
 * and public values. The PRF output, the seed and the revocable key, which every
 * spend needs, never leave keys.
 */
export const PrivacyAccountModal = ({
  sessionOrigin,
  requestOrigin,
  params,
  apiKey,
  appName,
  appLogoUrl,
  isSuccess,
  onSuccess,
  onError,
}: PrivacyAccountModalProps) => {
  const { credentialId, walletAddress, isLoading } = useAuth({ origin: sessionOrigin });

  // Checked before the consent screen shows anything: the params with the SDK's own
  // rule (a page can post to keys without the SDK), and the origin, which must be a
  // real web origin to have a private account of its own.
  const request = useMemo((): { ok: true; label: string } | { ok: false; error: Error; code: number } => {
    try {
      normalizeGetPrivacyAccountParams(params);
    } catch (error) {
      return { ok: false, error: error as Error, code: standardErrorCodes.rpc.invalidParams };
    }
    try {
      return { ok: true, label: privacyKeysLabel(requestOrigin, PRIVACY_POOLS_PURPOSE) };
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

  const mainnetRpcUrl = useMemo(
    () => (apiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=1`),
    [apiKey]
  );

  const approve = useCallback(async () => {
    if (!credentialId || !walletAddress || !request.ok) return;
    const { label } = request;
    setIsProcessing(true);
    setErrorMessage('');
    try {
      const seeds = await new PasskeyService({ apiKey }).derivePrfKeys(credentialId, [label]);
      // Zeroes the seed; only read access comes back.
      const account = await derivePrivacyAccount(seeds[label], getAddress(walletAddress));
      onSuccess(account);
    } catch (error) {
      setIsProcessing(false);
      if (isPasskeyCancel(error)) {
        onError(new Error('User rejected the request'), standardErrorCodes.provider.userRejectedRequest);
        return;
      }
      if (error instanceof PrfUnavailableError) {
        // Shown here and sent to the app, which can tell its user what to do.
        setErrorMessage(error.message);
        onError(error, standardErrorCodes.provider.unsupportedMethod);
        return;
      }
      setErrorMessage(error instanceof Error ? error.message : 'Could not open the private account');
    }
  }, [apiKey, credentialId, walletAddress, onError, onSuccess, request]);

  const cancel = () => {
    if (!isProcessing) onError(new Error('User rejected the request'), standardErrorCodes.provider.userRejectedRequest);
  };

  if (!request.ok) return null;

  return (
    <PrivacyAccountDialog
      open={true}
      onOpenChange={() => undefined}
      origin={requestOrigin}
      appName={appName}
      appLogoUrl={appLogoUrl}
      accountAddress={walletAddress ?? undefined}
      mainnetRpcUrl={mainnetRpcUrl}
      onApprove={approve}
      onCancel={cancel}
      isProcessing={isProcessing}
      isSuccess={isSuccess}
      errorMessage={errorMessage}
      canApprove={!isProcessing && !isLoading && !!credentialId && !!walletAddress}
    />
  );
};
