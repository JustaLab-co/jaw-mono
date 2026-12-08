// @vitest-environment jsdom
// A request on screen is read again every five seconds until no network can move, checked against
// its id before it is shown. A request held back, paused, or with a cancel that did not land can
// still move, so it is read again; one that ended everywhere is not. A read that fails waits twice
// as long each time, or what core's retry rule gives a recovery error, and keeps the last request
// on screen; one the backend refused for good stops the reads and says why. A request the backend
// does not have, or that is not the one its id names, is not read again. Also how a failed read is
// judged: nothing by that id, final, and how long to wait before the next.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  RecoveryBackendError,
  computeRequestId,
  isFinalRecoveryError,
  type Ceremony,
  type CeremonyChain,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';

const getCeremony = vi.fn();
const readRecoveryRequestNetworks = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getCeremony: (...args: unknown[]) => getCeremony(...args),
  readRecoveryRequestNetworks: (...args: unknown[]) => readRecoveryRequestNetworks(...args),
}));

const { RECOVERY_REQUEST_POLL_MS, isNotFound, recoveryReadBackoff, useRecoveryRequest } = await import(
  './useRecoveryRequest'
);

const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const SUBJECT = `0x${'ab'.repeat(64)}` as Hex;
const SALT = `0x${'01'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);

const ceremony = (statuses: CeremonyChain['status'][], overrides: Partial<Ceremony> = {}): Ceremony => ({
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: SUBJECT,
  salt: SALT,
  expiry: '2030-01-01T00:00:00.000Z',
  createdAt: '2029-12-01T00:00:00.000Z',
  configChainId: 8453,
  threshold: 2,
  collected: 2,
  guardians: [],
  chains: statuses.map((status, i) => ({
    chainId: i + 1,
    status,
    executeAt: null,
    requestTxHash: null,
    executeTxHash: null,
    reason: null,
  })),
  ...overrides,
});

let latest: ReturnType<typeof useRecoveryRequest> | undefined;
let withOnChain = false;
function Probe() {
  latest = useRecoveryRequest(REQUEST_ID, 'test-key', { onChain: withOnChain });
  return null;
}

let container: HTMLDivElement;
let root: Root;

/** Renders the hook and lets the first read land. */
async function follow() {
  await act(async () => root.render(createElement(Probe)));
}
/** Lets `ms` pass, with every read that falls due in it. */
async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  getCeremony.mockReset();
  readRecoveryRequestNetworks.mockReset();
  latest = undefined;
  withOnChain = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('following a request', () => {
  it.each([
    ['held back after enough approvals', ['QUEUE_BLOCKED']],
    ['paused on a network', ['DISABLED', 'CANCELLED']],
    ['live where a cancel did not land', ['CANCEL_NOT_DELIVERED', 'CANCELLED']],
  ] as const)('reads a request %s again', async (_, statuses) => {
    getCeremony.mockResolvedValue(ceremony([...statuses]));
    await follow();
    await wait(2 * RECOVERY_REQUEST_POLL_MS);

    expect(getCeremony).toHaveBeenCalledTimes(3);
    expect(latest?.settled).toBe(false);
  });

  it('stops reading once every network ended, a network it never reached included', async () => {
    getCeremony.mockResolvedValue(ceremony(['EXECUTED', 'NOT_INCLUDED']));
    await follow();
    await wait(2 * RECOVERY_REQUEST_POLL_MS);

    expect(getCeremony).toHaveBeenCalledTimes(1);
    expect(latest?.settled).toBe(true);
  });
});

describe('checking what comes back', () => {
  it('shows a request only once it hashes to the id it was read by', async () => {
    getCeremony.mockResolvedValue(ceremony(['COLLECTING']));
    await follow();

    expect(latest?.ceremony?.requestId).toBe(REQUEST_ID);
    expect(latest?.problem).toBeNull();
  });

  it('shows nothing, and reads nothing again, when what came back is not the request its id names', async () => {
    getCeremony.mockResolvedValue(ceremony(['COLLECTING'], { subject: `0x${'cd'.repeat(64)}` }));
    await follow();
    await wait(4 * RECOVERY_REQUEST_POLL_MS);

    expect(latest?.ceremony).toBeNull();
    expect(latest?.problem).toBe('unverified');
    expect(getCeremony).toHaveBeenCalledTimes(1);
  });
});

describe('when a read fails', () => {
  it('stops reading a request the backend does not have', async () => {
    getCeremony.mockRejectedValue(Object.assign(new Error('ceremony_not_found'), { status: 404 }));
    await follow();
    await wait(4 * RECOVERY_REQUEST_POLL_MS);

    expect(latest?.problem).toBe('not-found');
    expect(latest?.ceremony).toBeNull();
    expect(getCeremony).toHaveBeenCalledTimes(1);
  });

  it('waits twice as long after each failed read, and five seconds again once one lands', async () => {
    getCeremony.mockRejectedValue(new Error('Network Error'));
    await follow();
    expect(latest?.failed).toBe(true);

    // 10 s, then 20 s, then 40 s: three more reads in 70 s, not fourteen.
    await wait(70_000);
    expect(getCeremony).toHaveBeenCalledTimes(4);

    getCeremony.mockResolvedValue(ceremony(['COLLECTING']));
    await wait(60_000);
    expect(getCeremony).toHaveBeenCalledTimes(5);
    expect(latest?.failed).toBe(false);
    await wait(RECOVERY_REQUEST_POLL_MS);
    expect(getCeremony).toHaveBeenCalledTimes(6);
  });
});

describe('the request on each network’s chain', () => {
  const marks: RecoveryRequestOnChain[] = [
    { chainId: 1, pending: true, executeAt: '2030-01-02T00:00:00.000Z' },
    { chainId: 2, pending: false, executeAt: null },
  ];

  it('is read with the request once it went past collecting approvals, when asked for', async () => {
    withOnChain = true;
    getCeremony.mockResolvedValue(ceremony(['FAILED', 'REQUESTED']));
    readRecoveryRequestNetworks.mockResolvedValue(marks);
    await follow();

    expect(readRecoveryRequestNetworks).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: REQUEST_ID }),
      'test-key'
    );
    expect(latest?.onChain).toEqual(marks);
  });

  it('is not read while every network is still collecting, nor when not asked for', async () => {
    withOnChain = true;
    getCeremony.mockResolvedValue(ceremony(['COLLECTING']));
    await follow();
    expect(readRecoveryRequestNetworks).not.toHaveBeenCalled();
    expect(latest?.onChain).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    withOnChain = false;
    getCeremony.mockResolvedValue(ceremony(['REQUESTED']));
    await follow();
    expect(readRecoveryRequestNetworks).not.toHaveBeenCalled();
  });
});

describe('a read of the request that fails', () => {
  const refused = (init: Partial<ConstructorParameters<typeof RecoveryBackendError>[0]>) =>
    new RecoveryBackendError({
      code: 'access_refused',
      status: 403,
      detail: null,
      route: 'GET_CEREMONY',
      retry: { kind: 'no' },
      stored: false,
      ...init,
    });

  it('keeps the last request on screen and says the read failed, with what it failed with', async () => {
    const busy = refused({ code: 'gateway', status: 503, retry: { kind: 'soon', afterMs: 2_000 } });
    getCeremony.mockResolvedValueOnce(ceremony(['COLLECTING'])).mockRejectedValueOnce(busy);
    await follow();
    await wait(RECOVERY_REQUEST_POLL_MS);

    expect(latest?.ceremony?.requestId).toBe(REQUEST_ID);
    expect(latest?.failed).toBe(true);
    expect(latest?.error).toBe(busy);
    expect(latest?.stopped).toBe(false);
  });

  it('stops reading, and says why, when the backend refused the read for good', async () => {
    const final = refused({});
    getCeremony.mockRejectedValue(final);
    await follow();
    await wait(10 * 60_000);

    expect(getCeremony).toHaveBeenCalledTimes(1);
    expect(latest?.stopped).toBe(true);
    expect(latest?.error).toBe(final);
  });

  // What core makes of the backend's own 500 on a read: it changes nothing, so it passes soon.
  it('keeps the last request on screen and reads again, never stopping, after a server error', async () => {
    getCeremony.mockResolvedValueOnce(ceremony(['COLLECTING']));
    await follow();
    const serverError = refused({ code: 'internal_error', status: 500, retry: { kind: 'soon', afterMs: 2_000 } });
    getCeremony.mockRejectedValue(serverError);
    await wait(RECOVERY_REQUEST_POLL_MS);

    expect(latest?.ceremony?.requestId).toBe(REQUEST_ID);
    expect(latest?.failed).toBe(true);
    expect(latest?.stopped).toBe(false);

    const reads = getCeremony.mock.calls.length;
    await wait(10 * 60_000);
    expect(getCeremony.mock.calls.length).toBeGreaterThan(reads);
    expect(latest?.stopped).toBe(false);
  });

  it('reads again after the wait core’s retry rule gives a failure that passes soon', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    getCeremony.mockRejectedValueOnce(
      refused({ code: 'gateway', status: 503, retry: { kind: 'soon', afterMs: 2_000 } })
    );
    getCeremony.mockResolvedValue(ceremony(['COLLECTING']));
    await follow();
    expect(getCeremony).toHaveBeenCalledTimes(1);

    // The first retry of an error that passes after 2 s waits 2 s: jitter only adds, here nothing.
    await wait(1_999);
    expect(getCeremony).toHaveBeenCalledTimes(1);
    await wait(1);
    expect(getCeremony).toHaveBeenCalledTimes(2);
    expect(latest?.failed).toBe(false);
    expect(latest?.error).toBeNull();
    vi.mocked(Math.random).mockRestore();
  });
});

describe('how a failed read is judged', () => {
  const refusal = (init: Partial<ConstructorParameters<typeof RecoveryBackendError>[0]>) =>
    new RecoveryBackendError({
      code: 'unknown',
      status: 500,
      detail: null,
      route: 'GET_CEREMONY',
      retry: { kind: 'soon', afterMs: 2_000 },
      stored: false,
      ...init,
    });

  it('takes a 404 as nothing by that id, from the error or its response', () => {
    expect(isNotFound({ status: 404 })).toBe(true);
    expect(isNotFound({ response: { status: 404 } })).toBe(true);
    expect(isNotFound({ status: 500 })).toBe(false);
    expect(isNotFound(new Error('Network Error'))).toBe(false);
    expect(isNotFound(null)).toBe(false);
  });

  it('calls a read final only when the backend answered and the same read gets the same answer', () => {
    expect(isFinalRecoveryError(refusal({ status: 403, retry: { kind: 'no' } }))).toBe(true);
    expect(isFinalRecoveryError(refusal({ status: 400, retry: { kind: 'after-fix' } }))).toBe(true);
    expect(isFinalRecoveryError(refusal({ status: 503, retry: { kind: 'soon', afterMs: 1_000 } }))).toBe(false);
    expect(isFinalRecoveryError(refusal({ status: 429, retry: { kind: 'later' } }))).toBe(false);
    // No answer arrived: never final, whatever rule it carries.
    expect(isFinalRecoveryError(refusal({ code: 'network', status: null, retry: { kind: 'no' } }))).toBe(false);
    expect(isFinalRecoveryError(new Error('Network Error'))).toBe(false);
  });

  it('waits nothing more for a read that will not pass', () => {
    expect(recoveryReadBackoff(refusal({ status: 403, retry: { kind: 'no' } }), 1, 5_000, 60_000)).toBeNull();
  });

  it('waits the longest for a failure that passes later', () => {
    expect(recoveryReadBackoff(refusal({ status: 429, retry: { kind: 'later' } }), 1, 5_000, 60_000)).toBe(60_000);
  });

  it('waits what core’s retry rule gives a failure that passes soon, with its jitter', () => {
    const wait = recoveryReadBackoff(
      refusal({ status: 503, retry: { kind: 'soon', afterMs: 4_000 } }),
      1,
      5_000,
      60_000
    );

    // Never sooner than the wait asked for; jitter adds up to half of it.
    expect(wait).toBeGreaterThanOrEqual(4_000);
    expect(wait).toBeLessThanOrEqual(6_000);
  });

  it('waits twice the last wait, up to the longest, for anything else', () => {
    expect(recoveryReadBackoff(new Error('Network Error'), 1, 5_000, 60_000)).toBe(10_000);
    expect(recoveryReadBackoff(new Error('Network Error'), 5, 40_000, 60_000)).toBe(60_000);
  });

  it('doubles the wait once core’s rule stops resending', () => {
    // Past its attempts, core's rule gives no wait of its own.
    expect(
      recoveryReadBackoff(refusal({ status: 503, retry: { kind: 'soon', afterMs: 4_000 } }), 3, 5_000, 60_000)
    ).toBe(10_000);
  });
});
