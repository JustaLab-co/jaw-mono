'use client';

import { useState, type ReactNode } from 'react';
import { Info } from 'lucide-react';
import { formatUnits } from 'viem';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { FeeTokenSelector, type FeeTokenOption } from '../FeeTokenSelector';
import { Eyebrow, InlineWarning } from '../primitives';
import { SubText } from '../SubText';
import { subscriptDecimal } from '../../utils/displayFormat';
import { erc20FeeCost } from '../../utils/feeCost';
import type { BlockReason } from '../../utils/transactionFailure';

/** Native amount with dust in subscript notation, e.g. "0.0₅2131 ETH". */
function nativeAmount(gasFee: string, symbol: string): string {
  const g = Number(gasFee);
  return g > 0 && g < 0.0001 ? `${subscriptDecimal(g)} ${symbol}` : `${g.toFixed(4)} ${symbol}`;
}

export interface NetworkFeeRowProps {
  /** Resolved by the caller (see `utils/transactionFailure`), so the button can gate on the same value. */
  blockReason: BlockReason;
  /** Wording for the `funds` state, when the estimate found the calls short rather than the fee. */
  fundsShortfallDetail?: string;
  /** Wording for the `will-fail` state; the transaction screen can explain the simulation. */
  willFailDetail?: string;
  /**
   * Re-runs the estimation and settles when it ends. The retry link shows for `estimation-failed`,
   * `balance-unread` and `fee-token-unread` only when this is set.
   */
  onRetryEstimation?: () => void | Promise<void>;
  /** A fee-token estimation is running, so Retry waits for it. */
  estimatingTokenCosts?: boolean;

  gasFee?: string;
  gasFeeLoading?: boolean;
  sponsored?: boolean;
  nativeSymbol: string;
  nativeTokenPrice: number;

  networkName?: string;
  chainId?: number;
  chainIcon?: ReactNode;

  feeTokens?: FeeTokenOption[];
  feeTokensLoading?: boolean;
  selectedFeeToken?: FeeTokenOption | null;
  onFeeTokenSelect?: (token: FeeTokenOption) => void;
  showFeeTokenSelector?: boolean;
  isPayingWithErc20?: boolean;
  hasSelectablePaymentOption: boolean;
  disabled?: boolean;
}

/**
 * The pinned "Network fee" card: fee value on the left, chain badge and fee-token picker on the
 * right. Shared by the transaction and permission dialogs so both report a blocked fee the same
 * way — one short red string with the detail in a tooltip, never a second error elsewhere.
 */
export function NetworkFeeRow({
  blockReason,
  fundsShortfallDetail,
  onRetryEstimation,
  estimatingTokenCosts = false,
  willFailDetail = 'Simulating this transaction reverted, so the fee can’t be estimated and it can’t be submitted.',
  gasFee,
  gasFeeLoading = false,
  sponsored = false,
  nativeSymbol,
  nativeTokenPrice,
  networkName,
  chainId,
  chainIcon,
  feeTokens,
  feeTokensLoading,
  selectedFeeToken,
  onFeeTokenSelect,
  showFeeTokenSelector,
  isPayingWithErc20,
  hasSelectablePaymentOption,
  disabled,
}: NetworkFeeRowProps) {
  // While blocked the picker stays as long as some token is selectable — switching to it clears
  // the block. Suppressed only when nothing can pay, where the choice would change nothing.
  const showSelector = showFeeTokenSelector && !sponsored && !(blockReason && !hasSelectablePaymentOption);

  const running = gasFeeLoading || estimatingTokenCosts;
  // Held for exactly the run the click started, so a re-estimate the user didn't start reads as one.
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    if (!onRetryEstimation) return;
    setRetrying(true);
    void Promise.resolve(onRetryEstimation()).finally(() => setRetrying(false));
  };
  const retryButton = onRetryEstimation && (
    <button
      type="button"
      onClick={retry}
      disabled={disabled || running || retrying}
      className="text-muted-foreground text-body-xs font-mono underline disabled:cursor-not-allowed disabled:opacity-50"
    >
      {retrying ? 'Retrying…' : 'Retry'}
    </button>
  );

  const feeValue = (() => {
    const estimatingEth = gasFeeLoading && !isPayingWithErc20;

    // A retry the user started keeps the warning on screen and only the button changes.
    if (blockReason === 'estimation-failed' && (retrying || !estimatingEth)) {
      return (
        <div className="flex flex-col items-start gap-1">
          <InlineWarning
            text="Fee estimation failed"
            detail="The network fee couldn't be estimated. Try again in a moment. If it keeps failing, cancel and start again from the app."
          />
          {retryButton}
        </div>
      );
    }

    if (estimatingEth) {
      return <p className="text-muted-foreground text-body-sm font-mono">Estimating...</p>;
    }

    // Blocked: one short red string in the slot the fee would occupy, detail in the tooltip.
    if (blockReason === 'funds') {
      return (
        <InlineWarning
          text="Insufficient funds"
          detail={
            fundsShortfallDetail ?? "This account can't cover the network fee in any token this request can pay with."
          }
        />
      );
    }
    if (blockReason === 'balance-unread') {
      return (
        <div className="flex flex-col items-start gap-1">
          <InlineWarning
            text="Balance could not be read"
            detail={`The ${nativeSymbol} balance of this account couldn't be read, so it can't pay the network fee now. Try again in a moment. If it keeps failing, cancel and start again from the app.`}
          />
          {retryButton}
        </div>
      );
    }
    if (blockReason === 'fee-token-unread') {
      return (
        <div className="flex flex-col items-start gap-1">
          <InlineWarning
            text="Fee token could not be read"
            detail="The token this request names for the network fee couldn't be read, so the fee can't be shown. Try again in a moment. If it keeps failing, cancel and start again from the app."
          />
          {retryButton}
        </div>
      );
    }
    if (blockReason === 'will-fail') {
      return <InlineWarning text="Transaction will fail" detail={willFailDetail} />;
    }

    if (sponsored) {
      const covered = gasFee && gasFee !== 'sponsored';
      return (
        <div className="flex flex-col items-start gap-1">
          <div className="flex items-center gap-2">
            {covered && nativeTokenPrice > 0 && (
              <span className="text-muted-foreground text-body-xs font-mono line-through">
                ${(nativeTokenPrice * Number(gasFee)).toFixed(4)}
              </span>
            )}
            <span className="text-success bg-success/10 rounded-xs text-body-xs px-2 py-0.5 font-semibold">
              Sponsored
            </span>
          </div>
          <p className="text-muted-foreground text-body-xs font-mono">
            <SubText>{covered ? nativeAmount(gasFee, nativeSymbol) : 'Gas fees covered'}</SubText>
          </p>
        </div>
      );
    }

    if (isPayingWithErc20 && selectedFeeToken) {
      const ceiling = selectedFeeToken.gasCostMaxFormatted ?? selectedFeeToken.gasCostFormatted;
      // `gasCostFormatted` is a quantity of the fee token, not a fiat figure. Its dollar value comes
      // from the paymaster quote's rates (`erc20FeeCost`), never from the symbol, and shows the same
      // way as a native fee: `$0.0034 ≈ 0.0003 VVV`. Without those rates, the token amount alone.
      //
      // It can also mark the token unpayable (useGasEstimation): a sentinel string or required
      // amount with no ceiling, a priced estimate the balance can't cover, or a settled zero
      // balance (both fields undefined) — all with isSelectable false. A re-estimate can put those
      // on the already-selected token, where blockReason stays null — so this slot must say why.
      // Only a selectable token may show "Estimating...": the selector admits only selectable
      // tokens, so an unselectable selection is always a settled verdict, never in flight.
      const hasTokenCost = selectedFeeToken.gasCostFormatted !== undefined;
      if (!selectedFeeToken.isSelectable || (hasTokenCost && !selectedFeeToken.gasCostMaxFormatted)) {
        // The balance covers the fee on its own; it is the batch that sends it away.
        if (selectedFeeToken.usedByTransaction) {
          return (
            <InlineWarning
              text="Used by this transaction"
              detail={`This transaction spends the ${selectedFeeToken.symbol} the network fee needs. Pick another token to pay with.`}
            />
          );
        }
        // The calls revert, so a retry fails the same way; a balance revert is a shortfall.
        if (selectedFeeToken.estimationReverted) {
          return <InlineWarning text="Transaction will fail" detail={willFailDetail} />;
        }
        if (selectedFeeToken.gasCostFormatted === 'Estimation failed') {
          // The calls spend more than the account holds.
          if (selectedFeeToken.balanceReverted) {
            return (
              <InlineWarning
                text="Insufficient funds"
                detail="This account doesn't hold enough of the asset this transaction spends, so the network fee can't be estimated."
              />
            );
          }
          return (
            <div className="flex flex-col items-start gap-1">
              <InlineWarning
                text="Estimation failed"
                detail={`The fee in ${selectedFeeToken.symbol} couldn't be estimated. Try again, or pick another token to pay with.`}
              />
              {retryButton}
            </div>
          );
        }
        // The balance must cover the worst-case ceiling; the ceiling-less legs carry the
        // required amount (or a sentinel) as the cost.
        // The exact ceiling when the estimate has it: the preformatted string rounds dust to 0.0000.
        const needed =
          selectedFeeToken.gasCostMax !== undefined
            ? formatUnits(selectedFeeToken.gasCostMax, selectedFeeToken.decimals)
            : (selectedFeeToken.gasCostMaxFormatted ?? selectedFeeToken.gasCostFormatted);
        return (
          <InlineWarning
            text="Insufficient funds"
            detail={
              Number.isFinite(Number(needed))
                ? `This account needs about ${needed} ${selectedFeeToken.symbol} to cover the network fee but doesn't hold enough. Pick another token to pay with.`
                : `This account doesn't hold enough ${selectedFeeToken.symbol} to cover the network fee. Pick another token to pay with.`
            }
          />
        );
      }
      // A run in flight can still move the cost or take the token off the offer.
      const settled = hasTokenCost && !estimatingTokenCosts;
      const erc20Cost = erc20FeeCost(selectedFeeToken);
      const upTo =
        erc20Cost?.maxFormatted ??
        (ceiling && Number.isFinite(Number(ceiling)) ? `${ceiling} ${selectedFeeToken.symbol}` : undefined);
      return (
        <div className="flex flex-col items-start gap-1">
          <p className="font-mono leading-tight">
            {settled ? (
              erc20Cost?.usd ? (
                <>
                  <span className="text-foreground text-amount">{erc20Cost.usd}</span>
                  <span className="text-muted-foreground text-body-xs ml-1">
                    ≈ <SubText>{erc20Cost.formatted}</SubText>
                  </span>
                </>
              ) : (
                <span className="text-foreground text-amount">
                  <SubText>
                    {erc20Cost?.formatted ?? `${selectedFeeToken.gasCostFormatted} ${selectedFeeToken.symbol}`}
                  </SubText>
                </span>
              )
            ) : (
              <span className="text-muted-foreground text-body-sm">Estimating...</span>
            )}
          </p>
          {settled && upTo && (
            <p className="text-muted-foreground text-body-xs font-mono">
              Up to <SubText>{upTo}</SubText>
            </p>
          )}
        </div>
      );
    }

    if (gasFee && gasFee !== 'sponsored') {
      const amount = nativeAmount(gasFee, nativeSymbol);
      return (
        <p className="font-mono leading-tight">
          {nativeTokenPrice > 0 ? (
            <>
              <span className="text-foreground text-amount">${(nativeTokenPrice * Number(gasFee)).toFixed(4)}</span>
              <span className="text-muted-foreground text-body-xs ml-1">
                ≈ <SubText>{amount}</SubText>
              </span>
            </>
          ) : (
            <SubText className="text-foreground text-amount">{amount}</SubText>
          )}
        </p>
      );
    }

    return <p className="text-muted-foreground text-body-sm font-mono">Unable to estimate</p>;
  })();

  return (
    <div className="border-border rounded-box border p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Eyebrow>Network fee</Eyebrow>
            <TooltipProvider delayDuration={0}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Info className="text-muted-foreground size-3 cursor-help" />
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p>
                    Gas fees paid to network validators to process your transaction. You can pay with {nativeSymbol} or
                    supported tokens.
                  </p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <div className="mt-1">{feeValue}</div>
        </div>

        <div className="flex flex-none flex-col items-end gap-1.5">
          <div className="text-muted-foreground text-body-xs flex items-center gap-1 font-mono">
            {/* Round chain badge — clipped to a circle so the logo never stretches. */}
            <span className="border-border bg-secondary size-badge flex flex-none items-center justify-center overflow-hidden rounded-full border [&>*]:!h-full [&>*]:!w-full [&>*]:!min-w-0">
              {chainIcon}
            </span>
            <span className="truncate">{networkName || 'Ethereum'}</span>
          </div>
          {showSelector && feeTokens && onFeeTokenSelect && (
            <FeeTokenSelector
              tokens={feeTokens}
              chainId={chainId}
              selectedToken={selectedFeeToken ?? null}
              onSelect={onFeeTokenSelect}
              isLoading={feeTokensLoading ?? false}
              disabled={disabled}
              nativeTokenPrice={nativeTokenPrice}
              estimatedGasEth={gasFee || '0'}
            />
          )}
        </div>
      </div>
    </div>
  );
}
