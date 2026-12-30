import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  isAddressEqual,
  parseAbi,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { PERMIT2_ADDRESS } from '../allowances';
import { isPinnedHandler, leavesFillWindow } from './across';
import type { BridgeContracts } from './table';
import {
  callValue,
  tokenAmount,
  type BridgeCall,
  type BridgeFee,
  type Received,
  type TokenAmount,
  type Unreadable,
} from './view';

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

// Permit2Proxy's calls that pull the token from the caller, the account sending the batch, and forward a diamond call.
// callDiamondWithPermit2Witness pulls from a signer the call names, which may be another address, so it is not read.
const PROXY_ABI = parseAbi([
  'struct TokenPermissions { address token; uint256 amount; }',
  'struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }',
  'function callDiamondWithEIP2612Signature(address tokenAddress, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s, bytes diamondCalldata)',
  'function callDiamondWithPermit2(bytes _diamondCalldata, PermitTransferFrom _permit, bytes _signature)',
]);

// The step LI.FI adds to a swap or bridge to pay its fees, out of what the diamond pulled.
const FEE_ABI = parseAbi([
  'struct FeeDistribution { address recipient; uint256 amount; }',
  'function forwardERC20Fees(address token, FeeDistribution[] distributions)',
]);
const FEE_SELECTOR = toFunctionSelector(FEE_ABI[0]);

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
export type LifiSwap = {
  kind: 'swap';
  provider: 'lifi';
  send: TokenAmount;
  receive: Received;
  receiver: Address;
  /** Paid on this chain. Undefined when a fee step cannot be decoded. */
  fees?: BridgeFee[];
};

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
  /** Paid on the chain it starts on. Undefined when a fee step cannot be decoded. */
  fees?: BridgeFee[];
};

const UNREADABLE: Unreadable = { kind: 'unreadable', what: 'LI.FI call' };

/**
 * Undefined when the call goes to neither the chain's pinned diamond nor its pinned Permit2Proxy; unreadable for any
 * call to them not read here.
 */
export function readLifiCall(
  contracts: BridgeContracts,
  call: BridgeCall
): LifiSwap | LifiBridge | Unreadable | undefined {
  const lifi = contracts.chain(call.chainId)?.lifi;
  if (!lifi || !isAddress(call.to, { strict: false })) return undefined;
  if (isAddressEqual(call.to, lifi.diamond)) return readDiamondCall(contracts, call) ?? UNREADABLE;
  if (lifi.permit2Proxy && isAddressEqual(call.to, lifi.permit2Proxy)) {
    return readProxyCall(contracts, call) ?? UNREADABLE;
  }
  return undefined;
}

/**
 * What a LI.FI call the screen reads spends the account's allowance on: the diamond or the Permit2Proxy it calls, or
 * Permit2, which callDiamondWithPermit2 pulls through.
 */
export function lifiSpender(call: BridgeCall): Address | undefined {
  if (!isAddress(call.to, { strict: false })) return undefined;
  return decodeExact(PROXY_ABI, call.data)?.functionName === 'callDiamondWithPermit2'
    ? PERMIT2_ADDRESS
    : getAddress(call.to);
}

export const lifiCannotRead = (subject: string) => `This screen cannot read ${subject}, so it cannot be confirmed.`;

export const LIFI_BLOCKED = lifiCannotRead('this LI.FI call');

/**
 * Any call to a pinned diamond that is not read keeps Confirm closed. It needs no account, so it
 * holds while the account is still unknown.
 */
export const lifiBlocks = (contracts: BridgeContracts, calls: readonly BridgeCall[]): boolean =>
  calls.some((call) => readLifiCall(contracts, call)?.kind === 'unreadable');

type Step = {
  sendingAssetId: Address;
  receivingAssetId: Address;
  fromAmount: bigint;
  callData: Hex;
  requiresDeposit: boolean;
};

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

// Most steps are exchange calls, which pay no fee this screen reads. A step that keeps the token is no exchange, so it
// counts as a fee step. Extra bytes do not stop a fee from being paid, so they do not hide it. Undefined when a fee
// step does not decode, which includes any call other than forwardERC20Fees.
function feesOf(contracts: BridgeContracts, chainId: number, steps: readonly Step[]): BridgeFee[] | undefined {
  const feeSteps = steps.filter(
    (s) => s.callData.startsWith(FEE_SELECTOR) || isAddressEqual(s.sendingAssetId, s.receivingAssetId)
  );
  try {
    return feeSteps.flatMap(({ callData }) => {
      const [token, distributions] = decodeFunctionData({ abi: FEE_ABI, data: callData }).args;
      return distributions.map(({ amount }) => tokenAmount(contracts, chainId, token, amount));
    });
  } catch {
    return undefined;
  }
}

/**
 * The proxy pulls the token from the account, approves the diamond and calls it with the forwarded calldata and the
 * call's value. The calldata does not name the diamond: each proxy calls the one fixed in its code, which the table
 * pins next to it. The diamond then pulls from the proxy, not the account, so the call reads only when the proxy pulls
 * exactly the token and amount the forwarded call takes: anything over would stay in the proxy.
 */
function readProxyCall(contracts: BridgeContracts, call: BridgeCall): LifiSwap | LifiBridge | undefined {
  const decoded = decodeExact(PROXY_ABI, call.data);
  if (!decoded) return undefined;
  const [pulled, forwarded] =
    decoded.functionName === 'callDiamondWithEIP2612Signature'
      ? [{ token: decoded.args[0], amount: decoded.args[1] }, decoded.args[6]]
      : [decoded.args[1].permitted, decoded.args[0]];
  const read = readDiamondCall(contracts, { ...call, data: forwarded });
  if (!read) return undefined;
  // AcrossV4 pays what its swap leaves over to its caller, the proxy here, which only LI.FI can withdraw from.
  if (read.kind === 'deposit' && read.via === 'Across V4') return undefined;
  if (!isAddressEqual(read.send.token.address, pulled.token) || read.send.amount !== pulled.amount) return undefined;
  return read;
}

function readDiamondCall(contracts: BridgeContracts, call: BridgeCall): LifiSwap | LifiBridge | undefined {
  const decoded = decodeExact(LIFI_ABI, call.data);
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
      fees: feesOf(contracts, chainId, steps),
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
    fees: feesOf(contracts, chainId, steps),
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
    // The SpokePool takes a deposit no relayer has time to fill: the tokens come back only after it expires.
    if (!leavesFillWindow(across)) return undefined;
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
  const polymerFees: BridgeFee[] = [
    tokenAmount(contracts, chainId, sent, polymer.polymerTokenFee),
    { ...tokenAmount(contracts, chainId, sent, polymer.maxCCTPFee), atMost: true },
  ];
  return {
    ...base,
    fees: base.fees && [...base.fees, ...polymerFees],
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

// The call as the ABI encodes it, or undefined when its bytes say anything more: trailing data, dirty padding.
function decodeExact<const abi extends typeof LIFI_ABI | typeof PROXY_ABI>(abi: abi, data: string | undefined) {
  if (!data) return undefined;
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi, data: hex });
    return encodeFunctionData({ abi, ...call } as Parameters<typeof encodeFunctionData>[0]) === hex ? call : undefined;
  } catch {
    return undefined;
  }
}
