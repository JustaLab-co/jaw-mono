// @vitest-environment jsdom
// How a relayed change is followed: polled while a network is on its way, and while one is paused,
// further apart each time; a batch the backend no longer has stops being polled and says so; a
// poll that fails backs off and keeps the last statuses, and one the backend refused for good stops
// the polling with why; a network still on its way after five minutes says it is taking a while.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RecoveryBackendError, type AdminBatchChain } from '@jaw.id/core';
import type { Hex } from 'viem';

const getAdminBatch = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getAdminBatch: (...args: unknown[]) => getAdminBatch(...args),
}));

const {
  useRecoveryRelayBatches,
  useRecoveryRelayStatus,
  RECOVERY_RELAY_POLL_MS,
  RECOVERY_RELAY_POLL_MAX_MS,
  RECOVERY_RELAY_POLL_TIMEOUT_MS,
} = await import('./useRecoveryRelayStatus');
type Result = ReturnType<typeof useRecoveryRelayStatus>;

const BATCH = `0x${'ab'.repeat(32)}` as Hex;
const OTHER_BATCH = `0x${'cd'.repeat(32)}` as Hex;
const on = (status: AdminBatchChain['status'], chainId = 8453): AdminBatchChain => ({ chainId, status, txHash: null });

let container: HTMLDivElement;
let root: Root;
let latest: Result;

function Probe({ batchId, initial, apiKey }: { batchId?: Hex; initial: AdminBatchChain[]; apiKey?: string }) {
  latest = useRecoveryRelayStatus(batchId, initial, apiKey);
  return null;
}

async function follow(initial: AdminBatchChain[]) {
  await act(async () => root.render(<Probe batchId={BATCH} initial={initial} />));
}

/** Let `ms` pass, and every poll it triggers land. */
async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  getAdminBatch.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('following a relayed change', () => {
  it('polls while a network is on its way, and stops once none can move', async () => {
    getAdminBatch.mockResolvedValueOnce({ chains: [on('SUBMITTED')] }).mockResolvedValue({ chains: [on('COMPLETED')] });
    await follow([on('PENDING')]);
    expect(latest.settled).toBe(false);

    await wait(RECOVERY_RELAY_POLL_MS);
    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.chains).toEqual([on('COMPLETED')]);
    expect(latest.settled).toBe(true);

    await wait(10 * RECOVERY_RELAY_POLL_MAX_MS);
    expect(getAdminBatch).toHaveBeenCalledTimes(2);
  });

  it('keeps polling a paused network, further apart each time up to a minute, until it moves', async () => {
    getAdminBatch.mockResolvedValue({ chains: [on('DISABLED')] });
    await follow([on('DISABLED')]);
    expect(latest.settled).toBe(false);

    // 3s, then 6s, 12s, 24s, 48s, then a minute apart.
    const gaps = [3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000];
    for (const [i, gap] of gaps.entries()) {
      await wait(gap - 1);
      expect(getAdminBatch).toHaveBeenCalledTimes(i);
      await wait(1);
      expect(getAdminBatch).toHaveBeenCalledTimes(i + 1);
    }

    getAdminBatch.mockResolvedValue({ chains: [on('COMPLETED')] });
    await wait(60_000);
    expect(latest.chains).toEqual([on('COMPLETED')]);
    expect(latest.settled).toBe(true);
  });

  it('stops polling a batch the backend answers 404 for, says so, and keeps its last statuses', async () => {
    getAdminBatch.mockRejectedValue(Object.assign(new Error('batch_not_found'), { status: 404 }));
    await follow([on('PENDING')]);

    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.missing).toBe(true);
    expect(latest.chains).toEqual([on('PENDING')]);
    expect(latest.settled).toBe(true);

    await wait(10 * RECOVERY_RELAY_POLL_MAX_MS);
    expect(getAdminBatch).toHaveBeenCalledTimes(1);
  });

  it('backs off after a poll that fails for another reason, keeping the last statuses on screen', async () => {
    getAdminBatch.mockRejectedValue(new Error('Network Error'));
    await follow([on('PENDING')]);

    await wait(RECOVERY_RELAY_POLL_MS);
    expect(getAdminBatch).toHaveBeenCalledTimes(1);
    expect(latest.missing).toBe(false);
    await wait(RECOVERY_RELAY_POLL_MS);
    expect(getAdminBatch).toHaveBeenCalledTimes(1);
    await wait(RECOVERY_RELAY_POLL_MS);
    expect(getAdminBatch).toHaveBeenCalledTimes(2);
    expect(latest.chains).toEqual([on('PENDING')]);
  });

  it('polls nothing for a change whose every network already ended', async () => {
    await follow([on('COMPLETED'), on('SKIPPED', 10)]);
    await wait(RECOVERY_RELAY_POLL_MAX_MS);

    expect(getAdminBatch).not.toHaveBeenCalled();
    expect(latest.settled).toBe(true);
    expect(latest.chains).toEqual([on('COMPLETED'), on('SKIPPED', 10)]);
  });

  it('reads the batch with the app’s key', async () => {
    getAdminBatch.mockResolvedValue({ chains: [on('COMPLETED')] });
    await act(async () => root.render(<Probe batchId={BATCH} initial={[on('PENDING')]} apiKey="app-key" />));
    await wait(RECOVERY_RELAY_POLL_MS);

    expect(getAdminBatch).toHaveBeenCalledWith(BATCH, 'app-key');
  });

  it('says the last poll failed, and stops saying so once a poll lands', async () => {
    getAdminBatch.mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue({ chains: [on('SUBMITTED')] });
    await follow([on('PENDING')]);

    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.failed).toBe(true);
    expect(latest.error).toBeNull();
    expect(latest.chains).toEqual([on('PENDING')]);

    await wait(2 * RECOVERY_RELAY_POLL_MS);
    expect(latest.failed).toBe(false);
    expect(latest.chains).toEqual([on('SUBMITTED')]);
  });

  it('stops polling, and says why, when the backend refused the read for good', async () => {
    const refused = new RecoveryBackendError({
      code: 'unknown',
      status: 403,
      detail: null,
      route: 'GET_ADMIN_BATCH',
      retry: { kind: 'no' },
      stored: false,
    });
    getAdminBatch.mockRejectedValue(refused);
    await follow([on('PENDING')]);

    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.failed).toBe(true);
    expect(latest.error).toBe(refused);
    expect(latest.chains).toEqual([on('PENDING')]);

    await wait(10 * RECOVERY_RELAY_POLL_MAX_MS);
    expect(getAdminBatch).toHaveBeenCalledTimes(1);
  });

  it('says a network is taking a while after five minutes on its way, and keeps polling further apart', async () => {
    getAdminBatch.mockResolvedValue({ chains: [on('SUBMITTED')] });
    await follow([on('PENDING')]);
    const polls = RECOVERY_RELAY_POLL_TIMEOUT_MS / RECOVERY_RELAY_POLL_MS;

    await wait(RECOVERY_RELAY_POLL_TIMEOUT_MS - 1);
    expect(getAdminBatch).toHaveBeenCalledTimes(polls - 1);
    expect(latest.timedOut).toBe(false);
    await wait(1);
    expect(getAdminBatch).toHaveBeenCalledTimes(polls);
    expect(latest.timedOut).toBe(true);
    expect(latest.settled).toBe(false);

    await wait(2 * RECOVERY_RELAY_POLL_MS - 1);
    expect(getAdminBatch).toHaveBeenCalledTimes(polls);
    await wait(1);
    expect(getAdminBatch).toHaveBeenCalledTimes(polls + 1);

    getAdminBatch.mockResolvedValue({ chains: [on('COMPLETED')] });
    await wait(4 * RECOVERY_RELAY_POLL_MS);
    expect(latest.settled).toBe(true);
    expect(latest.timedOut).toBe(false);
  });

  it('stops polling once the screen is gone', async () => {
    getAdminBatch.mockResolvedValue({ chains: [on('SUBMITTED')] });
    await follow([on('PENDING')]);
    await wait(RECOVERY_RELAY_POLL_MS);
    expect(getAdminBatch).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    await wait(10 * RECOVERY_RELAY_POLL_MAX_MS);

    expect(getAdminBatch).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });

  it('follows a new batch from its own statuses', async () => {
    getAdminBatch.mockImplementation(async (id: Hex) => ({
      chains: id === BATCH ? [on('SUBMITTED')] : [on('COMPLETED', 10)],
    }));
    await follow([on('PENDING')]);
    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.chains).toEqual([on('SUBMITTED')]);

    await act(async () => root.render(<Probe batchId={OTHER_BATCH} initial={[on('PENDING', 10)]} />));
    expect(latest.chains).toEqual([on('PENDING', 10)]);
    expect(latest.settled).toBe(false);

    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.chains).toEqual([on('COMPLETED', 10)]);
    expect(latest.settled).toBe(true);
  });

  it('polls nothing without a batch id', async () => {
    await act(async () => root.render(<Probe initial={[on('PENDING')]} />));
    await wait(RECOVERY_RELAY_POLL_MAX_MS);

    expect(getAdminBatch).not.toHaveBeenCalled();
  });
});

describe('following several batches', () => {
  function Batches({ batches }: { batches: Parameters<typeof useRecoveryRelayBatches>[0] }) {
    latest = useRecoveryRelayBatches(batches);
    return null;
  }

  it('lists every batch’s networks in order and polls each until none can move', async () => {
    getAdminBatch.mockImplementation(async (id: Hex) => ({
      chains: id === BATCH ? [on('COMPLETED', 10)] : [on('DEAD', 8453)],
    }));
    await act(async () =>
      root.render(
        <Batches
          batches={[
            { batchId: BATCH, chains: [on('PENDING', 10)] },
            { batchId: OTHER_BATCH, chains: [on('PENDING', 8453)] },
          ]}
        />
      )
    );
    expect(latest.chains).toEqual([on('PENDING', 10), on('PENDING', 8453)]);

    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.chains).toEqual([on('COMPLETED', 10), on('DEAD', 8453)]);
    expect(latest.settled).toBe(true);
    expect(getAdminBatch.mock.calls.map(([id]) => id)).toEqual([BATCH, OTHER_BATCH]);
  });

  it('keeps polling the others when the backend no longer has one of them, and says one is missing', async () => {
    getAdminBatch.mockImplementation(async (id: Hex) => {
      if (id === BATCH) throw Object.assign(new Error('batch_not_found'), { status: 404 });
      return { chains: [on('SUBMITTED', 8453)] };
    });
    await act(async () =>
      root.render(
        <Batches
          batches={[
            { batchId: BATCH, chains: [on('PENDING', 10)] },
            { batchId: OTHER_BATCH, chains: [on('PENDING', 8453)] },
          ]}
        />
      )
    );

    await wait(RECOVERY_RELAY_POLL_MS);
    expect(latest.missing).toBe(true);
    expect(latest.settled).toBe(false);
    expect(latest.chains).toEqual([on('PENDING', 10), on('SUBMITTED', 8453)]);

    getAdminBatch.mockClear();
    getAdminBatch.mockResolvedValue({ chains: [on('COMPLETED', 8453)] });
    await wait(RECOVERY_RELAY_POLL_MS);
    expect(getAdminBatch.mock.calls.map(([id]) => id)).toEqual([OTHER_BATCH]);
    expect(latest.chains).toEqual([on('PENDING', 10), on('COMPLETED', 8453)]);
    expect(latest.settled).toBe(true);
  });
});
