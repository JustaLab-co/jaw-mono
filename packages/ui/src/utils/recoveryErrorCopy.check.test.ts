// The look after an approval whose answer never arrived: the request is read again, checked against
// its id, and the guardian's own approval decides when the device knows the guardian's key or
// address; otherwise the approvals counted now against those on screen when it was signed. What a
// recorded approval reads as for the app, and the words for every other step after a look. The
// request read is the network, stubbed here.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRequestId,
  describeRecoveryError,
  type Ceremony,
  type CeremonyChain,
  type CeremonyGuardian,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';

const getCeremony = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getCeremony: (...args: unknown[]) => getCeremony(...args),
}));

const {
  checkRecoveryApproval,
  recoveryApprovalFrom,
  recoveryErrorCopy,
  recoveryErrorCopyOf,
  recoveryNotThereCopy,
  recoveryRefusedCopy,
} = await import('./recoveryErrorCopy');

const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const SUBJECT = `0x${'ab'.repeat(64)}` as Hex;
const SALT = `0x${'01'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const PASSKEY_GUARDIAN = `0x${'51'.repeat(64)}` as Hex;
const WALLET_GUARDIAN: Address = `0x${'aa'.repeat(20)}`;
const STRANGER: Address = `0x${'cc'.repeat(20)}`;

const guardian = (commitment: Hex, approvedAt: string | null, n: number): CeremonyGuardian => ({
  recoveryId: `0x${String(n).repeat(64)}` as Hex,
  provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  commitment,
  delay: 172_800,
  recognized: true,
  approvedAt,
});
const chain = (chainId: number, status: CeremonyChain['status']): CeremonyChain => ({
  chainId,
  status,
  executeAt: null,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});
const ceremony = (overrides: Partial<Ceremony> = {}): Ceremony => ({
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: SUBJECT,
  salt: SALT,
  expiry: '2030-12-04T12:00:00.000Z',
  createdAt: '2030-11-04T12:00:00.000Z',
  configChainId: 8453,
  threshold: 2,
  collected: 1,
  guardians: [
    guardian(PASSKEY_GUARDIAN, null, 1),
    guardian(`0x${'00'.repeat(12)}${'aa'.repeat(20)}`, '2030-11-04T13:00:00.000Z', 2),
  ],
  chains: [chain(8453, 'COLLECTING')],
  ...overrides,
});

beforeEach(() => {
  getCeremony.mockReset();
});

describe('checkRecoveryApproval', () => {
  it('reads the request again by its id, with the app’s key', async () => {
    getCeremony.mockResolvedValue(ceremony());
    await checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: 1 }, apiKey: 'app-key' });

    expect(getCeremony).toHaveBeenCalledWith(REQUEST_ID, 'app-key');
  });

  it('finds the approval of a guardian whose address this device knows', async () => {
    const fresh = ceremony();
    getCeremony.mockResolvedValue(fresh);

    await expect(
      checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: 1 }, guardian: WALLET_GUARDIAN })
    ).resolves.toEqual({ recorded: true, ceremony: fresh });
  });

  it('says a passkey guardian’s approval is not there when its own entry has none, whatever the count', async () => {
    getCeremony.mockResolvedValue(ceremony({ collected: 2 }));

    const { recorded } = await checkRecoveryApproval({
      requestId: REQUEST_ID,
      shown: { collected: 1 },
      guardian: PASSKEY_GUARDIAN,
    });
    expect(recorded).toBe(false);
  });

  it('cannot tell for a key that is none of the request’s guardians', async () => {
    getCeremony.mockResolvedValue(ceremony());

    const { recorded } = await checkRecoveryApproval({
      requestId: REQUEST_ID,
      shown: { collected: 1 },
      guardian: STRANGER,
    });
    expect(recorded).toBeNull();
  });

  it('counts the approvals now against those on screen when the guardian is not known here', async () => {
    getCeremony.mockResolvedValueOnce(ceremony({ collected: 2 })).mockResolvedValueOnce(ceremony({ collected: 1 }));

    await expect(checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: 1 } })).resolves.toMatchObject({
      recorded: true,
    });
    await expect(checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: 1 } })).resolves.toMatchObject({
      recorded: false,
    });
  });

  it('cannot tell by count when either count could not be read', async () => {
    getCeremony.mockResolvedValueOnce(ceremony({ collected: null })).mockResolvedValueOnce(ceremony());

    await expect(checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: 1 } })).resolves.toMatchObject({
      recorded: null,
    });
    await expect(checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: null } })).resolves.toMatchObject({
      recorded: null,
    });
  });

  it('refuses what came back when it is not the request the id names', async () => {
    getCeremony.mockResolvedValue(ceremony({ salt: `0x${'09'.repeat(32)}` }));

    await expect(
      checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: 1 }, guardian: WALLET_GUARDIAN })
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('passes on a read that failed', async () => {
    const failure = new Error('Network Error');
    getCeremony.mockRejectedValue(failure);

    await expect(checkRecoveryApproval({ requestId: REQUEST_ID, shown: { collected: 1 } })).rejects.toBe(failure);
  });
});

describe('recoveryApprovalFrom', () => {
  it('answers with the approvals and the threshold read, not queued while collecting', () => {
    expect(recoveryApprovalFrom(ceremony())).toEqual({ collected: 1, threshold: 2, queued: false });
  });

  it('is not queued while held back by a daily limit, nor on a network the request never reaches', () => {
    expect(
      recoveryApprovalFrom(ceremony({ chains: [chain(8453, 'QUEUE_BLOCKED'), chain(10, 'NOT_INCLUDED')] })).queued
    ).toBe(false);
  });

  it('is queued once a network went past collecting', () => {
    expect(recoveryApprovalFrom(ceremony({ chains: [chain(8453, 'COLLECTING'), chain(10, 'PENDING')] })).queued).toBe(
      true
    );
  });

  it('counts approvals and threshold that could not be read as none', () => {
    expect(recoveryApprovalFrom(ceremony({ collected: null, threshold: null }))).toEqual({
      collected: 0,
      threshold: 0,
      queued: false,
    });
  });
});

describe('the words after a look, for every step', () => {
  it('offers an approval that is not there again, without saying the passkey is asked when it is not', () => {
    expect(recoveryNotThereCopy('approve')).toMatchObject({
      body: 'It isn’t on the request, so nothing was saved. Try again.',
      action: { kind: 'retry-now' },
      failed: true,
    });
  });

  it('says a step with no words of its own did not go through, and offers it again', () => {
    expect(recoveryNotThereCopy('start')).toEqual({
      title: 'It didn’t go through',
      body: 'Nothing was saved. Try again.',
      action: { kind: 'retry-now' },
      check: false,
      failed: true,
    });
  });

  it.each([
    ['setup', 'This change can’t be sent as it is', 'Nothing was signed. Ask the app to check the guardians it sent.'],
    ['repair', 'This change can’t be sent as it is', 'Nothing was signed. Ask the app to check the guardians it sent.'],
    [
      'start',
      'This account can’t be recovered from here',
      'Recovery isn’t set up for it on a network that answered. Nothing was started.',
    ],
    ['approve', 'This can’t go ahead', 'Nothing was signed.'],
  ] as const)('words core’s refusal at the %s step as nothing done, offering only to close', (step, title, body) => {
    expect(recoveryRefusedCopy(step)).toEqual({ title, body, action: { kind: 'close' }, check: false, failed: true });
  });

  it('says a request is open although the new passkey was not linked, as no failure', () => {
    expect(
      recoveryErrorCopy(
        {
          kind: 'passkey-not-linked',
          requestId: REQUEST_ID,
          account: ACCOUNT,
          credentialId: 'credential-1',
          retry: { kind: 'no' },
          stored: true,
        },
        { viewer: 'recovering', step: 'start' }
      )
    ).toMatchObject({
      title: 'Your request is open',
      body: 'Your guardians can approve it, but your new passkey couldn’t be linked to the account yet. Signing in with it won’t find the account until it is linked.',
      action: { kind: 'none' },
    });
  });

  it('words any error a recovery call threw as the copy of its description', () => {
    const offline = new RecoveryBackendError({
      code: 'network',
      status: null,
      detail: null,
      route: 'SUBMIT_ADMIN_BATCH',
      retry: { kind: 'soon', afterMs: 2_000 },
      stored: null,
    });
    const context = { viewer: 'owner', step: 'setup' } as const;

    const copy = recoveryErrorCopyOf(offline, context);
    expect(copy).toEqual(recoveryErrorCopy(describeRecoveryError(offline), context));
    expect(copy.title).toBe('You’re offline or the service can’t be reached');
    expect(recoveryErrorCopyOf(new Error('boom'), context).title).toBe('Something went wrong');
  });
});
