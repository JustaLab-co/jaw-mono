import { describe, it, expect } from 'vitest';

import { toDialogCalls } from './calls';

const TARGET = '0x3333333333333333333333333333333333333333';
const CHECKER = '0x8888888888888888888888888888888888888888';

/**
 * Both grant hosts, ReactUIHandler and keys.jaw.id, turn the requested calls into the rows the
 * dialog shows. The checker is part of what the passkey signs, so it has to survive that step in
 * both, or the screen shows a narrower permission than the one being signed.
 */
describe('the calls a grant screen shows', () => {
  it('keeps the checker the dapp asked for', () => {
    const [call] = toDialogCalls([{ target: TARGET, selector: '0xa9059cbb', checker: CHECKER }], {});

    expect(call.checker).toBe(CHECKER);
  });

  // The screen states the rule the grant makes the checker from, so it has to survive too.
  it('keeps the rule the checker is made from, and adds none to a call without one', () => {
    const rule = '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d';
    const [ruled, plain] = toDialogCalls(
      [
        { target: TARGET, selector: '0xa9059cbb', checker: CHECKER, rule },
        { target: TARGET, selector: '0xa9059cbb' },
      ],
      {}
    );

    expect(ruled.rule).toBe(rule);
    expect(plain).not.toHaveProperty('rule');
  });

  // The SDK reads `rule: null` as no rule, so the screen reads the checker's code instead.
  it('carries no rule for a call that sends rule: null', () => {
    const [call] = toDialogCalls([{ target: TARGET, selector: '0xa9059cbb', checker: CHECKER, rule: null }], {});

    expect(call).not.toHaveProperty('rule');
    expect(call.checker).toBe(CHECKER);
  });

  it('names a selector by its resolved signature, and falls back to the raw hex until it resolves', () => {
    const request = [{ target: TARGET, selector: '0xA9059CBB' }];

    expect(toDialogCalls(request, {})[0].functionSignature).toBe('0xA9059CBB');
    expect(toDialogCalls(request, { '0xa9059cbb': 'transfer(address,uint256)' })[0].functionSignature).toBe(
      'transfer(address,uint256)'
    );
  });

  it('prefers the signature the dapp sent over a lookup', () => {
    const [call] = toDialogCalls(
      [{ target: TARGET, selector: '0xa9059cbb', functionSignature: 'transfer(address,uint256)' }],
      { '0xa9059cbb': 'something_else()' }
    );

    expect(call.functionSignature).toBe('transfer(address,uint256)');
  });

  it('says so when a call has neither a selector nor a signature', () => {
    expect(toDialogCalls([{ target: TARGET }], {})[0].functionSignature).toBe('Unknown Function');
  });
});
