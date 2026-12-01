// @vitest-environment jsdom
// The owner's warning and the guardian's "more than one open request" read the account's pending
// requests. The backend answers them a page at a time, and a filtered page may hold none while
// more follow, so the read follows every page. The backend is faked at the network edge: core's
// own client runs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import type { CeremonyListEntry } from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import { usePendingRecoveries } from './usePendingRecoveries';

const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const LATE_ID = `0x${'7f'.repeat(32)}` as Hex;

const entry = (requestId: Hex): CeremonyListEntry => ({
  requestId,
  account: ACCOUNT,
  subject: `0x${'ab'.repeat(64)}`,
  expiry: '2030-01-01T00:00:00.000Z',
  createdAt: '2029-12-01T00:00:00.000Z',
  chains: [
    { chainId: 8453, status: 'REQUESTED', executeAt: null, requestTxHash: null, executeTxHash: null, reason: null },
  ],
});

/** Pages the backend serves in order: the first holds nothing that passes the filter. */
const PAGES = [
  { ceremonies: [], nextCursor: 'page-2' },
  { ceremonies: [entry(LATE_ID)], nextCursor: null },
];

const original = axios.defaults.adapter;
let sent: InternalAxiosRequestConfig[];
let read: CeremonyListEntry[] | null | undefined;

function Probe() {
  read = usePendingRecoveries(ACCOUNT, 'test-key');
  return null;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sent = [];
  read = undefined;
  const backend: AxiosAdapter = async (request) => {
    if (request.method !== 'get' || request.url !== '/recovery/v2/ceremonies') {
      throw new Error(`unexpected ${request.method} ${request.url}`);
    }
    sent.push(request);
    const { before } = request.params as { before?: string };
    return {
      data: { result: { data: before === 'page-2' ? PAGES[1] : PAGES[0], error: null } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: request,
    };
  };
  axios.defaults.adapter = backend;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  axios.defaults.adapter = original;
});

describe('the account’s pending requests', () => {
  it('include a request the backend serves past the first page', async () => {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(read?.map((request) => request.requestId)).toEqual([LATE_ID]);
    expect(sent.map((request) => request.params)).toEqual([
      { account: ACCOUNT, pending: 'true' },
      { account: ACCOUNT, pending: 'true', before: 'page-2' },
    ]);
  });
});
