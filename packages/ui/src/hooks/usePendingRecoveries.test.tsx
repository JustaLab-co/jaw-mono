// @vitest-environment jsdom
// The owner's warning and the guardian's "more than one open request" read the account's requests
// that are open somewhere, as core's `readRecoveryRequests` sorts them: nothing pending, these
// requests (each with the manager's answer per network, and its approvals while collecting), or
// could not check, with what the read could not cover. The requests the backend lists as open are
// read page by page, and the recent ones whatever the backend calls them, so a recent request it
// lists as failed that a network still holds is warned about. A failed read is never taken as
// nothing pending; the hook tries again on its own a few times, then waits for a retry. The backend
// and the managers are faked at the network edge, so core's own client runs.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { computeRequestId, type Ceremony, type CeremonyChain, type CeremonyListEntry } from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import { recoveryManagerFetch, type ManagerHold, type ManagerReads } from '../utils/recoveryManager.fixtures';
import { RecoveryCheckFailed, RecoveryWarning } from '../components/RecoveryWarning';
import {
  MAX_PENDING_APPROVAL_READS,
  PENDING_APPROVALS_IN_FLIGHT,
  PENDING_RECOVERIES_RETRY_MS,
  usePendingRecoveries,
} from './usePendingRecoveries';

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

/** The statuses the backend's `pending` filter keeps a request for, on any of its networks. */
const LISTED_PENDING: readonly CeremonyChain['status'][] = [
  'COLLECTING',
  'QUEUE_BLOCKED',
  'PENDING',
  'REQUESTED',
  'DISABLED',
  'CANCEL_NOT_DELIVERED',
];

/**
 * One page of `all`, newest first, as the backend's list route pages it: it reads on from the
 * cursor 50 requests at a time, keeps those the `pending` filter keeps, and ends once it keeps 50
 * or has read 500, with a cursor while any are left.
 */
function listPage(
  all: readonly CeremonyListEntry[],
  { before, pending }: { before?: string; pending?: string }
): { ceremonies: CeremonyListEntry[]; nextCursor: string | null } {
  const keeps = (item: CeremonyListEntry) =>
    pending === undefined || item.chains.some((c) => LISTED_PENDING.includes(c.status)) === (pending === 'true');
  const ceremonies: CeremonyListEntry[] = [];
  let from = before === undefined ? 0 : Number(before);
  for (let scanned = 50; ; scanned += 50) {
    const chunk = all.slice(from, from + 50);
    for (const [i, item] of chunk.entries()) {
      if (keeps(item)) ceremonies.push(item);
      if (ceremonies.length === 50) {
        const next = from + i + 1;
        return { ceremonies, nextCursor: next < all.length ? String(next) : null };
      }
    }
    from += chunk.length;
    if (from >= all.length) return { ceremonies, nextCursor: null };
    if (scanned >= 500) return { ceremonies, nextCursor: String(from) };
  }
}

/**
 * The fake backend: every request of the account, newest first, which its list route pages as the
 * real one does; the ceremony it answers with; whether it is down, and whether only the read
 * through the `pending` filter is.
 */
let history: CeremonyListEntry[];
let filteredDown: boolean;
let served: Ceremony;
let down: boolean;
let sent: InternalAxiosRequestConfig[];
const original = axios.defaults.adapter;
/** A refusal the backend answers every read with, in its envelope; null while it answers. */
let refusal: { status: number; error: string } | null;
/**
 * A proxy in front of the backend answering every read itself, without the backend's envelope,
 * with the wait it names in `Retry-After` (seconds); null while it lets reads through.
 */
let proxy: { status: number; retryAfter: string } | null;
/** When each read of the account's config reached the backend, by the clock the test runs. */
let accountReadTimes: number[];
const backend: AxiosAdapter = async (request) => {
  sent.push(request);
  if (request.url === `/recovery/v2/configs/${ACCOUNT}`) accountReadTimes.push(Date.now());
  if (down) throw new Error('Network Error');
  if (refusal) {
    const { status, error } = refusal;
    throw Object.assign(new Error(`Request failed with status code ${status}`), {
      isAxiosError: true,
      response: { status, data: { statusCode: status, result: { data: null, error } }, headers: {} },
    });
  }
  if (proxy) {
    const { status, retryAfter } = proxy;
    throw Object.assign(new Error(`Request failed with status code ${status}`), {
      isAxiosError: true,
      response: { status, data: 'Service Unavailable', headers: { 'retry-after': retryAfter } },
    });
  }
  const answer = (data: unknown) => ({
    data: { result: { data, error: null } },
    status: 200,
    statusText: 'OK',
    headers: {},
    config: request,
  });
  if (request.method === 'get' && request.url === `/recovery/v2/configs/${ACCOUNT}`) {
    return answer({ chains: [] });
  }
  if (request.method === 'get' && request.url === '/recovery/v2/ceremonies') {
    const params = request.params as { before?: string; pending?: string };
    if (filteredDown && params.pending === 'true') throw new Error('Network Error');
    return answer(listPage(history, params));
  }
  if (request.method === 'get' && request.url === `/recovery/v2/ceremonies/${encodeURIComponent(REQUEST_ID)}`) {
    return answer(served);
  }
  throw new Error(`unexpected ${request.method} ${request.url}`);
};
const listReads = () => sent.filter((request) => request.url === '/recovery/v2/ceremonies');
/** One per read of the account: the config is read first, so a read that fails stops there. */
const accountReads = () => sent.filter((request) => request.url === `/recovery/v2/configs/${ACCOUNT}`);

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
/**
 * Lets a read already on its way land: its backend reads, then its chain reads, a millisecond at a
 * time for 50 ms, far short of the hook's next try of its own.
 */
async function settleReads() {
  for (let ms = 0; ms < 50; ms++) await wait(1);
}

/** What each network's manager holds for the request; none, unless a test says so. */
let held: (chainId: number, requestId: Hex) => ManagerHold;
let chainReads: ManagerReads;
/** Every network's manager holds every request: each one the backend reports as waiting landed. */
const managersHoldEvery = () => {
  held = () => ({ account: ACCOUNT, executeAt: '2030-01-03T00:00:00.000Z' });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  history = [];
  filteredDown = false;
  served = ceremony();
  down = false;
  refusal = null;
  proxy = null;
  accountReadTimes = [];
  sent = [];
  axios.defaults.adapter = backend;
  held = () => null;
  const managers = recoveryManagerFetch((chainId, requestId) => held(chainId, requestId));
  chainReads = managers.reads;
  vi.stubGlobal('fetch', managers.fetch);
  latest = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  axios.defaults.adapter = original;
  vi.unstubAllGlobals();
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

    // The open requests through the backend's pending filter, and the recent ones unfiltered.
    const params = listReads().map((request) => request.params);
    expect(params).toHaveLength(2);
    expect(params).toContainEqual({ account: ACCOUNT, pending: 'true' });
    expect(params).toContainEqual({ account: ACCOUNT });
    expect(latest?.status).toBe('none');
  });

  it('include a request the backend serves past the first page', async () => {
    // 55 open requests, newest first: a page holds 50, so the last one is on the second.
    const idOf = (n: number) => computeRequestId(ACCOUNT, SUBJECT, `0x${(n + 1).toString(16).padStart(64, '0')}`);
    history = Array.from({ length: 55 }, (_, n) => ({
      ...entry(['REQUESTED']),
      requestId: idOf(n),
      createdAt: new Date(Date.UTC(2030, 0, 1) - n * 60_000).toISOString(),
    }));
    managersHoldEvery();
    await render();
    await settleReads();

    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual(
      history.map((item) => item.requestId)
    );
    // Both reads follow the cursor to the page that holds it.
    const params = listReads().map((request) => request.params);
    expect(params).toHaveLength(4);
    expect(params).toContainEqual({ account: ACCOUNT, pending: 'true', before: '50' });
    expect(params).toContainEqual({ account: ACCOUNT, before: '50' });
  });

  it('gives each pending request with the manager’s answer per network, and its approvals while collecting', async () => {
    history = [entry(['COLLECTING'])];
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
    history = [entry(['COLLECTING'])];
    served = ceremony({ salt: `0x${'09'.repeat(32)}` });
    await render();

    expect(latest?.status === 'pending' && latest.requests[0]).toMatchObject({ threshold: null, collected: null });
  });

  // A cancel sent straight to the manager leaves the backend reporting the network as waiting out
  // the delay until that wait would have ended.
  /** The backend's word for a request that landed on network 1: waiting out its delay, with the transaction that landed it. */
  const landed = (): CeremonyListEntry => ({
    ...entry(['REQUESTED']),
    chains: [
      { ...chain(1, 'REQUESTED'), executeAt: '2030-01-03T00:00:00.000Z', requestTxHash: `0x${'77'.repeat(32)}` },
    ],
  });

  it('says nothing is pending when the backend reports a request waiting out its delay that no manager holds since it landed', async () => {
    history = [landed()];
    await render();
    await settleReads();

    expect(chainReads).toContainEqual({ chainId: 1, requestId: REQUEST_ID });
    expect(latest?.status).toBe('none');
  });

  it('keeps such a request, as one it could not check there, when the backend names no transaction that landed it', async () => {
    history = [entry(['REQUESTED'])];
    await render();
    await settleReads();

    expect(latest?.status === 'pending' && latest.requests.map((request) => request.uncheckedChainIds)).toEqual([[1]]);
  });

  it('reads no approvals for a request past collecting them', async () => {
    history = [entry(['REQUESTED'])];
    managersHoldEvery();
    await render();

    expect(chainReads).toEqual([{ chainId: 1, requestId: REQUEST_ID }]);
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

  it('tries again on its own after each wait, then waits for a retry', async () => {
    down = true;
    await render();
    expect(accountReads()).toHaveLength(1);

    for (const [i, delay] of PENDING_RECOVERIES_RETRY_MS.entries()) {
      await wait(delay);
      expect(accountReads()).toHaveLength(i + 2);
      expect(latest?.status).toBe('failed');
    }
    await wait(60_000);
    expect(accountReads()).toHaveLength(PENDING_RECOVERIES_RETRY_MS.length + 1);

    down = false;
    await act(async () => latest?.retry());
    await wait(0);
    expect(latest?.status).toBe('none');
  });

  it('keeps the requests it found on screen, marked stale, when a read again fails', async () => {
    history = [entry(['REQUESTED'])];
    managersHoldEvery();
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
    expect(accountReads()).toHaveLength(1);
  });

  // A daily limit, or a proxy asking for a wait longer than a read waits out: it passes later, and
  // gave no wait the hook could keep to.
  it.each([
    [
      'the backend says the read passes only later',
      () => (refusal = { status: 429, error: 'quota_exceeded: account' }),
    ],
    ['a proxy asks for a wait longer than a read waits out', () => (proxy = { status: 429, retryAfter: '60' })],
  ])('does not try again on its own when %s, and reads again on retry', async (_, refuse) => {
    refuse();
    await render();
    expect(latest?.status).toBe('failed');

    await wait(10 * 60_000);
    expect(accountReads()).toHaveLength(1);

    refusal = null;
    proxy = null;
    await act(async () => latest?.retry());
    await wait(0);
    expect(accountReads()).toHaveLength(2);
    expect(latest?.status).toBe('none');
  });

  it('never tries again on its own sooner than the wait a proxy asked for', async () => {
    // The most jitter, so no try of core's own fits in its budget: one request per try of the hook.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.99);
    proxy = { status: 503, retryAfter: '12' };
    await render();
    expect(latest?.status).toBe('failed');

    await wait(5 * 60_000);
    random.mockRestore();

    expect(accountReadTimes).toHaveLength(PENDING_RECOVERIES_RETRY_MS.length + 1);
    const gaps = accountReadTimes.slice(1).map((time, i) => time - accountReadTimes[i]);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(12_000);
  });

  it('shows the requests once a try of its own gets through', async () => {
    down = true;
    await render();
    expect(latest?.status).toBe('failed');

    down = false;
    history = [entry(['REQUESTED'])];
    managersHoldEvery();
    await wait(PENDING_RECOVERIES_RETRY_MS[0]);
    // The list and the chain reads that follow it land after the try starts.
    await settleReads();
    expect(latest?.status).toBe('pending');
  });
});

describe('a recent request the backend lists as failed', () => {
  /** Whether each network's manager still holds the request. */
  const managerHolds = (holds: boolean) => {
    held = () => (holds ? { account: ACCOUNT, executeAt: '2030-01-03T00:00:00.000Z' } : null);
  };

  beforeEach(() => {
    history = [entry(['FAILED'])];
  });

  it('says nothing is pending when no network holds the request', async () => {
    managerHolds(false);
    await render();

    expect(latest?.status).toBe('none');
  });

  // The backend lists a request as failed when a job died, but the manager may still hold the
  // request, and then anyone can execute it once its delay passes.
  it('warns about a request the backend lists as failed while a network still holds it', async () => {
    managerHolds(true);
    await render();

    expect(latest?.status).toBe('pending');
    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
    expect(latest?.status === 'pending' && latest.requests[0].onChain).toEqual([
      { chainId: 1, pending: true, executeAt: '2030-01-03T00:00:00.000Z' },
    ]);
  });

  // Its approvals are valid until 2030, so a manager may hold it on a network that did not answer.
  it('shows the request, naming the network it could not check, never that nothing is pending, when the network that may hold it did not answer', async () => {
    held = () => 'fails';
    await render();
    // The read pinned to the node's block fails, and so does the read again at the latest block.
    await settleReads();

    expect(latest?.status).toBe('pending');
    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
    expect(latest?.status === 'pending' && latest.requests[0]).toMatchObject({
      uncheckedChainIds: [1],
      onChain: [{ chainId: 1, pending: null, executeAt: null }],
    });
  });
});

describe('the approvals of requests still collecting them', () => {
  const COUNT = MAX_PENDING_APPROVAL_READS + 10;
  const saltOf = (n: number) => `0x${(n + 1).toString(16).padStart(64, '0')}` as Hex;
  const idOf = (n: number) => computeRequestId(ACCOUNT, SUBJECT, saltOf(n));
  let inFlight: number;
  let mostInFlight: number;
  const ceremonyReads = () => sent.filter((request) => request.url?.startsWith('/recovery/v2/ceremonies/'));

  beforeEach(() => {
    inFlight = 0;
    mostInFlight = 0;
    // Newest first, each a request of its own still collecting on one network.
    const listed = Array.from({ length: COUNT }, (_, n) => ({
      ...entry(['COLLECTING']),
      requestId: idOf(n),
      createdAt: new Date(Date.UTC(2030, 0, 1) - n * 60_000).toISOString(),
    }));
    history = listed;
    axios.defaults.adapter = async (request) => {
      const prefix = '/recovery/v2/ceremonies/';
      const url = request.url ?? '';
      if (request.method !== 'get' || !url.startsWith(prefix)) return backend(request);
      sent.push(request);
      const n = listed.findIndex((item) => item.requestId === decodeURIComponent(url.slice(prefix.length)));
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      return {
        data: { result: { data: ceremony({ requestId: idOf(n), salt: saltOf(n) }), error: null } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: request,
      };
    };
  });

  it('reads a few at a time, the newest first up to a cap, and shows the rest without a count', async () => {
    await render();
    for (let ms = 0; ms < 400; ms += 5) await wait(5);

    expect(latest?.status).toBe('pending');
    expect(ceremonyReads()).toHaveLength(MAX_PENDING_APPROVAL_READS);
    expect(mostInFlight).toBeGreaterThan(0);
    expect(mostInFlight).toBeLessThanOrEqual(PENDING_APPROVALS_IN_FLIGHT);
    const requests = latest?.status === 'pending' ? latest.requests : [];
    expect(requests).toHaveLength(COUNT);
    for (const [n, request] of requests.entries()) {
      expect(request.requestId).toBe(idOf(n));
      expect({ threshold: request.threshold, collected: request.collected }).toEqual(
        n < MAX_PENDING_APPROVAL_READS ? { threshold: 3, collected: 1 } : { threshold: null, collected: null }
      );
    }
  });
});

describe('the owner’s warning over an account with a long history', () => {
  const DAY = 86_400_000;
  const EXECUTE_AT = new Date(Date.now() + 2 * DAY).toISOString();

  /** 1,200 requests that ended more than 30 days ago, newest first, then one still waiting on chain. */
  const longHistory = (): CeremonyListEntry[] => {
    const old = Array.from({ length: 1_200 }, (_, n) => ({
      requestId: `0x${(n + 1).toString(16).padStart(64, '0')}` as Hex,
      account: ACCOUNT,
      subject: SUBJECT,
      createdAt: new Date(Date.now() - (40 * DAY + n * 60_000)).toISOString(),
      expiry: new Date(Date.now() - (10 * DAY + n * 60_000)).toISOString(),
      chains: [chain(1, n % 2 === 0 ? 'EXECUTED' : 'EXPIRED')],
    }));
    const waiting: CeremonyListEntry = {
      ...entry(['REQUESTED']),
      createdAt: new Date(Date.now() - 45 * DAY).toISOString(),
      expiry: new Date(Date.now() - 15 * DAY).toISOString(),
      chains: [{ ...chain(1, 'REQUESTED'), executeAt: EXECUTE_AT, requestTxHash: `0x${'aa'.repeat(32)}` }],
    };
    return [...old, waiting];
  };

  /** The connect screen's warning area, as both connect screens fill it from the hook. */
  function Warning() {
    const pending = usePendingRecoveries(ACCOUNT, 'test-key');
    latest = pending;
    if (pending.status === 'pending' || pending.status === 'none') {
      return createElement(RecoveryWarning, {
        requests: pending.status === 'pending' ? pending.requests : [],
        onReview: () => undefined,
        pendingIncomplete: !!pending.pendingIncomplete,
        recentIncomplete: !!pending.recentIncomplete,
        onRetry: pending.retry,
      });
    }
    if (pending.status === 'failed') return createElement(RecoveryCheckFailed, { onRetry: pending.retry });
    return null;
  }

  beforeEach(() => {
    history = longHistory();
    held = () => null;
  });

  async function show() {
    await act(async () => root.render(createElement(Warning)));
    await settleReads();
    return container.textContent ?? '';
  }

  it('lists the one request still open behind 1,200 old ones', async () => {
    held = (chainId, requestId) =>
      chainId === 1 && requestId === REQUEST_ID ? { account: ACCOUNT, executeAt: EXECUTE_AT } : null;
    const text = await show();

    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
    expect(text).toContain('Someone is recovering this account');
    expect(text).toContain('Your guardians approved a request to add a new passkey. It completes on');
    // The open requests are read through the filter to the end; the recent ones stop at the first old one.
    const params = listReads().map((request) => request.params);
    expect(params.filter((p) => (p as { pending?: string }).pending === 'true')).toEqual([
      { account: ACCOUNT, pending: 'true' },
      { account: ACCOUNT, pending: 'true', before: '500' },
      { account: ACCOUNT, pending: 'true', before: '1000' },
    ]);
    expect(params.filter((p) => (p as { pending?: string }).pending === undefined)).toEqual([{ account: ACCOUNT }]);
  });

  it('says it couldn’t check, never that nothing is open, when the read of the open requests fails', async () => {
    filteredDown = true;
    const text = await show();

    expect(latest?.status).toBe('failed');
    expect(text).toContain('We couldn’t check for recovery requests on this account. Try again.');
    expect(text).not.toContain('Someone is recovering this account');
  });

  it('shows the request it read, says there may be more, and tries again on Try again, when the open requests run past the page cap', async () => {
    // The pending filter reads 500 requests a page, so 20 pages end after 10,000.
    const ended = (n: number): CeremonyListEntry => ({
      requestId: `0x${(n + 1).toString(16).padStart(64, '0')}` as Hex,
      account: ACCOUNT,
      subject: SUBJECT,
      createdAt: new Date(Date.now() - (40 * DAY + n * 60_000)).toISOString(),
      expiry: new Date(Date.now() - (10 * DAY + n * 60_000)).toISOString(),
      chains: [chain(1, 'EXPIRED')],
    });
    const old = Array.from({ length: 10_020 }, (_, n) => ended(n));
    history = [...old.slice(0, 700), longHistory().at(-1) as CeremonyListEntry, ...old.slice(700)];
    held = (chainId, requestId) =>
      chainId === 1 && requestId === REQUEST_ID ? { account: ACCOUNT, executeAt: EXECUTE_AT } : null;
    const text = await show();

    expect(latest?.status === 'pending' && latest.requests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
    expect(latest?.status === 'pending' && latest.pendingIncomplete).toBe(true);
    expect(text).toContain('Someone is recovering this account');
    expect(text).toContain('There may be more requests than we could read. Try again.');
    const reads = accountReads().length;
    const tryAgain = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Try again');
    await act(async () => tryAgain?.click());
    await settleReads();
    expect(accountReads()).toHaveLength(reads + 1);
  });

  it('says it couldn’t check every recent request, never that nothing is open, when the recent ones run past their page cap', async () => {
    // 210 requests opened this month, every one cancelled: more than the read of recent requests follows.
    history = Array.from({ length: 210 }, (_, n) => ({
      requestId: `0x${(n + 1).toString(16).padStart(64, '0')}` as Hex,
      account: ACCOUNT,
      subject: SUBJECT,
      createdAt: new Date(Date.now() - (DAY + n * 60_000)).toISOString(),
      expiry: new Date(Date.now() + 29 * DAY - n * 60_000).toISOString(),
      chains: [{ ...chain(1, 'CANCELLED'), requestTxHash: `0x${'aa'.repeat(32)}` as Hex }],
    }));
    const text = await show();

    expect(latest?.status).toBe('none');
    expect(latest?.status === 'none' && latest.recentIncomplete).toBe(true);
    expect(text).toBe('We couldn’t check every recent recovery request for this account. Try again.Try again');
  });

  // A request the backend lists as closed is read only while it is recent.
  it.fails(
    'warns about a request a network still holds that the backend lists as failed, after its approvals expired',
    async () => {
      history = [
        {
          ...entry(['FAILED']),
          createdAt: new Date(Date.now() - 45 * DAY).toISOString(),
          expiry: new Date(Date.now() - 15 * DAY).toISOString(),
          chains: [{ ...chain(1, 'FAILED'), requestTxHash: `0x${'aa'.repeat(32)}` as Hex }],
        },
      ];
      held = () => ({ account: ACCOUNT, executeAt: EXECUTE_AT });
      const text = await show();

      expect(text).toContain('Someone is recovering this account');
    }
  );

  it('warns about a request open only because the network that may hold it did not answer, naming that network', async () => {
    history = [{ ...entry(['FAILED']), createdAt: new Date(Date.now() - DAY).toISOString() }];
    held = () => 'fails';
    const text = await show();

    expect(text).toContain('Someone is recovering this account');
    expect(text).toContain(
      'Someone asked to add a new passkey to this account. We couldn’t check Ethereum, so it may still be open there. If this wasn’t you, cancel it now.'
    );
  });
});
