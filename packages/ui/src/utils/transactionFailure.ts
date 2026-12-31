import { decodeErrorResult, type Hex } from 'viem';

// ============================================================================
// Why a transaction can't go through, and which of the two causes to report.
// ----------------------------------------------------------------------------
// The fee estimate's error decides; the asset preview is display only. classifyRevert reads
// the message string, and isRevert reads viem's typed error names along the cause chain.
// ============================================================================

/**
 * `balance` — the account can't cover the asset it's spending, which a user reads as
 * "insufficient funds". `other` — any other revert (expired deadline, slippage, paused
 * contract), which must keep reading as a failure.
 */
export type RevertCause = 'balance' | 'other';

/** The `gasEstimationError` value that means a shortfall rather than a generic failure. */
export const INSUFFICIENT_FUNDS_ERROR = 'Insufficient funds';

/** The `gasEstimationError` value for calls that spend more of an asset than the account holds. */
export const SPEND_SHORT_ERROR = 'Insufficient funds for the calls';

/** The `gasEstimationError` value for a request whose fee token could not be read. */
export const FEE_TOKEN_UNREAD_ERROR = 'Fee token could not be read';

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

/** Revert data for a Solidity `Error(string)`, which viem decodes with no ABI. */
const ERROR_STRING_DATA = /0x08c379a0[0-9a-f]*/gi;

/** The reason in `Error(string)` revert data, or '' when it does not decode. */
function errorString(data: string): string {
  try {
    const { args } = decodeErrorResult({ abi: [], data: data as Hex });
    return typeof args?.[0] === 'string' ? args[0] : '';
  } catch {
    return '';
  }
}

/**
 * The text a revert can be classified from: the message, the revert data a bundler error keeps
 * along its cause chain (`data` or `data.revertData`), and any `Error(string)` reason in either.
 */
function revertText(error: unknown): string {
  const parts = [messageOf(error)];
  const seen = new Set<object>();
  for (let e = error; typeof e === 'object' && e !== null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    const { data } = e as { data?: unknown };
    const revertData = (data as { revertData?: unknown } | undefined)?.revertData;
    if (typeof data === 'string') parts.push(data);
    if (typeof revertData === 'string') parts.push(revertData);
  }
  const text = parts.join('\n');
  const reasons = (text.match(ERROR_STRING_DATA) ?? []).map(errorString);
  return [text, ...reasons].join('\n');
}

/**
 * Classify a revert from its reason. viem puts the decoded reason, or the raw error data when
 * it can't decode, in `error.message`, and a bundler's revert data on the error's `data`, so one
 * substring sweep over both covers either. Used on both simulation failures and bundler
 * estimation failures.
 */
export function classifyRevert(error: unknown): RevertCause {
  const haystack = revertText(error).toLowerCase();
  return BALANCE_REVERT_PATTERNS.some((p) => haystack.includes(p)) ? 'balance' : 'other';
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
  /** The token the request names for the fee could not be read. */
  | 'fee-token-unread'
  /** The coin pays the fee and looks short, but its balance could not be read. */
  | 'balance-unread'
  | null;

export interface BlockReasonInput {
  /** False when every offered fee token lacks the balance for the worst-case fee. */
  hasSelectablePaymentOption: boolean;
  gasEstimationError: string;
  sponsored: boolean;
  isPayingWithErc20: boolean;
  /** The fee estimation failed because the calls revert, so a retry can't change the outcome. */
  callsRevert?: boolean;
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
  callsRevert = false,
  feeEstimationFailure,
}: BlockReasonInput): BlockReason {
  const gasError = !!gasEstimationError && !sponsored && !isPayingWithErc20;
  if (hasSelectablePaymentOption && !gasError) return null;
  if (gasEstimationError === FEE_TOKEN_UNREAD_ERROR) return 'fee-token-unread';

  // No option can pay, or the ETH leg fell short of the prefund (dust ETH stays selectable).
  const feeShort =
    !hasSelectablePaymentOption ||
    gasEstimationError === INSUFFICIENT_FUNDS_ERROR ||
    gasEstimationError === SPEND_SHORT_ERROR;
  if (feeShort && feeEstimationFailure) return callsRevert ? 'will-fail' : 'estimation-failed';
  return feeShort ? 'funds' : 'will-fail';
}

/** The fee-token facts the block reason depends on. */
interface FeeTokenFacts {
  isSelectable: boolean;
  isNative?: boolean;
  balanceUnknown?: boolean;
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
  ...input
}: Omit<BlockReasonInput, 'hasSelectablePaymentOption' | 'feeEstimationFailure' | 'callsRevert'> & {
  feeTokens?: FeeTokenFacts[];
  /** The fee is still being estimated, so a token that looks unpayable may become selectable. */
  pending: boolean;
}) {
  const hasSelectablePaymentOption = !feeTokens?.length || feeTokens.some((t) => t.isSelectable);
  const failed = feeTokens?.find((t) => t.estimationFailure);
  const feeEstimationFailure = failed?.estimationFailure;
  const callsRevert = !!feeTokens?.some((t) => t.estimationReverted);
  const reason = resolveBlockReason({ ...input, callsRevert, hasSelectablePaymentOption, feeEstimationFailure });
  // The coin pays unless an ERC-20 is selected, and only the coin is listed with an unread balance.
  const payerUnread = !input.isPayingWithErc20 && !!feeTokens?.find((t) => t.isNative)?.balanceUnknown;
  let blockReason = reason;
  // Calls short of what they spend are short whatever the fee tokens hold.
  if (reason === 'funds' && input.gasEstimationError !== SPEND_SHORT_ERROR && payerUnread)
    blockReason = 'balance-unread';
  // A fee shortfall is not final until the estimate lands.
  if (reason === 'funds' && pending) blockReason = null;
  return { blockReason, hasSelectablePaymentOption, feeEstimationFailure };
}
