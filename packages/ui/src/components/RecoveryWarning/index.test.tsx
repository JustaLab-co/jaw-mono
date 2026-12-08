// @vitest-environment jsdom
// The owner's warning where they sign in: what it says for each stage of a request, which request
// it describes and opens when there are several, the notice shown when the requests could not be
// checked, and the one shown under it when the read did not cover every request.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CeremonyChain, RecoveryRequestOnChain } from '@jaw.id/core';
import type { Hex } from 'viem';
import type { PendingRecovery } from '../../utils/recoveryRequest';

const { RecoveryCheckFailed, RecoveryCheckIncomplete, RecoveryChecking, RecoveryWarning } = await import('./index');

const HOUR = 3_600_000;
const chain = (chainId: number, status: CeremonyChain['status'], executeAt: string | null = null): CeremonyChain => ({
  chainId,
  status,
  executeAt,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});
const request = (requestId: Hex, overrides: Partial<PendingRecovery> = {}): PendingRecovery => ({
  requestId,
  account: '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d',
  subject: `0x${'ab'.repeat(64)}`,
  expiry: new Date(Date.now() + 30 * 24 * HOUR).toISOString(),
  createdAt: new Date().toISOString(),
  chains: [chain(8453, 'COLLECTING')],
  onChain: [],
  threshold: 2,
  collected: 1,
  ...overrides,
});
const FIRST = `0x${'11'.repeat(32)}` as Hex;
const SECOND = `0x${'22'.repeat(32)}` as Hex;

let container: HTMLDivElement;
let root: Root;
const onReview = vi.fn();
const onRetry = vi.fn();

async function show(requests: PendingRecovery[]) {
  await act(async () => root.render(<RecoveryWarning requests={requests} onReview={onReview} />));
  return container.textContent ?? '';
}
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('what the warning says about a request', () => {
  it('says how many approvals a request still collecting needs, and to cancel it if it wasn’t you', async () => {
    const text = await show([request(FIRST)]);

    expect(text).toContain('Someone is recovering this account');
    expect(text).toContain(
      'Someone asked to add a new passkey to this account. It needs 1 more guardian approval. If this wasn’t you, cancel it now.'
    );
    expect(text).not.toContain('Nothing changes');
  });

  it('says an approved request completes on its earliest time unless cancelled, not that it needs approvals', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR).toISOString();
    const text = await show([
      request(FIRST, { chains: [chain(8453, 'REQUESTED', executeAt), chain(1, 'PENDING')], collected: 2 }),
    ]);

    expect(text).toContain('Your guardians approved a request to add a new passkey. It completes on');
    expect(text).toContain('unless you cancel it.');
    expect(text).toMatch(/\(4[67]h \d+m left\)/);
    expect(text).not.toContain('needs');
  });

  it('treats a request the manager holds on a network as approved and waiting', async () => {
    const onChain: RecoveryRequestOnChain[] = [
      { chainId: 8453, pending: true, executeAt: new Date(Date.now() + 2 * HOUR).toISOString() },
    ];
    const text = await show([request(FIRST, { chains: [chain(8453, 'DISABLED')], onChain })]);

    expect(text).toContain('It completes on');
    expect(text).not.toContain('paused');
  });

  it('says in red that a request a network holds is still open although it was reported closed, and to cancel it now', async () => {
    const onChain: RecoveryRequestOnChain[] = [
      { chainId: 8453, pending: true, executeAt: new Date(Date.now() + 20 * HOUR).toISOString() },
    ];
    const text = await show([request(FIRST, { chains: [chain(8453, 'FAILED')], onChain })]);

    expect(text).toMatch(
      /A recovery request is still open on Base although it was reported as closed\. It can complete on .+\. Cancel it now\./
    );
    expect(text).not.toContain('If this wasn’t you');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(button('Review and cancel')).toBeDefined();
  });

  it('says it is checking while the account’s requests are being checked', async () => {
    await act(async () => root.render(<RecoveryChecking />));

    expect(container.textContent).toBe('Checking this account for recovery requests…');
    expect(container.querySelector('[role="status"]')).not.toBeNull();
  });

  it('names the network where a cancel did not go through', async () => {
    const text = await show([request(FIRST, { chains: [chain(8453, 'CANCEL_NOT_DELIVERED'), chain(1, 'CANCELLED')] })]);

    expect(text).toContain('A cancel didn’t go through on Base. The request is still open there.');
  });

  it('shows a request open only because a network that may hold it could not be read, naming that network, and says to cancel it if it wasn’t you', async () => {
    const text = await show([
      request(FIRST, {
        chains: [chain(8453, 'FAILED')],
        onChain: [{ chainId: 8453, pending: null, executeAt: null }],
        uncheckedChainIds: [8453],
      }),
    ]);

    expect(text).toContain('Someone is recovering this account');
    expect(text).toContain(
      'Someone asked to add a new passkey to this account. We couldn’t check Base, so it may still be open there. If this wasn’t you, cancel it now.'
    );
    expect(button('Review and cancel')).toBeDefined();
  });

  it('says what holding and pausing mean', async () => {
    expect(await show([request(FIRST, { chains: [chain(8453, 'QUEUE_BLOCKED')] })])).toContain(
      'A daily limit is holding it for now, and it goes ahead if a guardian approves again later today.'
    );
    expect(await show([request(FIRST, { chains: [chain(8453, 'DISABLED')] })])).toContain(
      'Recovery is paused on Base, so the request can’t move there until recovery is back on.'
    );
  });
});

describe('with several requests', () => {
  it('counts them, describes the one that can complete first and opens that one', async () => {
    const sooner = new Date(Date.now() + 3 * HOUR).toISOString();
    const text = await show([
      request(FIRST),
      request(SECOND, {
        chains: [chain(8453, 'REQUESTED', sooner)],
        createdAt: new Date(Date.now() - HOUR).toISOString(),
      }),
    ]);

    expect(text).toContain('2 recovery requests are open for this account');
    expect(text).toContain('The most urgent one: Your guardians approved a request');
    await act(async () => button('Review and cancel')?.click());
    expect(onReview).toHaveBeenCalledWith(SECOND);
  });
});

describe('when the requests could not be checked', () => {
  it('says so and tries again on Try again', async () => {
    await act(async () => root.render(<RecoveryCheckFailed onRetry={onRetry} />));

    expect(container.textContent).toContain('We couldn’t check for recovery requests on this account. Try again.');
    await act(async () => button('Try again')?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('turns Try again off while a check is on its way', async () => {
    await act(async () => root.render(<RecoveryCheckFailed onRetry={onRetry} checking />));

    expect(button('Try again')?.disabled).toBe(true);
  });
});

describe('when the read did not cover every request', () => {
  const RECENT = 'We couldn’t check every recent recovery request for this account. Try again.';
  const MORE = 'There may be more requests than we could read. Try again.';

  it('says it couldn’t check every recent request under the request it warns about, and tries again on Try again', async () => {
    await act(async () =>
      root.render(
        <RecoveryWarning requests={[request(FIRST)]} onReview={onReview} recentIncomplete onRetry={onRetry} />
      )
    );

    const text = container.textContent ?? '';
    expect(text.indexOf(RECENT)).toBeGreaterThan(text.indexOf('Someone is recovering this account'));
    expect(text.indexOf('Someone is recovering this account')).toBeGreaterThanOrEqual(0);
    await act(async () => button('Try again')?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('says it couldn’t check every recent request when it lists none, rather than nothing', async () => {
    await act(async () =>
      root.render(<RecoveryWarning requests={[]} onReview={onReview} recentIncomplete onRetry={onRetry} />)
    );

    expect(container.textContent).toBe(`${RECENT}Try again`);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('shows the most urgent request it read, says there may be more, and opens that request', async () => {
    const soon = new Date(Date.now() + 2 * HOUR).toISOString();
    await act(async () =>
      root.render(
        <RecoveryWarning
          requests={[request(FIRST), request(SECOND, { chains: [chain(8453, 'REQUESTED', soon)] })]}
          onReview={onReview}
          pendingIncomplete
          onRetry={onRetry}
        />
      )
    );

    expect(container.textContent).toContain('2 recovery requests are open for this account');
    expect(container.textContent).toContain(MORE);
    await act(async () => button('Review and cancel')?.click());
    expect(onReview).toHaveBeenCalledWith(SECOND);
  });

  it('says both when neither list could be read in full, with one Try again', async () => {
    await act(async () =>
      root.render(<RecoveryCheckIncomplete pendingIncomplete recentIncomplete onRetry={onRetry} />)
    );

    expect(container.textContent).toBe(
      'There may be more requests than we could read. We couldn’t check every recent recovery request for this account. Try again.Try again'
    );
    expect(container.querySelectorAll('button')).toHaveLength(1);
  });

  it('shows nothing when the read covered every request and none is open', async () => {
    expect(await show([])).toBe('');
  });
});
