import { describe, expect, it } from 'vitest';

import { CALL_RULE_PERMISSIONS } from './callRuleExample';
import { RPC_METHODS } from './rpc-methods';
import { WAGMI_METHODS } from './wagmi-methods';

// packages/core/vectors/call-rules.json, valid entry 1: the landlord rule the deployed CallRules accepted.
const LANDLORD = {
  rule: '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d020101000000000000000000000000000000000000000000000000000000000003d090',
};

describe('the call-rule grant in the playground', () => {
  it('asks for the landlord rule, so a live run checks the rule the vectors pin', () => {
    expect(CALL_RULE_PERMISSIONS.calls[0].rule).toBe(LANDLORD.rule);
  });

  it.each([
    ['core', RPC_METHODS],
    ['wagmi', WAGMI_METHODS],
  ] as const)('is offered in the %s page right after the plain grant, with the rule as its default', (_, methods) => {
    const ids = methods.map((method) => method.id);
    const at = ids.indexOf('wallet_grantPermissions');
    expect(ids[at + 1]).toBe('wallet_grantPermissions_callRule');

    const method = methods[at + 1];
    const permissions = method.parameters?.find((p) => p.name === 'permissions')?.defaultValue;
    expect(JSON.parse(String(permissions)).calls[0].rule).toBe(LANDLORD.rule);
    // The plain grant keeps its own default.
    expect(methods[at].parameters?.find((p) => p.name === 'permissions')?.defaultValue).not.toContain(LANDLORD.rule);
  });

  it('defaults the core request to Base Sepolia, where CallRules is deployed', () => {
    const method = RPC_METHODS.find((m) => m.id === 'wallet_grantPermissions_callRule');
    expect(method?.parameters?.find((p) => p.name === 'chainId')?.defaultValue).toBe('0x14a34');
  });
});
