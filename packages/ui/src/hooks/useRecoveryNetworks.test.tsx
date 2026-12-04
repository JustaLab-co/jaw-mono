// @vitest-environment jsdom
// Where a recovery change would go, read before the owner signs: the account's own
// `getRecoveryNetworks`, the read `Account.setupRecovery` makes. Until it lands the hook says it is
// loading, never that there is no problem; a read that fails is a named problem with what it
// failed with; `reload` reads again and resolves to the fresh plan. A read that lands for an
// account no longer shown is dropped. The account is a stub with only that read.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RecoveryNetworksPlan, ReachableRecoveryChainConfig } from '@jaw.id/core';
import { useRecoveryNetworks, type UseRecoveryNetworksResult } from './useRecoveryNetworks';

type Reader = { getRecoveryNetworks: () => Promise<RecoveryNetworksPlan> };

const config = (chainId: number, threshold = 1): ReachableRecoveryChainConfig => ({
  chainId,
  status: 'OK',
  deployed: true,
  enrolled: true,
  threshold,
  recoveries: [],
});
const planOn = (chainId: number, threshold = 1): RecoveryNetworksPlan => ({
  base: config(chainId, threshold),
  networks: [{ chainId, status: 'ready', config: config(chainId, threshold) }],
});

/** A read the test answers by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;
let latest: UseRecoveryNetworksResult;
/** Every result the hook gave, in render order. */
let renders: UseRecoveryNetworksResult[];

function Probe({ account, enabled }: { account?: Reader | null; enabled?: boolean }) {
  latest = useRecoveryNetworks({ account, enabled });
  renders.push(latest);
  return null;
}

async function render(props: { account?: Reader | null; enabled?: boolean }) {
  await act(async () => root.render(<Probe {...props} />));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  renders = [];
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useRecoveryNetworks reads where a change would go', () => {
  it('reads the plan with the account’s own read and gives it once it lands', async () => {
    const plan = planOn(8453);
    const account = { getRecoveryNetworks: vi.fn().mockResolvedValue(plan) };
    await render({ account });

    expect(account.getRecoveryNetworks).toHaveBeenCalledTimes(1);
    expect(latest).toMatchObject({ plan, loading: false, problem: null, error: null });
  });

  it('says it is loading, never that there is no problem, until the first read lands', async () => {
    const read = deferred<RecoveryNetworksPlan>();
    await render({ account: { getRecoveryNetworks: () => read.promise } });

    expect(renders.length).toBeGreaterThan(0);
    for (const result of renders) expect(result).toMatchObject({ plan: null, loading: true, problem: null });

    await act(async () => read.resolve(planOn(8453)));
    expect(latest).toMatchObject({ loading: false, problem: null });
    expect(latest.plan).toEqual(planOn(8453));
  });

  it('reads nothing without an account, and stays loading rather than reporting no problem', async () => {
    await render({ account: null });

    expect(latest).toMatchObject({ plan: null, loading: true, problem: null, error: null });
    await expect(latest.reload()).resolves.toBeNull();
  });

  it('reads nothing while it is not enabled, and is neither loading nor failed', async () => {
    const account = { getRecoveryNetworks: vi.fn().mockResolvedValue(planOn(8453)) };
    await render({ account, enabled: false });

    expect(account.getRecoveryNetworks).not.toHaveBeenCalled();
    expect(latest).toMatchObject({ plan: null, loading: false, problem: null, error: null });
  });

  it('reads once it is enabled', async () => {
    const plan = planOn(10);
    const account = { getRecoveryNetworks: vi.fn().mockResolvedValue(plan) };
    await render({ account, enabled: false });
    await render({ account, enabled: true });

    expect(account.getRecoveryNetworks).toHaveBeenCalledTimes(1);
    expect(latest.plan).toBe(plan);
  });

  it('drops the plan once it is no longer enabled', async () => {
    const account = { getRecoveryNetworks: vi.fn().mockResolvedValue(planOn(10)) };
    await render({ account });
    await render({ account, enabled: false });

    expect(latest).toMatchObject({ plan: null, loading: false, problem: null });
  });
});

describe('useRecoveryNetworks when the read fails', () => {
  it('names the problem and keeps what the read failed with, so a screen can say why', async () => {
    const failure = new Error('Network Error');
    await render({ account: { getRecoveryNetworks: vi.fn().mockRejectedValue(failure) } });

    expect(latest).toMatchObject({ plan: null, loading: false, problem: 'lookup-failed' });
    expect(latest.error).toBe(failure);
  });

  it('clears the problem when a reload lands, and resolves to the fresh plan', async () => {
    const plan = planOn(8453);
    const account = {
      getRecoveryNetworks: vi.fn().mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(plan),
    };
    await render({ account });
    expect(latest.problem).toBe('lookup-failed');

    let fresh: RecoveryNetworksPlan | null = null;
    await act(async () => {
      fresh = await latest.reload();
    });

    expect(fresh).toBe(plan);
    expect(latest).toMatchObject({ plan, loading: false, problem: null, error: null });
  });

  it('keeps the problem, with the new failure, when a reload fails too, and resolves to nothing', async () => {
    const second = new Error('still down');
    const account = {
      getRecoveryNetworks: vi.fn().mockRejectedValueOnce(new Error('Network Error')).mockRejectedValueOnce(second),
    };
    await render({ account });

    let fresh: RecoveryNetworksPlan | null | undefined;
    await act(async () => {
      fresh = await latest.reload();
    });

    expect(fresh).toBeNull();
    expect(latest).toMatchObject({ plan: null, loading: false, problem: 'lookup-failed' });
    expect(latest.error).toBe(second);
  });
});

describe('useRecoveryNetworks reload', () => {
  it('reads again after a transaction changed the networks, and shows the fresh plan', async () => {
    const before = planOn(8453, 1);
    const after = planOn(8453, 2);
    const account = { getRecoveryNetworks: vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(after) };
    await render({ account });
    expect(latest.plan).toBe(before);

    let fresh: RecoveryNetworksPlan | null = null;
    await act(async () => {
      fresh = await latest.reload();
    });

    expect(account.getRecoveryNetworks).toHaveBeenCalledTimes(2);
    expect(fresh).toBe(after);
    expect(latest.plan).toBe(after);
  });

  it('shows a plan that failed to reload as failed, not as the plan read before', async () => {
    const account = {
      getRecoveryNetworks: vi.fn().mockResolvedValueOnce(planOn(8453)).mockRejectedValueOnce(new Error('down')),
    };
    await render({ account });

    await act(async () => {
      await latest.reload();
    });

    expect(latest).toMatchObject({ plan: null, problem: 'lookup-failed' });
  });
});

describe('useRecoveryNetworks when the account changes', () => {
  it('shows the plan of the account on screen, not a slower read for the one before', async () => {
    const first = deferred<RecoveryNetworksPlan>();
    const firstAccount = { getRecoveryNetworks: () => first.promise };
    const secondPlan = planOn(10);
    const secondAccount = { getRecoveryNetworks: vi.fn().mockResolvedValue(secondPlan) };
    await render({ account: firstAccount });
    await render({ account: secondAccount });
    expect(latest.plan).toBe(secondPlan);

    await act(async () => first.resolve(planOn(8453)));

    expect(latest.plan).toBe(secondPlan);
  });

  it('does not report a failure of a read for an account no longer on screen', async () => {
    const first = deferred<RecoveryNetworksPlan>();
    const secondPlan = planOn(10);
    await render({ account: { getRecoveryNetworks: () => first.promise } });
    await render({ account: { getRecoveryNetworks: vi.fn().mockResolvedValue(secondPlan) } });

    await act(async () => first.reject(new Error('Network Error')));

    expect(latest).toMatchObject({ plan: secondPlan, problem: null, error: null });
  });

  it('starts from loading for a new account, without the plan of the one before', async () => {
    const second = deferred<RecoveryNetworksPlan>();
    await render({ account: { getRecoveryNetworks: vi.fn().mockResolvedValue(planOn(8453)) } });
    renders = [];
    await render({ account: { getRecoveryNetworks: () => second.promise } });

    expect(latest).toMatchObject({ plan: null, loading: true, problem: null });
  });
});
