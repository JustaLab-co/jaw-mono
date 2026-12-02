'use client';

import { Button } from '../ui/button';
import { Accordion } from '../ui/accordion';
import { ShellDialog } from '../ShellDialog';
import { ProcessingScreen } from '../ProcessingScreen';
import { useEffect, useRef } from 'react';
import { ethAddress, type Hex } from 'viem';
import { decodeExecTransaction } from '@jaw.id/core/internal';
import { ArrowDown, LogIn } from 'lucide-react';
import { TransactionDialogProps } from './types';
import { useChainIconURI, useFeeTokenPrice } from '../../hooks';
import { useAddressIdentity } from '../../hooks/useAddressIdentities';
import { useReverseIdentity } from '../../hooks/useReverseIdentity';
import { useDecodedCalldata } from '../../hooks/useDecodedCalldata';
import { useBridgeBatch } from '../../hooks/useBridgeBatch';
import { useBridgeContracts } from '../../hooks/useBridgeContracts';
import { getDisplayAddress } from '../../utils';
import { formatNativeValue, subscriptDecimal } from '../../utils/displayFormat';
import { resolveNativeSymbol } from '../../utils/nativeSymbol';
import { IdentityAvatar } from '../IdentityAvatar';
import { AppAvatar } from '../AppAvatar';
import { DialogAppHeader } from '../DialogAppHeader';
import { TokenIcon } from '../TokenIcon';
import { SubText } from '../SubText';
import { AssetPreview } from './AssetPreview';
import { callTitle } from './DecodedCalldata';
import { resolveFeeBlock } from '../../utils/transactionFailure';
import { allowanceFlag } from '../../utils/allowances';
import { isBlockingPermissionProblem, PERMISSION_PROBLEM_TEXT } from '../../utils/permissionExecution';
import { LIFI_BLOCKED } from '../../utils/bridgeCalls/lifi';
import { BatchStep, BridgeAlerts, BridgeDetails, BridgeNotices, NAME_SOURCES, SingleCallData } from './CallSections';
import { SafeRequestCall, safeCallTarget } from '../SafeTxView';
import { isKnownSafe, useSafeRead } from '../../hooks/useSafeRead';
import { safeSummaryText } from '../../utils/safeTxText';
import { formatAddress } from '../../utils/formatAddress';
import { SAFE_LOGO_URL, safeFactoryAvatar } from '../../utils/safeLogo';
import { InlineWarning, PartyRow, Row, ValueAmount } from '../primitives';
import { NetworkFeeRow } from '../NetworkFeeRow';

export const TransactionDialog = ({
  open,
  onOpenChange,
  transactions,
  capabilities,
  walletAddress,
  gasFee,
  gasFeeLoading,
  gasEstimationError,
  onRetryEstimation,
  estimatingTokenCosts,
  sponsored,
  assetsOut,
  assetsIn,
  assetPreviewError,
  assetPreviewLoading,
  assetPreviewSimulated,
  assetPreviewWillRevert,
  assetPreviewRevertCause,
  onBehalfOf,
  onBehalfOfLoading,
  permissionProblem,
  onConfirm,
  onCancel,
  isProcessing,
  networkName,
  apiKey,
  appName,
  appLogoUrl,
  origin,
  originLabel,
  feeTokens,
  feeTokensLoading,
  selectedFeeToken,
  onFeeTokenSelect,
  showFeeTokenSelector,
  isPayingWithErc20,
  mainnetRpcUrl,
  nativeCurrencySymbol,
}: TransactionDialogProps) => {
  const totalTransactions = transactions.length;
  const isSingleTransaction = totalTransactions === 1;
  const currentTransaction = transactions[0];

  const chainIcon = useChainIconURI(currentTransaction?.chainId || 1, apiKey, 24);

  const nativeToken = feeTokens?.find((t) => t.isNative);
  const knownNativeSymbol = resolveNativeSymbol({
    feeTokenSymbol: nativeToken?.symbol,
    nativeCurrencySymbol,
    chainId: currentTransaction?.chainId,
  });
  const nativeSymbol = knownNativeSymbol ?? '';
  // No symbol, no price: an amount without a dollar figure beats one priced as another coin.
  const nativeTokenPrice = useFeeTokenPrice(knownNativeSymbol);

  // Inside a Radix modal, native wheel scrolling of a nested container can get eaten —
  // drive scrollTop manually (mirrors the signing dialogs).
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
  }, [isProcessing, transactions]);

  // Each party on the chain it is shown on. These and every batch step ask in the same
  // commit, so they share one ENS request.
  const dialogChainId = currentTransaction?.chainId;
  const wallet = useReverseIdentity(walletAddress, dialogChainId, mainnetRpcUrl);
  const delegator = useReverseIdentity(onBehalfOf, dialogChainId, mainnetRpcUrl);
  const recipient = useAddressIdentity(isSingleTransaction ? currentTransaction?.to : undefined, dialogChainId, {
    mainnetRpcUrl,
    apiKey,
    include: NAME_SOURCES,
  });
  const displayWalletAddress = getDisplayAddress(wallet.name, walletAddress);
  // A single call whose calldata is a Safe call names the Safe in its "To" row. The address is
  // read only then, and shown as a Safe only when it runs Safe 1.5.0, the only version supported.
  const safeTarget = isSingleTransaction ? safeCallTarget(currentTransaction?.to, currentTransaction?.data) : undefined;
  const targetRead = useSafeRead(safeTarget, dialogChainId ?? 1, apiKey);
  const toIsSafe = !!safeTarget && isKnownSafe(targetRead);
  const isSafeExecution =
    !!safeTarget && !!currentTransaction?.data && !!decodeExecTransaction(currentTransaction.data as Hex);

  // A permissioned execution is still "permissioned" while the granter is in flight, and after a
  // lookup that failed — the extra row and the delegation badge must not flicker in and out.
  const isPermissioned = !!onBehalfOf || !!onBehalfOfLoading || !!permissionProblem;

  const feePending = !!gasFeeLoading || !!estimatingTokenCosts;
  // Under a permission the preview simulates the raw calls from the granter, but the fee estimation
  // runs them through the permissions manager, which can reject what the granter alone would not.
  const { blockReason, hasSelectablePaymentOption } = resolveFeeBlock({
    feeTokens,
    gasEstimationError,
    sponsored,
    isPayingWithErc20: !!isPayingWithErc20,
    pending: feePending,
    revertCause: assetPreviewRevertCause,
    callsSimulated: !!assetPreviewSimulated && !isPermissioned,
  });

  // A failed lookup is uncertainty about the lookup, not a certain revert — it warns below but
  // must not dead-end the dialog the way a genuinely broken permission does.
  const permissionBlocks = !!permissionProblem && isBlockingPermissionProblem(permissionProblem);

  // A broken permission fails estimation too, so the fee row would blame the fee for something
  // the banner already explains precisely. Name the cause once, at the top.
  const feeBlockReason = permissionBlocks ? null : blockReason;

  // A reverted estimation waits for the preview's verdict on the calls, so the row doesn't read
  // "will fail" and then turn into a retry when the preview lands.
  const verdictPending = !isPermissioned && !!assetPreviewLoading && !!feeTokens?.some((t) => t.estimationReverted);

  const { contracts: bridgeContracts, settled: bridgeSettled } = useBridgeContracts(apiKey);

  // An ERC-20 fee can't be confirmed until its worst-case ceiling has settled, nor when the
  // balance can't cover it (isSelectable false). NetworkFeeRow warns for every settled
  // unpayable state; the in-flight remainder of this gate renders there as "Estimating...".
  const erc20CannotPay =
    isPayingWithErc20 && (!selectedFeeToken?.gasCostMaxFormatted || !selectedFeeToken?.isSelectable);

  // Until the preview has run, the ERC-20 estimate counts no outflow, so it can offer a token the
  // batch itself spends. Under a permission the preview reads the granter, not the payer.
  const outflowPending = !!isPayingWithErc20 && !isPermissioned && !!assetPreviewLoading;
  const erc20Estimating = !!isPayingWithErc20 && (!!estimatingTokenCosts || outflowPending);

  // Reverts, but gas estimated fine, so it stays submittable: warn rather than block.
  const softRevertWarning = !blockReason && !permissionBlocks && !!assetPreviewWillRevert;

  const singleValue = isSingleTransaction ? formatNativeValue(currentTransaction?.value) : null;
  // Dust renders in subscript notation like the fee rows; math keeps using the raw string.
  const singleValueNum = singleValue ? Number(singleValue) : 0;
  const heroAmount = singleValueNum > 0 && singleValueNum < 0.0001 ? subscriptDecimal(singleValueNum) : singleValue;
  // A pure native transfer (value, no calldata) reads as a "Send"; everything else is a generic review.
  const isNativeSend =
    isSingleTransaction && !!singleValue && (!currentTransaction?.data || currentTransaction.data === '0x');

  // One decode names both the headline and the calldata card.
  const isSingleCall = isSingleTransaction && !isNativeSend && !!currentTransaction?.data;
  const singleCallDecode = useDecodedCalldata(
    isSingleCall ? currentTransaction?.to : undefined,
    isSingleCall ? currentTransaction?.data : undefined,
    currentTransaction?.chainId ?? 1,
    apiKey
  );
  // Under a permission the granter's funds move; until it is known, the batch is not read.
  const { bridge, tokensAndQuoteChecked, lifiBlocked } = useBridgeBatch(
    bridgeContracts,
    transactions,
    isPermissioned ? onBehalfOf : walletAddress,
    capabilities,
    apiKey
  );
  const canConfirm =
    !isProcessing &&
    !feePending &&
    !verdictPending &&
    !blockReason &&
    !erc20CannotPay &&
    !outflowPending &&
    !permissionBlocks &&
    bridgeSettled &&
    tokensAndQuoteChecked &&
    !lifiBlocked;
  const transfer = bridge?.transfer;
  const title =
    transfer?.title ?? (isNativeSend ? "You're Sending" : (callTitle(singleCallDecode) ?? 'Review Transaction'));

  // Allowances move no balance, so the asset preview can't show them: each call carries its own flag.
  const allowanceFlags = transactions.map(allowanceFlag);

  // A single call's calldata unfolds only when there's no You-send/You-get summary to stand in
  // for it; otherwise that review screen would open with nothing on it. Batch steps always
  // start collapsed — their headers name the action, so the user opens the one they care about.
  const calldataOpen =
    !transfer && (!!assetPreviewError || ((assetsOut?.length ?? 0) === 0 && (assetsIn?.length ?? 0) === 0));

  return (
    <ShellDialog
      open={open}
      onOpenChange={onOpenChange}
      dismissable={!isProcessing}
      onClose={onCancel}
      contentClassName="min-h-[510px]"
    >
      {isProcessing ? (
        <ProcessingScreen
          seedAddress={walletAddress}
          avatarUrl={wallet.avatar ?? undefined}
          appAvatar={<AppAvatar appName={appName} appLogoUrl={appLogoUrl} />}
          title="Submitting transaction"
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Pinned header. The close X comes from DialogShell, pinned over the top-right corner,
              so the title keeps clear of it. */}
          <div className="flex-none px-6 pt-6">
            {appName && origin && (
              <div className="mb-4">
                <DialogAppHeader
                  appName={appName}
                  appLogoUrl={appLogoUrl}
                  origin={origin}
                  originLabel={originLabel}
                  chainName={networkName}
                  chainIcon={chainIcon}
                />
              </div>
            )}
            <div className="flex items-center gap-2 pr-9">
              <h2 className="text-foreground text-title-xl min-w-0 truncate">{title}</h2>
              {bridge && <BridgeAlerts messages={bridge.alerts} />}
            </div>
            {totalTransactions > 1 && currentTransaction?.description && (
              <p className="text-muted-foreground text-body mt-1">
                {currentTransaction.action}: {currentTransaction.description}
              </p>
            )}
          </div>

          {/* Scrollable body */}
          <div ref={scrollRef} className="jaw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pb-3 pt-6">
            {/* Native send → one prominent hero amount */}
            {isNativeSend && (
              // The spec sheet frames an ERC-20 supply, so it never measured the native-send hero.
              // Sizes here are the spec's own (24 title, 12 body) rather than new ones.
              <div className="flex items-center gap-3">
                <TokenIcon
                  chainId={currentTransaction.chainId}
                  address={ethAddress}
                  symbol={nativeSymbol}
                  className="size-11 flex-none"
                  fallback={<IdentityAvatar />}
                />
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="text-foreground text-amount-lg">
                    <SubText>{`${heroAmount} ${nativeSymbol}`}</SubText>
                  </span>
                  {nativeTokenPrice > 0 && (
                    <span className="text-muted-foreground text-body">
                      ≈ ${(Number(singleValue) * nativeTokenPrice).toFixed(2)}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* From / On behalf of / To */}
            {/* 12 above the connector and 12 below it — the spec's two stacked 12s. Its own frame
                has no connector, so there the same rule reads as a single 24 gap. */}
            <div className="border-border rounded-box flex flex-col gap-3 border p-3">
              <PartyRow
                label="From"
                value={displayWalletAddress}
                address={walletAddress}
                avatarUrl={wallet.avatar ?? undefined}
                // Marks the signer as acting through a delegation rather than for itself.
                badge={
                  isPermissioned ? (
                    <span className="bg-popover absolute -bottom-0.5 -right-0.5 flex size-3 items-center justify-center rounded-full">
                      <LogIn className="text-success size-2" strokeWidth={2.6} />
                    </span>
                  ) : undefined
                }
              />
              {isPermissioned && (
                <>
                  <div className="bg-border h-px" />
                  <PartyRow
                    label="On behalf of"
                    value={
                      onBehalfOf
                        ? getDisplayAddress(delegator.name, onBehalfOf)
                        : onBehalfOfLoading
                          ? 'Loading…'
                          : 'Unknown'
                    }
                    address={onBehalfOf ?? ''}
                    avatarUrl={delegator.avatar ?? undefined}
                  />
                </>
              )}
              {isSingleTransaction && currentTransaction?.to && (
                <>
                  {/* The arrow reads as "value flows this way", which only holds for a plain
                      two-party transfer — a delegated execution gets a neutral divider. */}
                  {isPermissioned ? (
                    <div className="bg-border h-px" />
                  ) : (
                    <div className="flex items-center">
                      <div className="bg-border h-px flex-1" />
                      <ArrowDown className="text-muted-foreground mx-1.5 size-3 flex-none" strokeWidth={2} />
                      <div className="bg-border h-px flex-1" />
                    </div>
                  )}
                  <PartyRow
                    label="To"
                    value={
                      toIsSafe && !recipient?.ensName
                        ? `Safe · ${formatAddress(currentTransaction.to)}`
                        : (recipient?.label ?? '')
                    }
                    address={currentTransaction.to}
                    avatarUrl={
                      recipient?.ensAvatar ?? (toIsSafe ? SAFE_LOGO_URL : safeFactoryAvatar(currentTransaction.to))
                    }
                    // An approval says how many owners must approve; an execution has its approvals already.
                    detail={safeTarget && !isSafeExecution ? safeSummaryText(targetRead) : undefined}
                  />
                </>
              )}
            </div>

            {/* A certain revert named before signing — or, for a failed lookup, the honest
                admission that we couldn't check. Only the former disables Confirm. */}
            {permissionProblem && (
              <div>
                <InlineWarning
                  text={PERMISSION_PROBLEM_TEXT[permissionProblem].text}
                  detail={PERMISSION_PROBLEM_TEXT[permissionProblem].detail}
                />
              </div>
            )}

            {/* Reverts but gas estimated fine, so it stays submittable. */}
            {softRevertWarning && (
              <div>
                <InlineWarning
                  text="Transaction is likely to fail"
                  detail="Simulation shows this transaction reverting on-chain. You can still submit it, but it will probably fail and consume gas."
                />
              </div>
            )}

            {/* A call to a Safe, or one that creates a Safe: what the Safe will do or be. The wallet's own asset
                changes below stay as they are, since the Safe's funds are not the wallet's. */}
            {transactions.map((transaction, index) => (
              <SafeRequestCall
                key={`safe-${index}`}
                to={transaction.to}
                data={transaction.data}
                chainId={transaction.chainId}
                apiKey={apiKey}
                mainnetRpcUrl={mainnetRpcUrl}
                nativeSymbol={nativeSymbol}
                account={walletAddress}
                // The single call's Safe is already named in the "To" row above.
                safeInfo={safeTarget ? targetRead : undefined}
              />
            ))}

            {/* Asset changes — a native send shows the same information in its hero. */}
            {!isNativeSend && (
              <AssetPreview
                // Someone else's balances whenever a granter resolved — except the self-delegated
                // edge case, where granter and spender are the same account; the banner above
                // already names that oddity, so the badge stays simple.
                onBehalf={!!onBehalfOf}
                assetsOut={assetsOut ?? []}
                assetsIn={assetsIn ?? []}
                error={assetPreviewError ?? false}
                nativeSymbol={nativeSymbol}
                chainId={currentTransaction?.chainId}
                simulated={assetPreviewSimulated}
                willRevert={assetPreviewWillRevert}
                bridge={transfer}
                contracts={bridgeContracts}
                apiKey={apiKey}
              />
            )}

            {bridge && <BridgeNotices messages={bridge.notices} />}

            {transfer && transfer.details.length > 0 && (
              <Accordion type="single" collapsible>
                <BridgeDetails details={transfer.details} />
              </Accordion>
            )}

            {/* Value (single, non-native) */}
            {isSingleTransaction && !isNativeSend && singleValue && (
              <Row label="Value">
                <ValueAmount
                  amount={singleValue}
                  symbol={nativeSymbol}
                  price={nativeTokenPrice}
                  className="text-foreground text-value font-mono font-semibold"
                />
              </Row>
            )}

            {/* Calldata (single tx) */}
            {isSingleTransaction && currentTransaction?.data && currentTransaction.data !== '0x' && (
              <Accordion type="single" collapsible defaultValue={calldataOpen ? 'calldata' : undefined}>
                <SingleCallData
                  to={currentTransaction.to}
                  data={currentTransaction.data}
                  decode={singleCallDecode}
                  {...bridge?.steps[0]}
                  allowanceFlag={allowanceFlags[0]}
                  chainId={currentTransaction.chainId}
                  apiKey={apiKey}
                  mainnetRpcUrl={mainnetRpcUrl}
                />
              </Accordion>
            )}

            {/* Batch steps */}
            {!isSingleTransaction && (
              <Accordion type="multiple" className="space-y-3">
                {transactions.map((transaction, index) => (
                  <BatchStep
                    key={index}
                    transaction={transaction}
                    index={index}
                    {...bridge?.steps[index]}
                    nativeSymbol={nativeSymbol}
                    nativeTokenPrice={nativeTokenPrice}
                    allowanceFlag={allowanceFlags[index]}
                    apiKey={apiKey}
                    mainnetRpcUrl={mainnetRpcUrl}
                  />
                ))}
              </Accordion>
            )}
          </div>

          {/* Pinned fee row + actions */}
          <div className="border-border/40 flex-none space-y-2 border-t px-6 pb-5 pt-3">
            <NetworkFeeRow
              blockReason={verdictPending ? null : feeBlockReason}
              fundsShortfallDetail={
                assetPreviewRevertCause === 'balance'
                  ? "This account doesn't hold enough of the asset this transaction spends."
                  : undefined
              }
              gasFee={gasFee}
              gasFeeLoading={gasFeeLoading || verdictPending}
              sponsored={sponsored}
              nativeSymbol={nativeSymbol}
              nativeTokenPrice={nativeTokenPrice}
              networkName={networkName}
              chainId={currentTransaction?.chainId}
              chainIcon={chainIcon}
              feeTokens={feeTokens}
              feeTokensLoading={feeTokensLoading}
              selectedFeeToken={selectedFeeToken}
              onFeeTokenSelect={onFeeTokenSelect}
              showFeeTokenSelector={showFeeTokenSelector}
              isPayingWithErc20={isPayingWithErc20}
              hasSelectablePaymentOption={hasSelectablePaymentOption}
              onRetryEstimation={onRetryEstimation}
              estimatingTokenCosts={estimatingTokenCosts || outflowPending}
              disabled={isProcessing}
            />

            {lifiBlocked && <InlineWarning text={LIFI_BLOCKED} />}

            {/* Actions. The spec gives Confirm the wider half — 128 / 165 of the content width.
                `font-semibold` is repeated even though `text-button` carries weight 600: Button's
                base sets `font-medium`, which lives in a different tailwind-merge group and so
                survives the merge to win on source order. */}
            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={onCancel}
                disabled={isProcessing}
                className="rounded-box text-button h-10 flex-[44] font-semibold focus-visible:ring-1"
              >
                Cancel
              </Button>
              <Button
                onClick={onConfirm}
                disabled={!canConfirm}
                className="rounded-box text-button h-10 flex-[56] font-semibold focus-visible:ring-1"
              >
                {blockReason === 'funds' && !permissionBlocks
                  ? 'Insufficient Funds'
                  : isProcessing
                    ? 'Processing...'
                    : erc20Estimating
                      ? 'Estimating...'
                      : isPermissioned
                        ? 'Execute'
                        : 'Confirm'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </ShellDialog>
  );
};

export * from './types';
