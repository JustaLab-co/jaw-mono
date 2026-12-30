import { MAINNET_CHAINS, TESTNET_CHAINS } from '@jaw.id/core';
import {
  decodeAbiParameters,
  decodeFunctionData,
  parseAbi,
  parseAbiParameters,
  slice,
  toFunctionSelector,
  type Abi,
  type Hex,
} from 'viem';
import { DEPOSIT_ABI, STORE_ABI } from './across';
import type { AcrossSignedOrder } from './acrossAttestation';
import { PROXY_ABI as LIFI_PROXY_ABI } from './lifi';
import { DEPOSITORY_ABI, PROXY_ABI, ROUTER_ABI } from './relay';
import { relayOrderRoute } from './relayOrder';
import type { BridgeContracts } from './table';
import type { BridgeCall } from './view';

const SAME_KIND = 'Use networks of the same kind.';

// The other deposits of the SpokePool, read only for their destination.
const ACROSS_DEPOSITS = [
  ...DEPOSIT_ABI,
  ...parseAbi([
    'function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
    'function depositNow(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 fillDeadlineOffset, uint32 exclusivityParameter, bytes message)',
    'function unsafeDeposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint256 depositNonce, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
  ]),
] as const;
// Every LI.FI bridge takes this struct first, whatever the facet.
const LIFI_BRIDGE = parseAbiParameters([
  'BridgeData bridgeData',
  'struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }',
]);
// The SpokePool runs its own calls from a multicall.
const POOL_MULTICALL = parseAbi(['function multicall(bytes[] data)']);
const RELAY_FORWARD = [...PROXY_ABI, ...ROUTER_ABI] as const;
const PROXY_SELECTOR = toFunctionSelector(PROXY_ABI[0]);
// What one request can open, in characters of calldata. A real one needs under a tenth of it.
const MAX_OPENED = 4_000_000;

type Route = { origin: number; destination: number; refunds: number[] };
type Orders = { across: AcrossSignedOrder | null; relay: ReturnType<typeof relayOrderRoute> };
/** Charges the opening of a call, before it is decoded. False when the request has no room for it. */
type Charge = (data: string | undefined, entries: number) => boolean;

/**
 * Why the request cannot be confirmed: the first bridge in it that mixes a real and a test network.
 * It reads only the networks, so a bridge whose terms the screen cannot show counts too, and it needs
 * no account. A network core does not list is not a proven mix.
 */
export function mixedRefusal(
  contracts: BridgeContracts,
  calls: readonly BridgeCall[],
  relayCapability?: unknown,
  acrossOrder: AcrossSignedOrder | null = null
): string | undefined {
  const orders = { across: acrossOrder, relay: relayOrderRoute(contracts, relayCapability) };
  let left = MAX_OPENED;
  const charge: Charge = (data, entries) => {
    // Every entry can point at the same bytes, so each one may cost the whole call.
    const length = String(data).length;
    const cost = (entries + 1) * length;
    // The decoder shifts data with half a byte, so its entries are not the ones counted.
    if (length % 2 !== 0 || !(cost <= left)) return false;
    left -= cost;
    return true;
  };
  const refusalOf = (call: BridgeCall): string | undefined => {
    const route = routeOf(contracts, call, orders);
    const reason = route && mixIn(contracts, route);
    return reason ?? firstOf(forwarded(contracts, call, charge), refusalOf);
  };
  return firstOf(calls, refusalOf);
}

function firstOf<T>(items: readonly T[], read: (item: T) => string | undefined): string | undefined {
  for (const item of items) {
    const found = read(item);
    if (found) return found;
  }
  return undefined;
}

/** The calls that a bridge contract of the table runs for this one. */
function forwarded(contracts: BridgeContracts, call: BridgeCall, charge: Charge): BridgeCall[] {
  const { across, relay, lifi } = contracts.chain(call.chainId) ?? {};
  if (lifi && isTo(call, lifi.permit2Proxy)) {
    if (!charge(call.data, 1)) return [];
    const proxied = decode(LIFI_PROXY_ABI, call.data);
    const data = proxied?.functionName === 'callDiamondWithPermit2' ? proxied.args[0] : proxied?.args[6];
    return [{ ...call, to: lifi.diamond, data }];
  }
  if (isTo(call, across?.spokePool)) {
    if (!charge(call.data, entriesAt(call.data, 0))) return [];
    return (decode(POOL_MULTICALL, call.data)?.args[0] ?? []).map((data) => ({ ...call, data }));
  }
  if (
    isTo(call, ...(relay?.erc20Routers ?? []), ...(relay?.approvalProxies ?? []).flatMap((p) => [p.proxy, p.router]))
  ) {
    const isProxy = call.data?.toLowerCase().startsWith(PROXY_SELECTOR);
    if (!charge(call.data, entriesAt(call.data, isProxy ? 2 : 0))) return [];
    const run = decode(RELAY_FORWARD, call.data);
    const calls = run?.functionName === 'multicall' ? run.args[0] : (run?.args[2] ?? []);
    return calls.map(({ target, callData }) => ({ chainId: call.chainId, to: target, data: callData }));
  }
  return [];
}

/** The length that an array argument declares, or NaN when the data ends before it. */
function entriesAt(data: string | undefined, argument: number): number {
  const word = (byte: number) => Number(`0x${data?.slice(10 + byte * 2, 74 + byte * 2)}`);
  return word(word(argument * 32));
}

function routeOf(contracts: BridgeContracts, call: BridgeCall, orders: Orders): Route | undefined {
  const { across, relay, lifi } = contracts.chain(call.chainId) ?? {};
  const origin = call.chainId;
  if (isTo(call, across?.prefundedStore)) {
    const order = orders.across;
    if (!order || decode(STORE_ABI, call.data)?.args[0] !== order.orderId) return undefined;
    return { origin, destination: order.destinationChainId, refunds: order.refundChainIds };
  }
  let destination: number | undefined;
  if (isTo(call, lifi?.diamond)) {
    destination = lifiDestination(call.data);
  } else if (isTo(call, across?.spokePool, across?.periphery, across?.previousPeriphery)) {
    destination = acrossDestination(call.data);
  } else if (isTo(call, relay?.depository)) {
    const order = orders.relay;
    if (order && decode(DEPOSITORY_ABI, call.data)?.args.at(-1) === order.id) destination = order.destination;
  }
  return destination === undefined ? undefined : { origin, destination, refunds: [] };
}

function acrossDestination(data: string | undefined): number | undefined {
  const deposit = decode(ACROSS_DEPOSITS, data);
  if (!deposit) return undefined;
  if (deposit.functionName === 'swapAndBridge') return Number(deposit.args[0].depositData.destinationChainId);
  if (deposit.functionName === 'depositNative') return Number(deposit.args[7]);
  return Number(deposit.args[6]);
}

function lifiDestination(data: string | undefined): number | undefined {
  try {
    return Number(decodeAbiParameters(LIFI_BRIDGE, slice(data as Hex, 4))[0].destinationChainId);
  } catch {
    return undefined;
  }
}

const isTo = (call: BridgeCall, ...addresses: (string | undefined)[]) =>
  addresses.some((address) => address?.toLowerCase() === String(call.to).toLowerCase());

// Looser than the readers on purpose: bytes after the arguments do not hide the destination.
function decode<const abi extends Abi>(abi: abi, data: string | undefined) {
  try {
    return decodeFunctionData({ abi, data: data?.toLowerCase() as Hex });
  } catch {
    return undefined;
  }
}

function mixIn(contracts: BridgeContracts, { origin, destination, refunds }: Route): string | undefined {
  const name = (chainId: number) => chainName(contracts, chainId);
  if (mixed(origin, destination)) {
    return `This bridge mixes a real network and a test network: ${name(origin)} and ${name(destination)}. ${SAME_KIND}`;
  }
  const refund = refunds.find((chainId) => mixed(origin, chainId));
  if (refund === undefined) return undefined;
  const kind = kindOf(refund) === 'test' ? 'a test network' : 'a real network';
  return `This bridge from ${name(origin)} to ${name(destination)} refunds on ${name(refund)}, ${kind}. ${SAME_KIND}`;
}

function mixed(a: number, b: number): boolean {
  const kinds = [kindOf(a), kindOf(b)];
  return kinds.includes('real') && kinds.includes('test');
}

function kindOf(chainId: number): 'real' | 'test' | undefined {
  if (MAINNET_CHAINS.some(({ id }) => id === chainId)) return 'real';
  if (TESTNET_CHAINS.some(({ id }) => id === chainId)) return 'test';
  return undefined;
}

function chainName(contracts: BridgeContracts, chainId: number): string {
  const listed = [...MAINNET_CHAINS, ...TESTNET_CHAINS].find(({ id }) => id === chainId);
  return contracts.chain(chainId)?.name ?? listed?.name ?? `chain ${chainId}`;
}
