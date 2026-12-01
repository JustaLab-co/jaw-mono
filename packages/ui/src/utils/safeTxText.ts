import { formatUnits } from 'viem';
import type { SafeCreationWarning, SafeSettingsChange, SafeTxWarning } from '@jaw.id/core/internal';
import { groupNumber } from './displayFormat';
import { decodeAllowanceChange } from './allowances';
import type { SafeRead } from '../hooks/useSafeRead';

const ZERO = /^0x0{40}$/i;

/** A piece of a settings-change line: words, or an address the screen shows short with a copy button. */
export type SettingsChangePart = string | { address: string };

/**
 * A call from the Safe to itself, which changes its own settings, as lines to show. The first
 * line says what changes; any further line says what follows from it, such as the new threshold.
 * Addresses stay separate so the screen can shorten them and offer the full one to copy.
 */
export function settingsChangeLines(change: SafeSettingsChange): SettingsChangePart[][] {
  const threshold = (value: bigint) => [`Approvals threshold becomes ${value}`];
  switch (change.kind) {
    case 'addOwner':
      return [['Adds ', { address: change.owner }, ' as an owner'], threshold(change.threshold)];
    case 'removeOwner':
      return [['Removes owner ', { address: change.owner }], threshold(change.threshold)];
    case 'swapOwner':
      return [
        ['Replaces owner ', { address: change.oldOwner }],
        ['with ', { address: change.newOwner }],
      ];
    case 'changeThreshold':
      return [threshold(change.threshold)];
    case 'enableModule':
      return [
        ['Adds module ', { address: change.module }],
        ["It can move the Safe's funds without the owners' approvals"],
      ];
    case 'disableModule':
      return [['Removes module ', { address: change.module }]];
    case 'setGuard':
      return ZERO.test(change.guard)
        ? [["Removes the Safe's transaction guard"]]
        : [
            ['Sets ', { address: change.guard }, " as the Safe's transaction guard"],
            ["It can block the Safe's transactions"],
          ];
    case 'setModuleGuard':
      return ZERO.test(change.moduleGuard)
        ? [["Removes the Safe's module guard"]]
        : [['Sets ', { address: change.moduleGuard }, " as the Safe's module guard"]];
    case 'setFallbackHandler':
      return [["Changes the Safe's fallback handler to ", { address: change.handler }]];
    case 'rejection':
      return [["Cancels the Safe's other transaction with the same number, so it can never run"]];
    case 'empty':
      return [['Calls the Safe itself with nothing: it changes nothing']];
    case 'unknown':
      return [
        [
          change.selector
            ? `Calls the Safe itself with a function this screen doesn't know (${change.selector})`
            : 'Sends a value to the Safe itself',
        ],
      ];
  }
}

/** How the refund token reads on screen: its symbol and decimals, when known. */
export interface RefundTokenUnit {
  symbol?: string;
  decimals?: number;
}

function refundAmount(amount: bigint, unit: RefundTokenUnit): string {
  if (unit.decimals === undefined) return `${groupNumber(amount.toString())} (in the token's smallest unit)`;
  return `${groupNumber(formatUnits(amount, unit.decimals))}${unit.symbol ? ` ${unit.symbol}` : ''}`;
}

/**
 * The warning messages for a Safe transaction, in the order they matter. `callCount` lets a
 * single call read as "this transaction" rather than "call 1".
 */
export function safeTxWarningTexts(
  warnings: readonly SafeTxWarning[],
  { callCount, refundUnit }: { callCount: number; refundUnit: RefundTokenUnit }
): string[] {
  const which = (index: number) => (callCount > 1 ? `Call ${index + 1}` : 'This transaction');
  return warnings.map((warning) => {
    switch (warning.kind) {
      case 'delegatecall':
        return `This transaction lets ${warning.to} run its own code as the Safe (a delegatecall). That code can move any of the Safe's funds or change its owners. Approve it only if you trust that contract.`;
      case 'unreadableBatch':
        return "This batch of calls couldn't be read, so what it does can't be shown.";
      case 'delegatecallInBatch':
        return `Call ${warning.index + 1} asks for a delegatecall to ${warning.to}, which the batch contract refuses, so this transaction would fail.`;
      case 'settingsChange':
        return `${which(warning.index)} changes the Safe's settings.`;
      case 'refund': {
        const { refund } = warning;
        const receiver =
          refund.receiver === 'executor'
            ? 'whoever submits it on chain (for a JAW wallet, the bundler, not you)'
            : refund.receiver;
        // Safe pays the price for all the gas the execution uses, plus baseGas, so no total can be
        // promised. A native-coin price is capped at the network's gas price; a token price is not.
        const price = refundAmount(refund.gasPrice, refundUnit);
        const perGas = refund.token === 'native' ? `up to ${price}` : price;
        const base = refund.baseGas > 0n ? `, plus ${groupNumber(refund.baseGas.toString())} units more` : '';
        return `Running this transaction also pays ${receiver} a gas refund from the Safe: ${perGas} for each unit of gas it uses${base}. The total has no fixed limit.`;
      }
      case 'callGetsNoGas':
        return 'This transaction gives its call no gas (safeTxGas is 0 while the Safe pays a gas refund), so what it shows the Safe doing will fail. Running it still uses up its number and pays the refund.';
    }
  });
}

/** Where the transaction stands against the Safe's next nonce, or null when it is next in line. */
export function nonceText(txNonce: bigint, safeNonce: bigint): string | null {
  if (txNonce < safeNonce) {
    return `The Safe has already used transaction number ${txNonce}, so this transaction can never run.`;
  }
  if (txNonce > safeNonce) {
    const ahead = txNonce - safeNonce;
    return `This runs only after ${ahead} earlier Safe ${ahead === 1n ? 'transaction' : 'transactions'}.`;
  }
  return null;
}

/** The warning messages for creating a Safe. */
export function safeCreationWarningTexts(
  warnings: readonly SafeCreationWarning[],
  { paymentUnit }: { paymentUnit: RefundTokenUnit }
): string[] {
  return warnings.map((warning) => {
    switch (warning.kind) {
      case 'unknownSingleton':
        return `The Safe would run ${warning.singleton}, which isn't a Safe 1.5.0 implementation, the only version supported. That contract decides everything the Safe can do.`;
      case 'unreadableSetup':
        return "The new Safe's settings couldn't be read, so its owners and approvals can't be shown.";
      case 'setupDelegatecall':
        return `While it is created, the Safe lets ${warning.to} run its own code as the Safe (a delegatecall), for example to add a module that can move its funds. Continue only if you trust that contract.`;
      case 'unknownFallbackHandler':
        return `The Safe's fallback handler would be ${warning.handler}, which isn't Safe 1.5.0's own.`;
      case 'creationPayment': {
        const { payment } = warning;
        const receiver =
          payment.receiver === 'executor'
            ? 'whoever submits it on chain (for a JAW wallet, the bundler, not you)'
            : payment.receiver;
        return `Creating the Safe also pays ${refundAmount(payment.amount, paymentUnit)} from the new Safe to ${receiver}.`;
      }
      case 'invalidThreshold':
        return 'The approvals needed must be between 1 and the number of owners, so creating this Safe will fail.';
    }
  });
}

/**
 * The line under a Safe: how many owners must approve. Only Safe 1.5.0 is shown as a Safe, so the
 * version would add nothing. A contract running anything else gets no line: its own warning says
 * why it isn't shown as a Safe, and its reads say nothing an owner can rely on.
 */
export function safeSummaryText(read: SafeRead): string | null {
  switch (read.status) {
    case 'loading':
      return 'Reading the Safe…';
    case 'read':
      return read.known ? `${read.threshold} of ${read.owners.length} owners must approve` : null;
    case 'unreadable':
      return "Couldn't read this Safe on this network.";
  }
}

/**
 * Why a contract the calldata treats as a Safe can't be shown as one: it didn't answer as a Safe,
 * or it runs an implementation other than Safe 1.5.0's, the only version supported. Null when it is a
 * supported Safe, or still loading.
 */
export function safeIdentityWarning(safe: string, read: SafeRead): string | null {
  if (read.status === 'unreadable') {
    return `${safe} didn't answer as a Safe on this network, so what this transaction does to it can't be confirmed.`;
  }
  if (read.status === 'read' && !read.known) {
    // Not a Safe proxy at all: it answers like one, but nothing it answers is a Safe's.
    if (read.implementation === null) {
      return `${safe} answers like a Safe, but its code isn't a Safe 1.5.0's, so it isn't shown as one. That contract decides what this transaction really does.`;
    }
    return `${safe} takes Safe calls but runs ${read.implementation}, which isn't Safe 1.5.0, the only version supported. That contract decides what this transaction really does.`;
  }
  return null;
}

/**
 * A warning for each call the Safe makes that grants an unlimited allowance, or access to a
 * whole collection. Read from the calldata alone, so it shows whether or not the call decodes.
 */
export function safeAllowanceWarningTexts(calls: readonly { to: string; data: string }[]): string[] {
  const which = (index: number) => (calls.length > 1 ? `Call ${index + 1}` : 'This transaction');
  return calls.flatMap((call, index) => {
    const change = decodeAllowanceChange(call);
    if (!change || change.undecoded) return [];
    if (change.allTokens) {
      return [`${which(index)} lets ${change.spender} move every token of ${change.token} the Safe holds.`];
    }
    if (change.unlimited) {
      return [
        `${which(index)} lets ${change.spender} spend all of the Safe's ${change.token} tokens, with no limit (an unlimited allowance).`,
      ];
    }
    return [];
  });
}
