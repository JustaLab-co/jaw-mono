import { TESTNET_CHAINS } from '@jaw.id/core';
import { formatUnits, getAddress, isAddressEqual, type Address } from 'viem';
import { groupNumber } from '../displayFormat';
import type { AcrossDeposit, AcrossFee, AcrossOrder } from './across';
import type { AcrossAttestedOrder } from './acrossAttestation';
import type { LifiBridge, LifiSwap } from './lifi';
import type { BridgeChain } from './contracts';
import type { RelayDeposit, RelaySwap } from './relay';
import type { OrderUnshown, RelayOrder } from './relayOrder';
import type { BridgeContracts } from './table';
import { tokenAmount, type BridgeProvider, type Received, type TokenAmount } from './view';

export type Detail = { label: string; value: string; copy?: string };

export type ChainLabel = Pick<BridgeChain, 'name' | 'nativeSymbol'>;

export type BridgeTransfer = {
  provider: BridgeProvider;
  send: TokenAmount;
  origin: ChainLabel;
  receive?: Received;
  destination?: ChainLabel;
  /** Pays out on the chain it starts on, so the simulation sees what arrives. */
  sameChain?: true;
  /** Set when what arrives goes to an address other than this account. */
  otherRecipient?: Address;
  details: Detail[];
};

export type TransferRead = { transfer: BridgeTransfer; notices: string[] };

export const PROVIDER_NAME: Record<BridgeProvider, string> = { across: 'Across', relay: 'Relay', lifi: 'LI.FI' };

const notThisAccount = (who: string, address: Address) => `${who} is not this account: ${getAddress(address)}.`;
const unknownChain = (id: number) =>
  `This screen does not know chain ${id} and cannot confirm that the recipient there is this account. Check it before you confirm.`;
const unknownRoute = (from: ChainLabel, to: ChainLabel) =>
  `This screen does not recognize a route between ${from.name} and ${to.name}, so its terms are not shown.`;
const unknownRefund = (refunds: ChainLabel[], from: ChainLabel, to: ChainLabel) =>
  `This screen does not recognize a refund on ${new Intl.ListFormat('en').format(refunds.map(({ name }) => name))} for a route between ${from.name} and ${to.name}, so its terms are not shown.`;
// Nothing else on the screen names this token, so one outside the table goes by its address.
const feeTo = ({ amount: { amount, token }, recipient }: AcrossFee, chain: ChainLabel, step?: number) => {
  const paid = token.known
    ? amountText({ amount, token })
    : `${groupNumber(amount.toString())} base units of ${getAddress(token.address)}`;
  const payer = step === undefined ? 'This deposit' : `Step ${step}`;
  return `${payer} pays a fee of ${paid} on ${chain.name} to ${getAddress(recipient)}.`;
};
const hiddenTerms = (provider: BridgeProvider) =>
  `${PROVIDER_NAME[provider]} keeps the destination chain and the recipient in an order outside this transaction. This screen cannot show them. Confirm only if you started this transfer yourself.`;
const orderDetail = (id: string): Detail => ({ label: 'Order', value: `${id.slice(0, 6)}…${id.slice(-4)}`, copy: id });

/** `step` is where the deposit sits in a batch that holds several. */
export function transferOf(
  contracts: BridgeContracts,
  deposit: AcrossDeposit | AcrossOrder | RelayDeposit | RelaySwap | LifiSwap | LifiBridge,
  account: Address,
  relayOrder?: RelayOrder | OrderUnshown,
  acrossOrder: AcrossAttestedOrder | null = null,
  step?: number
): TransferRead {
  if (deposit.provider === 'lifi' && deposit.kind === 'swap') return lifiSwapTransfer(contracts, deposit, account);
  if (deposit.provider === 'lifi') return acrossTransfer(contracts, deposit, account);
  if (deposit.kind === 'swap') return relaySwapTransfer(contracts, deposit);
  if (deposit.kind === 'order') return acrossOrderTransfer(contracts, deposit, account, acrossOrder);
  if (deposit.provider === 'across') return acrossTransfer(contracts, deposit, account, step);
  return relayTransfer(contracts, deposit, account, relayOrder);
}

// Across's own deposits, and LI.FI's bridges, which pay a recipient on the other chain the same way.
function acrossTransfer(
  contracts: BridgeContracts,
  deposit: AcrossDeposit | LifiBridge,
  account: Address,
  step?: number
): TransferRead {
  const fee = deposit.provider === 'across' ? deposit.fee : undefined;
  const notices: string[] = [];
  // On a chain the table lacks, the same address may not be this account, so it is never called that.
  const knownChain = contracts.chain(deposit.destinationChainId) !== undefined;
  const yours = knownChain && isAddressEqual(deposit.recipient, account);
  if (!knownChain) notices.push(unknownChain(deposit.destinationChainId));
  else if (!yours) notices.push(notThisAccount('The recipient', deposit.recipient));
  if (!isAddressEqual(deposit.refundTo, account)) notices.push(notThisAccount('The refund address', deposit.refundTo));

  const recipient = getAddress(deposit.recipient);
  const details: Detail[] = [
    yours ? accountDetail('Recipient', recipient, account) : { label: 'Recipient', value: recipient, copy: recipient },
  ];
  if (fee) {
    const to = fee.jaw ? 'JAW' : getAddress(fee.recipient);
    details.push({ label: 'Fee', value: `${amountText(fee.amount)} to ${to}`, copy: fee.jaw ? undefined : to });
  }
  details.push(accountDetail('Refund to', deposit.refundTo, account));
  if (deposit.fillDeadline !== undefined) {
    details.push({ label: 'Fill by', value: new Date(deposit.fillDeadline * 1000).toUTCString() });
  }
  if (deposit.provider === 'lifi') details.push({ label: 'Bridge', value: deposit.via });

  const origin = labelOf(contracts, deposit.send.chainId);
  const destination = labelOf(contracts, deposit.destinationChainId);
  const read: TransferRead = {
    transfer: {
      provider: deposit.provider,
      send: deposit.send,
      origin,
      receive: deposit.receive,
      destination,
      otherRecipient: yours ? undefined : recipient,
      details,
    },
    notices,
  };
  const mixed = mixedKinds(contracts, deposit.send.chainId, deposit.destinationChainId, []);
  if (!mixed) return read;
  return sendOnly(read, fee && !fee.jaw ? [feeTo(fee, destination, step), mixed] : [mixed]);
}

function relayTransfer(
  contracts: BridgeContracts,
  deposit: RelayDeposit,
  account: Address,
  order?: RelayOrder | OrderUnshown
): TransferRead {
  const notices: string[] = [];
  if (!isAddressEqual(deposit.depositor, account))
    notices.push(notThisAccount('The account credited', deposit.depositor));
  const credited = accountDetail('Credited to', deposit.depositor, account);

  if (order?.kind !== 'order') {
    notices.unshift(...(order ? [order.reason] : []), hiddenTerms('relay'));
    return {
      transfer: {
        provider: 'relay',
        send: deposit.send,
        origin: labelOf(contracts, deposit.send.chainId),
        details: [credited, orderDetail(deposit.orderId)],
      },
      notices,
    };
  }

  return verifiedOrderTransfer(contracts, deposit, order, account, notices, [credited]);
}

type OrderTerms = Omit<RelayOrder, 'kind'>;

function acrossOrderTransfer(
  contracts: BridgeContracts,
  deposit: AcrossOrder,
  account: Address,
  order: AcrossAttestedOrder | null
): TransferRead {
  const notices: string[] = [];
  // As with the destination, a refund on a chain the table lacks could not be called this account.
  const chainsInTable =
    order !== null &&
    [order.destinationChainId, ...(order.refund?.tokens ?? []).map((token) => token.chainId)].every(
      (chainId) => contracts.chain(chainId) !== undefined
    );
  if (!chainsInTable || order.orderId !== deposit.orderId) {
    return {
      transfer: {
        provider: 'across',
        send: deposit.send,
        origin: labelOf(contracts, deposit.send.chainId),
        details: [orderDetail(deposit.orderId)],
      },
      notices: [hiddenTerms('across'), ...notices],
    };
  }

  const { destinationChainId, refund } = order;
  const refundChains = new Set(refund?.tokens.map((token) => token.chainId));
  const terms: OrderTerms = {
    destinationChainId,
    recipient: order.recipient,
    minimumReceived: tokenAmount(contracts, destinationChainId, order.token, order.minAmount),
    refunds: refund ? [...refundChains].map((chainId) => ({ chainId, to: refund.recipient })) : [],
  };
  return verifiedOrderTransfer(contracts, deposit, terms, account, notices, []);
}

function verifiedOrderTransfer(
  contracts: BridgeContracts,
  deposit: AcrossOrder | RelayDeposit,
  terms: OrderTerms,
  account: Address,
  notices: string[],
  details: Detail[]
): TransferRead {
  if (!isAddressEqual(terms.recipient, account)) notices.push(notThisAccount('The recipient', terms.recipient));
  // The recipient is only known to hold its address on the destination chain.
  for (const { chainId, to } of terms.refunds) {
    const toRecipient = chainId === terms.destinationChainId && isAddressEqual(to, terms.recipient);
    if (!isAddressEqual(to, account) && !toRecipient) notices.push(notThisAccount('The refund address', to));
  }
  const refundDetails = terms.refunds.map(({ chainId, to }) =>
    accountDetail(`Refund on ${labelOf(contracts, chainId).name}`, to, account)
  );
  const destination = labelOf(contracts, terms.destinationChainId);
  const read: TransferRead = {
    transfer: {
      provider: deposit.provider,
      send: deposit.send,
      origin: labelOf(contracts, deposit.send.chainId),
      receive: { kind: 'minimum', amount: terms.minimumReceived },
      destination,
      otherRecipient: isAddressEqual(terms.recipient, account) ? undefined : getAddress(terms.recipient),
      details: [
        accountDetail('Recipient', terms.recipient, account),
        ...(refundDetails.length > 0 ? refundDetails : [{ label: 'Refund', value: 'Not stated' }]),
        ...details,
        orderDetail(deposit.orderId),
      ],
    },
    notices,
  };
  const refundChainIds = terms.refunds.map(({ chainId }) => chainId);
  const mixed = mixedKinds(contracts, deposit.send.chainId, terms.destinationChainId, refundChainIds);
  return mixed ? sendOnly(read, [mixed]) : read;
}

const isTestnet = (chainId: number) => TESTNET_CHAINS.some(({ id }) => id === chainId);

// The notice for a route that mixes main and test networks, naming the one that does not fit.
// A chain the table lacks has its own notice.
function mixedKinds(
  contracts: BridgeContracts,
  originId: number,
  destinationId: number,
  refundIds: number[]
): string | undefined {
  const otherKind = (id: number) => contracts.chain(id) !== undefined && isTestnet(id) !== isTestnet(originId);
  const origin = labelOf(contracts, originId);
  const destination = labelOf(contracts, destinationId);
  if (otherKind(destinationId)) return unknownRoute(origin, destination);
  const refunds = refundIds.filter(otherKind).map((id) => labelOf(contracts, id));
  return refunds.length > 0 ? unknownRefund(refunds, origin, destination) : undefined;
}

// What is sent, without the terms. `added` says what the person still has to know about them.
function sendOnly({ transfer, notices }: TransferRead, added: string[]): TransferRead {
  const { provider, send, origin } = transfer;
  return { transfer: { provider, send, origin, details: [] }, notices: [...notices, ...added] };
}

function relaySwapTransfer(contracts: BridgeContracts, swap: RelaySwap): TransferRead {
  return {
    transfer: {
      provider: 'relay',
      send: swap.send,
      origin: labelOf(contracts, swap.send.chainId),
      sameChain: true,
      details: [],
    },
    notices: [],
  };
}

// The diamond pays `receiver` on this chain, so the floor shows under You get.
function lifiSwapTransfer(contracts: BridgeContracts, swap: LifiSwap, account: Address): TransferRead {
  const yours = isAddressEqual(swap.receiver, account);
  const notices = yours ? [] : [notThisAccount('The recipient', swap.receiver)];
  const chain = labelOf(contracts, swap.send.chainId);
  return {
    transfer: {
      provider: 'lifi',
      send: swap.send,
      origin: chain,
      receive: swap.receive,
      destination: chain,
      sameChain: true,
      otherRecipient: yours ? undefined : getAddress(swap.receiver),
      details: [accountDetail('Recipient', swap.receiver, account)],
    },
    notices,
  };
}

// Only a plain Across deposit can name a chain the table lacks, and what it pays out is never native.
function labelOf(contracts: BridgeContracts, chainId: number): ChainLabel {
  const chain = contracts.chain(chainId);
  return chain
    ? { name: chain.name, nativeSymbol: chain.nativeSymbol }
    : { name: `chain ${chainId}`, nativeSymbol: '' };
}

function amountText({ amount, token }: Pick<TokenAmount, 'amount' | 'token'>): string {
  if (!token.known && !token.unverified) return `${groupNumber(amount.toString())} base units`;
  return `${groupNumber(formatUnits(amount, token.decimals))} ${token.symbol}`;
}

function accountDetail(label: string, address: Address, account: Address): Detail {
  const full = getAddress(address);
  return { label, value: isAddressEqual(full, account) ? 'This account' : full, copy: full };
}
