import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  isAddressEqual,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { isPinnedHandler, MAX_RELATIVE_TIME_SECONDS } from './across';
import type { BridgeContracts } from './table';
import { callValue, tokenAmount, type BridgeCall, type Received, type TokenAmount, type Unreadable } from './view';

// The diamond calls the MCP server builds: GenericSwapFacetV3's ERC-20 to ERC-20 swaps, and the AcrossV4 and
// PolymerCCTP bridges after a swap. Every other call to the diamond is unreadable.
const LIFI_ABI = parseAbi([
  'struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }',
  'struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }',
  'struct AcrossV4Data { bytes32 receiverAddress; bytes32 refundAddress; bytes32 sendingAssetId; bytes32 receivingAssetId; uint256 outputAmount; uint128 outputAmountMultiplier; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }',
  'struct PolymerCCTPData { uint256 polymerTokenFee; uint256 maxCCTPFee; bytes32 nonEVMReceiver; bytes32 solanaReceiverATA; uint32 minFinalityThreshold; address refundRecipient; bytes hookData; }',
  'function swapTokensSingleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData swapData)',
  'function swapTokensMultipleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData[] swapData)',
  'function swapAndStartBridgeTokensViaAcrossV4(BridgeData bridgeData, SwapData[] swapData, AcrossV4Data acrossData)',
  'function swapAndStartBridgeTokensViaPolymerCCTP(BridgeData bridgeData, SwapData[] swapData, PolymerCCTPData polymerData)',
]);

/** Circle's USDC on the chains a Polymer bridge pays on: CCTP mints it, whatever the call names. */
const CCTP_USDC: Readonly<Record<number, Address>> = {
  1: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  10: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
  130: '0x078D782b760474a361dDA0AF3839290b0EF57AD6',
  137: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
  143: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603',
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  42161: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  43114: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
  57073: '0x2D270e6886d130D724215A266106e6832161EAEd',
  59144: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff',
};

/** A same-chain swap through LI.FI's diamond: what it pulls from the account, and the least `receiver` gets. */
export type LifiSwap = { kind: 'swap'; provider: 'lifi'; send: TokenAmount; receive: Received; receiver: Address };

/** A bridge through LI.FI's diamond, after a swap on this chain. Polymer has no fill deadline. */
export type LifiBridge = {
  kind: 'deposit';
  provider: 'lifi';
  via: 'Across V4' | 'Polymer CCTP';
  send: TokenAmount;
  destinationChainId: number;
  recipient: Address;
  receive: Received;
  refundTo: Address;
  fillDeadline?: number;
};

const UNREADABLE: Unreadable = { kind: 'unreadable', what: 'LI.FI call' };

/** Undefined when the call does not go to the chain's pinned diamond; unreadable for any diamond call not read here. */
export function readLifiCall(
  contracts: BridgeContracts,
  call: BridgeCall
): LifiSwap | LifiBridge | Unreadable | undefined {
  const diamond = contracts.chain(call.chainId)?.lifi?.diamond;
  if (!diamond || !isAddress(call.to, { strict: false }) || !isAddressEqual(call.to, diamond)) return undefined;
  return readDiamondCall(contracts, call) ?? UNREADABLE;
}

export const lifiCannotRead = (subject: string) => `This screen cannot read ${subject}, so it cannot be confirmed.`;

export const LIFI_BLOCKED = lifiCannotRead('this LI.FI call');

/**
 * Any call to a pinned diamond that is not read keeps Confirm closed. It needs no account, so it
 * holds while the account is still unknown.
 */
export const lifiBlocks = (contracts: BridgeContracts, calls: readonly BridgeCall[]): boolean =>
  calls.some((call) => readLifiCall(contracts, call)?.kind === 'unreadable');

type Step = { sendingAssetId: Address; receivingAssetId: Address; fromAmount: bigint; requiresDeposit: boolean };

/**
 * The diamond pulls from the caller only the steps marked `requiresDeposit` (the single swap always pulls its
 * one step), so those must all take one ERC-20. What leaves the account is their sum.
 */
function pulledFrom(steps: readonly Step[], all: boolean): { token: Address; amount: bigint } | undefined {
  const pulled = all ? steps : steps.filter((s) => s.requiresDeposit);
  if (pulled.length === 0) return undefined;
  const token = pulled[0].sendingAssetId;
  if (isAddressEqual(token, zeroAddress) || pulled.some((s) => !isAddressEqual(s.sendingAssetId, token))) {
    return undefined;
  }
  return { token, amount: pulled.reduce((sum, s) => sum + s.fromAmount, 0n) };
}

function readDiamondCall(contracts: BridgeContracts, call: BridgeCall): LifiSwap | LifiBridge | undefined {
  const decoded = decodeExact(call.data);
  if (!decoded || callValue(call.value) !== 0n) return undefined;
  const { chainId } = call;

  // The last step's output is what the receiver gets, and the diamond reverts below `minAmountOut`, the
  // only amount the screen may promise. A zero floor promises nothing.
  if (
    decoded.functionName === 'swapTokensSingleV3ERC20ToERC20' ||
    decoded.functionName === 'swapTokensMultipleV3ERC20ToERC20'
  ) {
    const [, , , receiver, minAmountOut, swapData] = decoded.args;
    const steps = Array.isArray(swapData) ? swapData : [swapData];
    const input = pulledFrom(steps, decoded.functionName === 'swapTokensSingleV3ERC20ToERC20');
    const output = steps.at(-1)?.receivingAssetId;
    if (!input || !output || isAddressEqual(output, zeroAddress) || minAmountOut === 0n) return undefined;
    return {
      kind: 'swap',
      provider: 'lifi',
      send: tokenAmount(contracts, chainId, input.token, input.amount),
      receive: { kind: 'minimum', amount: tokenAmount(contracts, chainId, output, minAmountOut) },
      receiver,
    };
  }

  // The swap ends in the bridged token and reverts below `minAmount`. With no destination call both facets
  // pay BridgeData's receiver: Across reverts unless its own receiver is that one.
  const [bridge, steps] = decoded.args;
  const input = pulledFrom(steps, false);
  const bridged = steps.at(-1)?.receivingAssetId;
  if (!input || !bridged || !isAddressEqual(bridged, bridge.sendingAssetId) || bridge.hasDestinationCall) {
    return undefined;
  }
  // LI.FI names non-EVM chains, Solana among them, by ids of its own, and pays them through a sentinel
  // receiver. A bridge reads only to a chain in the table, where the recipient is an EVM address. Tokens
  // paid to an Across handler with no instructions are anyone's to take.
  const destinationChainId = Number(bridge.destinationChainId);
  if (!contracts.chain(destinationChainId) || isAddressEqual(bridge.receiver, NON_EVM_ADDRESS)) return undefined;
  if (isPinnedHandler(contracts, bridge.receiver)) return undefined;
  const base = {
    kind: 'deposit',
    provider: 'lifi',
    send: tokenAmount(contracts, chainId, input.token, input.amount),
    destinationChainId,
    recipient: bridge.receiver,
  } as const;
  const minimum = (token: Address, amount: bigint): Received => ({
    kind: 'minimum',
    amount: tokenAmount(contracts, destinationChainId, token, amount),
  });

  if (decoded.functionName === 'swapAndStartBridgeTokensViaAcrossV4') {
    const across = decoded.args[2];
    const output = addressIn(across.receivingAssetId);
    const refundTo = addressIn(across.refundAddress);
    const receiver = addressIn(across.receiverAddress);
    const deposited = addressIn(across.sendingAssetId);
    // Across pays the swapped amount, at least `minAmount`, times the multiplier.
    const floor = (bridge.minAmount * across.outputAmountMultiplier) / 10n ** 18n;
    if (!output || !refundTo || !deposited || !receiver || across.message !== '0x' || floor === 0n) return undefined;
    // A deadline in Across's relative range is not a date, and would show as one in 1970. The SpokePool
    // takes a deadline already past and no relayer can fill it: the tokens come back only after it expires.
    // The pool reverts a quote time after the block, so a deadline at or before the quote is always past.
    if (across.fillDeadline <= MAX_RELATIVE_TIME_SECONDS || across.fillDeadline <= across.quoteTimestamp) {
      return undefined;
    }
    if (!isAddressEqual(deposited, bridge.sendingAssetId) || !isAddressEqual(receiver, bridge.receiver)) {
      return undefined;
    }
    return { ...base, via: 'Across V4', receive: minimum(output, floor), refundTo, fillDeadline: across.fillDeadline };
  }

  // Polymer burns the swapped amount less its own fee, and CCTP takes at most `maxCCTPFee` of it.
  const polymer = decoded.args[2];
  const fees = polymer.polymerTokenFee + polymer.maxCCTPFee;
  const usdc = CCTP_USDC[destinationChainId];
  // The facet bridges only its chain's USDC and needs a refund recipient; a call without them reverts.
  const sent = CCTP_USDC[chainId];
  const plain =
    polymer.hookData === '0x' && polymer.nonEVMReceiver === ZERO_WORD && polymer.solanaReceiverATA === ZERO_WORD;
  if (!usdc || !sent || !isAddressEqual(bridge.sendingAssetId, sent) || !plain || fees >= bridge.minAmount) {
    return undefined;
  }
  if (isAddressEqual(polymer.refundRecipient, zeroAddress)) return undefined;
  return {
    ...base,
    via: 'Polymer CCTP',
    receive: minimum(usdc, bridge.minAmount - fees),
    refundTo: polymer.refundRecipient,
  };
}

const ZERO_WORD = `0x${'0'.repeat(64)}`;
const NON_EVM_ADDRESS: Address = '0x11f111f111f111F111f111f111F111f111f111F1';

// A bytes32 that holds an EVM address other than zero, or undefined when its high 12 bytes are not zero.
function addressIn(word: Hex): Address | undefined {
  if (!/^0x0{24}[0-9a-f]{40}$/i.test(word)) return undefined;
  const address = getAddress(`0x${word.slice(26)}`);
  return address === zeroAddress ? undefined : address;
}

function decodeExact(data: string | undefined) {
  if (!data) return undefined;
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi: LIFI_ABI, data: hex });
    return encodeFunctionData({ abi: LIFI_ABI, ...call }) === hex ? call : undefined;
  } catch {
    return undefined;
  }
}
