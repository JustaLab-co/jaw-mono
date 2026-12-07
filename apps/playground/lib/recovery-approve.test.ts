import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeRecoveryRequestParams } from '@jaw.id/core';
import {
  RECOVERY_APPROVE_PATH,
  approvalSummary,
  approveFailureMessage,
  approveRecoveryRequest,
  parseRecoveryRequestId,
  playgroundRecoveryApproveUrl,
} from './recovery-approve';

const REQUEST_ID = `0x${'ab'.repeat(32)}` as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('playgroundRecoveryApproveUrl', () => {
  it('points guardians at the playground’s own approve page on the origin it is served from', () => {
    vi.stubGlobal('window', { location: { origin: 'https://playground.jaw.id' } });

    expect(playgroundRecoveryApproveUrl()).toBe('https://playground.jaw.id/recover/approve');
  });

  it('keeps a local dev origin with its port, so the link opens the dev server', () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:3001' } });

    expect(playgroundRecoveryApproveUrl()).toBe('http://localhost:3001/recover/approve');
  });

  it('is the path of the route that reads the request id appended to it', () => {
    expect(RECOVERY_APPROVE_PATH).toBe('/recover/approve');
  });

  it('has no page to name while rendering on the server', () => {
    vi.stubGlobal('window', undefined);

    expect(playgroundRecoveryApproveUrl()).toBeUndefined();
  });
});

describe('parseRecoveryRequestId', () => {
  it('reads the 32-byte request id the link ends with, in either case', () => {
    const mixedCase = `0x${'aB'.repeat(32)}`;

    expect(parseRecoveryRequestId(REQUEST_ID)).toBe(REQUEST_ID);
    expect(parseRecoveryRequestId(mixedCase)).toBe(mixedCase);
  });

  it.each([
    ['a link cut short', REQUEST_ID.slice(0, 40)],
    ['an id one byte too long', `${REQUEST_ID}ab`],
    ['an id without its 0x', 'ab'.repeat(32)],
    ['a segment that is not hex', `0x${'zz'.repeat(32)}`],
    ['no segment', undefined],
    ['a repeated segment', [REQUEST_ID]],
  ])('has no request id for %s', (_, segment) => {
    expect(parseRecoveryRequestId(segment)).toBeUndefined();
  });

  it('accepts only ids the SDK accepts as a request id', () => {
    expect(
      normalizeRecoveryRequestParams([{ requestId: parseRecoveryRequestId(REQUEST_ID) }], 'wallet_approveRecovery')
    ).toEqual({ requestId: REQUEST_ID });
    expect(() =>
      normalizeRecoveryRequestParams([{ requestId: REQUEST_ID.slice(0, 40) }], 'wallet_approveRecovery')
    ).toThrow(expect.objectContaining({ code: -32602 }));
  });
});

describe('approveRecoveryRequest', () => {
  it('asks the wallet for wallet_approveRecovery with the request id, in the envelope the SDK reads', async () => {
    const request = vi.fn().mockResolvedValue({ collected: 1, threshold: 2, queued: false });

    await approveRecoveryRequest({ request }, REQUEST_ID);

    expect(request).toHaveBeenCalledTimes(1);
    const [{ method, params }] = request.mock.calls[0];
    expect(method).toBe('wallet_approveRecovery');
    expect(normalizeRecoveryRequestParams(params, 'wallet_approveRecovery')).toEqual({ requestId: REQUEST_ID });
  });

  it('resolves with what the wallet answered', async () => {
    const approval = { collected: 2, threshold: 2, queued: true };

    await expect(approveRecoveryRequest({ request: async () => approval }, REQUEST_ID)).resolves.toEqual({
      ok: true,
      approval,
    });
  });

  it('resolves with the message of a refusal instead of rejecting', async () => {
    const refusal = Object.assign(new Error('User rejected the request.'), { code: 4001 });

    await expect(
      approveRecoveryRequest(
        {
          request: async () => {
            throw refusal;
          },
        },
        REQUEST_ID
      )
    ).resolves.toEqual({ ok: false, message: 'User rejected the request.' });
  });
});

describe('approveFailureMessage', () => {
  it('says what an Error says', () => {
    expect(approveFailureMessage(new Error('This recovery request has expired'))).toBe(
      'This recovery request has expired'
    );
  });

  it('says what a plain RPC error object says', () => {
    expect(approveFailureMessage({ code: -32602, message: 'This signer is not a guardian' })).toBe(
      'This signer is not a guardian'
    );
  });

  it('names the code of an error that has no message', () => {
    expect(approveFailureMessage({ code: 4001 })).toBe('The wallet refused the approval with code 4001.');
    expect(approveFailureMessage({ code: 4001, message: '  ' })).toBe(
      'The wallet refused the approval with code 4001.'
    );
  });

  it.each([
    ['an object with neither', { reason: { nested: true } }],
    ['a message that is not text', { message: { nested: true } }],
    ['an Error with an empty message', new Error('')],
    ['nothing', undefined],
    ['null', null],
  ])('says the wallet gave no reason for %s, never the value itself', (_, error) => {
    const message = approveFailureMessage(error);

    expect(message).toBe('The wallet refused the approval without saying why.');
    expect(message).not.toContain('[object Object]');
    expect(message).not.toContain('nested');
  });
});

describe('approvalSummary', () => {
  it('says how many approvals the request has of the ones it needs', () => {
    expect(approvalSummary({ collected: 1, threshold: 2, queued: false })).toBe('You approved: 1 of 2.');
    expect(approvalSummary({ collected: 2, threshold: 2, queued: true })).toBe('You approved: 2 of 2.');
  });

  it.each([
    ['an answer without the counts', { queued: true }],
    ['counts that are not numbers', { collected: '1', threshold: '2' }],
    ['no answer', undefined],
    ['null', null],
  ])('says nothing for %s', (_, approval) => {
    expect(approvalSummary(approval)).toBeNull();
  });
});
