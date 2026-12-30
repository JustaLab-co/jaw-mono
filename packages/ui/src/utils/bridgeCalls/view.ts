import { getAddress, isAddressEqual, zeroAddress, type Address } from 'viem';
import type { BridgeChain, BridgeToken } from './contracts';
import { readKey, snapshotContracts, type BridgeContracts } from './table';

export type BridgeProvider = 'across' | 'relay' | 'lifi';

export type BridgeCall = { chainId: number; to: string; data?: string; value?: string };

export type Unreadable = { kind: 'unreadable'; what: 'deposit' | 'approval' | 'LI.FI call' };

/** A call to a pinned bridge contract that moves nothing: it can only revert, or it deposits zero. */
export type Inert = { kind: 'inert' };

/**
 * Pinned in the table (`known`), read from the token itself (`unverified`, its own word and not
 * to be trusted), or not read at all.
 */
export type Token =
  | { address: Address; known: true; symbol: string; decimals: number }
  | { address: Address; known: false; unverified: true; symbol: string; decimals: number }
  | { address: Address; known: false; unverified?: undefined };
export type TokenRef = { chainId: number; address: Address };
export type TokenAmount = { chainId: number; amount: bigint; token: Token };

/** What arrives: at least this amount. */
export type Received = { kind: 'minimum'; amount: TokenAmount };

export function pinnedToken(contracts: BridgeContracts, chainId: number, address: string): BridgeToken | undefined {
  return contracts.chain(chainId)?.tokens[getAddress(address)];
}

/**
 * Whether the address is one of the chain's bridge contracts, in the given table or in the build's own: a
 * contract the live table replaced is still a bridge. A Relay solver is a wallet, not a contract.
 */
export function isBridgeContract(contracts: BridgeContracts, chainId: number, address: Address): boolean {
  return [contracts, snapshotContracts()].some((table) =>
    contractsOf(table.chain(chainId)).some((entry) => entry !== undefined && isAddressEqual(entry, address))
  );
}

const contractsOf = ({ across, relay, lifi }: Partial<BridgeChain> = {}) => [
  across?.spokePool,
  across?.periphery,
  across?.previousPeriphery,
  across?.prefundedStore,
  across?.multicallHandler,
  across?.lifiDiamond,
  relay?.depository,
  ...(relay?.erc20Routers ?? []),
  ...(relay?.approvalProxies ?? []).map(({ proxy }) => proxy),
  lifi?.diamond,
  lifi?.permit2Proxy,
];

// Compared as displayed: case, spaces and invisible characters do not tell two symbols apart.
// Letters from another script that look alike still do.
const asShown = (symbol: string) =>
  symbol
    .normalize('NFKC')
    .replace(/[\p{C}\s]/gu, '')
    .toUpperCase();

/** Whether a symbol reads as that of a token the table pins on the chain, or of its native coin. */
export function pinnedSymbol(contracts: BridgeContracts, chainId: number, symbol: string): boolean {
  const chain = contracts.chain(chainId);
  if (!chain) return false;
  const wanted = asShown(symbol);
  return [chain.nativeSymbol, ...Object.values(chain.tokens).map((t) => t.symbol)].some(
    (pinned) => asShown(pinned) === wanted
  );
}

export function tokenOf(contracts: BridgeContracts, chainId: number, address: Address): Token {
  if (address === zeroAddress) {
    return { address, known: true, symbol: contracts.chain(chainId)!.nativeSymbol, decimals: 18 };
  }
  const pinned = pinnedToken(contracts, chainId, address);
  if (pinned) return { address, known: true, ...pinned };
  const read = contracts.reads.get(readKey(chainId, address));
  return read ? { address, known: false, unverified: true, ...read } : { address, known: false };
}

/** The ERC-20s in these amounts that are neither pinned nor read yet. */
export const unreadRefs = (amounts: (TokenAmount | undefined)[]): TokenRef[] =>
  amounts.flatMap((a) =>
    a && !a.token.known && !a.token.unverified ? [{ chainId: a.chainId, address: a.token.address }] : []
  );

export const tokenAmount = (
  contracts: BridgeContracts,
  chainId: number,
  address: Address,
  amount: bigint
): TokenAmount => ({
  chainId,
  amount,
  token: tokenOf(contracts, chainId, address),
});

const MAX_CAPABILITY_CHARS = 32_768;

export function unreadableCapability(capability: unknown): boolean {
  try {
    return (JSON.stringify(capability) ?? '').length > MAX_CAPABILITY_CHARS;
  } catch {
    return true;
  }
}

export function callValue(value: string | undefined): bigint | undefined {
  try {
    return BigInt(value || 0);
  } catch {
    return undefined;
  }
}
