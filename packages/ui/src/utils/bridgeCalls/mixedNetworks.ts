import { MAINNET_CHAINS, TESTNET_CHAINS } from '@jaw.id/core';
import { decodeAbiParameters, decodeFunctionData, parseAbi, parseAbiParameters, slice, type Abi, type Hex } from 'viem';
import { DEPOSIT_ABI, STORE_ABI } from './across';
import type { AcrossSignedOrder } from './acrossAttestation';
import { PROXY_ABI as LIFI_PROXY_ABI } from './lifi';
import { DEPOSITORY_ABI, PROXY_ABI, ROUTER_ABI } from './relay';
import { relayOrderDestination } from './relayOrder';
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

type Route = { origin: number; destination: number; refunds: number[] };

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
  for (const call of calls.flatMap((call) => withForwarded(contracts, call))) {
    const route = routeOf(contracts, call, relayCapability, acrossOrder);
    const reason = route && mixIn(contracts, route);
    if (reason) return reason;
  }
  return undefined;
}

/** The call and the ones that a bridge contract of the table runs for it. */
function withForwarded(contracts: BridgeContracts, call: BridgeCall): BridgeCall[] {
  const { across, relay, lifi } = contracts.chain(call.chainId) ?? {};
  let inner: BridgeCall[] = [];
  if (lifi && isTo(call, lifi.permit2Proxy)) {
    const proxied = decode(LIFI_PROXY_ABI, call.data);
    const data = proxied?.functionName === 'callDiamondWithPermit2' ? proxied.args[0] : proxied?.args[6];
    inner = [{ ...call, to: lifi.diamond, data }];
  } else if (isTo(call, across?.spokePool)) {
    inner = (decode(POOL_MULTICALL, call.data)?.args[0] ?? []).map((data) => ({ ...call, data }));
  } else if (
    isTo(call, ...(relay?.erc20Routers ?? []), ...(relay?.approvalProxies ?? []).flatMap((p) => [p.proxy, p.router]))
  ) {
    const run = decode(RELAY_FORWARD, call.data);
    const calls = run?.functionName === 'multicall' ? run.args[0] : (run?.args[2] ?? []);
    inner = calls.map(({ target, callData }) => ({ chainId: call.chainId, to: target, data: callData }));
  }
  return [call, ...inner.flatMap((next) => withForwarded(contracts, next))];
}

function routeOf(
  contracts: BridgeContracts,
  call: BridgeCall,
  relayCapability: unknown,
  acrossOrder: AcrossSignedOrder | null
): Route | undefined {
  const { across, relay, lifi } = contracts.chain(call.chainId) ?? {};
  const origin = call.chainId;
  if (isTo(call, across?.prefundedStore)) {
    if (!acrossOrder || decode(STORE_ABI, call.data)?.args[0] !== acrossOrder.orderId) return undefined;
    return { origin, destination: acrossOrder.destinationChainId, refunds: acrossOrder.refundChainIds };
  }
  let destination: number | undefined;
  if (isTo(call, lifi?.diamond)) {
    destination = lifiDestination(call.data);
  } else if (isTo(call, across?.spokePool, across?.periphery, across?.previousPeriphery)) {
    destination = acrossDestination(call.data);
  } else if (isTo(call, relay?.depository)) {
    const orderId = decode(DEPOSITORY_ABI, call.data)?.args.at(-1) as Hex | undefined;
    destination = orderId && relayOrderDestination(contracts, relayCapability, orderId);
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
