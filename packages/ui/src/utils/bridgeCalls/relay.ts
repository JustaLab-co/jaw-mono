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
import { callValue, tokenAmount, type BridgeCall, type Inert, type TokenAmount, type Unreadable } from './view';

const DEPOSITORY_ABI = parseAbi([
  'function depositNative(address depositor, bytes32 id)',
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

const PROXY_ABI = parseAbi([
  'function transferAndMulticall(address[] tokens, uint256[] amounts, (address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata)',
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

/** A same-chain swap through Relay's approval proxy. What it pulls is read, and who its last call pays; not how much. */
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
  const proxies = contracts.chain(call.chainId)?.relay?.approvalProxies ?? [];
  const { to } = call;
  if (!isAddress(to, { strict: false })) return undefined;
  const pinned = proxies.find(({ proxy }) => isAddressEqual(proxy, to));
  if (!pinned) return undefined;

  const swap = decodeSwap(call.data);
  if (!swap || callValue(call.value) !== 0n) return undefined;
  const [tokens, amounts, calls, refundTo, nftRecipient] = swap.args;
  if (tokens.length !== 1 || amounts.length !== 1) return undefined;
  if (!isAddressEqual(refundTo, account) || !isAddressEqual(nftRecipient, account)) return undefined;
  const last = calls.at(-1);
  if (!last || !paysAccount(pinned.router, last, account)) return undefined;
  return { kind: 'swap', provider: 'relay', send: tokenAmount(contracts, call.chainId, tokens[0], amounts[0]) };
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
function decodeSwap(data: string | undefined) {
  if (!data) return undefined;
  const hex = data.toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi: PROXY_ABI, data: hex });
    const args = encodeFunctionData({ abi: PROXY_ABI, ...call });
    return hex.startsWith(args) && /^(?:[0-9a-f]{2})*$/.test(hex.slice(args.length)) ? call : undefined;
  } catch {
    return undefined;
  }
}
