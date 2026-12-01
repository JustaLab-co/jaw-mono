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

/** A call to an account not yet touched in the transaction, which a simulated call's own target never is. */
const COLD_CALL = 2_600n;
/** MultiSendCallOnly reading and dispatching each packed call: a margin, not a measurement. */
const BATCH_OVERHEAD = 10_000n;

/**
 * About how much gas a Safe's calls need when the Safe makes them: each simulated call's gas
 * without what a transaction pays before running it, plus a cold call to its target, plus the
 * batch's own work when the calls come from a MultiSend batch. With `gasPrice` above 0, Safe
 * 1.5.0 gives its call `safeTxGas` and no more, so a call needing more fails, while the nonce
 * is used and the refund paid. An estimate: Safe's own checks and the EIP-7623 calldata floor
 * move it by a little either way.
 */
export function safeCallGasNeeded(
  calls: readonly { data: Hex }[],
  gasUsed: readonly bigint[],
  { batch }: { batch: boolean }
): bigint {
  let needed = batch ? BATCH_OVERHEAD : 0n;
  calls.forEach((call, i) => {
    const used = gasUsed[i] ?? 0n;
    const ran = used - intrinsicGas(call.data);
    needed += (ran > 0n ? ran : 0n) + COLD_CALL;
  });
  return needed;
}
