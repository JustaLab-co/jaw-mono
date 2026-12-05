import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { parseEther, type Address, type Hex } from 'viem';
import type { Account, TokenEstimate, TransactionCall, UserOpGasLimits } from '@jaw.id/core';
import { Erc20EstimationError, estimateErc20PaymasterCosts, jawPaymasterUrl } from '@jaw.id/core';
import type { FeeTokenOption } from '../components/FeeTokenSelector';
import { outflowOf, paysAfterOutflow, preselectFeeToken, provenErc20 } from '../utils/feePreselect';
import type { AssetDelta } from '../utils/assetPreview';
import { classifyRevert, INSUFFICIENT_FUNDS_ERROR, isRevert, messageOf } from '../utils/transactionFailure';

// ============================================================================
// Types
// ============================================================================

// Re-export TransactionCall from core for consumers
export type { TransactionCall } from '@jaw.id/core';

/**
 * Configuration options for gas estimation
 */
export interface UseGasEstimationConfig {
  /** The Account instance to estimate gas for */
  account: Account | null;
  /** Array of transaction calls to estimate */
  transactionCalls: TransactionCall[];
  /** Chain ID for the estimation */
  chainId: number;
  /** API key for paymaster access */
  apiKey?: string;
  /** Available fee tokens (ETH + ERC-20) */
  feeTokens: FeeTokenOption[];
  /** Whether the transaction is sponsored (gas covered by paymaster) */
  isSponsored?: boolean;
  /** Optional permission ID for permission-based execution */
  permissionId?: Hex;
  /** Override account address — estimate gas for a different account this passkey owns */
  address?: Address;
  /**
   * Gas limits the send will carry, from the request's `gasLimits` capability. Both fees are
   * priced over them, so the fee shown and the approve sized from the estimate cover what is signed.
   */
  gas?: UserOpGasLimits;
  /** Callback when fee tokens are updated with estimates */
  onFeeTokensUpdate?: (tokens: FeeTokenOption[]) => void;
  /** What the asset preview says the batch moves out of the paying account, once it has run. */
  assetsOut?: AssetDelta[];
  /** The asset preview failed or couldn't read its amounts, so it can't say what the batch moves out. */
  previewFailed?: boolean;
}

/**
 * Result returned by the useGasEstimation hook
 */
export interface UseGasEstimationResult {
  /** Estimated gas fee in ETH (as string) or 'sponsored' */
  gasFee: string;
  /** Whether gas estimation is in progress */
  gasFeeLoading: boolean;
  /** Error message if estimation failed */
  gasEstimationError: string;
  /** Token cost estimates for ERC-20 payment options */
  tokenEstimates: TokenEstimate[];
  /** Whether ERC-20 token cost estimation is in progress */
  estimatingTokenCosts: boolean;
  /** Currently selected fee token */
  selectedFeeToken: FeeTokenOption | null;
  /** Function to manually select a fee token */
  setSelectedFeeToken: (token: FeeTokenOption | null) => void;
  /** Whether user is paying with ERC-20 (not ETH, not sponsored) */
  isPayingWithErc20: boolean;
  /** Re-estimate gas (useful after transaction changes) */
  refetch: () => void;
  /**
   * Takes the fee token a send was refused for out of the offer, until the calls change, and
   * estimates again. True when `error` is the paymaster refusing a fee token on offer that the
   * calls would leave short, so the caller keeps the dialog open; false for any other error.
   */
  markFeeRefused: (error: unknown) => boolean;
}

// ============================================================================
// Constants
// ============================================================================

/** Fallback gas estimate in ETH for L2 chains when ETH estimation fails */
const FALLBACK_GAS_ESTIMATE_ETH = '0.00005';

/**
 * Bundler markers for "the account can't cover the gas prefund" — the one failure a
 * fee-token switch actually fixes.
 *
 * Deliberately not a bare `'insufficient'`. These are substring matches, and that word
 * also appears in the transaction's OWN reverts (`INSUFFICIENT_OUTPUT_AMOUNT`,
 * `insufficient allowance`, `InsufficientCollateral`), which no fee token can fix.
 * Matching those here would re-route the fee and clear the error instead of reporting
 * the revert.
 */
const PREFUND_ERRORS = [
  'AA21',
  "didn't pay prefund",
  'insufficient funds for gas', // geth/bundler wording for a genuine prefund shortfall
  'AA50', // PostOp reverted (e.g., paymaster insufficient balance)
  'paymasterValidationGasLimit is required', // ERC-20 paymaster can't validate with 0 balance
];

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Whether the account couldn't cover the gas prefund — i.e. switching fee token may help.
 *
 * Specificity is the whole mechanism: every marker names gas payment or paymaster
 * validation, so a call-level revert can't match one and gets reported instead of
 * silently re-routed. Note `classifyRevert` cannot be used to pre-filter here — geth's
 * prefund message begins with "insufficient funds", which it (correctly, for its own
 * purpose) reads as a balance shortfall.
 */
function isPrefundError(error: unknown): boolean {
  const message = messageOf(error).toLowerCase();
  return PREFUND_ERRORS.some((msg) => message.includes(msg.toLowerCase()));
}

/** Longest failure text the fee tooltip shows. */
const MAX_FAILURE_LENGTH = 160;

// Control, format (bidi overrides, zero-width and tag characters) and unassigned code points can
// hide or reorder the text around them.
const UNPRINTABLE = /\p{C}/gu;

/** The first non-blank line of an error, which is the reason viem leads with, cut to fit the tooltip. */
function describeFailure(error: unknown): string {
  const line = messageOf(error)
    .split(/[\r\n\u2028\u2029]/)
    .map((l) => l.replace(UNPRINTABLE, ' ').replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line) return 'Unknown error';
  const chars = [...line];
  return chars.length > MAX_FAILURE_LENGTH ? `${chars.slice(0, MAX_FAILURE_LENGTH - 1).join('')}…` : line;
}

/** HTTP statuses and JSON-RPC codes viem's own transport retries, besides a 5xx. */
const RETRY_STATUSES = [408, 429];
const RETRY_CODES = [-32000, -32005, -32603];

/** What `fetch` rejects with on a network failure: Node, Chromium, WebKit, Firefox. */
const FETCH_FAILURE = /fetch failed|failed to fetch|load failed|networkerror when attempting to fetch/i;

/**
 * Whether sending the same estimate again may answer differently: a timeout, a network error, no
 * response, a 5xx, a rate limit, or a JSON-RPC code for a busy or failing server, such as the
 * -32000 of a check that could not run. Read by name along the cause chain, as `isRevert` does.
 */
function isTransient(error: unknown): boolean {
  const seen = new Set<Error>();
  for (let e = error; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.name === 'TimeoutError') return true;
    if (e.name === 'HttpRequestError') {
      const { status } = e as { status?: number };
      return status === undefined || status >= 500 || RETRY_STATUSES.includes(status);
    }
    if (e.name === 'RpcRequestError') return RETRY_CODES.includes((e as { code?: number }).code ?? 0);
  }
  return FETCH_FAILURE.test(messageOf(error));
}

/**
 * The fee token the paymaster refused because the calls would leave it short, if `error` is that.
 * Core names a token only on that refusal.
 */
function refusedFeeToken(error: unknown): string | undefined {
  return error instanceof Erc20EstimationError ? error.token?.toLowerCase() : undefined;
}

/** A fee token with no estimate behind it: nothing to show, and not selectable. */
function unpriced(token: FeeTokenOption): FeeTokenOption {
  return {
    ...token,
    estimationFailure: undefined,
    estimationReverted: undefined,
    usedByTransaction: undefined,
    gasCostFormatted: undefined,
    gasCostMaxFormatted: undefined,
    gasCost: undefined,
    gasCostMax: undefined,
    // The previous round's rates would keep pricing the balance of a token with no estimate now.
    exchangeRate: undefined,
    exchangeRateNativeToUsd: undefined,
    isSelectable: false,
  };
}

/** Shown for a call revert in place of its reason, which the reverting contract wrote. */
const REVERTED_FAILURE = "The bundler's estimate of this transaction reverted.";

/**
 * Every funded ERC-20 marked as failed to estimate. The reason is recorded unless the error is a
 * balance revert, which is a real shortfall and keeps reading as one, along with whether the calls
 * reverted.
 */
function markEstimationFailed(tokens: FeeTokenOption[], error: unknown): FeeTokenOption[] {
  const balance = classifyRevert(error) === 'balance';
  // A round that throws before estimating has no Erc20EstimationError to read.
  const reverted = error instanceof Erc20EstimationError ? error.reason === 'call-reverted' : isRevert(error);
  const estimationReverted = !balance && reverted;
  const estimationFailure = balance ? undefined : estimationReverted ? REVERTED_FAILURE : describeFailure(error);
  return tokens.map((token) => {
    if (token.isNative) return token;
    if (token.balance === 0n) return unpriced(token);
    return { ...unpriced(token), gasCostFormatted: 'Estimation failed', estimationFailure, estimationReverted };
  });
}

/** The paymaster refusing a fee token, and the balance it refused. */
type Refusal = { usedByCalls: boolean; balance: bigint };

/**
 * A token the paymaster refused as short after the calls, in place of whatever this round says of
 * it: used by the transaction when its balance covered the fee before the calls, else short.
 */
function withRefusals(tokens: FeeTokenOption[], refused: ReadonlyMap<string, Refusal>): FeeTokenOption[] {
  return tokens.map((token) => {
    const refusal = refused.get(token.address.toLowerCase());
    if (!refusal) return token;
    return refusal.usedByCalls
      ? { ...unpriced(token), usedByTransaction: true }
      : { ...unpriced(token), gasCostFormatted: 'Insufficient' };
  });
}

/** The estimate failed for a reason other than a shortfall or a call revert, so it may pay. */
function failedToEstimate(token: FeeTokenOption): boolean {
  return !!token.estimationFailure && !token.estimationReverted;
}

// ============================================================================
// Hook Implementation
// ============================================================================

/**
 * Hook for estimating gas costs in both ETH and ERC-20 tokens.
 *
 * Features:
 * - Parallel estimation of ETH and ERC-20 costs using Promise.allSettled
 * - Automatic fallback to ERC-20 when ETH balance is insufficient
 * - Smart token selection based on available balances
 * - Loading states for smooth UI transitions
 *
 * @example
 * ```tsx
 * const {
 *   gasFee,
 *   gasFeeLoading,
 *   selectedFeeToken,
 *   setSelectedFeeToken,
 *   isPayingWithErc20,
 * } = useGasEstimation({
 *   account,
 *   transactionCalls,
 *   chainId: 84532,
 *   apiKey: 'your-api-key',
 *   feeTokens,
 *   onFeeTokensUpdate: setFeeTokens,
 * });
 * ```
 */
export function useGasEstimation({
  account,
  transactionCalls,
  chainId,
  apiKey,
  feeTokens,
  isSponsored = false,
  permissionId,
  address,
  gas,
  onFeeTokensUpdate,
  assetsOut,
  previewFailed = false,
}: UseGasEstimationConfig): UseGasEstimationResult {
  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  const [gasFee, setGasFee] = useState<string>('');
  const [gasFeeLoading, setGasFeeLoading] = useState<boolean>(true);
  const [gasEstimationError, setGasEstimationError] = useState<string>('');
  const [tokenEstimates, setTokenEstimates] = useState<TokenEstimate[]>([]);
  const [estimatingTokenCosts, setEstimatingTokenCosts] = useState<boolean>(false);
  const [selectedFeeToken, setSelectedFeeToken] = useState<FeeTokenOption | null>(null);

  // A token chosen from outside is the owner's, and the preselection never replaces it while it
  // is still the one selected. Resetting to null, or a fallback switching away, hands it back.
  // Each pick is a new object, so a fallback can tell the pick it saw from a later click on the
  // same token.
  const ownerPickRef = useRef<{ address: string } | null>(null);
  const pickFeeToken = useCallback((token: FeeTokenOption | null) => {
    ownerPickRef.current = token ? { address: token.address.toLowerCase() } : null;
    setSelectedFeeToken(token);
  }, []);

  // Track estimation version to handle race conditions
  const estimationVersionRef = useRef<number>(0);

  // Latest displayed fee, read inside estimateGas without making it a dependency.
  const gasFeeRef = useRef<string>('');
  gasFeeRef.current = gasFee;

  // Use refs for values that shouldn't trigger re-estimation
  const feeTokensRef = useRef(feeTokens);
  feeTokensRef.current = feeTokens;

  const onFeeTokensUpdateRef = useRef(onFeeTokensUpdate);
  onFeeTokensUpdateRef.current = onFeeTokensUpdate;

  // Keyed by value: a caller building the limits afresh on each render must not re-estimate.
  const gasKey = JSON.stringify([gas?.callGasLimit, gas?.verificationGasLimit, gas?.preVerificationGas], (_, v) =>
    typeof v === 'bigint' ? v.toString() : v
  );
  const gasRef = useRef(gas);
  gasRef.current = gas;

  // The ETH estimate depends on the calls, the account and the endpoint, never on the fee-token
  // list. Keyed separately so the list arriving later doesn't force a second identical bundler
  // round-trip. `apiKey` and `isSponsored` are inputs too: a fee measured before the key arrived
  // (or while sponsored) must not be reused as if it were measured for the current setup.
  const ethInputsKey = useMemo(
    () =>
      JSON.stringify([
        chainId,
        permissionId ?? null,
        address ?? null,
        apiKey ?? null,
        isSponsored,
        transactionCalls.map((c) => [c.to, c.value?.toString() ?? null, c.data ?? null]),
        gasKey,
      ]),
    [chainId, permissionId, address, apiKey, isSponsored, transactionCalls, gasKey]
  );
  const ethEstimatedForRef = useRef<string>('');

  // Fee tokens the paymaster refused for these calls, with whether the balance covered the fee
  // before the calls, so the batch is what leaves it short. Kept until the calls change or the
  // balance grows past the one refused.
  const refusedRef = useRef<{ key: string; tokens: Map<string, Refusal> }>({ key: ethInputsKey, tokens: new Map() });
  if (refusedRef.current.key !== ethInputsKey) refusedRef.current = { key: ethInputsKey, tokens: new Map() };

  // The preview lands after the first estimate, so what it moves out of an ERC-20 fee token
  // re-runs the estimate; the coin estimate is reused, as it is when the token list arrives.
  const assetsOutRef = useRef(assetsOut);
  assetsOutRef.current = assetsOut;
  // With no preview to read, a token the batch calls may be the one it spends, so it can't pay.
  const unseenSpends = useMemo(
    () => new Set(previewFailed ? transactionCalls.map((c) => c.to.toLowerCase()) : []),
    [previewFailed, transactionCalls]
  );
  const unseenSpendsRef = useRef(unseenSpends);
  unseenSpendsRef.current = unseenSpends;
  const outflowKey = useMemo(
    () =>
      JSON.stringify(
        feeTokens
          .filter((t) => !t.isNative)
          .map((t) => {
            const address = t.address.toLowerCase();
            return [address, unseenSpends.has(address) ? 'unknown' : outflowOf(assetsOut, address).toString()];
          })
          .filter(([, out]) => out !== '0')
      ),
    [assetsOut, feeTokens, unseenSpends]
  );
  // The outflow the last run was started for. A new outflow is pending from the render it lands
  // in, not from the effect after it, or that render would still offer a token the batch drains.
  const [estimatedOutflowKey, setEstimatedOutflowKey] = useState(outflowKey);

  // Re-run estimation when a token joins the list, the coin included, since the preselection
  // reads its balance. Stable when only estimates change (preventing infinite loops).
  const feeTokenAddresses = useMemo(
    () =>
      feeTokens
        .map((t) => t.address.toLowerCase())
        .sort()
        .join(','),
    [feeTokens]
  );

  // -------------------------------------------------------------------------
  // Derived State
  // -------------------------------------------------------------------------

  const isPayingWithErc20 = !isSponsored && !!selectedFeeToken && !selectedFeeToken.isNative;

  // -------------------------------------------------------------------------
  // Sync selected token when feeTokens update
  // -------------------------------------------------------------------------

  useEffect(() => {
    if (!selectedFeeToken || selectedFeeToken.isNative) return;

    const updatedToken = feeTokens.find((t) => t.address.toLowerCase() === selectedFeeToken.address.toLowerCase());

    // Update if either fee value changed (new estimate came in) — the ceiling can
    // move even when the realistic display rounds to the same string — or the token
    // can no longer pay, e.g. it lost its quote: a selection still marked payable
    // with no cost leaves the fee row estimating and Confirm disabled.
    if (
      updatedToken &&
      (updatedToken.gasCostFormatted !== selectedFeeToken.gasCostFormatted ||
        updatedToken.gasCostMaxFormatted !== selectedFeeToken.gasCostMaxFormatted ||
        updatedToken.gasCost !== selectedFeeToken.gasCost ||
        updatedToken.gasCostMax !== selectedFeeToken.gasCostMax ||
        updatedToken.exchangeRate !== selectedFeeToken.exchangeRate ||
        updatedToken.exchangeRateNativeToUsd !== selectedFeeToken.exchangeRateNativeToUsd ||
        updatedToken.isSelectable !== selectedFeeToken.isSelectable)
    ) {
      setSelectedFeeToken(updatedToken);
    }
  }, [feeTokens, selectedFeeToken]);

  // -------------------------------------------------------------------------
  // Main Estimation Logic
  // -------------------------------------------------------------------------

  const estimateGas = useCallback(async () => {
    setEstimatedOutflowKey(outflowKey);
    // Validation - keep loading state true while waiting for account
    if (!account) {
      // Don't set loading to false here - we're still waiting for prerequisites
      return;
    }

    // Handle sponsored transactions
    if (isSponsored) {
      setGasFee('sponsored');
      setGasFeeLoading(false);
      setGasEstimationError('');
      const tokens = feeTokensRef.current;
      if (tokens.some((t) => t.estimationFailure)) {
        onFeeTokensUpdateRef.current?.(
          tokens.map((t) => ({ ...t, estimationFailure: undefined, estimationReverted: undefined }))
        );
      }
      return;
    }

    // Handle empty transactionCalls (e.g., for permission grants)
    // Use a fallback gas estimate and still run ERC-20 estimation with a dummy call
    // Using zero address as dummy target for estimation purposes
    const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;
    const effectiveCalls = transactionCalls.length > 0 ? transactionCalls : [{ to: ZERO_ADDRESS, value: 0n }]; // Dummy call for estimation

    // Increment version to track this estimation
    const currentVersion = ++estimationVersionRef.current;
    // Read before any await, so a round for older calls never writes into the newer calls' set.
    const refused = refusedRef.current.tokens;
    // A refusal answers the balance it was made on, so a top-up asks the paymaster again.
    for (const token of feeTokensRef.current) {
      const address = token.address.toLowerCase();
      const refusal = refused.get(address);
      if (refusal && token.balance > refusal.balance) refused.delete(address);
    }

    // Re-estimating with unchanged inputs (the ERC-20 token list arrived) must not blank a fee
    // that's already on screen — the row would fall back to "Estimating..." after having shown a
    // value. But a changed key means the fee on screen was measured for a *different* userOp: the
    // permission dialogs' first pass runs against a dummy call before the real one is built, and
    // that number must read as loading rather than pass as final.
    // The last error stays until this run replaces it, so a retry keeps the block it is retrying.
    if (ethEstimatedForRef.current !== ethInputsKey) setGasFeeLoading(true);
    setEstimatingTokenCosts(true);

    try {
      // Use refs to avoid infinite loops (these values shouldn't trigger re-estimation)
      const currentFeeTokens = feeTokensRef.current;
      const erc20Tokens = currentFeeTokens.filter((t) => !t.isNative);
      // Filter tokens with balance > 0 for estimation (paymaster can't validate with 0 balance)
      const erc20TokensWithBalance = erc20Tokens.filter((t) => t.balance > 0n);
      const paymasterUrl = jawPaymasterUrl(chainId, apiKey);

      // Convert effectiveCalls to ensure value is bigint for estimateErc20PaymasterCosts
      const callsWithBigIntValue = effectiveCalls.map((call) => ({
        to: call.to as Address,
        value:
          call.value !== undefined ? (typeof call.value === 'string' ? BigInt(call.value) : call.value) : undefined,
        data: call.data as Hex | undefined,
      }));

      // Resolve the correct smart account for estimation (handles address override)
      const resolvedSmartAccount = await account.getSmartAccountFor(address);

      // A token the paymaster refuses while estimating leaves the offer, and the rest are estimated
      // again without it, so one drained token can't fail the others. Each round drops a token on
      // offer, so this ends.
      const estimateErc20 = async (): Promise<TokenEstimate[]> => {
        for (;;) {
          const tokens = erc20TokensWithBalance.filter((t) => !refused.has(t.address.toLowerCase()));
          if (tokens.length === 0) return [];
          try {
            return await estimateErc20PaymasterCosts(
              resolvedSmartAccount,
              callsWithBigIntValue,
              account.getChain(),
              paymasterUrl,
              tokens.map((t) => ({
                address: t.address as Address,
                symbol: t.symbol,
                decimals: t.decimals,
                balance: t.balance,
              })),
              permissionId || gasRef.current
                ? { ...(permissionId && { permissionId, apiKey }), gas: gasRef.current }
                : undefined
            );
          } catch (error) {
            const address = refusedFeeToken(error);
            const token = tokens.find((t) => t.address.toLowerCase() === address);
            if (!address || !token) throw error;
            refused.set(address, { usedByCalls: false, balance: token.balance });
          }
        }
      };

      // Run ETH and ERC-20 estimation in parallel. The ETH leg is skipped when nothing it
      // depends on has changed — re-running it just to pick up the fee-token list would repeat
      // a bundler round-trip for a result we already have.
      // Only a real measured fee is reusable — never the 'sponsored' sentinel, and only when
      // the inputs it was measured for are unchanged.
      const reuseEthEstimate =
        ethEstimatedForRef.current === ethInputsKey && !!gasFeeRef.current && gasFeeRef.current !== 'sponsored';
      const [ethResult, erc20Result] = await Promise.allSettled([
        // ETH gas estimation
        reuseEthEstimate
          ? Promise.resolve(gasFeeRef.current)
          : account.calculateGasCost(
              effectiveCalls,
              permissionId || address || gasRef.current ? { permissionId, address, gas: gasRef.current } : undefined
            ),
        // ERC-20 gas estimation (only for tokens with balance > 0)
        // Tokens with 0 balance will be marked as not selectable below
        estimateErc20(),
      ]);

      // Check if this estimation is still current (handle race conditions)
      if (currentVersion !== estimationVersionRef.current) {
        return;
      }

      // Process ERC-20 results first (so we have updated feeTokens for decision making)
      let updatedFeeTokens = [...currentFeeTokens];
      let erc20Estimates: TokenEstimate[] = [];

      if (erc20Result.status === 'fulfilled') {
        erc20Estimates = erc20Result.value;
        setTokenEstimates(erc20Estimates);

        // Update feeTokens with the estimated costs and selectability
        updatedFeeTokens = withRefusals(currentFeeTokens, refused).map((token) => {
          if (token.isNative || refused.has(token.address.toLowerCase())) return token;

          const estimate = erc20Estimates.find((e) => e.tokenAddress.toLowerCase() === token.address.toLowerCase());
          // An empty token is never estimated, and one the paymaster left out has nothing proven.
          if (token.balance === 0n || !estimate) return unpriced(token);

          // Core folds a short verdict into hasSufficientBalance, so the balance before the calls
          // tells a batch that drains the token from a balance that never covered the fee.
          const short = estimate.feeAfterCalls?.status === 'short';
          const coversBefore = short ? token.balance >= estimate.tokenCostApproved : estimate.hasSufficientBalance;
          const leftCovers =
            !short &&
            !unseenSpendsRef.current.has(token.address.toLowerCase()) &&
            paysAfterOutflow(token.balance, outflowOf(assetsOutRef.current, token.address), estimate.tokenCostApproved);
          return {
            ...token,
            estimationFailure: undefined,
            estimationReverted: undefined,
            gasCostFormatted: estimate.tokenCostFormatted,
            gasCostMaxFormatted: estimate.tokenCostApprovedFormatted,
            gasCost: estimate.tokenCost,
            gasCostMax: estimate.tokenCostApproved,
            exchangeRate: estimate.exchangeRate,
            exchangeRateNativeToUsd: estimate.exchangeRateNativeToUsd,
            isSelectable: estimate.hasSufficientBalance && leftCovers,
            usedByTransaction: coversBefore && !leftCovers,
          };
        });

        // Notify parent of updated tokens (use ref to avoid infinite loop)
        onFeeTokensUpdateRef.current?.(updatedFeeTokens);
      } else if (erc20Result.status === 'rejected') {
        // Check if this is an insufficient balance error (expected case, not a real error)
        const isInsufficientBalance = isPrefundError(erc20Result.reason);

        if (isInsufficientBalance) {
          // This is an expected case - user doesn't have enough ERC-20 tokens
          // Don't log as error, just mark tokens as insufficient
          const marked = currentFeeTokens.map((token) => {
            if (token.isNative) return token;

            if (token.balance === 0n) return unpriced(token);

            // Try to extract the required amount from the error message
            // Format: "X.XXX USDC required but sender has Y USDC"
            let gasCostFormatted = 'Insufficient';
            const match = messageOf(erc20Result.reason).match(/([\d.]+)\s*(\w+)\s*required/i);
            if (match) {
              gasCostFormatted = match[1]; // Just the amount, symbol is already shown
            }

            return { ...unpriced(token), gasCostFormatted };
          });
          updatedFeeTokens = withRefusals(marked, refused);
        } else {
          // Unexpected error - log it and show estimation failed
          console.error('[useGasEstimation] ERC-20 estimation failed:', erc20Result.reason);
          updatedFeeTokens = withRefusals(markEstimationFailed(currentFeeTokens, erc20Result.reason), refused);
        }
        onFeeTokensUpdateRef.current?.(updatedFeeTokens);
      }

      // Process ETH result
      const ethSuccess = ethResult.status === 'fulfilled';
      const ethInsufficientFunds = ethResult.status === 'rejected' && isPrefundError(ethResult.reason);

      if (ethSuccess) {
        ethEstimatedForRef.current = ethInputsKey;
        // Under a permission the granter sends the value, not the account paying the fee.
        const sent = permissionId ? 0n : callsWithBigIntValue.reduce((sum, call) => sum + (call.value ?? 0n), 0n);
        const retryable = erc20Result.status === 'rejected' && isTransient(erc20Result.reason);
        handleEthSuccess(ethResult.value, updatedFeeTokens, sent, retryable);
      } else if (ethInsufficientFunds) {
        // Defensive: this branch only runs when the ETH leg was actually measured, so the key is
        // already stale — but a fallback fee must never become reusable if that ever changes.
        ethEstimatedForRef.current = '';
        handleEthInsufficientFunds(updatedFeeTokens);
      } else {
        ethEstimatedForRef.current = '';
        handleEstimationError(ethResult.status === 'rejected' ? ethResult.reason : null, updatedFeeTokens);
      }
    } catch (error) {
      // Check if this estimation is still current
      if (currentVersion !== estimationVersionRef.current) {
        return;
      }
      ethEstimatedForRef.current = '';
      // Nothing was estimated, so no earlier quote or failure still holds.
      onFeeTokensUpdateRef.current?.(withRefusals(markEstimationFailed(feeTokensRef.current, error), refused));
      handleEstimationError(error);
    } finally {
      // Only update loading states if this is still the current estimation
      if (currentVersion === estimationVersionRef.current) {
        setGasFeeLoading(false);
        setEstimatingTokenCosts(false);
      }
    }
    // Note: feeTokens and onFeeTokensUpdate accessed via refs to prevent infinite loops
    // feeTokenAddresses triggers re-estimation when tokens are added (but not when estimates update)
  }, [
    account,
    transactionCalls,
    chainId,
    apiKey,
    isSponsored,
    permissionId,
    address,
    gasKey,
    feeTokenAddresses,
    ethInputsKey,
    outflowKey,
  ]);

  /** Explicit refetch discards the reuse key so the ETH leg is genuinely re-measured. */
  const forceRefetch = useCallback(() => {
    ethEstimatedForRef.current = '';
    return estimateGas();
  }, [estimateGas]);

  const markFeeRefused = useCallback(
    (error: unknown) => {
      const token = refusedFeeToken(error);
      const offered = feeTokensRef.current.find((t) => !t.isNative && t.address.toLowerCase() === token);
      if (!token || !offered) return false;
      const estimate = tokenEstimates.find((e) => e.tokenAddress.toLowerCase() === token);
      refusedRef.current.tokens.set(token, {
        usedByCalls: !!estimate && offered.balance >= estimate.tokenCostApproved,
        balance: offered.balance,
      });
      void estimateGas();
      return true;
    },
    [estimateGas, tokenEstimates]
  );

  // -------------------------------------------------------------------------
  // Result Handlers
  // -------------------------------------------------------------------------

  /**
   * The coin estimate passing does not mean the coin balance covers it, so the preselection
   * compares balances with fees: the coin when it covers its fee and the value sent, else an
   * ERC-20 the paymaster proved. A coin that falls short is the shortfall a prefund error
   * reports, whatever ends up selected. An empty list means fee tokens are not offered at all.
   */
  const handleEthSuccess = useCallback(
    (gasPrice: string, updatedFeeTokens: FeeTokenOption[], sent: bigint, retryable: boolean) => {
      setGasFee(gasPrice);
      if (updatedFeeTokens.length === 0) {
        setGasEstimationError('');
        return;
      }

      const pick = preselectFeeToken(updatedFeeTokens, parseEther(gasPrice) + sent);
      setGasEstimationError(pick?.isNative ? '' : INSUFFICIENT_FUNDS_ERROR);
      setSelectedFeeToken((prev) => {
        const owner = ownerPickRef.current;
        if (!prev || !owner || prev.address.toLowerCase() !== owner.address) return pick;
        // The owner's pick stays while it can pay, or while its estimate failed for a reason a retry
        // can fix. Otherwise the dialog moves to the preselection, so the owner sees the new token
        // and fee before Confirm.
        const ownerToken = updatedFeeTokens.find((t) => t.address.toLowerCase() === owner.address);
        return ownerToken && (ownerToken.isSelectable || (retryable && failedToEstimate(ownerToken)))
          ? ownerToken
          : pick;
      });
    },
    []
  );

  /**
   * Handle ETH insufficient funds - try to fallback to ERC-20
   */
  const handleEthInsufficientFunds = useCallback((updatedFeeTokens: FeeTokenOption[]) => {
    const selectableErc20 = updatedFeeTokens.find((t) => !t.isNative && t.isSelectable);

    if (selectableErc20) {
      // Auto-select an ERC-20, keeping the user's own choice when it can still pay.
      // The updater runs at render, after a newer pick may have replaced this one.
      const owner = ownerPickRef.current;
      setSelectedFeeToken((prev) => {
        const prevUpdated =
          prev && !prev.isNative
            ? updatedFeeTokens.find((t) => t.address.toLowerCase() === prev.address.toLowerCase())
            : undefined;
        const next = prevUpdated?.isSelectable ? prevUpdated : selectableErc20;
        if (owner && ownerPickRef.current === owner && next.address.toLowerCase() !== owner.address) {
          ownerPickRef.current = null;
        }
        return next;
      });
      setGasFee(FALLBACK_GAS_ESTIMATE_ETH);
      setGasEstimationError('');
    } else {
      // No selectable payment options (neither ETH nor ERC-20 have sufficient balance)
      setGasFee('');
      setGasEstimationError(INSUFFICIENT_FUNDS_ERROR);
    }
  }, []);

  /**
   * A bundler error usually carries the execution revert reason, so a balance shortfall is
   * detectable here too and reported with the same string — never re-routed to a fee token,
   * the wrong remedy when gas is affordable and only the transfer isn't.
   *
   * Any other failure falls back to an ERC-20 that carries a priced ceiling: the ceiling only
   * exists when the paymaster userOp — same calls, same bundler — estimated successfully, so
   * the failure was specific to paying in ETH and the switch provably fixes it. A call revert
   * fails both estimations alike (tokens end up unselectable), so it can't be masked here; the
   * asset preview warns about reverts independently. `isSelectable` alone isn't proof — before
   * estimates land it's a balance heuristic from the fee-token producer, and a token without a
   * ceiling can't be confirmed anyway. `updatedFeeTokens` is empty on the outer-catch path,
   * where nothing has been proven.
   */
  const handleEstimationError = useCallback((error: unknown, updatedFeeTokens: FeeTokenOption[] = []) => {
    console.error('[useGasEstimation] Error:', error);
    if (classifyRevert(error) === 'balance') {
      setGasFee('');
      setGasEstimationError(INSUFFICIENT_FUNDS_ERROR);
      return;
    }
    const selectableErc20 = updatedFeeTokens.find(provenErc20);
    if (selectableErc20) {
      // Keep the user's own choice when it is itself proven; otherwise take the first that is.
      // The updater runs at render, after a newer pick may have replaced this one.
      const owner = ownerPickRef.current;
      setSelectedFeeToken((prev) => {
        const prevUpdated =
          prev && !prev.isNative
            ? updatedFeeTokens.find((t) => t.address.toLowerCase() === prev.address.toLowerCase())
            : undefined;
        const next = prevUpdated && provenErc20(prevUpdated) ? prevUpdated : selectableErc20;
        if (owner && ownerPickRef.current === owner && next.address.toLowerCase() !== owner.address) {
          ownerPickRef.current = null;
        }
        return next;
      });
      setGasFee(FALLBACK_GAS_ESTIMATE_ETH);
      setGasEstimationError('');
      return;
    }
    setGasFee('');
    setGasEstimationError('Failed to estimate gas');
  }, []);

  // -------------------------------------------------------------------------
  // Effects
  // -------------------------------------------------------------------------

  // Run estimation when dependencies change
  useEffect(() => {
    estimateGas();
  }, [estimateGas]);

  // -------------------------------------------------------------------------
  // Return
  // -------------------------------------------------------------------------

  return {
    gasFee,
    gasFeeLoading,
    gasEstimationError,
    tokenEstimates,
    estimatingTokenCosts: estimatingTokenCosts || estimatedOutflowKey !== outflowKey,
    selectedFeeToken,
    setSelectedFeeToken: pickFeeToken,
    isPayingWithErc20,
    refetch: forceRefetch,
    markFeeRefused,
  };
}
