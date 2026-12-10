import { zeroAddress } from 'viem';
import type { CallPermission } from './types';

/** A call the permission manager also runs past a checker contract before executing it. */
export function hasChecker(call: CallPermission): call is CallPermission & { checker: string } {
  // Typed as a string, but it arrives in a dapp's JSON, so it is checked before it is read as one.
  return typeof call.checker === 'string' && call.checker.toLowerCase() !== zeroAddress;
}

/** A call as a grant request carries it: a selector, a signature or both, an optional checker and rule. */
export interface RequestedCall {
  target: string;
  selector?: string;
  functionSignature?: string;
  checker?: string;
  /** A request can send null, which the SDK reads as no rule. */
  rule?: string | null;
}

/**
 * The requested calls as the grant dialog shows them. One mapping for both hosts, ReactUIHandler
 * and keys.jaw.id, so a field of the signed call (the checker and its rule) can't reach one screen and
 * not the other.
 *
 * `signatures` is the async selector lookup, keyed by lowercase selector. Until it resolves, a
 * selector renders as its raw hex and upgrades in place.
 */
export function toDialogCalls(calls: readonly RequestedCall[], signatures: Record<string, string>): CallPermission[] {
  return calls.map((call) => ({
    target: call.target,
    selector: call.selector,
    functionSignature:
      call.functionSignature ||
      (call.selector ? (signatures[call.selector.toLowerCase()] ?? call.selector) : 'Unknown Function'),
    checker: call.checker,
    // The rule the grant makes the checker from, so the screen can state it before it exists.
    // A `rule: null` is no rule, as the SDK reads it, so it isn't carried.
    ...(call.rule != null ? { rule: call.rule } : {}),
  }));
}
