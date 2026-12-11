import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  isAddressEqual,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { decodeAllowanceChange } from '../allowances';
import type { BridgeChain } from './contracts';
import type { BridgeContracts } from './table';
import { callValue, tokenOf, type BridgeCall, type BridgeProvider, type Token, type Unreadable } from './view';

const APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount)']);

export type BridgeApprove = {
  kind: 'approve';
  provider: BridgeProvider;
  token: Token;
  amount: bigint;
  spender: Address;
};

export function readBridgeApprove(
  contracts: BridgeContracts,
  call: BridgeCall
): BridgeApprove | Unreadable | undefined {
  const chain = contracts.chain(call.chainId);
  const change = decodeAllowanceChange(call);
  const provider = chain && change && spenderProvider(chain, change.spender);
  if (!provider) return undefined;
  if (change.amount === undefined || !isPlainApprove(call)) return { kind: 'unreadable', what: 'approval' };

  return {
    kind: 'approve',
    provider,
    token: tokenOf(contracts, call.chainId, getAddress(call.to)),
    amount: change.amount,
    spender: getAddress(change.spender),
  };
}

function spenderProvider(chain: BridgeChain, spender: string): BridgeProvider | undefined {
  const { across, relay } = chain;
  if (!isAddress(spender, { strict: false })) return undefined;
  const lifiSpenders = chain.lifi ? [chain.lifi.diamond, chain.lifi.permit2Proxy] : [];
  if (lifiSpenders.some((address) => address && isAddressEqual(address, spender))) return 'lifi';
  const acrossSpenders = across
    ? [across.spokePool, across.periphery, across.previousPeriphery, across.prefundedStore]
    : [];
  if (acrossSpenders.some((address) => address && isAddressEqual(address, spender))) return 'across';
  const relaySpenders = relay ? [relay.depository, ...(relay.approvalProxies ?? []).map(({ proxy }) => proxy)] : [];
  if (relaySpenders.some((address) => isAddressEqual(address, spender))) return 'relay';
  return undefined;
}

function isPlainApprove({ data, value }: BridgeCall): boolean {
  if (!data || callValue(value) !== 0n) return false;
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi: APPROVE_ABI, data: hex });
    return encodeFunctionData({ abi: APPROVE_ABI, ...call }) === hex;
  } catch {
    return false;
  }
}
