// @vitest-environment jsdom
// The owner's warning and the guardian's "more than one open request" read the account's pending
// requests: nothing pending, these requests (each with the manager's answer per network, and its
// approvals while collecting), or could not check. The backend answers a page at a time, and a
// filtered page may hold none while more follow, so the read follows every page. A failed read is
// never taken as nothing pending; the hook tries again on its own a few times, then waits for a
// retry. The backend is faked at the network edge, so core's own client runs; the chain reads
// are stubbed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { computeRequestId, type Ceremony, type CeremonyChain, type CeremonyListEntry } from '@jaw.id/core';
import type { Address, Hex } from 'viem';

const readRecoveryRequestNetworks = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  readRecoveryRequestNetworks: (...args: unknown[]) => readRecoveryRequestNetworks(...args),
}));

const { PENDING_RECOVERIES_RETRY_MS, usePendingRecoveries } = await import('./usePendingRecoveries');

const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const SUBJECT = `0x${'ab'.repeat(64)}` as Hex;
const SALT = `0x${'01'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);

const chain = (chainId: number, status: CeremonyChain['status']): CeremonyChain => ({
  chainId,
  status,
  executeAt: null,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});
const entry = (statuses: CeremonyChain['status'][]): CeremonyListEntry => ({
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: SUBJECT,
  expiry: '2030-01-31T00:00:00.000Z',
  createdAt: '2030-01-01T00:00:00.000Z',
  chains: statuses.map((status, i) => chain(i + 1, status)),
});
const ceremony = (overrides: Partial<Ceremony> = {}): Ceremony => ({
  ...entry(['COLLECTING']),
  salt: SALT,
  configChainId: 1,
  threshold: 3,
  collected: 1,
  guardians: [],
  ...overrides,
});

/**
 * The fake backend: the list pages it serves by cursor (the first page when none), the ceremony it
 * answers with, and whether it is down.
 */
let pages: Record<string, { ceremonies: CeremonyListEntry[]; nextCursor: string | null }>;
let served: Ceremony;
let down: boolean;
let sent: InternalAxiosRequestConfig[];
const original = axios.defaults.adapter;
/** A refusal the backend answers every read with, in its envelope; null while it answers. */
let refusal: { status: number; error: string } | null;
const backend: AxiosAdapter = async (request) => {
  sent.push(request);
  if (down) throw new Error('Network Error');
  if (refusal) {
    const { status, error } = refusal;
    throw Object.assign(new Error(`Request failed with status code ${status}`), {
      isAxiosError: true,
      response: { status, data: { statusCode: status, result: { data: null, error } }, headers: {} },
    });
  }
  const answer = (data: unknown) => ({
    data: { result: { data, error: null } },
    status: 200,
    statusText: 'OK',
    headers: {},
    config: request,
  });
  if (request.method === 'get' && request.url === '/recovery/v2/ceremonies') {
    const { before } = request.params as { before?: string };
    return answer(pages[before ?? 'first']);
  }
  if (request.method === 'get' && request.url === `/recovery/v2/ceremonies/${encodeURIComponent(REQUEST_ID)}`) {
    return answer(served);
  }
  throw new Error(`unexpected ${request.method} ${request.url}`);
};
const listReads = () => sent.filter((request) => request.url === '/recovery/v2/ceremonies');

let latest: ReturnType<typeof usePendingRecoveries> | undefined;
function Probe({ account }: { account?: Address }) {
  latest = usePendingRecoveries(account, 'test-key');
  return null;
}

let container: HTMLDivElement;
let root: Root;
async function render({ account }: { account?: Address } = { account: ACCOUNT }) {
  await act(async () => root.render(createElement(Probe, { account })));
  await wait(0);
}
async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  pages = { first: { ceremonies: [], nextCursor: null } };
  served = ceremony();
  down = false;
  refusal = null;
  sent = [];
  axios.defaults.adapter = backend;
  readRecoveryRequestNetworks.mockReset();
  readRecoveryRequestNetworks.mockImplementation(async (request: CeremonyListEntry) =>
    request.chains.map((entryChain) => ({ chainId: entryChain.chainId, pending: false, executeAt: null }))
  );
  latest = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  axios.defaults.adapter = original;
  vi.useRealTimers();
});

describe('the account’s pending requests', () => {
  it('reads nothing without an account', async () => {
    await render({});

    expect(latest?.status).toBe('idle');
    expect(sent).toEqual([]);
  });

  it('says nothing is pending only when the read answered with none', async () => {
    await render();

    expect(listReads().map((request) => request.params)).toEqual([{ account: ACCOUNT, pending: 'true' }]);
    expect(latest?.status).toBe('none');
  });

  it('include a request the backend serves past the first page', async () => {
    pages = {
      first: { ceremonies: [], nextCursor: 'page-2' },
      'page-2': { ceremonies: [entry(['REQUESTED'])], nextCursor: null },
    };
    await render();

    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
    expect(listReads().map((request) => request.params)).toEqual([
      { account: ACCOUNT, pending: 'true' },
      { account: ACCOUNT, pending: 'true', before: 'page-2' },
    ]);
  });

  it('gives each pending request with the manager’s answer per network, and its approvals while collecting', async () => {
    pages = { first: { ceremonies: [entry(['COLLECTING'])], nextCursor: null } };
    await render();

    expect(latest?.status).toBe('pending');
    expect(latest?.status === 'pending' && latest.requests[0]).toMatchObject({
      requestId: REQUEST_ID,
      onChain: [{ chainId: 1, pending: false, executeAt: null }],
      threshold: 3,
      collected: 1,
    });
  });

  it('leaves the approvals unknown when the request read back is not the one its id names', async () => {
    pages = { first: { ceremonies: [entry(['COLLECTING'])], nextCursor: null } };
    served = ceremony({ salt: `0x${'09'.repeat(32)}` });
    await render();

    expect(latest?.status === 'pending' && latest.requests[0]).toMatchObject({ threshold: null, collected: null });
  });

  it('reads no approvals for a request past collecting them', async () => {
    pages = { first: { ceremonies: [entry(['REQUESTED'])], nextCursor: null } };
    await render();

    expect(sent.some((request) => request.url?.includes(REQUEST_ID))).toBe(false);
    expect(latest?.status === 'pending' && latest.requests[0]).toMatchObject({ threshold: null, collected: null });
  });
});

describe('when the read fails', () => {
  it('says it could not check, never that nothing is pending, when the backend did not answer', async () => {
    down = true;
    await render();

    expect(latest?.status).toBe('failed');
  });

  it('says it could not check when the list could not be read in full', async () => {
    pages = { first: { ceremonies: [], nextCursor: 'more' }, more: { ceremonies: [], nextCursor: 'more' } };
    await render();

    expect(latest?.status).toBe('failed');
  });

  it('tries again on its own after each wait, then waits for a retry', async () => {
    down = true;
    await render();
    expect(listReads()).toHaveLength(1);

    for (const [i, delay] of PENDING_RECOVERIES_RETRY_MS.entries()) {
      await wait(delay);
      expect(listReads()).toHaveLength(i + 2);
      expect(latest?.status).toBe('failed');
    }
    await wait(60_000);
    expect(listReads()).toHaveLength(PENDING_RECOVERIES_RETRY_MS.length + 1);

    down = false;
    await act(async () => latest?.retry());
    await wait(0);
    expect(latest?.status).toBe('none');
  });

  it('keeps the requests it found on screen, marked stale, when a read again fails', async () => {
    pages = { first: { ceremonies: [entry(['REQUESTED'])], nextCursor: null } };
    await render();
    expect(latest?.status).toBe('pending');

    down = true;
    await act(async () => latest?.retry());
    await wait(0);
    expect(latest?.status).toBe('pending');
    expect(latest?.status === 'pending' && latest.stale).toBe(true);
    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
  });

  it('stops trying on its own when the backend refused the read for good', async () => {
    refusal = { status: 403, error: 'ApiKeyInvalidException: the key is not valid' };
    await render();
    expect(latest?.status).toBe('failed');

    await wait(60_000);
    expect(listReads()).toHaveLength(1);
  });

  it('shows the requests once a try of its own gets through', async () => {
    down = true;
    await render();
    expect(latest?.status).toBe('failed');

    down = false;
    pages = { first: { ceremonies: [entry(['REQUESTED'])], nextCursor: null } };
    await wait(PENDING_RECOVERIES_RETRY_MS[0]);
    expect(latest?.status).toBe('pending');
  });
});

describe('a request the backend lists as failed', () => {
  // The backend's `pending` filter, as the list route documents it: a request with one of these
  // statuses on a network is pending, any other is not.
  const LISTED_PENDING: readonly CeremonyChain['status'][] = [
    'COLLECTING',
    'QUEUE_BLOCKED',
    'PENDING',
    'REQUESTED',
    'DISABLED',
    'CANCEL_NOT_DELIVERED',
  ];
  /** Every request of the account: the list route serves them filtered as the backend does. */
  let ceremonies: CeremonyListEntry[];
  const filtering: AxiosAdapter = async (request) => {
    if (request.method === 'get' && request.url === '/recovery/v2/ceremonies') {
      const { pending } = request.params as { pending?: string };
      const listed = (item: CeremonyListEntry) => item.chains.some((c) => LISTED_PENDING.includes(c.status));
      pages = {
        first: {
          ceremonies: ceremonies.filter((item) => pending === undefined || listed(item) === (pending === 'true')),
          nextCursor: null,
        },
      };
    }
    return backend(request);
  };
  /** Whether each network's manager still holds the request. */
  const managerHolds = (holds: boolean) =>
    readRecoveryRequestNetworks.mockImplementation(async (request: CeremonyListEntry) =>
      request.chains.map((entryChain) => ({
        chainId: entryChain.chainId,
        pending: holds,
        executeAt: holds ? '2030-01-03T00:00:00.000Z' : null,
      }))
    );

  beforeEach(() => {
    ceremonies = [entry(['FAILED'])];
    axios.defaults.adapter = filtering;
  });

  it('says nothing is pending when no network holds the request', async () => {
    managerHolds(false);
    await render();

    expect(latest?.status).toBe('none');
  });

  // The backend lists a request as failed when a job died, but the manager may still hold the
  // request, and then anyone can execute it once its delay passes.
  it.fails('warns about a request the backend lists as failed while a network still holds it', async () => {
    managerHolds(true);
    await render();

    expect(latest?.status).toBe('pending');
    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
  });
});
