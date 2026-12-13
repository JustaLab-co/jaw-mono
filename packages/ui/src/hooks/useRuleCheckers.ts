import { useCallback, useEffect, useMemo, useState } from 'react';
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';
import { PLAIN_SEND_SELECTOR, decodeRule, isRuleChecker, predictRuleChecker, validateRule } from '@jaw.id/core';

import { hasChecker } from '../components/PermissionDialog/calls';
import type { CallPermission, CheckerView } from '../components/PermissionDialog/types';
import {
  createTokenResolver,
  getDefaultDescriptorSource,
  resolveCalldataDescriptor,
  type DescriptorField,
} from '../utils/clearSigning';
import { getPublicClient, jawRpcUrl } from '../utils/publicClient';
import { callSelector, describeRule, isErc20Function, type CallDescriptor } from '../utils/ruleText';
import { isWildcard } from '../utils/permissionExecution';

type Token = { decimals: number; symbol: string };

/** A token's own `symbol()` is free text the token chose, so only its start goes into the rule. */
const MAX_SYMBOL = 12;

/** A descriptor's fields with nested ones flattened to full paths, the way a rule's argument is named. */
function flattenFields(fields: readonly DescriptorField[] | undefined, prefix = ''): CallDescriptor['fields'] {
  return (fields ?? []).flatMap((field) => {
    const own = field.path.replace(/^#\./, '');
    const path = prefix ? `${prefix}.${own}` : own;
    return [{ path, label: field.label }, ...flattenFields(field.fields, path)];
  });
}

/**
 * The rule a request's call carries, when it is one CallRules accepts and the call's checker is the
 * one it makes. The SDK refuses any other before the screen opens; this holds for a request that
 * reached the screen some other way, which then reads as a custom check.
 */
function ruleOfRequest(call: CallPermission & { checker: string }): Hex | null {
  const { rule } = call;
  // Whole bytes only, as core's optionalCallRule checks: validateRule throws on odd-length hex.
  if (typeof rule !== 'string' || !isHex(rule) || rule.length % 2 !== 0) return null;
  if (!isAddress(call.checker, { strict: false })) return null;
  try {
    if (!validateRule(rule).valid) return null;
    return predictRuleChecker(rule) === getAddress(call.checker) ? rule : null;
  } catch {
    // A rule core can't read is no rule the screen can state; ruleOf reads it as a custom check.
    return null;
  }
}

/**
 * What the grant screen says about each call's checker. A checker counts as a CallRules rule only
 * when its code is CallRules' pointer followed by a valid rule and its address is the one that rule
 * makes: the rule comes from the call when the request carries one, otherwise from the checker's
 * code on the chain. Anything else is a custom check.
 *
 * The contract's clear-signing labels and the token's units are looked up only to word the rule,
 * so the line upgrades in place when they arrive and nothing waits on them. Undefined for a call
 * while its checker's code is still being read, or when it can't be read. Never part of what
 * Confirm waits on: the checker address is what gets signed, and it is always on screen.
 *
 * Everything read is keyed by chain: the same address on another chain is another contract.
 */
export function useRuleCheckers(
  calls: CallPermission[],
  options: {
    chainId?: number;
    apiKey?: string;
    nativeSymbol: string;
    /** The permission's native-coin spend limit in words, or null when it has none (see RuleContext). */
    nativeSpendLimit?: string | null;
    /** The permission's ERC-20 spend limits (see RuleContext). */
    erc20Spends?: ReadonlyArray<{ symbol: string; decimals: number | null }>;
    /** What the host already knows about each target token, keyed by address. */
    tokenMeta?: Record<string, { symbol: string; decimals?: number | null }>;
  }
): (call: CallPermission) => CheckerView | undefined {
  const { chainId, apiKey, nativeSymbol, nativeSpendLimit, erc20Spends, tokenMeta } = options;
  const [codes, setCodes] = useState<Record<string, Hex>>({});
  const [descriptors, setDescriptors] = useState<Record<string, CallDescriptor>>({});
  const [tokens, setTokens] = useState<Record<string, Token>>({});

  const chainKey = useCallback((...parts: string[]) => [chainId ?? '', ...parts].join(':').toLowerCase(), [chainId]);
  const callKey = useCallback((call: CallPermission) => chainKey(call.target, call.selector ?? ''), [chainKey]);

  const checked = useMemo(() => calls.filter(hasChecker), [calls]);
  // What the code reads depend on, stable across renders that carry the same calls.
  const readKey = checked
    .map((call) => `${callKey(call)}:${call.checker.toLowerCase()}:${ruleOfRequest(call) ? 'rule' : ''}`)
    .join('|');

  useEffect(() => {
    if (!chainId || checked.length === 0) return;
    let cancelled = false;
    const client = getPublicClient(chainId, jawRpcUrl(chainId, apiKey));
    for (const call of checked) {
      // A call that carries its rule is read from the request; any other checker from the chain.
      if (!ruleOfRequest(call) && isAddress(call.checker, { strict: false })) {
        client
          .getCode({ address: call.checker as Address })
          .then((code) => !cancelled && setCodes((prev) => ({ ...prev, [chainKey(call.checker)]: code ?? '0x' })))
          // eslint-disable-next-line ci-checks/no-swallowed-errors -- the screen shows the call without this detail
          .catch(() => undefined);
      }
    }
    return () => {
      cancelled = true;
    };
    // `readKey` stands for `checked`: the same calls read the same things.
  }, [readKey, chainId, apiKey]);

  /**
   * The rule a call's checker makes it pass: the request's, or, for a checker named without one,
   * the one in its code on the chain. Null while that code is unread, and for a custom check. A
   * `rule: null` is no rule, as the SDK reads it, so the checker's code is read.
   */
  const ruleOf = useCallback(
    (call: CallPermission & { checker: string }): Hex | null | 'custom' => {
      const own = ruleOfRequest(call);
      if (own) return own;
      if (call.rule != null) return 'custom';
      const code = codes[chainKey(call.checker)];
      if (code === undefined) return null;
      const read = isAddress(call.checker, { strict: false }) ? isRuleChecker(call.checker as Address, code) : null;
      return read ?? 'custom';
    },
    [codes, chainKey]
  );

  /**
   * The function a call's rule is read against: the call's own, or, on an entry for any function,
   * the one its rule is for, which is all such an entry can call.
   */
  const functionOf = useCallback(
    (call: CallPermission & { checker: string }): string | undefined => {
      // A call can name its function by signature alone; the selector is the signature's.
      const own = callSelector({ selector: call.selector, signature: call.functionSignature });
      if (!own) return undefined;
      if (!isWildcard(own)) return own;
      const rule = ruleOf(call);
      if (!rule || rule === 'custom') return undefined;
      const selector = decodeRule(rule).selector.toLowerCase();
      return selector === PLAIN_SEND_SELECTOR.toLowerCase() ? undefined : selector;
    },
    [ruleOf]
  );

  // What names each function's arguments, and the token whose amounts it moves, looked up by the
  // target and the function the rule is for. On an entry for any function that is known once the
  // rule is, which for a checker named without one is when its code arrives.
  const lookups = [
    ...new Set(
      checked.flatMap((call) => {
        const fn = functionOf(call);
        // `target` arrives in a dapp's JSON, so it is checked before it is read as a string.
        return fn && typeof call.target === 'string' && !isWildcard(call.target)
          ? [`${call.target.toLowerCase()}:${fn}`]
          : [];
      })
    ),
  ].join('|');

  useEffect(() => {
    if (!chainId || !lookups) return;
    let cancelled = false;
    const resolveToken = createTokenResolver(chainId, apiKey);
    for (const lookup of lookups.split('|')) {
      const [target, selector] = lookup.split(':') as [Address, Hex];
      // The registry matches a call on its selector alone; the zero word only makes it long enough.
      resolveCalldataDescriptor(getDefaultDescriptorSource(), chainId, target, `${selector}${'0'.repeat(64)}`)
        .then((match) => {
          if (cancelled || !match) return;
          const descriptor = { formatKey: match.formatKey, fields: flattenFields(match.format.fields) };
          setDescriptors((prev) => ({ ...prev, [chainKey(target, selector)]: descriptor }));
        })
        // eslint-disable-next-line ci-checks/no-swallowed-errors -- the screen shows the call without this detail
        .catch(() => undefined);
      if (isErc20Function(selector)) {
        resolveToken(target)
          .then((token) => {
            if (cancelled || !token) return;
            setTokens((prev) => ({
              ...prev,
              [chainKey(target)]: { decimals: token.decimals, symbol: token.symbol.slice(0, MAX_SYMBOL) },
            }));
          })
          // eslint-disable-next-line ci-checks/no-swallowed-errors -- the screen shows the call without this detail
          .catch(() => undefined);
      }
    }
    return () => {
      cancelled = true;
    };
  }, [lookups, chainId, apiKey, chainKey]);

  return useCallback(
    (call: CallPermission): CheckerView | undefined => {
      if (!hasChecker(call)) return undefined;
      const rule = ruleOf(call);
      if (rule === 'custom') return { tone: 'custom' };
      if (!rule) return undefined;
      const fn = functionOf(call);

      // The host's own token data names the group header too, so the rule says the same thing.
      const known = tokenMeta?.[call.target];
      const token =
        known && typeof known.decimals === 'number'
          ? { decimals: known.decimals, symbol: known.symbol.slice(0, MAX_SYMBOL) }
          : tokens[chainKey(call.target)];
      return describeRule(decodeRule(rule), {
        call: {
          target: call.target,
          selector: call.selector,
          signature: call.functionSignature,
          descriptor: fn ? descriptors[chainKey(call.target, fn)] : undefined,
        },
        token,
        nativeSymbol,
        chainId,
        nativeSpendLimit,
        erc20Spends,
      });
    },
    [ruleOf, functionOf, descriptors, tokens, tokenMeta, nativeSymbol, nativeSpendLimit, erc20Spends, chainId, chainKey]
  );
}
