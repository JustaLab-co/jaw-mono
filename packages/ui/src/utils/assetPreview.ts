import {
  decodeFunctionResult,
  encodeFunctionData,
  ethAddress,
  formatUnits,
  type Address,
  type Client,
  type Hex,
} from 'viem';
import { getBlockNumber, simulateBlocks, simulateCalls } from 'viem/actions';
import { type TransactionCall } from '@jaw.id/core';
import { getJawPublicClient } from './publicClient';
import { subscriptDecimal } from './displayFormat';
import { classifyRevert, revertReasonOf, type RevertCause } from './transactionFailure';
import { SYMBOL_CALLDATA, cleanSymbol, decodeSymbol } from './tokenSymbol';
import { resolveNativeSymbol } from './nativeSymbol';

export interface RawAssetChange {
  token: { address: string; decimals?: number; symbol?: string };
  value: { pre: bigint; post: bigint; diff: bigint };
}

export interface AssetDelta {
  address: string;
  symbol?: string;
  /** Meaningless when `baseUnits` is set: there it only stands in for a unit that is unknown. */
  decimals: number;
  diff: bigint;
  direction: 'in' | 'out';
  amountFormatted: string;
  isNative: boolean;
  /** Symbol and decimals are the token's own claim and nothing here vouches for them. */
  unverified?: true;
  /** The token reported no usable decimals, so `amountFormatted` is the amount in base units. */
  baseUnits?: true;
}

/**
 * ERC-20 declares `decimals()` as `uint8`, so this is the largest value a compliant token can
 * report — but viem decodes the return word as `uint256` and hands back `Number(...)` of it, so
 * the number that reaches here is whatever the contract chose to put in 32 bytes.
 *
 * Past a byte it stops being a formatting question. `formatUnits` pads the value out to
 * `decimals` digits and does it quadratically: 10_000 costs 45ms, 100_000 costs 4.5s, 1_000_000
 * runs for minutes, and `Number(2n ** 200n)` throws `RangeError: Out of memory`. All of that is
 * on the thread rendering a dialog someone is mid-signature on, and a batch only has to *touch*
 * such a contract for it to be measured and formatted. So an out-of-range `decimals` is read the
 * way an unreadable one is: no usable unit, so the row shows the amount in base units.
 */
const MAX_DECIMALS = 255;

/**
 * Normalize viem's `assetChanges` into the rows the UI renders.
 * Drops zero-diff entries. A token with no readable symbol keeps its row, and so does one with
 * no usable decimals, which is then in base units.
 * Addresses in `erc721` are rendered as whole-token counts (viem reports NFT decimals
 * as `1` or `undefined`, which would otherwise show as "0.1" or be dropped).
 * The native row takes `nativeSymbol`, the chain's own: viem's `simulateCalls` names the
 * native coin "ETH" on every chain, so its symbol would show POL or BNB as ETH.
 */
export function mapAssetChanges(
  changes: readonly RawAssetChange[],
  erc721: ReadonlySet<string> = new Set(),
  nativeSymbol?: string
): AssetDelta[] {
  const out: AssetDelta[] = [];
  for (const c of changes) {
    const diff = c.value.diff;
    if (diff === 0n) continue;

    const isNative = c.token.address.toLowerCase() === ethAddress;
    const isNft = erc721.has(c.token.address.toLowerCase());
    const symbol = isNative ? (nativeSymbol ?? c.token.symbol ?? 'ETH') : cleanSymbol(c.token.symbol);
    const reported = c.token.decimals;
    const usable = reported !== undefined && Number.isInteger(reported) && reported >= 0 && reported <= MAX_DECIMALS;
    const decimals = isNative ? 18 : isNft ? 0 : usable ? reported : 0;

    const magnitude = diff < 0n ? -diff : diff;
    out.push({
      address: c.token.address,
      symbol,
      decimals,
      diff,
      direction: diff < 0n ? 'out' : 'in',
      amountFormatted: formatUnits(magnitude, decimals),
      isNative,
      baseUnits: !isNative && !isNft && !usable ? true : undefined,
    });
  }
  return out;
}

// Intl avoids scientific notation for large magnitudes and caps display at 4 decimals.
const amountFormatter = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 4 });

/** Format a formatUnits string for display: at most 4 decimals, sub-0.0001 dust floored to "<0.0001". */
export function formatAssetAmount(amountFormatted: string): string {
  const n = Number(amountFormatted);
  if (n > 0 && n < 0.0001) return subscriptDecimal(n);
  return amountFormatter.format(n);
}

const ERC721_INTERFACE_ID = '0x80ac58cd' as const;
const erc165Abi = [
  {
    type: 'function',
    name: 'supportsInterface',
    stateMutability: 'view',
    inputs: [{ name: 'interfaceID', type: 'bytes4' }],
    outputs: [{ type: 'bool' }],
  },
] as const;
const erc20DecimalsAbi = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const;

export interface AssetSimulationResult {
  deltas: AssetDelta[];
  /** True when any call in the batch reverted during simulation — the batch would fail on-chain. */
  willRevert: boolean;
  /** Set only when `willRevert` — why it reverted, as far as the revert reason reveals. */
  revertCause?: RevertCause;
  /** Set only when `willRevert` and the revert says why: its decoded reason, or a custom error's selector. */
  revertReason?: string;
  /** The calls ran clean but their token amounts couldn't be read, so `deltas` is empty. */
  unreadable?: boolean;
}

/** One entry of a `simulateBlocks` block, narrowed to what a probe reads. */
type ProbeResult = { status: 'success' | 'failure'; data?: Hex } | undefined;

/**
 * Decode one probe's answer, or `null` when the contract had none: it reverted, it has no code
 * (empty return data), or it answered with bytes the ABI cannot read. All three are the contract
 * answering, and — this is the point — all three are *local to that call*. A failure of the
 * request rejects `simulateBlocks` before anything reaches here, so a node error or a proxy 5xx
 * can never be read as "not an NFT, decimals unknown" and quietly shorten a signing preview.
 *
 * That separation is why the probes go through `simulateBlocks` rather than N `readContract`s.
 * `readContract` collapses both into a thrown error, and on a client with `batch.multicall` the
 * two are genuinely indistinguishable: a per-call revert and a revert of the whole `aggregate3`
 * both surface as `ExecutionRevertedError`, so classifying by error type has to either swallow a
 * batch-wide failure or reject on a token that merely lacks `decimals()`. viem's `multicall`
 * action does not help — under `allowFailure` it reports a rejected request as a per-call
 * failure too (see `multicall.js`). `eth_simulateV1` reports per-call status structurally, which
 * is the distinction this needs.
 */
function probeAnswer<T>(call: ProbeResult, decode: (data: Hex) => T): T | null {
  if (!call || call.status !== 'success' || !call.data || call.data === '0x') return null;
  try {
    return decode(call.data);
  } catch {
    return null;
  }
}

/** One call as `simulateAssetChanges` normalizes it, before viem widens it with `from`. */
type NormalizedCall = { to: Address; value?: bigint | undefined; data?: Hex | undefined };

/** The batch the changes were measured from, replayed ahead of the metadata probes. */
export interface AssetBatch {
  account: Address;
  calls: readonly NormalizedCall[];
}

export interface ResolvedTokenUnits {
  /** `changes`, with the decimals and symbols viem left `undefined` filled in wherever they could be read. */
  changes: RawAssetChange[];
  /** Lowercased addresses confirmed as ERC-721, whose diffs read as whole-token counts. */
  erc721: Set<string>;
}

/**
 * Repair the token metadata viem could not pin down, for the three shapes where it renders wrong.
 *
 * viem infers `decimals` as `Number(decimals() ?? 1)` when either `decimals()` or `tokenURI(0)`
 * answers, and `undefined` when both revert. That misses:
 *
 * - **ERC-721s**, which arrive as `1` (one NFT would render as "0.1") or as `undefined`, which
 *   `mapAssetChanges` drops. ERC-165 separates them from a genuine 1-decimal ERC-20.
 * - **0-decimal ERC-20s**, which arrive as `undefined` because viem's `tokenURI_ || decimals_`
 *   guard reads a `0n` result as falsy — so a real transfer vanishes from the preview. Reading
 *   `decimals()` ourselves recovers it.
 * - **Tokens with no symbol**, since viem decodes `symbol()` as a string only and a `bytes32`
 *   one (MKR style) arrives `undefined`. Asking again and decoding either form names them as
 *   the bridge read does.
 *
 * Only those shapes are asked about, so a batch of tokens with readable non-1 decimals and a
 * symbol asks nothing extra. When it does ask, every probe rides in one `eth_simulateV1` — one request
 * whatever the candidate count — with `batch` replayed in the block ahead of them.
 *
 * That replay is what makes the answers match the amounts. viem reads its own `decimals` and
 * `tokenURI` *after* the batch has run, so a token the batch itself brings into existence —
 * deployed in the batch, or a proxy the batch initializes — answers viem and would revert on a
 * probe against the base block. viem then reports `decimals: 1` (its `tokenURI` answered) while
 * ERC-165 finds no code, and the NFT renders as "0.1": the exact defect this function exists to
 * remove. Replaying costs the batch's execution a third time and nothing else — `blockNumber` is
 * pinned, so the replay cannot diverge from the run the balances came from.
 *
 * A suspect viem reported as `1` is asked only the interface question. Its `1` is either a real
 * `decimals()` reading or viem's `?? 1` standing in for an NFT whose `tokenURI` answered, and
 * re-reading `decimals()` would tell the two apart — but acting on that is not worth it. ERC-721
 * mandates ERC-165, so the gap is limited to non-compliant NFTs, while treating a silent
 * `decimals()` as proof of one would restate a genuine 1-decimal ERC-20's amount by 10x. A
 * misread NFT count is a wrong row; a misread ERC-20 is a wrong number on a signing screen.
 *
 * Note the ERC-165 answer is the token's own claim, so a contract can opt into being counted in
 * whole units. That only rescales a row for a token the batch already touches, and `symbol` is
 * equally the token's word — the preview reports what the batch moves, not whether to trust it.
 */
export async function resolveTokenUnits(
  client: Client,
  changes: readonly RawAssetChange[],
  blockNumber: bigint,
  batch: AssetBatch
): Promise<ResolvedTokenUnits> {
  const suspects = changes.filter(
    (c) =>
      c.value.diff !== 0n &&
      c.token.address.toLowerCase() !== ethAddress &&
      (c.token.decimals === undefined || c.token.decimals === 1)
  );
  const unnamed = changes.filter(
    (c) => c.value.diff !== 0n && c.token.address.toLowerCase() !== ethAddress && !cleanSymbol(c.token.symbol)
  );
  if (suspects.length === 0 && unnamed.length === 0) return { changes: [...changes], erc721: new Set() };

  const unknownDecimals = suspects.filter((c) => c.token.decimals === undefined);
  const supportsInterfaceData = encodeFunctionData({
    abi: erc165Abi,
    functionName: 'supportsInterface',
    args: [ERC721_INTERFACE_ID],
  });
  const decimalsData = encodeFunctionData({ abi: erc20DecimalsAbi, functionName: 'decimals' });
  // Raw calldata rather than `simulateBlocks`' `abi` shortcut: that shortcut decodes inside the
  // action, where a throw escapes as a node error and takes every other probe with it.
  // A failed request with no decimals asked leaves the rows as they are, only unnamed.
  const [, block] = await simulateBlocks(client, {
    blockNumber,
    blocks: [
      { calls: batch.calls.map((c) => ({ ...c, from: batch.account })) },
      {
        // `from` is the account for the same reason the replay is here: these are the units the
        // amounts are rendered in, so they are read as the account would read them.
        calls: [
          ...suspects.map((c) => ({
            from: batch.account,
            to: c.token.address as Address,
            data: supportsInterfaceData,
          })),
          ...unknownDecimals.map((c) => ({ from: batch.account, to: c.token.address as Address, data: decimalsData })),
          ...unnamed.map((c) => ({ from: batch.account, to: c.token.address as Address, data: SYMBOL_CALLDATA })),
        ],
      },
    ],
  }).catch((e: unknown) => {
    if (suspects.length > 0) throw e;
    return [];
  });
  if (!block && suspects.length === 0) return { changes: [...changes], erc721: new Set() };
  // Every other "no answer" here is a contract's own, and is read as one (see `probeAnswer`). A
  // node that returns fewer blocks than it was asked for is not that, so it must not read as a
  // batch of silent tokens — it rejects, and the caller shows its fallback.
  if (!block) throw new Error('eth_simulateV1 returned no metadata probe block');

  const erc721 = new Set<string>();
  const recovered = new Map<string, number>();
  suspects.forEach((c, i) => {
    const address = c.token.address.toLowerCase();
    const isErc721 = probeAnswer(block.calls[i], (data) =>
      decodeFunctionResult({ abi: erc165Abi, functionName: 'supportsInterface', data })
    );
    if (isErc721) {
      erc721.add(address);
      return;
    }
    const j = unknownDecimals.indexOf(c);
    if (j === -1) return;
    const read = probeAnswer(block.calls[suspects.length + j], (data) =>
      decodeFunctionResult({ abi: erc20DecimalsAbi, functionName: 'decimals', data })
    );
    if (read !== null) recovered.set(address, read);
  });
  const named = new Map<string, string>();
  unnamed.forEach((c, k) => {
    const symbol = probeAnswer(block.calls[suspects.length + unknownDecimals.length + k], decodeSymbol);
    if (symbol) named.set(c.token.address.toLowerCase(), symbol);
  });

  return {
    erc721,
    changes: changes.map((c) => {
      const address = c.token.address.toLowerCase();
      const decimals = recovered.get(address) ?? c.token.decimals;
      const symbol = named.get(address) ?? c.token.symbol;
      return { ...c, token: { ...c.token, decimals, symbol } };
    }),
  };
}

/** The node declined to run the batch. Deterministic, so retrying cannot change it. */
export class SimulationRefusedError extends Error {
  constructor() {
    super('eth_simulateV1 refused to execute the batch');
    this.name = 'SimulationRefusedError';
  }
}

/**
 * Simulate the batch against current chain state and return the net per-asset balance
 * changes for `account`. Throws on simulation failure — the caller owns the fallback.
 *
 * viem's `traceAssetChanges` owns the measurement: it discovers candidates from the logs of
 * the batch simulated *as a whole*, so dependent batches (approve → swap) report the output
 * token, and it pins both of its simulations to one block. Only the metadata repair is ours —
 * see `resolveTokenUnits`.
 *
 * Requires viem >= 2.55.16. Before that, discovery ran one `eth_createAccessList` per call
 * against *current* state, which both lost the output token of a dependent batch and threw
 * on the reverting probe, taking the whole preview with it.
 *
 * Costs `N + 5` requests for `N` discovered candidates — a block number, three
 * `eth_simulateV1`s (viem's discovery, viem's measurement, our metadata probes), and one
 * `eth_call` per pre-balance probe, viem's probes carrying a `from` and a state override so
 * they cannot fold into a Multicall3. Four of those are *serial*, up from two, and that depth
 * is what the confirm screen waits on — the `N` pre-balance probes are parallel and nearly
 * free by comparison. Shrinking it is upstream's; what is ours is resolving the block once and
 * handing it to viem, so nothing here refetches it and every simulation starts from the same
 * base block.
 *
 * A revert that is not a shortfall is simulated once more, on the first newer block that arrives
 * within eight seconds, and that run's verdict is the one returned, unless it is still running at
 * the eight-second mark. Waiting costs one
 * `eth_blockNumber` a second, and the second run is pinned to its own block.
 */
export async function simulateAssetChanges({
  chainId,
  apiKey,
  account,
  calls,
  signal,
  onRecheck,
}: {
  chainId: number;
  apiKey?: string;
  account: Address;
  calls: TransactionCall[];
  /** Stops the wait for a newer block, and the recheck after it. */
  signal?: AbortSignal;
  /** Called when the first run reverted and the recheck starts. */
  onRecheck?: () => void;
}): Promise<AssetSimulationResult> {
  const client = getJawPublicClient(chainId, apiKey);
  const normalizedCalls = calls.map((c) => ({
    to: c.to as Address,
    value: c.value === undefined ? undefined : typeof c.value === 'string' ? BigInt(c.value) : c.value,
    data: c.data,
  }));
  // Left to itself viem resolves this internally and keeps it private, so the follow-up metadata
  // probes would read `latest` — a different block than the balances. `cacheTime: 0` matches what
  // viem passes; the client's default would be its 4s polling interval, which is a long time to
  // simulate against a stale block on a screen that is about to spend money.
  const blockNumber = await getBlockNumber(client, { cacheTime: 0 });
  const batch = { account, calls: normalizedCalls };
  const first = await simulateAt(client, chainId, batch, blockNumber);
  if (first.revertCause !== 'other') return first;

  // Some reverts only hold for one block, such as a price feed gone stale, so one more run on a
  // newer block decides. If that run cannot finish in time, the revert already seen stands.
  onRecheck?.();
  const deadline = Date.now() + RECHECK_MS;
  const recheck = nextBlock(client, blockNumber, deadline, signal).then((next) =>
    next === undefined || signal?.aborted ? first : simulateAt(client, chainId, batch, next).catch(() => first)
  );
  return settleBy(recheck, deadline, first, signal);
}

const NEXT_BLOCK_POLL_MS = 1_000;
// Long enough for a block and a simulation on Base and most L2s. A 12s chain usually keeps its
// first verdict.
const RECHECK_MS = 8_000;

/**
 * The first block number past `after`, or `undefined` when none arrives by `deadline` or `signal`
 * aborts. A failed read counts as no new block yet.
 */
async function nextBlock(
  client: Client,
  after: bigint,
  deadline: number,
  signal?: AbortSignal
): Promise<bigint | undefined> {
  while (Date.now() < deadline && !signal?.aborted) {
    const head = await getBlockNumber(client, { cacheTime: 0 }).catch(() => after);
    if (head > after) return head;
    await new Promise((resolve) => setTimeout(resolve, NEXT_BLOCK_POLL_MS));
  }
  return undefined;
}

/** `promise`, or `fallback` once `deadline` passes or `signal` aborts, whichever comes first. */
function settleBy<T>(promise: Promise<T>, deadline: number, fallback: T, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve) => {
    const done = (value: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    const onAbort = () => done(fallback);
    const timer = setTimeout(onAbort, deadline - Date.now());
    signal?.addEventListener('abort', onAbort);
    promise.then(done);
  });
}

/** One simulation of the batch, every request pinned to `blockNumber`. */
async function simulateAt(
  client: Client,
  chainId: number,
  batch: AssetBatch,
  blockNumber: bigint
): Promise<AssetSimulationResult> {
  const { results, assetChanges } = await simulateCalls(client, {
    account: batch.account,
    calls: batch.calls,
    traceAssetChanges: true,
    blockNumber,
  });
  const failed = results.find((r) => r.status !== 'success');
  // A failed call that spent no gas and returned no data never executed: the node refused it before
  // running it, as ADI's does for any sender with code (EIP-3607, "RejectCallerWithCode"). A real
  // revert always burns at least the intrinsic gas. That leaves the outcome unknown, not a revert,
  // so it takes the same path as a simulation that could not run.
  if (failed && failed.gasUsed === 0n && failed.data === '0x') {
    throw new SimulationRefusedError();
  }
  if (failed) {
    const { error } = failed;
    return { deltas: [], willRevert: true, revertCause: classifyRevert(error), revertReason: revertReasonOf(error) };
  }

  // The clean run is a verdict on the calls even when the amounts it moved can't be read.
  const units = await resolveTokenUnits(client, assetChanges, blockNumber, batch).catch(() => undefined);
  if (!units) return { deltas: [], willRevert: false, unreadable: true };
  return {
    deltas: mapAssetChanges(units.changes, units.erc721, resolveNativeSymbol({ chainId })),
    willRevert: false,
  };
}
