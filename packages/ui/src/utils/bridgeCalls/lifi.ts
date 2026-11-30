import {
  decodeFunctionData,
  encodeFunctionData,
  isAddress,
  isAddressEqual,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import type { BridgeContracts } from './table';
import { callValue, tokenAmount, type BridgeCall, type Received, type TokenAmount } from './view';

// GenericSwapFacetV3's ERC-20 to ERC-20 swaps, as jaw-agent's MCP server reads them (apps/mcp/src/swap/lifi.ts
// at 1bb2307b) and lifinance/contracts defines them at 42f4cee8. Every other call to the diamond is unreadable.
const SWAP_DATA =
  '(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)';
const LIFI_SWAP_ABI = parseAbi([
  `function swapTokensSingleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, ${SWAP_DATA} swapData)`,
  `function swapTokensMultipleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, ${SWAP_DATA}[] swapData)`,
]);

/** A same-chain swap through LI.FI's diamond: what it pulls from the account, and the least `receiver` gets. */
export type LifiSwap = { kind: 'swap'; provider: 'lifi'; send: TokenAmount; receive: Received; receiver: Address };

export type LifiUnreadable = { kind: 'unreadable'; what: 'LI.FI call' };

const UNREADABLE: LifiUnreadable = { kind: 'unreadable', what: 'LI.FI call' };

/** Undefined when the call does not go to the chain's pinned diamond; unreadable for any diamond call not read here. */
export function readLifiCall(contracts: BridgeContracts, call: BridgeCall): LifiSwap | LifiUnreadable | undefined {
  const diamond = contracts.chain(call.chainId)?.lifi?.diamond;
  if (!diamond || !isAddress(call.to, { strict: false }) || !isAddressEqual(call.to, diamond)) return undefined;
  return swapOf(contracts, call) ?? UNREADABLE;
}

/**
 * The diamond pulls from the caller only the steps marked `requiresDeposit` (the single swap always pulls its
 * one step), so those must all take one token. The last step's output is what the receiver gets, and the
 * diamond reverts below `minAmountOut`, the only amount the screen may promise. A zero floor promises nothing.
 */
function swapOf(contracts: BridgeContracts, call: BridgeCall): LifiSwap | undefined {
  const swap = decodeExact(call.data);
  if (!swap || callValue(call.value) !== 0n) return undefined;
  const [, , , receiver, minAmountOut, swapData] = swap.args;
  const steps = Array.isArray(swapData) ? swapData : [swapData];
  const pulled =
    swap.functionName === 'swapTokensSingleV3ERC20ToERC20' ? steps : steps.filter((s) => s.requiresDeposit);
  const last = steps.at(-1);
  if (!last || pulled.length === 0 || minAmountOut === 0n) return undefined;

  const input = pulled[0].sendingAssetId;
  if (pulled.some((s) => !isAddressEqual(s.sendingAssetId, input))) return undefined;
  const output = last.receivingAssetId;
  if (isAddressEqual(input, zeroAddress) || isAddressEqual(output, zeroAddress)) return undefined;

  const amount = pulled.reduce((sum, s) => sum + s.fromAmount, 0n);
  return {
    kind: 'swap',
    provider: 'lifi',
    send: tokenAmount(contracts, call.chainId, input, amount),
    receive: { kind: 'minimum', amount: tokenAmount(contracts, call.chainId, output, minAmountOut) },
    receiver,
  };
}

function decodeExact(data: string | undefined) {
  if (!data) return undefined;
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi: LIFI_SWAP_ABI, data: hex });
    return encodeFunctionData({ abi: LIFI_SWAP_ABI, ...call }) === hex ? call : undefined;
  } catch {
    return undefined;
  }
}
