import type { Hex } from 'viem';

/**
 * What a transaction pays before its call runs: 21,000, plus 4 for each zero byte of calldata
 * and 16 for each other byte. A simulated call's `gasUsed` includes it; a Safe's own call doesn't
 * pay it, since it runs inside `execTransaction`.
 */
export function intrinsicGas(data: Hex): bigint {
  let gas = 21_000n;
  const bytes = data.slice(2);
  for (let i = 0; i < bytes.length; i += 2) gas += bytes.slice(i, i + 2) === '00' ? 4n : 16n;
  return gas;
}

/**
 * A call to an account not yet touched. A single call's cold access is paid by the Safe's own
 * frame, not from the gas the call gets; in a batch, MultiSend makes each call from inside that
 * gas, so it is counted there.
 */
const COLD_CALL = 2_600n;
/** MultiSendCallOnly reading and dispatching each packed call: a margin, not a measurement. */
const BATCH_OVERHEAD = 10_000n;

/**
 * The most gas a simulated call ran on before its storage refund. `gasUsed` is net of the
 * refund (EIP-3529: clearing a slot gives gas back, up to a fifth of what the transaction used),
 * while a call given exactly `safeTxGas` needs its gas before any refund. Since the refund is at
 * most a fifth, the gas before it is at most `gasUsed × 5 / 4`, rounded up.
 */
export function gasBeforeRefund(gasUsed: bigint): bigint {
  return (gasUsed * 5n + 3n) / 4n;
}

/**
 * About how much gas a Safe's calls need when the Safe makes them: each simulated call's gas
 * before its storage refund, without what a transaction pays before running it, plus, in a
 * MultiSend batch, a cold call to each target and the batch's own work. With `gasPrice` above 0,
 * Safe 1.5.0 gives its call `safeTxGas` and no more, so a call needing more fails, while the
 * nonce is used and the refund paid. An upper estimate: a call that clears no storage is counted
 * high by up to a quarter, so it can warn for a call that would just fit, never miss one that
 * doesn't. Safe's own checks and the EIP-7623 calldata floor move it by a little either way.
 */
export function safeCallGasNeeded(
  calls: readonly { data: Hex }[],
  gasUsed: readonly bigint[],
  { batch }: { batch: boolean }
): bigint {
  let needed = batch ? BATCH_OVERHEAD : 0n;
  calls.forEach((call, i) => {
    const ran = gasBeforeRefund(gasUsed[i] ?? 0n) - intrinsicGas(call.data);
    needed += (ran > 0n ? ran : 0n) + (batch ? COLD_CALL : 0n);
  });
  return needed;
}
