'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useRuleCheckers } from '../../hooks/useRuleCheckers';
import { TriangleAlert } from 'lucide-react';
import { Button } from '../ui/button';
import { ShellDialog } from '../ShellDialog';
import { ProcessingScreen } from '../ProcessingScreen';
import { SuccessScreen } from '../SuccessScreen';
import { DialogAppHeader } from '../DialogAppHeader';
import { NetworkFeeRow } from '../NetworkFeeRow';
import { AppAvatar } from '../AppAvatar';
import { AccountAvatar } from '../AccountAvatar';
import { CopyButton } from '../CopyButton';
import { useChainIconURI, useFeeTokenPrice } from '../../hooks';
import { useAddressIdentities } from '../../hooks/useAddressIdentities';
import { identityKey } from '../../utils/reverseResolve';
import { CLEAR_SIGNING_ONLY, ENS_ONLY } from '../../utils/addressIdentity';
import { getDisplayAddress } from '../../utils';
import { resolveFeeBlock } from '../../utils/transactionFailure';
import { resolveNativeSymbol } from '../../utils/nativeSymbol';
import { isBlockingRevocationProblem, REVOCATION_PROBLEM_TEXT } from '../../utils/permissionExecution';
import { PermissionDialogProps } from './types';
import { InlineWarning, PartyRow } from '../primitives';
import {
  AllowedCalls,
  MetaCard,
  SpendLimits,
  SpenderPrefundNotice,
  SwapDestinationNotice,
  isSwapCall,
  hasChecker,
  isWildcard,
} from './Sections';

/** The permission manager's NATIVE_TOKEN: the one spend address it charges a call's ETH to. */
const PERMISSION_NATIVE_TOKEN = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

/** What bounds the grant, and how to undo it. The network fees are a second permission. */
function grantFooter(swaps: boolean, feeRefill: boolean): string {
  if (swaps) {
    return `Spend limits and allowed calls are enforced onchain, the swap token is not. ${
      feeRefill ? 'Limits add up. Revoke each permission anytime.' : 'Revoke anytime, one tap.'
    }`;
  }
  return feeRefill
    ? 'Limits are enforced onchain and add up. Revoke each permission anytime.'
    : 'Limits are enforced onchain. Revoke anytime, one tap.';
}

export const PermissionDialog = ({
  open,
  onOpenChange,
  mode,
  permissionId,
  revocationProblem,
  spenderAddress,
  accountAddress,
  origin,
  appName,
  appLogoUrl,
  spends = [],
  calls = [],
  prefund,
  prefundLoading = false,
  feeRefill,
  swapDestination,
  tokenMeta,
  expiryDate,
  grantedDate,
  note,
  networkName,
  chainId,
  chainIcon,
  apiKey,
  onConfirm,
  onCancel,
  isProcessing,
  isSuccess = false,
  status,
  isLoadingTokenInfo = false,
  gasFee,
  gasFeeLoading = false,
  gasEstimationError = '',
  onRetryEstimation,
  estimatingTokenCosts,
  sponsored = false,
  feeTokens,
  feeTokensLoading,
  selectedFeeToken,
  onFeeTokenSelect,
  showFeeTokenSelector,
  isPayingWithErc20,
  mainnetRpcUrl,
  nativeCurrencySymbol,
}: PermissionDialogProps) => {
  const isGrant = mode === 'grant';

  const defaultChainIcon = useChainIconURI(chainId || 1, apiKey, 24);
  const displayChainIcon = chainIcon || defaultChainIcon;

  const nativeToken = feeTokens?.find((t) => t.isNative);
  const knownNativeSymbol = resolveNativeSymbol({ feeTokenSymbol: nativeToken?.symbol, nativeCurrencySymbol, chainId });
  const nativeSymbol = knownNativeSymbol ?? '';
  // No symbol, no price: an amount without a dollar figure beats one priced as another coin.
  const nativeTokenPrice = useFeeTokenPrice(knownNativeSymbol);

  // The spender, the account and every non-wildcard target, named on this chain in one request.
  const identityInputs = chainId
    ? [spenderAddress, accountAddress, ...calls.map((call) => call.target)]
        .filter((address): address is string => !!address && !isWildcard(address))
        .map((address) => ({ address, chainId }))
    : [];
  const identities = useAddressIdentities(identityInputs, { mainnetRpcUrl, include: ENS_ONLY });
  const identityOf = (address: string | undefined) =>
    address && chainId ? identities[identityKey(address, chainId)] : undefined;
  const checkerInputs = chainId ? calls.filter(hasChecker).map((call) => ({ address: call.checker, chainId })) : [];
  // Named only from the clear-signing registry: an ENS name is chosen by whoever deploys the
  // checker, so a checker that allows everything could call itself `recipient-must-be-you.eth`.
  const checkerIdentities = useAddressIdentities(checkerInputs, { mainnetRpcUrl, apiKey, include: CLEAR_SIGNING_ONLY });
  const checkerNameOf = (address: string) =>
    (chainId ? checkerIdentities[identityKey(address, chainId)]?.clearSigningName : undefined) ?? undefined;
  // Each checker's CallRules rule in words, or a custom check. Read from the request, or from the
  // chain for a checker that is already deployed. Never part of what Confirm waits on: the checker
  // address is what gets signed, and it is always one copy away.
  // The ETH a call sends is charged to the permission's native spend limit, so a rule that leaves
  // the ETH open is bounded by it, and with none the permission sends no ETH at all.
  // Only the permission manager's NATIVE_TOKEN counts: a spend on the zero address is an ERC-20 to it.
  const nativeSpend = spends.find((spend) => spend.tokenAddress.toLowerCase() === PERMISSION_NATIVE_TOKEN);
  // The other spend limits are the only tokens a transfer or approve under this permission can move.
  const erc20Spends = useMemo(
    () =>
      spends
        .filter((spend) => spend.tokenAddress.toLowerCase() !== PERMISSION_NATIVE_TOKEN)
        .map((spend) => {
          const meta =
            tokenMeta?.[spend.tokenAddress] ??
            Object.entries(tokenMeta ?? {}).find(
              ([address]) => address.toLowerCase() === spend.tokenAddress.toLowerCase()
            )?.[1];
          return {
            symbol: meta?.symbol || spend.token,
            decimals: spend.decimalsUnknown ? null : typeof meta?.decimals === 'number' ? meta.decimals : null,
          };
        }),
    [spends, tokenMeta]
  );
  const checkerRuleOf = useRuleCheckers(calls, {
    chainId,
    apiKey,
    nativeSymbol: knownNativeSymbol ?? 'native coin',
    nativeSpendLimit: nativeSpend ? `${nativeSpend.limit} per ${nativeSpend.duration.replace(/^1 /, '')}` : null,
    erc20Spends,
    tokenMeta,
  });
  // The confirm button waits until every name is known, so the user approves what they read. Not
  // for a checker's name: its address is what gets signed and is always shown, and a stalled lookup
  // must not hold Confirm.
  const isResolvingAddresses = Object.values(identities).some((identity) => identity.loading.ens);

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
  }, [isProcessing]);

  const feePending = !!gasFeeLoading || !!estimatingTokenCosts;
  const { blockReason, hasSelectablePaymentOption } = resolveFeeBlock({
    feeTokens,
    gasEstimationError,
    sponsored,
    isPayingWithErc20: !!isPayingWithErc20,
    pending: feePending,
  });

  // Same shape as the transaction screen: a certain revert (or a permission we couldn't load)
  // disables Confirm; `expired` and `self-delegated` warn and let the user proceed.
  const revocationBlocks = !!revocationProblem && isBlockingRevocationProblem(revocationProblem);

  // The permission manager stores call rules; a spend-only grant has nothing to store and is
  // rejected onchain. Say so up front rather than letting the grant fail after a signature.
  const missingCalls = isGrant && calls.length === 0;

  // With no call rule the grant can't be built at all, so gas estimation fails for a reason that
  // has nothing to do with funds. Suppress the fee-derived cause and let the banner speak.
  // A blocked revocation is also suppressed here, not just the grant-side blocker: with no
  // permission the fee row prices a placeholder call, so letting it speak would put a second,
  // different reason on screen next to the banner that already named the real one.
  const feeBlockReason = missingCalls || revocationBlocks ? null : blockReason;

  // An ERC-20 fee can't be confirmed until its worst-case ceiling has settled, nor when the
  // balance can't cover it (isSelectable false). NetworkFeeRow warns for every settled
  // unpayable state; the in-flight remainder of this gate renders there as "Estimating...".
  const erc20CannotPay =
    isPayingWithErc20 && (!selectedFeeToken?.gasCostMaxFormatted || !selectedFeeToken?.isSelectable);

  const canConfirm =
    !isProcessing &&
    !isLoadingTokenInfo &&
    !isResolvingAddresses &&
    // A grant that sends funds is not confirmable before the screen has shown how much.
    !(isGrant && prefundLoading) &&
    !feePending &&
    !blockReason &&
    !missingCalls &&
    !revocationBlocks &&
    !erc20CannotPay;

  const displayAddress = (address: string) => getDisplayAddress(identityOf(address)?.ensName, address);
  const avatarOf = (address: string | undefined) => identityOf(address)?.ensAvatar ?? undefined;
  const truncateAddress = (address: string) => getDisplayAddress(undefined, address);
  const hasError = !!status && status.includes('Error');

  // Grant leads with who you're granting to. Revoke leads with the permission's own id, and the
  // spender becomes a detail row alongside From/Until.
  const spenderCard = (
    <div className="border-border rounded-box border p-3">
      <PartyRow
        label="For"
        value={spenderAddress ? displayAddress(spenderAddress) : 'Loading…'}
        address={spenderAddress}
        avatarUrl={avatarOf(spenderAddress)}
      />
    </div>
  );

  // A revoke whose permission could not be read has no spender to name, nor access to list.
  const nothingToRevoke = !isGrant && !spenderAddress && !isLoadingTokenInfo;

  const spenderRow = {
    label: 'Spender',
    value: spenderAddress ? (
      <>
        <AccountAvatar
          seed={spenderAddress}
          avatarUrl={avatarOf(spenderAddress)}
          size={15}
          className="rounded-xs size-blob flex-none"
        />
        <span className="truncate">{displayAddress(spenderAddress)}</span>
        <CopyButton value={spenderAddress} size={11} label="Copy spender address" />
      </>
    ) : (
      <span className="text-muted-foreground">Loading…</span>
    ),
  };

  const permissionIdRow = permissionId
    ? {
        label: 'permissionId',
        value: (
          <>
            <span className="truncate">{truncateAddress(permissionId)}</span>
            <CopyButton value={permissionId} size={11} label="Copy permission ID" />
          </>
        ),
      }
    : null;

  const fromRow = accountAddress
    ? {
        label: 'From',
        value: (
          <>
            <AccountAvatar
              seed={accountAddress}
              avatarUrl={avatarOf(accountAddress)}
              size={15}
              className="rounded-xs size-blob flex-none"
            />
            <span className="truncate">{displayAddress(accountAddress)}</span>
            <CopyButton value={accountAddress} size={11} label="Copy account address" />
          </>
        ),
      }
    : null;

  // A swap token only means something on a grant that lets the spender swap.
  const showSwapDestination = isGrant && !!swapDestination && calls.some(isSwapCall);

  const metaRows = [
    ...(fromRow ? [fromRow] : []),
    ...(isGrant || nothingToRevoke ? [] : [spenderRow]),
    ...(grantedDate ? [{ label: 'Granted', value: grantedDate }] : []),
    ...(expiryDate ? [{ label: 'Until', value: expiryDate }] : []),
    // The app's own words, last and in quotes, so it reads as theirs and never as a permission fact.
    ...(note ? [{ label: 'Note', value: `\u201C${note}\u201D`, wrap: true }] : []),
  ];

  return (
    <ShellDialog
      open={open}
      onOpenChange={onOpenChange}
      dismissable={!isProcessing && !isSuccess}
      // No X once there is a result: there is nothing left to cancel.
      onClose={isSuccess ? undefined : onCancel}
      contentClassName="min-h-[510px]"
    >
      {isSuccess ? (
        // Brief success beat before the host closes the dialog.
        <SuccessScreen
          seedAddress={accountAddress || spenderAddress}
          avatarUrl={avatarOf(accountAddress || spenderAddress)}
          label={isGrant ? 'Permission granted' : 'Permission revoked'}
        />
      ) : isProcessing ? (
        <ProcessingScreen
          seedAddress={accountAddress || spenderAddress}
          avatarUrl={avatarOf(accountAddress || spenderAddress)}
          appAvatar={<AppAvatar appName={appName} appLogoUrl={appLogoUrl} />}
          title={isGrant ? 'Granting permission' : 'Revoking permission'}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex-none px-6 pt-6">
            <DialogAppHeader
              appName={appName}
              appLogoUrl={appLogoUrl}
              origin={origin}
              chainName={networkName}
              chainIcon={displayChainIcon}
            />
            {/* `title-lg`, not `title-xl`: these two-word titles read at 24 by request — the only
                titles that do. */}
            <h2 className="text-foreground text-title-lg mt-4">
              {isGrant ? 'Requesting Permission' : 'Revoke Permission'}
            </h2>
          </div>

          <div ref={scrollRef} className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
            {missingCalls && (
              <div className="rounded-box bg-warning/10 flex items-start gap-2 p-3">
                <TriangleAlert className="text-warning mt-px size-3.5 flex-none" strokeWidth={2} />
                <p className="text-body-sm text-warning">
                  This permission has no allowed calls. A grant needs at least one call rule, so spend limits alone
                  can't be granted.
                </p>
              </div>
            )}

            {/* A certain revert named before signing — or, for a failed lookup, the honest
                admission that we couldn't read the permission. Only the former disables Confirm. */}
            {revocationProblem && (
              <div>
                <InlineWarning
                  text={REVOCATION_PROBLEM_TEXT[revocationProblem].text}
                  detail={REVOCATION_PROBLEM_TEXT[revocationProblem].detail}
                />
              </div>
            )}

            {isGrant ? spenderCard : permissionIdRow && <MetaCard rows={[permissionIdRow]} />}

            {spends.length > 0 && (
              <SpendLimits
                spends={spends}
                feeRefill={isGrant ? feeRefill : undefined}
                chainId={chainId}
                nativeSymbol={nativeSymbol}
                isLoading={isLoadingTokenInfo}
              />
            )}

            {isGrant && <SpenderPrefundNotice prefund={prefund} isLoading={prefundLoading} />}

            {showSwapDestination && (
              <SwapDestinationNotice
                address={swapDestination}
                chainId={chainId}
                chainName={networkName}
                tokenMeta={tokenMeta}
              />
            )}

            {metaRows.length > 0 && <MetaCard rows={metaRows} />}

            {calls.length > 0 && (
              <AllowedCalls
                calls={calls}
                identityOf={identityOf}
                truncateAddress={truncateAddress}
                checkerNameOf={checkerNameOf}
                checkerRuleOf={checkerRuleOf}
                tokenMeta={tokenMeta}
                chainId={chainId}
              />
            )}

            {!nothingToRevoke && (
              <p className="text-muted-foreground text-body-sm">
                {isGrant
                  ? grantFooter(showSwapDestination, !!feeRefill)
                  : 'Revoking is onchain and immediate. This spender loses all access above.'}
              </p>
            )}

            {hasError && (
              <div className="bg-destructive/10 rounded-box p-3">
                <p className="text-destructive text-body">{status}</p>
              </div>
            )}
          </div>

          <div className="border-border/40 flex-none space-y-2 border-t px-6 pb-5 pt-3">
            <NetworkFeeRow
              blockReason={feeBlockReason}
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
              onRetryEstimation={onRetryEstimation}
              estimatingTokenCosts={estimatingTokenCosts}
              disabled={isProcessing}
            />

            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={onCancel}
                disabled={isProcessing}
                className="rounded-box text-button h-10 flex-[44] font-semibold focus-visible:ring-1"
              >
                {isGrant ? 'Cancel' : 'Keep it'}
              </Button>
              <Button
                onClick={onConfirm}
                disabled={!canConfirm}
                variant={isGrant ? 'default' : 'destructive'}
                className="rounded-box text-button h-10 flex-[56] font-semibold focus-visible:ring-1"
              >
                {feeBlockReason === 'funds' && !revocationBlocks ? 'Insufficient Funds' : isGrant ? 'Grant' : 'Revoke'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </ShellDialog>
  );
};

export * from './types';
export { isWildcard } from './Sections';
export { toDialogCalls, type RequestedCall } from './calls';
