// @vitest-environment jsdom
// A request on screen is read again every five seconds until no network can move. A request held
// back, paused, or with a cancel that did not land can still move, so it is read again; one that
// ended everywhere is not.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Ceremony, CeremonyChain } from '@jaw.id/core';
import type { Hex } from 'viem';

const getCeremony = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getCeremony: (...args: unknown[]) => getCeremony(...args),
}));

const { RECOVERY_REQUEST_POLL_MS, useRecoveryRequest } = await import('./useRecoveryRequest');

const REQUEST_ID = `0x${'7f'.repeat(32)}` as Hex;

const ceremony = (statuses: CeremonyChain['status'][]): Ceremony => ({
  requestId: REQUEST_ID,
  account: '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d',
  subject: `0x${'ab'.repeat(64)}`,
  salt: `0x${'01'.repeat(32)}`,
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
});

let settled: boolean | undefined;
function Probe() {
  settled = useRecoveryRequest(REQUEST_ID, 'test-key').settled;
  return null;
}

let container: HTMLDivElement;
let root: Root;

/** Renders the hook and lets the first read and the next tick run. */
async function followFor(ticks: number) {
  await act(async () => root.render(createElement(Probe)));
  for (let tick = 0; tick < ticks; tick++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_REQUEST_POLL_MS);
    });
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  getCeremony.mockReset();
  settled = undefined;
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
    await followFor(2);

    expect(getCeremony).toHaveBeenCalledTimes(3);
    expect(settled).toBe(false);
  });

  it('stops reading once every network ended, a network it never reached included', async () => {
    getCeremony.mockResolvedValue(ceremony(['EXECUTED', 'NOT_INCLUDED']));
    await followFor(2);

    expect(getCeremony).toHaveBeenCalledTimes(1);
    expect(settled).toBe(true);
  });
});
