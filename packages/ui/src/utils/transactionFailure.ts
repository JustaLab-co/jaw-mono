// ============================================================================
// Why a transaction can't go through, and which of the two causes to report.
// ----------------------------------------------------------------------------
// Two detectors feed one conclusion: the asset simulation's revert reason, and the gas
// estimator's error. classifyRevert reads the message string, and isRevert reads viem's typed
// error names along the cause chain.
// ============================================================================

import { BaseError, ContractFunctionRevertedError } from 'viem';

/**
 * `balance` — the account can't cover the asset it's spending, which a user reads as
 * "insufficient funds". `other` — any other revert (expired deadline, slippage, paused
 * contract), which must keep reading as a failure.
 */
export type RevertCause = 'balance' | 'other';

/** The `gasEstimationError` value that means a shortfall rather than a generic failure. */
export const INSUFFICIENT_FUNDS_ERROR = 'Insufficient funds';

/** Revert messages meaning "not enough of the asset", across common token implementations. */
const BALANCE_REVERT_PATTERNS = [
  'exceeds balance', // OZ v4: "ERC20: transfer amount exceeds balance"
  'insufficient balance',
  'insufficient funds',
  'insufficient-balance', // ds-token
  'erc20insufficientbalance', // OZ v5, decoded
  '0xe450d38c', // OZ v5 ERC20InsufficientBalance selector, when left as raw data
  'transfer_from_failed', // solmate
  'subtraction overflow', // pre-0.8 SafeMath underflow on a balance decrement
];

/** The text of a rejection: the value itself when it is a string, else its `message`. */
export function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

/**
 * Classify a revert from its reason. viem puts the decoded reason, or the raw error data when
 * it can't decode, in `error.message` — so one substring sweep covers both. Used on both
 * simulation failures and bundler estimation failures.
 */
export function classifyRevert(error: unknown): RevertCause {
  const haystack = messageOf(error).toLowerCase();
  return BALANCE_REVERT_PATTERNS.some((p) => haystack.includes(p)) ? 'balance' : 'other';
}

/**
 * The reason a revert gives, as viem decodes it: the `Error(string)` message or what a panic
 * means, else the 4-byte selector of a custom error there is no ABI for here.
 */
export function revertReasonOf(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(revert instanceof ContractFunctionRevertedError)) return undefined;
  // The first four bytes, also when a known error's arguments fail to decode.
  const selector = revert.raw && revert.raw.length >= 10 ? revert.raw.slice(0, 10) : undefined;
  return revert.reason || revert.data?.errorName || selector;
}

/** viem's names for a call revert, from an RPC node or a bundler's estimation. */
const CALL_REVERT_ERRORS = ['ExecutionRevertedError', 'ContractFunctionRevertedError'];

/** JSON-RPC codes for a call revert, from an RPC node (3) or a bundler's estimation (-32521). */
const CALL_REVERT_CODES = [3, -32521];

/**
 * True when the error says the calls reverted. Read from viem's typed errors along the cause
 * chain, or from the code of a raw JSON-RPC error, so a revert in the fee path (paymaster or
 * account validation, the token quote) stays retryable.
 */
export function isRevert(error: unknown): boolean {
  // Only the error itself: viem keeps the raw RPC error as the cause of its RpcRequestError,
  // under a fee-path error too.
  if (typeof error === 'object' && error !== null && !(error instanceof Error)) {
    const { code } = error as { code?: unknown };
    return typeof code === 'number' && CALL_REVERT_CODES.includes(code);
  }
  const seen = new Set<Error>();
  for (let e = error; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (CALL_REVERT_ERRORS.includes(e.name)) return true;
  }
  return false;
}

/**
 * The single reason a transaction can't be submitted, so the fee row, the fee-token picker and
 * the confirm button can't disagree about why.
 */
export type BlockReason =
  /** No fee token can cover the fee, or the account can't cover what it's spending. */
  | 'funds'
  /** Estimation failed, so no userOp can be built. */
  | 'will-fail'
  /** The account holds a fee token, but the paymaster estimation for it failed for another reason. */
  | 'estimation-failed'
  | null;

export interface BlockReasonInput {
  /** False when every offered fee token lacks the balance for the worst-case fee. */
  hasSelectablePaymentOption: boolean;
  gasEstimationError: string;
  sponsored: boolean;
  isPayingWithErc20: boolean;
  revertCause?: RevertCause;
  /** Why a fee token with a balance could not be estimated, when it was not a shortfall. */
  feeEstimationFailure?: string;
}

/**
 * Funding outranks a revert: "add funds" is actionable, and a shortfall usually caused the revert.
 * A funded token that failed to estimate outranks a shortfall that only the fee shows, because
 * that token might pay once the estimation works, unless the calls themselves revert.
 */
export function resolveBlockReason({
  hasSelectablePaymentOption,
  gasEstimationError,
  sponsored,
  isPayingWithErc20,
  revertCause,
  feeEstimationFailure,
}: BlockReasonInput): BlockReason {
  const gasError = !!gasEstimationError && !sponsored && !isPayingWithErc20;
  if (hasSelectablePaymentOption && !gasError) return null;

  if (revertCause === 'balance') return 'funds';

  // No option can pay, or the ETH leg fell short of the prefund (dust ETH stays selectable).
  const feeShort = !hasSelectablePaymentOption || gasEstimationError === INSUFFICIENT_FUNDS_ERROR;
  // A call the simulation already saw revert fails the fee estimation the same way, so a retry can't help.
  if (feeShort && feeEstimationFailure) return revertCause === 'other' ? 'will-fail' : 'estimation-failed';
  return feeShort ? 'funds' : 'will-fail';
}

/** The fee-token facts the block reason depends on. */
interface FeeTokenFacts {
  isSelectable: boolean;
  estimationFailure?: string;
  /** The estimation failed because the calls revert, so a retry can't change the outcome. */
  estimationReverted?: boolean;
}

/**
 * The block reason read from the fee-token list, shared by every dialog with a fee row so a
 * blocked fee reads the same on each. A list that has not loaded yet counts as payable, and a fee
 * shortfall is not reported while `pending`.
 */
export function resolveFeeBlock({
  feeTokens,
  pending,
  callsSimulated = false,
  ...input
}: Omit<BlockReasonInput, 'hasSelectablePaymentOption' | 'feeEstimationFailure'> & {
  feeTokens?: FeeTokenFacts[];
  /** The fee is still being estimated, so a token that looks unpayable may become selectable. */
  pending: boolean;
  /**
   * The asset simulation answered on the same path the fee estimation runs, so its `revertCause`
   * is the verdict on the calls.
   */
  callsSimulated?: boolean;
}) {
  const hasSelectablePaymentOption = !feeTokens?.length || feeTokens.some((t) => t.isSelectable);
  const failed = feeTokens?.find((t) => t.estimationFailure);
  const feeEstimationFailure = failed?.estimationFailure;
  // Where no asset simulation answered, a reverting fee estimation is the only sign the calls revert.
  const estimationRevert = !callsSimulated && failed?.estimationReverted ? 'other' : undefined;
  const revertCause = input.revertCause ?? estimationRevert;
  const reason = resolveBlockReason({ ...input, revertCause, hasSelectablePaymentOption, feeEstimationFailure });
  // A fee shortfall is not final until the estimate lands. A shortfall the simulation saw is.
  const blockReason = pending && reason === 'funds' && revertCause !== 'balance' ? null : reason;
  return { blockReason, hasSelectablePaymentOption, feeEstimationFailure };
}
