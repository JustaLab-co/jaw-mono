'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatUnits, getAddress, toHex, type Address, type Hex } from 'viem';
import { PrivateSpendDialog, isPasskeyCancel, type PrivateSpendStage } from '@jaw.id/ui';
import { standardErrorCodes, JAW_RPC_URL } from '@jaw.id/core';
import {
  normalizePrivateTransferParams,
  normalizePrivateWithdrawParams,
  PrfUnavailableError,
  type NormalizedPrivateTransferParams,
  type NormalizedPrivateWithdrawParams,
} from '@jaw.id/core/internal';
import type { PoolSession } from '@0xbow/privacy-pools-v2-sdk';
import { useAuth } from '../../hooks';
import { PasskeyService } from '../../lib/passkey-service';
import { privacyKeysLabel } from '../../lib/privacy-keys';
import { openPrivacyKeystore, PRIVACY_POOLS_PURPOSE } from '../../lib/privacy-account';
import { PRIVACY_POOLS, privacyPoolsRpcUrl } from '../../lib/privacy-pools';
import type { SpendPlan, TokenInfo, TransferRecipient } from '../../lib/privacy-spend';

/** What the app gets back: the relayed transaction and the fee the relayer took. */
export interface PrivateSpendResult {
  transactionHash: Hex;
  /** In the token's smallest unit. */
  fee: Hex;
}

export interface PrivateSpendModalProps {
  kind: 'transfer' | 'withdraw';
  /** Origin for the session lookup, as the other modals pass it. */
  sessionOrigin?: string;
  /** The verified origin of this request: the private account spent from is this site's own. */
  requestOrigin: string;
  /** The request's params as received. Checked here: a page can post to keys without the SDK. */
  params: unknown;
  apiKey?: string;
  appName?: string;
  appLogoUrl?: string;
  isSuccess?: boolean;
  onSuccess: (result: PrivateSpendResult) => void;
  onError: (error: Error, errorCode?: number) => void;
}

type Checked =
  | { ok: true; label: string; request: NormalizedPrivateTransferParams | NormalizedPrivateWithdrawParams }
  | { ok: false; error: Error; code: number };

const spendModule = () => import('../../lib/privacy-spend');

/**
 * The keys side of wallet_privateTransfer and wallet_privateWithdraw.
 *
 * 1. The params and the origin are checked before anything is shown.
 * 2. The token and, for a transfer, the recipient are read; the screen shows the request.
 * 3. Continue: the passkey's PRF gives this site's private account, with its
 *    revocable key, here in keys. Its notes are found, one is picked, and the
 *    relayer quotes its fee. The screen shows the fee.
 * 4. Confirm: the proof is made from that same request and plan and relayed.
 *
 * The keys never leave keys: the app gets the transaction hash and the fee.
 */
export const PrivateSpendModal = ({
  kind,
  sessionOrigin,
  requestOrigin,
  params,
  apiKey,
  appName,
  appLogoUrl,
  isSuccess,
  onSuccess,
  onError,
}: PrivateSpendModalProps) => {
  const { credentialId, walletAddress, isLoading } = useAuth({ origin: sessionOrigin });

  const checked = useMemo((): Checked => {
    let request: NormalizedPrivateTransferParams | NormalizedPrivateWithdrawParams;
    try {
      request = kind === 'transfer' ? normalizePrivateTransferParams(params) : normalizePrivateWithdrawParams(params);
    } catch (error) {
      return { ok: false, error: error as Error, code: standardErrorCodes.rpc.invalidParams };
    }
    try {
      return { ok: true, label: privacyKeysLabel(requestOrigin, PRIVACY_POOLS_PURPOSE), request };
    } catch (error) {
      return { ok: false, error: error as Error, code: standardErrorCodes.provider.unauthorized };
    }
  }, [kind, params, requestOrigin]);
  useEffect(() => {
    if (!checked.ok) onError(checked.error, checked.code);
    // Once per request: the modal is keyed by request id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rpcUrl = useMemo(() => privacyPoolsRpcUrl(apiKey), [apiKey]);
  const mainnetRpcUrl = useMemo(
    () => (apiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=1`),
    [apiKey]
  );

  const [stage, setStage] = useState<PrivateSpendStage>('loading');
  const [progress, setProgress] = useState<string>();
  const [errorMessage, setErrorMessage] = useState('');
  /** A failure the app should hear about with its own code; Cancel sends it. */
  const [failure, setFailure] = useState<{ error: Error; code: number } | null>(null);
  const [token, setToken] = useState<TokenInfo>();
  const [recipient, setRecipient] = useState<(TransferRecipient & { registered: boolean }) | null>(null);
  const [plan, setPlan] = useState<SpendPlan>();
  const session = useRef<PoolSession | null>(null);
  /** Lets the window close again; set while a payment is proved and relayed. */
  const releaseWindow = useRef<() => void>(() => undefined);
  useEffect(() => () => releaseWindow.current(), []);

  const fail = useCallback((error: unknown, fallback: string) => {
    const message = error instanceof Error ? error.message : fallback;
    setErrorMessage(message);
    if (error instanceof Error && error.name === 'SpendError') {
      setFailure({ error, code: (error as Error & { code: number }).code });
    }
  }, []);

  // Step 2: what the screen shows before the passkey.
  const owner = walletAddress ? getAddress(walletAddress) : undefined;
  useEffect(() => {
    if (!checked.ok || !owner) return;
    let live = true;
    const { request } = checked;
    (async () => {
      const spend = await spendModule();
      const client = spend.privacyPoolsClient(rpcUrl);
      const info = await spend.readToken(client, request.token);
      const to =
        kind === 'transfer'
          ? await spend.resolveTransferRecipient(client, owner, (request as NormalizedPrivateTransferParams).to)
          : null;
      if (!live) return;
      setToken(info);
      setRecipient(to);
      setStage('review');
    })().catch((error) => {
      if (!live) return;
      fail(error, 'Could not read the request');
      setStage('review');
    });
    return () => {
      live = false;
    };
  }, [checked, owner, kind, rpcUrl, fail]);

  // Step 3: unlock, find the notes, plan, quote.
  const prepare = useCallback(async () => {
    if (!checked.ok || !credentialId || !owner || !token) return;
    const { label, request } = checked;
    setStage('preparing');
    setErrorMessage('');
    setProgress('Confirm with your passkey');
    try {
      const seeds = await new PasskeyService({ apiKey }).derivePrfKeys(credentialId, [label]);
      const keystore = await openPrivacyKeystore(seeds[label]);
      const spend = await spendModule();
      setProgress('Finding your funds');
      const opened = await spend.openSpendSession({ owner, keystore, rpcUrl });
      await spend.findNotes(opened);
      if (!(await opened.isKeystoreRegistered())) {
        throw new spend.SpendError(
          'This private account is not registered yet, so it cannot spend. Register it from your JAW account first.',
          standardErrorCodes.provider.unauthorized
        );
      }
      setProgress('Asking the relayer for its fee');
      const amount = BigInt(request.amount);
      const planned = await spend.planSpend(
        opened,
        kind === 'transfer'
          ? { kind: 'transfer', token: request.token, amount }
          : { kind: 'withdraw', token: request.token, amount, to: (request as NormalizedPrivateWithdrawParams).to },
        token
      );
      session.current = opened;
      setPlan(planned);
      setStage('confirm');
    } catch (error) {
      setStage('review');
      if (isPasskeyCancel(error)) {
        onError(new Error('User rejected the request'), standardErrorCodes.provider.userRejectedRequest);
        return;
      }
      if (error instanceof PrfUnavailableError) {
        setErrorMessage(error.message);
        onError(error, standardErrorCodes.provider.unsupportedMethod);
        return;
      }
      fail(error, 'Could not open the private account');
    }
  }, [apiKey, checked, credentialId, owner, token, kind, rpcUrl, onError, fail]);

  // Step 4: prove and relay what was shown.
  const confirm = useCallback(async () => {
    if (!checked.ok || !plan || !session.current) return;
    setStage('sending');
    setErrorMessage('');
    setProgress('Making the proof. Keep this window open.');
    const onStep = (step: 'proving' | 'relaying') =>
      setProgress(
        step === 'proving'
          ? 'Making the proof. Keep this window open.'
          : 'Sending through the relayer. Keep this window open.'
      );
    const blocked = proverBlocked();
    const release = holdWindowOpen();
    releaseWindow.current = release;
    try {
      const spend = await spendModule();
      const result = await Promise.race([
        kind === 'transfer'
          ? spend.sendTransfer(session.current, plan, recipient as TransferRecipient, onStep)
          : spend.sendWithdrawal(
              session.current,
              plan,
              (checked.request as NormalizedPrivateWithdrawParams).to,
              onStep
            ),
        blocked.promise,
      ]);
      // The relayer has answered: keys can close the window itself now, without a prompt.
      release();
      session.current = null;
      onSuccess({ transactionHash: result.transactionHash, fee: toHex(result.fee) });
    } catch (error) {
      setStage('confirm');
      fail(error, 'The payment did not go through');
    } finally {
      release();
      blocked.stop();
    }
  }, [checked, plan, kind, recipient, onSuccess, fail]);

  const cancel = () => {
    if (stage === 'preparing' || stage === 'sending') return;
    session.current = null;
    if (failure) onError(failure.error, failure.code);
    else onError(new Error('User rejected the request'), standardErrorCodes.provider.userRejectedRequest);
  };

  if (!checked.ok) return null;

  const decimals = token?.decimals ?? 18;
  const format = (value: bigint) => formatUnits(value, decimals);
  const amount = BigInt(checked.request.amount);
  const to =
    kind === 'transfer'
      ? (checked.request as NormalizedPrivateTransferParams).to.address
      : (checked.request.to as Address);

  return (
    <PrivateSpendDialog
      open={true}
      onOpenChange={() => undefined}
      kind={kind}
      origin={requestOrigin}
      appName={appName}
      appLogoUrl={appLogoUrl}
      accountAddress={walletAddress ?? undefined}
      mainnetRpcUrl={mainnetRpcUrl}
      networkName={PRIVACY_POOLS.chainName}
      amount={token ? format(amount) : undefined}
      symbol={token?.symbol}
      recipient={to}
      recipientNote={
        recipient && !recipient.registered
          ? "Their private account isn't registered yet. They'll find this payment with their key and register before spending it."
          : undefined
      }
      maxFee={plan && stage === 'confirm' ? format(plan.maxFee) : undefined}
      maxTotal={plan && stage === 'confirm' ? format(plan.amount + plan.maxFee) : undefined}
      stage={stage}
      progress={progress}
      onContinue={prepare}
      onConfirm={confirm}
      onCancel={cancel}
      isSuccess={isSuccess}
      errorMessage={errorMessage}
      canContinue={
        !failure &&
        !isLoading &&
        !!credentialId &&
        !!owner &&
        !!token &&
        (stage === 'review' || (stage === 'confirm' && !!plan))
      }
    />
  );
};

/**
 * Rejects when the browser blocks one of the prover's workers. A blocked worker
 * never answers, so without this the proof would wait forever. It happens while
 * proving, before anything is handed to the relayer, so nothing was sent.
 */
/**
 * Asks the browser to confirm before the window closes while a payment is being
 * proved and relayed. Closing then reaches the app as "closed" (4001), yet the
 * relayer may already have the payment, so the app would be told nothing was
 * sent when it was. Browsers show their own wording. Returns the release, which
 * is safe to call more than once.
 */
function holdWindowOpen(): () => void {
  const hold = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    // Older browsers show the prompt only when returnValue is set.
    event.returnValue = '';
  };
  window.addEventListener('beforeunload', hold);
  return () => window.removeEventListener('beforeunload', hold);
}

function proverBlocked(): { promise: Promise<never>; stop: () => void } {
  let onViolation: (event: SecurityPolicyViolationEvent) => void = () => undefined;
  const promise = new Promise<never>((_, reject) => {
    onViolation = (event) => {
      if (event.effectiveDirective === 'worker-src' || event.effectiveDirective === 'script-src') {
        reject(new Error('This browser blocked the proof from running. Nothing was sent.'));
      }
    };
    document.addEventListener('securitypolicyviolation', onViolation);
  });
  promise.catch(() => undefined);
  return { promise, stop: () => document.removeEventListener('securitypolicyviolation', onViolation) };
}
