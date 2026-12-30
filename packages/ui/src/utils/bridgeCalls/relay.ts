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
import { snapshotContracts, type BridgeContracts } from './table';
import { callValue, tokenAmount, type BridgeCall, type Inert, type TokenAmount, type Unreadable } from './view';

const DEPOSITORY_ABI = parseAbi([
  'function depositNative(address depositor, bytes32 id)',
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

const PROXY_ABI = parseAbi([
  'function transferAndMulticall(address[] tokens, uint256[] amounts, (address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata)',
]);

const ROUTER_ABI = parseAbi([
  'function multicall((address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata)',
]);

// How Relay's router pays a same-chain swap's output out, as the last call of its quotes.
const PAYOUT_ABI = parseAbi([
  'function cleanupNative(uint256 amount, address recipient, bytes metadata)',
  'function cleanupErc20s(address[] tokens, address[] recipients, uint256[] amounts, bytes metadata)',
]);

type InnerCall = { target: Address; allowFailure: boolean; value: bigint; callData: Hex };

export type RelayDeposit = { kind: 'deposit'; provider: 'relay'; send: TokenAmount; depositor: Address; orderId: Hex };

export function readRelayCall(
  contracts: BridgeContracts,
  call: BridgeCall
): RelayDeposit | Inert | Unreadable | undefined {
  const depository = contracts.chain(call.chainId)?.relay?.depository;
  if (!depository || !isAddress(call.to, { strict: false }) || !isAddressEqual(call.to, depository)) return undefined;
  return depositOf(contracts, call) ?? { kind: 'unreadable', what: 'deposit' };
}

/** A same-chain swap through Relay's approval proxy or router. What it sends is read, and who its last call pays; not how much. */
export type RelaySwap = { kind: 'swap'; provider: 'relay'; send: TokenAmount };

/**
 * The proxy pulls exactly `tokens` and `amounts` from the account into Relay's router, which runs
 * the inner calls with only those funds and returns only leftover native token to `refundTo`.
 * Only the same-chain shape is read: one token, no value, refundTo and nftRecipient both the
 * account, and a last inner call in which the proxy's own router pays this account. The inner calls before
 * it are not read, so the summary claims nothing about them or about the amount paid. Any other
 * call to the proxy is left to the generic review screen.
 */
export function readRelaySwap(contracts: BridgeContracts, call: BridgeCall, account: Address): RelaySwap | undefined {
  const { to } = call;
  if (!isAddress(to, { strict: false })) return undefined;
  return proxySwap(contracts, call, to, account) ?? routerSwap(contracts, call, to, account);
}

/** Whether the call goes to a Relay proxy or router of its chain, in the build or the table in use. */
export function callsRelaySwap(contracts: BridgeContracts, { chainId, to }: BridgeCall): boolean {
  if (!isAddress(to, { strict: false })) return false;
  const relays = [contracts, snapshotContracts()].flatMap((table) => table.chain(chainId)?.relay ?? []);
  const targets = relays.flatMap(({ erc20Routers, approvalProxies = [] }) => [
    ...erc20Routers,
    ...approvalProxies.map(({ proxy }) => proxy),
  ]);
  return targets.some((target) => isAddressEqual(target, to));
}

function proxySwap(contracts: BridgeContracts, call: BridgeCall, to: Address, account: Address): RelaySwap | undefined {
  const proxies = contracts.chain(call.chainId)?.relay?.approvalProxies ?? [];
  const pinned = proxies.find(({ proxy }) => isAddressEqual(proxy, to));
  if (!pinned) return undefined;

  const swap = decodeQuoted(PROXY_ABI, call.data);
  if (!swap || callValue(call.value) !== 0n) return undefined;
  const [tokens, amounts, calls, refundTo, nftRecipient] = swap.args;
  if (tokens.length !== 1 || amounts.length !== 1) return undefined;
  if (!isAddressEqual(refundTo, account) || !isAddressEqual(nftRecipient, account)) return undefined;
  const last = calls.at(-1);
  if (!last || !paysAccount(pinned.router, last, account)) return undefined;
  return { kind: 'swap', provider: 'relay', send: tokenAmount(contracts, call.chainId, tokens[0], amounts[0]) };
}

/**
 * A swap out of the native coin is one call to the router with the coin as its value. The router runs the inner
 * calls and refunds leftover coin to refundTo, or to the caller when it is zero (RelayRouter.cleanupNative). Read
 * like the proxy: refundTo and nftRecipient the account or zero, and a last inner call in which this router pays
 * this account. Only the build's routers count, as with the proxies.
 */
function routerSwap(
  contracts: BridgeContracts,
  call: BridgeCall,
  to: Address,
  account: Address
): RelaySwap | undefined {
  const routers = snapshotContracts().chain(call.chainId)?.relay?.erc20Routers ?? [];
  const router = routers.find((router) => isAddressEqual(router, to));
  if (!router) return undefined;

  const value = callValue(call.value);
  const multicall = decodeQuoted(ROUTER_ABI, call.data);
  if (!multicall || !value) return undefined;
  const [calls, refundTo, nftRecipient] = multicall.args;
  const ours = (address: Address) => address === zeroAddress || isAddressEqual(address, account);
  if (!ours(refundTo) || !ours(nftRecipient)) return undefined;
  const last = calls.at(-1);
  if (!last || !paysAccount(router, last, account)) return undefined;
  return { kind: 'swap', provider: 'relay', send: tokenAmount(contracts, call.chainId, zeroAddress, value) };
}

// The router named is the proxy's own: only it holds what the swap bought.
function paysAccount(router: Address, call: InnerCall, account: Address): boolean {
  if (call.allowFailure || call.value !== 0n || !isAddressEqual(router, call.target)) return false;
  const payout = decodePayout(call.callData);
  if (!payout) return false;
  if (payout.functionName === 'cleanupNative') return isAddressEqual(payout.args[1], account);
  const recipients = payout.args[1];
  return recipients.length > 0 && recipients.every((recipient) => isAddressEqual(recipient, account));
}

function depositOf(contracts: BridgeContracts, call: BridgeCall): RelayDeposit | Inert | undefined {
  const deposit = decodeExact(call.data);
  const value = callValue(call.value);
  if (!deposit || value === undefined) return undefined;

  if (deposit.functionName === 'depositNative') {
    const [depositor, orderId] = deposit.args;
    // The depository only records a deposit of zero (RelayDepository.depositNative).
    if (value === 0n) return { kind: 'inert' };
    return {
      kind: 'deposit',
      provider: 'relay',
      send: tokenAmount(contracts, call.chainId, zeroAddress, value),
      depositor,
      orderId,
    };
  }

  const [depositor, token, amount, orderId] = deposit.args;
  if (value !== 0n || token === zeroAddress) return undefined;
  return {
    kind: 'deposit',
    provider: 'relay',
    send: tokenAmount(contracts, call.chainId, token, amount),
    depositor,
    orderId,
  };
}

function decodeExact(data: string | undefined) {
  if (!data) return undefined;
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi: DEPOSITORY_ABI, data: hex });
    return encodeFunctionData({ abi: DEPOSITORY_ABI, ...call }) === hex ? call : undefined;
  } catch {
    return undefined;
  }
}

function decodePayout(data: Hex) {
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi: PAYOUT_ABI, data: hex });
    return encodeFunctionData({ abi: PAYOUT_ABI, ...call }) === hex ? call : undefined;
  } catch {
    return undefined;
  }
}

// Relay appends the quote's request id after the arguments, which Solidity ignores.
function decodeQuoted<const abi extends typeof PROXY_ABI | typeof ROUTER_ABI>(abi: abi, data: string | undefined) {
  if (!data) return undefined;
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi, data: hex });
    const args = encodeFunctionData({ abi, ...call } as Parameters<typeof encodeFunctionData>[0]);
    return hex.startsWith(args) && /^(?:[0-9a-f]{2})*$/.test(hex.slice(args.length)) ? call : undefined;
  } catch {
    return undefined;
  }
}
