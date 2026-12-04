// What a keys recovery screen answers the app with when it ends in an error: the numeric code, the
// message and the `data` the app reads with `describeRecoveryError`, the same for every kind of
// failure a recovery screen can end on, and never the error's stack.
import { describe, it, expect } from 'vitest';
import {
  RecoveryBackendError,
  RecoveryListIncompleteError,
  RecoveryPasskeyNotLinkedError,
  describeRecoveryError,
  standardErrorCodes,
  standardErrors,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';

import { recoveryAnswer } from './recovery-error';

const ACCOUNT = '0x2222222222222222222222222222222222222222' as Address;
const REQUEST_ID = `0x${'ab'.repeat(32)}` as Hex;
const SUBJECT = `0x${'55'.repeat(64)}` as Hex;

const held = () =>
  new RecoveryBackendError({
    code: 'quota_exceeded',
    status: 429,
    detail: 'account',
    route: 'APPROVE_CEREMONY',
    retry: { kind: 'later' },
    stored: true,
  });

describe('recoveryAnswer', () => {
  it('answers a recovery backend failure with its numeric code and what the app reads as data', () => {
    const error = held();

    const answer = recoveryAnswer(error);

    expect(answer).toEqual({
      code: standardErrorCodes.rpc.limitExceeded,
      message: error.message,
      data: { code: 'quota_exceeded', status: 429, detail: 'account', retry: { kind: 'later' }, stored: true },
    });
    expect(describeRecoveryError(answer)).toMatchObject({ kind: 'already-approved-held' });
  });

  it('answers a network that is switched off with -32000, so the app reads it as the network being off', () => {
    const answer = recoveryAnswer(
      new RecoveryBackendError({
        code: 'chain_disabled',
        status: 409,
        detail: '8453',
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'after-fix' },
        stored: false,
      })
    );

    expect(answer.code).toBe(standardErrorCodes.rpc.invalidInput);
    expect(describeRecoveryError(answer)).toMatchObject({ kind: 'network-off' });
  });

  it("answers a dismissed passkey prompt as the user's no (4001)", () => {
    const dismissed = Object.assign(new Error('The operation either timed out or was not allowed.'), {
      name: 'NotAllowedError',
    });

    const answer = recoveryAnswer(dismissed);

    expect(answer.code).toBe(standardErrorCodes.provider.userRejectedRequest);
    expect(answer).not.toHaveProperty('data');
  });

  it("keeps core's refusal before any prompt as -32602, with its own words", () => {
    const answer = recoveryAnswer(
      standardErrors.rpc.invalidParams({ message: 'This signer is not a guardian of recovery request 0x01' })
    );

    expect(answer.code).toBe(standardErrorCodes.rpc.invalidParams);
    expect(answer.message).toBe('This signer is not a guardian of recovery request 0x01');
  });

  it('carries the request a start opened without its passkey linked, so the app can follow it', () => {
    const error = new RecoveryPasskeyNotLinkedError(
      { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 'cred-new', publicKey: SUBJECT },
      new Error('link refused')
    );

    const answer = recoveryAnswer(error);

    expect(answer.code).toBe(standardErrorCodes.rpc.internal);
    expect(answer.message).toBe(error.message);
    expect(describeRecoveryError(answer)).toMatchObject({ kind: 'passkey-not-linked', requestId: REQUEST_ID });
  });

  it('carries the account whose requests could not all be read', () => {
    const answer = recoveryAnswer(new RecoveryListIncompleteError(ACCOUNT));

    expect(answer.code).toBe(standardErrorCodes.rpc.internal);
    expect(answer.data).toEqual({ name: 'RecoveryListIncompleteError', account: ACCOUNT });
  });

  it('answers any other error as internal (-32603) with its message', () => {
    expect(recoveryAnswer(new Error('relay down'))).toMatchObject({
      code: standardErrorCodes.rpc.internal,
      message: 'relay down',
    });
    expect(recoveryAnswer('relay down')).toMatchObject({
      code: standardErrorCodes.rpc.internal,
      message: 'relay down',
    });
    expect(recoveryAnswer(undefined)).toMatchObject({
      code: standardErrorCodes.rpc.internal,
      message: 'The recovery request failed',
    });
  });

  it('never carries the stack, and leaves data out when the error has none', () => {
    const answers = [held(), new Error('relay down'), standardErrors.rpc.invalidParams({ message: 'no' })].map(
      recoveryAnswer
    );

    for (const answer of answers) expect(Object.keys(answer)).not.toContain('stack');
    expect(JSON.stringify(answers)).not.toContain('at ');
    expect(Object.keys(recoveryAnswer(standardErrors.rpc.invalidParams({ message: 'no' })))).toEqual([
      'code',
      'message',
    ]);
  });
});
