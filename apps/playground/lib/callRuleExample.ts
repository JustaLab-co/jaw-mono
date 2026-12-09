import { encodeRule } from '@jaw.id/core';

/** USDC on Base Sepolia, a chain CallRules is deployed on. */
const USDC_BASE_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

/** The landlord of the CallRules README: an address nobody holds a key for. */
const LANDLORD = '0x0000000000000000000000000000000000001a4d';

/**
 * Base Sepolia, as the request's hex `chainId`: the chain of the USDC above, and one CallRules is
 * deployed on. On a chain without it, the SDK refuses a grant with a rule before any dialog opens.
 */
export const CALL_RULE_CHAIN_ID = '0x14a34';

/**
 * A grant whose call carries a rule: USDC `transfer` only to the landlord, at most 0.25 USDC per
 * call. The grant makes the rule's checker and approves the permission in one signature, and the
 * grant screen states the rule in words. A live check of the whole path on Base Sepolia: a spender
 * transfer of 0.25 USDC to the landlord passes, one of 0.26 USDC or to anyone else reverts.
 */
export const CALL_RULE_PERMISSIONS = {
  calls: [
    {
      target: USDC_BASE_SEPOLIA,
      functionSignature: 'transfer(address,uint256)',
      rule: encodeRule({
        function: 'transfer(address to, uint256 amount)',
        all: [
          { arg: 'to', oneOf: [LANDLORD] },
          { arg: 'amount', atMost: 250_000n },
        ],
      }),
    },
  ],
  spends: [{ token: USDC_BASE_SEPOLIA, allowance: '0xf4240', unit: 'day', multiplier: 1 }],
};

type GrantMethod = {
  id: string;
  name: string;
  description: string;
  parameters?: Array<{ name: string; defaultValue?: string }>;
};

/**
 * The grant method again, with the call-rule request as its default and the chain set to the one
 * CallRules is on. A method without a chain parameter grants on the connected chain, which then
 * has to be Base Sepolia.
 */
function grantWithCallRule<M extends GrantMethod>(method: M): M {
  return {
    ...method,
    id: `${method.id}_callRule`,
    name: `${method.name} (call rule)`,
    description:
      'Grant a USDC transfer that only the landlord can receive, at most 0.25 USDC per call, with a CallRules rule, on Base Sepolia',
    parameters: method.parameters?.map((parameter) => {
      if (parameter.name === 'permissions')
        return { ...parameter, defaultValue: JSON.stringify(CALL_RULE_PERMISSIONS, null, 2) };
      if (parameter.name === 'chainId') return { ...parameter, defaultValue: CALL_RULE_CHAIN_ID };
      if (parameter.name === 'note')
        return { ...parameter, defaultValue: 'Pay the landlord, at most 0.25 USDC at a time' };
      return parameter;
    }),
  };
}

/** The methods, with the call-rule grant right after the grant it is a variant of. */
export function withCallRuleGrant<M extends GrantMethod>(methods: M[]): M[] {
  return methods.flatMap((method) =>
    method.id === 'wallet_grantPermissions' ? [method, grantWithCallRule(method)] : [method]
  );
}
