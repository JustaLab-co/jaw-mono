import type { Address, Hex } from 'viem';
import { simulateCalls } from 'viem/actions';
import { getJawPublicClient } from './publicClient';

function calldataBytes(data: Hex): { zero: bigint; nonZero: bigint } {
  let zero = 0n;
  let nonZero = 0n;
  const bytes = data.slice(2);
  for (let i = 0; i < bytes.length; i += 2) {
    if (bytes.slice(i, i + 2) === '00') zero += 1n;
    else nonZero += 1n;
  }
  return { zero, nonZero };
}

/**
 * What a transaction pays before its call runs: 21,000, plus 4 for each zero byte of calldata
 * and 16 for each other byte. A simulated call's `gasUsed` includes it; a Safe's own call doesn't
 * pay it, since it runs inside `execTransaction`.
 */
export function intrinsicGas(data: Hex): bigint {
  const { zero, nonZero } = calldataBytes(data);
  return 21_000n + zero * 4n + nonZero * 16n;
}

/**
 * The least a transaction is charged for its calldata (EIP-7623): 21,000 plus 10 for each zero
 * byte and 40 for each other byte. A call that runs little is charged this instead, so its
 * `gasUsed` then says nothing about how much it ran.
 */
export function calldataFloorGas(data: Hex): bigint {
  const { zero, nonZero } = calldataBytes(data);
  return 21_000n + zero * 10n + nonZero * 40n;
}

/**
 * The gas limit that gives a single call, simulated on its own, exactly the gas Safe 1.5.0 gives
 * it with `gasPrice` above 0: `safeTxGas`, on top of what the transaction pays before running. A
 * call that sends value also gets the 2,300 every value transfer carries inside the Safe. A
 * storage refund is applied only after the run, so a call that needs more than `safeTxGas` runs
 * out within this limit. Null when the calldata floor is above it: a node won't run the call for
 * less, so no simulation can hold it to `safeTxGas`.
 */
export function safeCallGasLimit(call: { data: Hex; value: bigint }, safeTxGas: bigint): bigint | null {
  const limit = intrinsicGas(call.data) + safeTxGas + (call.value > 0n ? 2_300n : 0n);
  return limit < calldataFloorGas(call.data) ? null : limit;
}

/** A call to an account not yet touched, which MultiSend makes from inside the gas it gets. */
const COLD_CALL = 2_600n;
/** MultiSendCallOnly reading and dispatching each packed call: a margin, not a measurement. */
const BATCH_OVERHEAD = 10_000n;

/**
 * What the Safe's calls need of `safeTxGas`, from what each used when simulated on its own.
 * - `atLeast`: what the calls ran on after their storage refunds, without what each transaction
 *   paid before running. Before its refund a call needs at least that, so `safeTxGas` below it
 *   fails for certain. No margins are added, so it is never said wrongly; a call charged the
 *   calldata floor counts as 0, since its `gasUsed` doesn't say what it ran.
 * - `atMost`: what each call ran on, plus the most a refund could have given back (a fifth of the
 *   gas before it, so a quarter of the gas after), and, in a batch, a cold call to each target
 *   and MultiSend's own work. With `safeTxGas` at or above it, the calls have gas enough.
 * In between, whether they fit depends on refunds the simulation can't separate out.
 */
export function safeCallGasBounds(
  calls: readonly { data: Hex }[],
  gasUsed: readonly bigint[],
  { batch }: { batch: boolean }
): { atLeast: bigint; atMost: bigint } {
  let atLeast = 0n;
  let atMost = batch ? BATCH_OVERHEAD : 0n;
  calls.forEach((call, i) => {
    const used = gasUsed[i] ?? 0n;
    const before = intrinsicGas(call.data);
    const ran = used > before ? used - before : 0n;
    if (used > calldataFloorGas(call.data)) atLeast += ran;
    atMost += ran + (used + 3n) / 4n + (batch ? COLD_CALL : 0n);
  });
  return { atLeast, atMost };
}

/**
 * Whether a single call runs within the gas Safe gives it, simulated from the Safe with the limit
 * from `safeCallGasLimit`. `'outOfGas'` when it reverts there (the caller has already seen it run
 * with gas to spare); `'unknown'` when it could not be simulated, so the caller falls back to
 * `safeCallGasBounds`.
 */
export async function checkSafeCallGas({
  safe,
  call,
  gas,
  chainId,
  apiKey,
}: {
  safe: Address;
  call: { to: Address; data: Hex; value: bigint };
  gas: bigint;
  chainId: number;
  apiKey?: string;
}): Promise<'fits' | 'outOfGas' | 'unknown'> {
  try {
    const { results } = await simulateCalls(getJawPublicClient(chainId, apiKey), {
      account: safe,
      // viem hands each call's fields to eth_simulateV1, so the gas limit holds.
      calls: [{ to: call.to, data: call.data, value: call.value, gas } as { to: Address; data: Hex; value: bigint }],
    });
    const [result] = results;
    if (!result) return 'unknown';
    if (result.status === 'success') return 'fits';
    // A call that spent nothing and returned nothing was refused, not run (see assetPreview).
    return result.gasUsed === 0n && result.data === '0x' ? 'unknown' : 'outOfGas';
  } catch {
    return 'unknown';
  }
}
