// A recovery start on screen when another request of the app takes the screen: the start is
// answered first, once, with the failure it holds or with a clear error that it was interrupted,
// and a start already answered is left as it is. Its screen, still running after it was replaced,
// answers nothing more.
import { describe, it, expect, vi } from 'vitest';
import {
  RecoveryBackendError,
  RecoveryPasskeyNotLinkedError,
  describeRecoveryError,
  standardErrorCodes,
} from '@jaw.id/core';
import type { PendingRequest } from '../utils/types';
import { SDKRequestType } from './sdk-types';
import { RECOVERY_START_INTERRUPTED_MESSAGE, openRecoveryStart } from './open-recovery-start';

const ACCOUNT = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const REQUEST_ID = `0x${'ab'.repeat(32)}` as const;

function start() {
  const onApprove = vi.fn(async () => undefined);
  const onReject = vi.fn(async () => undefined);
  const answer = vi.fn();
  const pending: PendingRequest = {
    origin: 'https://dapp.example',
    type: SDKRequestType.START_RECOVERY,
    requestId: 'req-start',
    correlationId: 'corr-start',
    metadata: null,
    method: 'wallet_startRecovery',
    params: [],
    onApprove,
    onReject,
  };
  return { open: openRecoveryStart(pending, answer), onApprove, onReject, answer };
}

describe('a recovery start another request interrupts', () => {
  it('is answered with a clear error that it was interrupted, before nothing opened', async () => {
    const { open, answer, onApprove, onReject } = start();

    await open.interrupt();

    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(standardErrorCodes.rpc.internal, RECOVERY_START_INTERRUPTED_MESSAGE);
    expect(RECOVERY_START_INTERRUPTED_MESSAGE).toBe(
      'wallet_startRecovery was interrupted: another request from this app took the screen before a recovery request was opened'
    );
    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('is answered with the failure it holds, which names the request that opened anyway', async () => {
    const { open, answer } = start();
    const failure = new RecoveryPasskeyNotLinkedError(
      { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 'credential-1', publicKey: `0x${'66'.repeat(64)}` },
      new RecoveryBackendError({
        code: 'network',
        status: null,
        detail: null,
        route: 'ADD_ACCOUNT_PASSKEY',
        retry: { kind: 'soon', afterMs: 1_000 },
        stored: null,
      })
    );
    open.pending.onRecoveryStartFailed?.(failure);

    await open.interrupt();

    expect(answer).toHaveBeenCalledTimes(1);
    const [code, message, data] = answer.mock.calls[0];
    expect(message).toBe(failure.message);
    // What the app reads from the answer: the request that opened.
    expect(describeRecoveryError({ code, message, data })).toMatchObject({
      kind: 'passkey-not-linked',
      requestId: REQUEST_ID,
      account: ACCOUNT,
    });
  });

  it('is left as it is once its request exists and the app has it', async () => {
    const { open, answer, onApprove } = start();
    await open.pending.onApprove({ requestId: REQUEST_ID });

    await open.interrupt();

    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(answer).not.toHaveBeenCalled();
  });

  it('answers nothing more from its screen once interrupted, and is interrupted only once', async () => {
    const { open, answer, onApprove, onReject } = start();
    await open.interrupt();
    await open.interrupt();

    await open.pending.onApprove({ requestId: REQUEST_ID });
    await open.pending.onReject('User rejected the request', 4001);

    expect(answer).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });
});
