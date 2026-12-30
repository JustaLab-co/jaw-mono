import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hexToBytes,
  isAddress,
  isAddressEqual,
  pad,
  parseAbi,
  parseAbiParameters,
  size,
  slice,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { JAW_FEE_RECIPIENT, type AcrossContracts } from './contracts';
import { readLifiCall } from './lifi';
import type { BridgeContracts } from './table';
import {
  callValue,
  isBridgeContract,
  pinnedToken,
  tokenAmount,
  type BridgeCall,
  type Inert,
  type Received,
  type TokenAmount,
  type Unreadable,
} from './view';

const DEPOSIT_ABI = parseAbi([
  'function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
  'function depositNative(address spokePool, address depositor, bytes32 recipient, address inputToken, uint256 inputAmount, bytes32 outputToken, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
  'struct Fees { uint256 amount; address recipient; }',
  'struct BaseDepositData { address inputToken; bytes32 outputToken; uint256 outputAmount; address depositor; bytes32 recipient; uint256 destinationChainId; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }',
  'struct SwapAndDepositData { Fees submissionFees; BaseDepositData depositData; address swapToken; address exchange; uint8 transferType; uint256 swapTokenAmount; uint256 minExpectedInputTokenAmount; bytes routerCalldata; bool enableProportionalAdjustment; address spokePool; uint256 nonce; }',
  'function swapAndBridge(SwapAndDepositData swapAndDepositData)',
]);
const HANDLER_ABI = parseAbi([
  'function drainLeftoverTokens(address token, address destination)',
  'function makeCallWithBalance(address target, bytes callData, uint256 value, (address token, uint256 offset)[] replacement)',
]);
const LIFI_ABI = parseAbi([
  'struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }',
  'function swapTokensSingleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData swapData)',
]);
const EMITTER_ABI = parseAbi(['function emitData(bytes data)']);
const STORE_ABI = parseAbi(['function store(bytes32 orderId, address token, uint256 amount)']);
const ROUTER_ABI = parseAbi([
  'function execute(bytes commands, bytes[] inputs)',
  'function execute(bytes commands, bytes[] inputs, uint256 deadline)',
]);
// UniversalRouter inputs for V3_SWAP_EXACT_IN (0x00), V2_SWAP_EXACT_IN (0x08) and V4_SWAP (0x10).
const V3_SWAP = parseAbiParameters(
  'address recipient, uint256 amountIn, uint256 amountOutMin, bytes path, bool payerIsUser'
);
const V2_SWAP = parseAbiParameters(
  'address recipient, uint256 amountIn, uint256 amountOutMin, address[] path, bool payerIsUser'
);
const V4_SWAP = parseAbiParameters('bytes actions, bytes[] params');
// Uniswap v4 actions SWAP_EXACT_IN (0x07), SETTLE (0x0b) and TAKE (0x0e), in the only order read.
const V4_ACTIONS = '0x070b0e';
const V4_EXACT_IN = parseAbiParameters(
  '(address currencyIn, (address intermediateCurrency, uint24 fee, int24 tickSpacing, address hooks, bytes hookData)[] path, uint256[] maxHopSlippage, uint128 amountIn, uint128 amountOutMinimum)'
);
const V4_SETTLE = parseAbiParameters('address currency, uint256 amount, bool payerIsUser');
const V4_TAKE = parseAbiParameters('address currency, address recipient, uint256 amount');
const INSTRUCTIONS = parseAbiParameters(
  '((address target, bytes callData, uint256 value)[] calls, address fallbackRecipient)'
);
const WITHDRAW_ALL = encodeFunctionData({
  abi: parseAbi(['function withdraw(uint256 wad)']),
  functionName: 'withdraw',
  args: [0n],
});
// The periphery takes a fillDeadline of up to a year as an offset from the block the deposit lands
// in, so the date the screen shows would not be the deadline. It takes a quoteTimestamp of up to a
// year as an age back from that block, so no deadline can be checked against it. Across quotes send
// timestamps.
export const MAX_RELATIVE_TIME_SECONDS = 31_536_000;
// A SpokePool takes a deposit up to depositQuoteTimeBuffer after its quote time and puts no floor
// on the fill deadline, so a deadline closer to the quote than that can be past when it lands.
const DEPOSIT_QUOTE_TIME_BUFFER = 3600;
// The least time any relayer, not only an exclusive one, has to fill a deposit that reads.
const MIN_FILL_WINDOW = 600;
// Solidity ignores calldata after the arguments, where Across and other front ends append their tags.
const WHOLE_BYTES = /^(?:[0-9a-f]{2})*$/;
const EVM_WORD = /^0x0{24}[0-9a-f]{40}$/;

export type AcrossFee = { amount: TokenAmount; recipient: Address; jaw: boolean };

export type AcrossDeposit = {
  kind: 'deposit';
  provider: 'across';
  send: TokenAmount;
  destinationChainId: number;
  recipient: Address;
  receive: Received;
  fee?: AcrossFee;
  refundTo: Address;
  fillDeadline: number;
};

/** An Across API v1 deposit: the destination, recipient and output live in the order, not in the call. */
export type AcrossOrder = { kind: 'order'; provider: 'across'; send: TokenAmount; orderId: Hex };

type Call = { target: Address; callData: Hex; value: bigint };
type Program = { calls: readonly Call[]; fallbackRecipient: Address };
type Fee = { recipient: Address; amount: bigint };
type Payout = { recipient: Address; received: Address; fee?: Fee; minimum?: bigint };
type Fields = {
  depositor: Address;
  recipient: Address;
  sendToken: Address;
  sendAmount: bigint;
  outputToken: Address;
  outputAmount: bigint;
  destinationChainId: number;
  fillDeadline: number;
  message: Hex;
};

/** A table entry the call needs. Without it the call is unreadable. */
function required<T>(entry: T | undefined): T {
  if (entry === undefined) throw new Error('not in the table');
  return entry;
}

const UNREADABLE: Unreadable = { kind: 'unreadable', what: 'deposit' };

/**
 * Undefined when the call is not to a pinned Across contract; inert when it can only revert; unreadable
 * when it breaks a rule.
 */
export function readAcrossCall(
  contracts: BridgeContracts,
  call: BridgeCall
): AcrossDeposit | Inert | Unreadable | undefined {
  const across = contracts.chain(call.chainId)?.across;
  if (!across || !isAddress(call.to, { strict: false })) return undefined;
  const toPool = isAddressEqual(call.to, across.spokePool);
  const toPeriphery =
    isAddressEqual(call.to, across.periphery) ||
    (across.previousPeriphery !== undefined && isAddressEqual(call.to, across.previousPeriphery));
  if (!toPool && !toPeriphery) return undefined;
  try {
    if (toPool && revertsOnPool(call, across)) return { kind: 'inert' };
    const fields = fieldsOf(contracts, call, across, toPool);
    return (fields && depositOf(contracts, call.chainId, fields)) ?? UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

/** Undefined when the call is not to the pinned prefunded store; unreadable when it breaks a rule. */
export function readAcrossStore(contracts: BridgeContracts, call: BridgeCall): AcrossOrder | Unreadable | undefined {
  const store = contracts.chain(call.chainId)?.across?.prefundedStore;
  if (!store || !isAddress(call.to, { strict: false }) || !isAddressEqual(call.to, store)) return undefined;
  return orderOf(contracts, call) ?? UNREADABLE;
}

// A native deposit stores token zero and amount 0 and sends the amount as value; an ERC-20 one sends no value.
function orderOf(contracts: BridgeContracts, call: BridgeCall): AcrossOrder | undefined {
  const decoded = decodeStore(call.data);
  if (!decoded) return undefined;
  const [orderId, token, amount] = decoded.args;
  const value = callValue(call.value);
  const order = (sent: bigint): AcrossOrder => ({
    kind: 'order',
    provider: 'across',
    send: tokenAmount(contracts, call.chainId, token, sent),
    orderId,
  });
  if (token === zeroAddress) return amount === 0n && value ? order(value) : undefined;
  return value === 0n && amount > 0n ? order(amount) : undefined;
}

export function decodeStore(data: string | undefined) {
  const hex = (data ?? '0x').toLowerCase() as Hex;
  try {
    const call = decodeFunctionData({ abi: STORE_ABI, data: hex });
    return encodeFunctionData({ abi: STORE_ABI, ...call }) === hex ? call : undefined;
  } catch {
    return undefined;
  }
}

// The SpokePool has no depositNative or swapAndBridge, and its deposit takes a value only as the
// whole input amount in its wrapped native token (SpokePool._depositV3). Any other selector fails to
// decode and stays unreadable, and so does a value when the table pins no wrapped native token.
function revertsOnPool(call: BridgeCall, across: AcrossContracts): boolean {
  const decoded = decodeFunctionData({ abi: DEPOSIT_ABI, data: (call.data ?? '0x').toLowerCase() as Hex });
  if (decoded.functionName !== 'deposit') return true;
  const { 2: inputToken, 4: inputAmount } = decoded.args;
  const value = BigInt(call.value ?? 0);
  if (value === 0n || !across.wrappedNative) return false;
  return !wrapsValue(inputToken, inputAmount, value, across.wrappedNative);
}

const wrapsValue = (inputToken: Hex, inputAmount: bigint, value: bigint, wrapped: Address) =>
  value === inputAmount && inputToken === pad(wrapped, { size: 32 }).toLowerCase();

function fieldsOf(
  contracts: BridgeContracts,
  call: BridgeCall,
  origin: AcrossContracts,
  toPool: boolean
): Fields | undefined {
  if (!call.data) return undefined;
  const data = call.data.toLowerCase() as Hex;
  const decoded = decodeFunctionData({ abi: DEPOSIT_ABI, data });
  const payload = encodeFunctionData({ abi: DEPOSIT_ABI, ...decoded });
  if (!data.startsWith(payload) || !WHOLE_BYTES.test(data.slice(payload.length))) return undefined;
  const value = BigInt(call.value ?? 0);

  if (decoded.functionName === 'deposit') {
    if (!toPool) return undefined;
    const [depositor, recipient, inputToken, outputToken, inputAmount, outputAmount, destinationChainId] = decoded.args;
    const { 8: quoteTimestamp, 9: fillDeadline, 10: exclusivityParameter, 11: message } = decoded.args;
    if (!leavesFillWindow({ quoteTimestamp, fillDeadline, exclusivityParameter })) return undefined;
    const native = value !== 0n;
    if (native && !wrapsValue(inputToken, inputAmount, value, required(origin.wrappedNative))) return undefined;
    return {
      depositor: addressOf(depositor),
      recipient: addressOf(recipient),
      sendToken: native ? zeroAddress : tokenWord(inputToken),
      sendAmount: inputAmount,
      outputToken: tokenWord(outputToken),
      outputAmount,
      destinationChainId: Number(destinationChainId),
      fillDeadline,
      message,
    };
  }
  if (toPool) return undefined;

  if (decoded.functionName === 'depositNative') {
    const [spokePool, depositor, recipient, inputToken, inputAmount, outputToken, outputAmount, destinationChainId] =
      decoded.args;
    const { 9: quoteTimestamp, 10: fillDeadline, 11: exclusivityParameter, 12: message } = decoded.args;
    if (!isAddressEqual(spokePool, origin.spokePool) || value !== inputAmount) return undefined;
    if (!isAddressEqual(inputToken, required(origin.wrappedNative))) return undefined;
    if (!isPeripheryDeadline({ quoteTimestamp, fillDeadline, exclusivityParameter })) return undefined;
    return {
      depositor: getAddress(depositor),
      recipient: addressOf(recipient),
      sendToken: zeroAddress,
      sendAmount: inputAmount,
      outputToken: tokenWord(outputToken),
      outputAmount,
      destinationChainId: Number(destinationChainId),
      fillDeadline,
      message,
    };
  }

  const [
    {
      submissionFees,
      depositData,
      swapToken,
      swapTokenAmount,
      minExpectedInputTokenAmount,
      spokePool,
      exchange,
      routerCalldata,
    },
  ] = decoded.args;
  if (!isPlainExchange(contracts, call.chainId, exchange, routerCalldata)) return undefined;
  if (!isAddressEqual(spokePool, origin.spokePool) || submissionFees.amount !== 0n) return undefined;
  if (!isPeripheryDeadline(depositData)) return undefined;
  // The periphery deposits whatever the exchange returns and only checks it against
  // minExpectedInputTokenAmount, so that floor must cover the output the screen shows.
  if (!floorCoversOutput(contracts, call.chainId, depositData, minExpectedInputTokenAmount)) return undefined;
  const native = value !== 0n;
  if (native && (value !== swapTokenAmount || !isAddressEqual(swapToken, required(origin.wrappedNative)))) {
    return undefined;
  }
  return {
    depositor: getAddress(depositData.depositor),
    recipient: addressOf(depositData.recipient),
    sendToken: native ? zeroAddress : getAddress(swapToken),
    sendAmount: swapTokenAmount,
    outputToken: tokenWord(depositData.outputToken),
    outputAmount: depositData.outputAmount,
    destinationChainId: Number(depositData.destinationChainId),
    fillDeadline: depositData.fillDeadline,
    message: depositData.message,
  };
}

// Across quotes swap through LI.FI's diamond too, so there the call must read as a same-chain swap.
function isPlainExchange(contracts: BridgeContracts, chainId: number, exchange: Address, data: Hex): boolean {
  const diamond = contracts.chain(chainId)?.lifi?.diamond;
  if (diamond && isAddressEqual(exchange, diamond)) {
    return readLifiCall(contracts, { chainId, to: exchange, data })?.kind === 'swap';
  }
  return !isBridgeContract(contracts, chainId, exchange);
}

type SwapDeposit = { inputToken: Address; outputToken: Hex; outputAmount: bigint; destinationChainId: bigint };

// Both tokens must be pinned as the same asset; amounts compare across their decimals.
function floorCoversOutput(contracts: BridgeContracts, chainId: number, deposit: SwapDeposit, floor: bigint): boolean {
  const input = required(pinnedToken(contracts, chainId, deposit.inputToken));
  const output = required(pinnedToken(contracts, Number(deposit.destinationChainId), tokenWord(deposit.outputToken)));
  if (input.symbol !== output.symbol) return false;
  return floor * 10n ** BigInt(output.decimals) >= deposit.outputAmount * 10n ** BigInt(input.decimals);
}

function depositOf(contracts: BridgeContracts, chainId: number, fields: Fields): AcrossDeposit | undefined {
  const { destinationChainId, outputAmount } = fields;
  const destination = contracts.chain(destinationChainId)?.across;
  const payout = destination ? payoutOf(contracts, fields, destination) : plainPayout(contracts, fields);
  if (!payout) return undefined;
  // A swap payout's minimum is in the bought token and already net of its fee.
  if (payout.minimum === undefined && payout.fee && payout.fee.amount > outputAmount) return undefined;

  const { fee, received } = payout;
  const minimum = payout.minimum ?? outputAmount - (fee?.amount ?? 0n);
  const receive: Received = { kind: 'minimum', amount: tokenAmount(contracts, destinationChainId, received, minimum) };
  return {
    kind: 'deposit',
    provider: 'across',
    send: tokenAmount(contracts, chainId, fields.sendToken, fields.sendAmount),
    destinationChainId,
    recipient: payout.recipient,
    receive,
    fee: fee && {
      amount: tokenAmount(contracts, destinationChainId, received, fee.amount),
      recipient: fee.recipient,
      jaw: isAddressEqual(fee.recipient, JAW_FEE_RECIPIENT),
    },
    refundTo: fields.depositor,
    fillDeadline: fields.fillDeadline,
  };
}

function payoutOf(
  contracts: BridgeContracts,
  { recipient, outputToken, outputAmount, destinationChainId, message }: Fields,
  across: AcrossContracts
): Payout | undefined {
  const toHandler = isAddressEqual(recipient, across.multicallHandler);
  if (message === '0x') return toHandler ? undefined : { recipient, received: outputToken };
  if (!toHandler) return undefined;
  const program = programOf(message);
  if (!program) return undefined;
  const callsBridge = (target: Address) => isBridgeContract(contracts, destinationChainId, target);
  return (
    unwrapPayout(program, outputToken, across) ??
    tokenPayout(program, outputToken, across) ??
    swapPayout(program, outputToken, outputAmount, across) ??
    lifiPayout(program, outputToken, outputAmount, across, callsBridge)
  );
}

// With no Across contracts for the destination there is no handler to read a message for, so only a
// plain deposit reads. Tokens left in a handler with no instructions are anyone's to take, so a pinned
// handler as the recipient stays unreadable, and so does a chain id the title could not show exactly.
function plainPayout(contracts: BridgeContracts, fields: Fields): Payout | undefined {
  const { recipient, outputToken, message, destinationChainId } = fields;
  if (message !== '0x' || !Number.isSafeInteger(destinationChainId)) return undefined;
  if (isPinnedHandler(contracts, recipient)) return undefined;
  return { recipient, received: outputToken };
}

export function isPinnedHandler(contracts: BridgeContracts, address: Address): boolean {
  return Object.values(contracts.chains).some(
    ({ across }) => across && isAddressEqual(across.multicallHandler, address)
  );
}

type FillTerms = { quoteTimestamp: number; fillDeadline: number; exclusivityParameter: number };

/**
 * True when the deadline is a date and any relayer keeps MIN_FILL_WINDOW to fill, wherever in the quote
 * buffer the deposit lands. Exclusivity ends at the landing time plus an exclusivityParameter of up to
 * MAX_RELATIVE_TIME_SECONDS, or at the parameter itself above that. The pool reverts a nonzero parameter
 * with no exclusive relayer, so the relayer is not read.
 */
export function leavesFillWindow({ quoteTimestamp, fillDeadline, exclusivityParameter }: FillTerms): boolean {
  const landsBy = quoteTimestamp + DEPOSIT_QUOTE_TIME_BUFFER;
  const exclusiveUntil =
    exclusivityParameter > MAX_RELATIVE_TIME_SECONDS
      ? Math.max(landsBy, exclusivityParameter)
      : landsBy + exclusivityParameter;
  return fillDeadline > MAX_RELATIVE_TIME_SECONDS && fillDeadline >= exclusiveUntil + MIN_FILL_WINDOW;
}

function isPeripheryDeadline(terms: FillTerms): boolean {
  return terms.quoteTimestamp > MAX_RELATIVE_TIME_SECONDS && leavesFillWindow(terms);
}

function addressOf(word: Hex): Address {
  if (!EVM_WORD.test(word)) throw new Error('not an EVM address');
  return getAddress(`0x${word.slice(26)}`);
}

// A zero output token lets the relayer pick what arrives.
function tokenWord(word: Hex): Address {
  const token = addressOf(word);
  if (token === zeroAddress) throw new Error('zero token');
  return token;
}

function programOf(message: Hex): Program | undefined {
  const [program] = decodeAbiParameters(INSTRUCTIONS, message);
  return encodeAbiParameters(INSTRUCTIONS, [program]) === message ? program : undefined;
}

// [fee transfer], drain to the recipient, [second drain to the same recipient], emits.
function tokenPayout({ calls, fallbackRecipient }: Program, token: Address, across: AcrossContracts) {
  if (fallbackRecipient !== zeroAddress) return undefined;
  let i = 0;
  let fee: Fee | undefined;
  if (calls[0] && isAddressEqual(calls[0].target, token)) {
    fee = feeTransfer(calls[0]);
    if (!fee) return undefined;
    i = 1;
  }
  const recipient = drainedTo(calls[i], token, across);
  if (!recipient) return undefined;
  i += drainedTo(calls[i + 1], token, across) === recipient ? 2 : 1;
  return emitsOnly(calls.slice(i), across) ? { recipient, received: token, fee } : undefined;
}

// Unwrap all WETH, [native fee], drain ETH and the WETH left to one recipient, emits.
function unwrapPayout({ calls, fallbackRecipient }: Program, weth: Address, across: AcrossContracts) {
  if (fallbackRecipient !== zeroAddress || !across.wrappedNative || !isAddressEqual(weth, across.wrappedNative)) {
    return undefined;
  }
  const unwrap = encodeFunctionData({
    abi: HANDLER_ABI,
    functionName: 'makeCallWithBalance',
    args: [weth, WITHDRAW_ALL, 0n, [{ token: weth, offset: 4n }]],
  });
  const [first, second] = calls;
  if (!first || first.value !== 0n || first.callData !== unwrap) return undefined;
  if (!isAddressEqual(first.target, across.multicallHandler)) return undefined;

  let i = 1;
  let fee: Fee | undefined;
  if (second && second.value > 0n) {
    if (second.callData !== '0x') return undefined;
    fee = { recipient: getAddress(second.target), amount: second.value };
    i = 2;
  }
  const recipient = drainedTo(calls[i], zeroAddress, across);
  if (!recipient || drainedTo(calls[i + 1], weth, across) !== recipient) return undefined;
  return emitsOnly(calls.slice(i + 2), across) ? { recipient, received: zeroAddress, fee } : undefined;
}

// Drain to the pinned router, its `execute`, [fee transfer of the bought token], drain the bought token
// [and the bridged one left], emits. The router sets the amount, so any other router could keep the
// whole bridged amount.
function swapPayout({ calls, fallbackRecipient }: Program, bridged: Address, amount: bigint, across: AcrossContracts) {
  const drained = drainedTo(calls[0], bridged, across);
  if (!drained || !calls[1] || !isAddressEqual(calls[1].target, drained)) return undefined;
  const router = required(across.swapRouter);
  if (drained !== router) return undefined;
  const after = boughtAfterSwap(calls, 2, across);
  if (!after || isAddressEqual(after.bought.token, bridged)) return undefined;
  const { bought, fee, next } = after;
  const floor = routerSwaps(calls[1], router, { from: bridged, to: bought.token, amount }, across);
  if (floor === undefined) return undefined;
  const minimum = netOfFee(floor, fee);
  if (minimum === undefined) return undefined;
  const { token, destination: recipient } = bought;
  if (fallbackRecipient !== zeroAddress && !isAddressEqual(fallbackRecipient, recipient)) return undefined;
  const i = next + (drainedTo(calls[next], bridged, across) === recipient ? 1 : 0);
  return emitsOnly(calls.slice(i), across) ? { recipient, received: token, fee, minimum } : undefined;
}

// Approve the pinned LiFi diamond, its swap of the whole bridged amount paid to the handler, [fee transfer
// of the bought token], drain the bought token and the bridged one the diamond hands back, emits. LiFi's
// allow list governs the exchange call and the diamond reverts below minAmountOut, so only that floor is
// promised, and approveTo and the exchange calldata are not read. callTo must not be a bridge contract.
function lifiPayout(
  { calls, fallbackRecipient }: Program,
  bridged: Address,
  amount: bigint,
  across: AcrossContracts,
  callsBridge: (target: Address) => boolean
) {
  const spender = approvedTo(calls[0], bridged);
  if (!spender || !calls[1] || !isAddressEqual(calls[1].target, spender)) return undefined;
  if (!isAddressEqual(spender, required(across.lifiDiamond))) return undefined;
  const swap = lifiSwap(calls[1]);
  const after = boughtAfterSwap(calls, 2, across);
  if (!swap || !after || callsBridge(swap.data.callTo)) return undefined;
  const { bought, fee, next } = after;
  if (bought.token === zeroAddress || isAddressEqual(bought.token, bridged)) return undefined;
  if (!isAddressEqual(swap.receiver, across.multicallHandler)) return undefined;
  const { sendingAssetId, receivingAssetId, fromAmount } = swap.data;
  if (!isAddressEqual(sendingAssetId, bridged) || !isAddressEqual(receivingAssetId, bought.token)) return undefined;
  if (fromAmount !== amount) return undefined;
  const { token, destination: recipient } = bought;
  if (fallbackRecipient !== zeroAddress && !isAddressEqual(fallbackRecipient, recipient)) return undefined;
  if (drainedTo(calls[next], bridged, across) !== recipient) return undefined;
  const minimum = netOfFee(swap.minAmountOut, fee);
  if (minimum === undefined) return undefined;
  return emitsOnly(calls.slice(next + 1), across) ? { recipient, received: token, fee, minimum } : undefined;
}

// The fee comes out of what the swap returns, so the recipient gets at least the floor less the fee.
// A zero floor leaves the swap without slippage protection. Nothing upstream bounds JAW's fee, so one
// above 1% of the floor is unreadable.
function netOfFee(floor: bigint, fee: Fee | undefined): bigint | undefined {
  if (floor === 0n) return undefined;
  if (!fee) return floor;
  if (fee.amount >= floor) return undefined;
  if (isAddressEqual(fee.recipient, JAW_FEE_RECIPIENT) && fee.amount * 100n > floor) return undefined;
  return floor - fee.amount;
}

// The bought token's drain, after an optional transfer of that token to the fee recipient.
function boughtAfterSwap(calls: readonly Call[], at: number, across: AcrossContracts) {
  const drain = drainOf(calls[at], across);
  if (drain) return { bought: drain, next: at + 1 };
  const fee = calls[at] && feeTransfer(calls[at]);
  const bought = fee && drainOf(calls[at + 1], across);
  if (!fee || !bought || !isAddressEqual(calls[at].target, bought.token)) return undefined;
  return { bought, fee, next: at + 2 };
}

function approvedTo(call: Call | undefined, token: Address): Address | undefined {
  if (!call || call.value !== 0n || !isAddressEqual(call.target, token)) return undefined;
  const decoded = decodeFunctionData({ abi: erc20Abi, data: call.callData });
  if (decoded.functionName !== 'approve') return undefined;
  if (encodeFunctionData({ abi: erc20Abi, ...decoded }) !== call.callData) return undefined;
  return getAddress(decoded.args[0]);
}

function lifiSwap(call: Call) {
  if (call.value !== 0n) return undefined;
  const decoded = decodeFunctionData({ abi: LIFI_ABI, data: call.callData });
  if (encodeFunctionData({ abi: LIFI_ABI, ...decoded }) !== call.callData) return undefined;
  const [, , , receiver, minAmountOut, data] = decoded.args;
  return { receiver, minAmountOut, data };
}

function feeTransfer(call: Call): Fee | undefined {
  if (call.value !== 0n) return undefined;
  const decoded = decodeFunctionData({ abi: erc20Abi, data: call.callData });
  if (decoded.functionName !== 'transfer') return undefined;
  if (encodeFunctionData({ abi: erc20Abi, ...decoded }) !== call.callData) return undefined;
  const [recipient, amount] = decoded.args;
  return { recipient: getAddress(recipient), amount };
}

function drainOf(call: Call | undefined, across: AcrossContracts) {
  if (!call || call.value !== 0n || !isAddressEqual(call.target, across.multicallHandler)) return undefined;
  const decoded = decodeFunctionData({ abi: HANDLER_ABI, data: call.callData });
  if (decoded.functionName !== 'drainLeftoverTokens') return undefined;
  if (encodeFunctionData({ abi: HANDLER_ABI, ...decoded }) !== call.callData) return undefined;
  const [token, destination] = decoded.args;
  return { token: getAddress(token), destination: getAddress(destination) };
}

function drainedTo(call: Call | undefined, token: Address, across: AcrossContracts): Address | undefined {
  const drain = drainOf(call, across);
  return drain && isAddressEqual(drain.token, token) ? drain.destination : undefined;
}

type Swap = { from: Address; to: Address; amount: bigint };

// The router pays each step to the recipient in its inputs and keeps what no step spends, where
// anyone can sweep it. So every step must swap the bridged token into the bought one and pay the
// handler, and the steps must spend the whole bridged amount. Any other command is unreadable.
// Uniswap appends a tag after the arguments, so trailing bytes are allowed. Returns the sum of the
// steps' minimum outputs, the least the handler receives.
function routerSwaps(call: Call | undefined, router: Address, swap: Swap, across: AcrossContracts) {
  if (!call || call.value !== 0n || !isAddressEqual(call.target, router)) return undefined;
  const [commands, inputs] = decodeFunctionData({ abi: ROUTER_ABI, data: call.callData }).args;
  const steps = [...hexToBytes(commands)];
  if (steps.length === 0 || steps.length !== inputs.length) return undefined;
  let spent = 0n;
  let floor = 0n;
  for (const [i, command] of steps.entries()) {
    const step = swapStep(command, inputs[i]);
    if (!step || !isAddressEqual(step.recipient, across.multicallHandler)) return undefined;
    if (!isAddressEqual(step.from, swap.from) || !isAddressEqual(step.to, swap.to)) return undefined;
    spent += step.amountIn;
    floor += step.amountOutMin;
  }
  return spent === swap.amount ? floor : undefined;
}

// Inputs are read by offset, as the router reads them, so arguments after these five, which some
// routers take, are allowed. A V3 path is a token and then a 3-byte fee and a token per pool.
function swapStep(command: number, input: Hex) {
  if (command === 0x00) {
    const [recipient, amountIn, amountOutMin, path, payerIsUser] = decodeAbiParameters(V3_SWAP, input);
    if (payerIsUser || size(path) < 43 || (size(path) - 20) % 23 !== 0) return undefined;
    const [from, to] = [getAddress(slice(path, 0, 20)), getAddress(slice(path, -20))];
    return { recipient, amountIn, amountOutMin, from, to };
  }
  if (command === 0x08) {
    const [recipient, amountIn, amountOutMin, path, payerIsUser] = decodeAbiParameters(V2_SWAP, input);
    if (payerIsUser || path.length < 2) return undefined;
    return { recipient, amountIn, amountOutMin, from: path[0], to: path[path.length - 1] };
  }
  if (command === 0x10) return v4Step(input);
  return undefined;
}

// A pool hook can move value, so a hop with one is not read. Settling and taking amount 0 pays
// the debt the swap opened from the router's balance and sends the whole credit out; a partial
// fill leaves the unspent input in the router, as a v3 swap that stops at its price limit would.
function v4Step(input: Hex) {
  const [actions, params] = decodeAbiParameters(V4_SWAP, input);
  if (actions !== V4_ACTIONS || params.length !== 3) return undefined;
  const [{ currencyIn, path, amountIn, amountOutMinimum }] = decodeAbiParameters(V4_EXACT_IN, params[0]);
  const [settled, settleAmount, payerIsUser] = decodeAbiParameters(V4_SETTLE, params[1]);
  const [taken, recipient, takeAmount] = decodeAbiParameters(V4_TAKE, params[2]);
  const last = path.at(-1);
  if (!last || path.some((hop) => !isAddressEqual(hop.hooks, zeroAddress) || hop.hookData !== '0x')) return undefined;
  if (!isAddressEqual(settled, currencyIn) || settleAmount !== 0n || payerIsUser) return undefined;
  if (!isAddressEqual(taken, last.intermediateCurrency) || takeAmount !== 0n) return undefined;
  return { recipient, amountIn, amountOutMin: amountOutMinimum, from: currencyIn, to: last.intermediateCurrency };
}

// emitData only logs swap metadata.
function emitsOnly(calls: readonly Call[], across: AcrossContracts): boolean {
  if (calls.length > 2) return false;
  return calls.every((call) => {
    if (!across.eventEmitter || call.value !== 0n || !isAddressEqual(call.target, across.eventEmitter)) return false;
    const decoded = decodeFunctionData({ abi: EMITTER_ABI, data: call.callData });
    return encodeFunctionData({ abi: EMITTER_ABI, ...decoded }) === call.callData;
  });
}
