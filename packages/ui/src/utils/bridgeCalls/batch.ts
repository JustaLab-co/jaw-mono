import { decodeFunctionData, erc20Abi, getAddress, isAddress, type Address, type Hex } from 'viem';
import { readAcrossCall, readAcrossStore, type AcrossDeposit, type AcrossOrder } from './across';
import type { AcrossAttestedOrder } from './acrossAttestation';
import { readBridgeApprove, type BridgeApprove } from './approve';
import { lifiCannotRead, lifiSpender, readLifiCall, type LifiBridge, type LifiSwap } from './lifi';
import { readRelayCall, readRelaySwap, type RelayDeposit, type RelaySwap } from './relay';
import { readRelayOrder } from './relayOrder';
import type { BridgeContracts } from './table';
import { stepFeeDetail, transferOf, type BridgeTransfer, type Detail, type TransferRead } from './transfer';
import {
  pinnedToken,
  unreadRefs,
  type BridgeCall,
  type Inert,
  type Token,
  type TokenRef,
  type Unreadable,
} from './view';

const CHECK = 'Check it before you confirm.';
const CHECK_RAW = 'Check the raw details before you confirm.';

export type BridgeStep = { unreadable: true } | null;

/** `alerts` are red: a bridge call this screen cannot read. `notices` are yellow: worth a look, maybe intended. */
export type BridgeBatch = {
  transfer?: BridgeTransfer;
  /** With several deposits there is no `transfer`: the fees they pay to addresses other than JAW. */
  details?: Detail[];
  steps: BridgeStep[];
  alerts: string[];
  notices: string[];
};

type Deposit = AcrossDeposit | AcrossOrder | RelayDeposit | RelaySwap | LifiSwap | LifiBridge;
export type BridgeRead = Deposit | BridgeApprove | Inert | Unreadable | undefined;

// A lone call has no step number on screen, so the line names no step.
function cannotRead(what: Unreadable['what'], steps: number[], batchSize: number): string {
  const many = steps.length > 1;
  let subject = `this ${what}`;
  if (batchSize > 1 && many) subject = `the ${what}s in steps ${steps.slice(0, -1).join(', ')} and ${steps.at(-1)}`;
  if (batchSize > 1 && !many) subject = `the ${what} in step ${steps[0]}`;
  if (what === 'LI.FI call') return lifiCannotRead(subject);
  const sentence =
    what === 'deposit'
      ? `This screen cannot confirm where ${subject} ${many ? 'send' : 'sends'} the funds.`
      : `This screen cannot read ${subject}.`;
  return `${sentence} ${CHECK_RAW}`;
}

function unreadableAlerts(reads: BridgeRead[]): string[] {
  const stepsBy = new Map<Unreadable['what'], number[]>();
  reads.forEach((read, at) => {
    if (read?.kind === 'unreadable') stepsBy.set(read.what, [...(stepsBy.get(read.what) ?? []), at + 1]);
  });
  return [...stepsBy].map(([what, steps]) => cannotRead(what, steps, reads.length));
}

/** One call on its own, before the rest of the batch is read. The build's LI.FI diamond and Permit2Proxy go first, so
 * a live table that gives their addresses another role cannot change how they read. */
export function readBridgeCall(contracts: BridgeContracts, call: BridgeCall, account: Address): BridgeRead {
  return (
    readLifiCall(contracts, call) ??
    readAcrossCall(contracts, call) ??
    readAcrossStore(contracts, call) ??
    readRelayCall(contracts, call) ??
    readRelaySwap(contracts, call, account) ??
    readBridgeApprove(contracts, call)
  );
}

export function readBridgeBatch(
  contracts: BridgeContracts,
  calls: BridgeCall[],
  account: Address,
  relayCapability?: unknown,
  acrossOrder: AcrossAttestedOrder | null = null
): BridgeBatch | null {
  return readBridgeBatchWithUnread(contracts, calls, account, relayCapability, acrossOrder)?.batch ?? null;
}

/** The batch and the tokens outside the table that nothing has read yet, for the screen to ask about. */
export function readBridgeBatchWithUnread(
  contracts: BridgeContracts,
  calls: BridgeCall[],
  account: Address,
  relayCapability?: unknown,
  acrossOrder: AcrossAttestedOrder | null = null
): { batch: BridgeBatch; unread: TokenRef[] } | null {
  const reads: BridgeRead[] = calls.map((call) => readBridgeCall(contracts, call, account));
  if (reads.every((read) => read === undefined)) return null;

  const steps = reads.map(stepOf);
  const deposits = reads.filter(isDeposit);
  const orders = deposits.map((deposit) =>
    deposit.kind === 'deposit' && deposit.provider === 'relay'
      ? readRelayOrder(contracts, relayCapability, deposit)
      : undefined
  );
  const transfers = deposits.map((deposit, at) => transferOf(contracts, deposit, account, orders[at], acrossOrder));
  const notices = transfers.flatMap((read) => read.notices);
  const approves = reads.flatMap((read, at) =>
    read?.kind === 'approve' ? [{ chainId: calls[at].chainId, read }] : []
  );
  calls.forEach((call, i) => reads[i] === undefined && notices.push(outsideNotice(contracts, call, i + 1)));
  notices.push(...lifiAllowanceLeft(reads, calls));
  return {
    batch: {
      transfer: deposits.length === 1 ? transfers[0].transfer : undefined,
      details: deposits.length > 1 ? feeDetails(contracts, reads, transfers) : undefined,
      steps,
      alerts: unreadableAlerts(reads),
      notices: [...new Set(notices)],
    },
    unread: [
      ...unreadRefs(deposits.flatMap((deposit, at) => [deposit.send, transfers[at].transfer.receive?.amount])),
      ...unreadRefs(
        deposits.length > 1 ? transfers.flatMap(({ otherFees = [] }) => otherFees.map((fee) => fee.amount)) : []
      ),
      ...unreadRefs(approves.map(({ chainId, read }) => ({ chainId, amount: read.amount, token: read.token }))),
    ],
  };
}

// `transfers` holds one entry per deposit in `reads`, in the same order.
function feeDetails(contracts: BridgeContracts, reads: BridgeRead[], transfers: TransferRead[]): Detail[] | undefined {
  const steps = reads.flatMap((read, at) => (isDeposit(read) ? [at + 1] : []));
  const rows = transfers.flatMap(({ otherFees = [] }, at) =>
    otherFees.map((fee) => stepFeeDetail(contracts, fee, steps[at]))
  );
  return rows.length > 0 ? rows : undefined;
}

// What LI.FI's diamond or Permit2Proxy may still spend after the batch: each approve sets the allowance of its
// spender, and each LI.FI call after it spends from the allowance of the contract that pulls the token. Anything
// left is for a later call to take.
function lifiAllowanceLeft(reads: BridgeRead[], calls: BridgeCall[]): string[] {
  const left = new Map<string, { step: number; amount: bigint; token: Token }>();
  const key = (chainId: number, token: Token, spender: string) =>
    `${chainId}:${token.address.toLowerCase()}:${spender.toLowerCase()}`;
  reads.forEach((read, at) => {
    if (read?.kind === 'approve' && read.provider === 'lifi') {
      left.set(key(calls[at].chainId, read.token, read.spender), {
        step: at + 1,
        amount: read.amount,
        token: read.token,
      });
    } else if ((read?.kind === 'swap' || read?.kind === 'deposit') && read.provider === 'lifi') {
      const spender = lifiSpender(calls[at]);
      const allowance = spender && left.get(key(read.send.chainId, read.send.token, spender));
      if (allowance) allowance.amount -= read.send.amount;
    }
  });
  return [...left.values()].flatMap(({ step, amount, token }) => {
    const name = token.known ? token.symbol : getAddress(token.address);
    return amount > 0n ? [`Step ${step} lets LI.FI spend more ${name} than this batch takes. ${CHECK}`] : [];
  });
}

// Names the party that matters in full, so a lookalike address cannot hide behind a short form.
function outsideNotice(contracts: BridgeContracts, call: BridgeCall, step: number): string {
  if (!isAddress(call.to, { strict: false })) {
    return `Step ${step} does not call an address this screen can read. ${CHECK}`;
  }
  const to = getAddress(call.to);
  const token = pinnedToken(contracts, call.chainId, to)?.symbol ?? to;
  const erc20 = erc20Call(call.data);
  if (erc20?.functionName === 'approve') {
    return `Step ${step} approves ${erc20.args[0]} to spend ${token}. ${CHECK}`;
  }
  if (erc20?.functionName === 'transfer') {
    return `Step ${step} sends ${token} to ${erc20.args[0]}. ${CHECK}`;
  }
  return `Step ${step} calls ${to} outside the bridge. ${CHECK}`;
}

function erc20Call(data: string | undefined) {
  if (!data) return undefined;
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data: data.toLowerCase() as Hex });
    return call.functionName === 'approve' || call.functionName === 'transfer' ? call : undefined;
  } catch {
    return undefined;
  }
}

const isDeposit = (read: BridgeRead): read is Deposit =>
  read?.kind === 'deposit' || read?.kind === 'order' || read?.kind === 'swap';

const stepOf = (read: BridgeRead): BridgeStep => (read?.kind === 'unreadable' ? { unreadable: true } : null);
