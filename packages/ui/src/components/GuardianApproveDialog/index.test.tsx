// @vitest-environment jsdom
// The guardian's approve screen inside an app: what the request shows, its code to compare with
// the owner, the two confirmations that turn Approve on, the object Approve hands on, the count
// once approved, and the states where this guardian can't approve. Names come from the identity
// cache, stubbed here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  recoveryRequestCode,
  type Ceremony,
  type CeremonyApproval,
  type CeremonyChain,
  type CeremonyListEntry,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import type { GuardianApprovalBlock } from '../../utils/recoveryRequest';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';
import { recoveryFailure } from '../../utils/recoveryErrorCopy';

/** ENS names by lowercased address, as the identity cache would answer them. */
const names: Record<string, string> = {};
vi.mock('../../hooks/useReverseIdentity', () => ({
  useReverseIdentity: (address?: string) => ({
    name: (address && names[address.toLowerCase()]) ?? null,
    plainName: null,
    avatar: null,
  }),
}));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const { GuardianApproveDialog } = await import('./index');

const HOUR = 3_600_000;
const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const GUARDIAN: Address = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const REQUEST_ID = `0x${'7f'.repeat(32)}` as Hex;

const chain = (chainId: number, status: CeremonyChain['status']): CeremonyChain => ({
  chainId,
  status,
  executeAt: null,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});

function ceremony(overrides: Partial<Ceremony> = {}): Ceremony {
  return {
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: `0x${'ab'.repeat(64)}`,
    salt: `0x${'01'.repeat(32)}`,
    expiry: new Date(Date.now() + 30 * 24 * HOUR).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 8453,
    threshold: 2,
    collected: 0,
    guardians: [1, 2, 3].map((n) => ({
      recoveryId: `0x${String(n).repeat(64)}` as Hex,
      provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
      commitment: `0x${'51'.repeat(64)}` as Hex,
      delay: 172_800,
      recognized: true,
      approvedAt: null,
    })),
    chains: [chain(8453, 'COLLECTING'), chain(1, 'COLLECTING')],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
const callbacks = { onApprove: vi.fn(), onCancel: vi.fn(), onDone: vi.fn() };

async function show(
  props: {
    ceremony?: Ceremony | null;
    block?: GuardianApprovalBlock | null;
    approval?: CeremonyApproval | null;
    openRequests?: CeremonyListEntry[];
    problem?: 'not-found' | 'unverified';
    error?: string;
    failure?: RecoveryFailureView | null;
    failed?: boolean;
    readFailure?: RecoveryFailureView | null;
    isApproving?: boolean;
  } = {}
) {
  await act(async () =>
    root.render(
      <GuardianApproveDialog
        open
        onOpenChange={() => undefined}
        origin="https://playground.jaw.id"
        appName="JAW Playground"
        mainnetRpcUrl="https://rpc"
        ceremony={props.ceremony === undefined ? ceremony() : props.ceremony}
        openRequests={props.openRequests}
        problem={props.problem}
        error={props.error}
        failure={props.failure}
        failed={props.failed}
        readFailure={props.readFailure}
        guardian={GUARDIAN}
        block={props.block}
        onApprove={callbacks.onApprove}
        isApproving={props.isApproving ?? false}
        approval={props.approval}
        onCancel={callbacks.onCancel}
        onDone={callbacks.onDone}
      />
    )
  );
  return container.textContent ?? '';
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined;
const checkboxes = () => [...container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  for (const key of Object.keys(names)) delete names[key];
  names[ACCOUNT.toLowerCase()] = 'angelo.justan.id';
  names[GUARDIAN.toLowerCase()] = 'ghadi.justan.id';
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('reviewing the request', () => {
  it('shows the account, when its new passkey was made, the wait, until when it can be approved and who approves', async () => {
    const text = await show();

    expect(text).toContain('Approve a new passkey for angelo.justan.id');
    expect(text).toContain('Someone asked to add a new passkey to angelo.justan.id.');
    expect(text).not.toContain('lost their passkey');
    expect(text).toContain('Made today,');
    expect(text).toContain('2 days before it works');
    expect(text).toMatch(/Approval valid until.+\(\d+ days left\)/);
    expect(text).toContain('Approving as');
    expect(text).toContain('ghadi.justan.id');
    expect(text).toContain('This app can’t vouch for the request');
    expect(text).toContain('Contact them yourself before you approve.');
  });

  it('says the end of the approval couldn’t be checked, never a date, when the request’s expiry can’t be read', async () => {
    const text = await show({ ceremony: { ...ceremony(), expiry: 'not a date' } });

    expect(text).toContain('Approval valid untilCouldn’t be checked');
    expect(text).not.toContain('Invalid Date');
  });

  it('turns Approve on only once both confirmations are ticked', async () => {
    await show();
    const [contacted, calm] = checkboxes();
    expect(button('Approve')?.disabled).toBe(true);

    await act(async () => contacted.click());
    expect(button('Approve')?.disabled).toBe(true);

    await act(async () => calm.click());
    expect(button('Approve')?.disabled).toBe(false);

    await act(async () => contacted.click());
    expect(button('Approve')?.disabled).toBe(true);
  });

  it('shows the request’s code and asks the guardian to approve only if the owner reads the same one', async () => {
    const text = await show();

    expect(text).toContain(
      `Request code: ${recoveryRequestCode(REQUEST_ID)}. Approve only if angelo.justan.id reads you this same code, on a call or in person.`
    );
  });

  it('approves on Approve with the very request on screen, and Cancel declines', async () => {
    const shown = ceremony();
    await show({ ceremony: shown });
    for (const box of checkboxes()) await act(async () => box.click());

    await act(async () => button('Approve')?.click());
    expect(callbacks.onApprove).toHaveBeenCalledTimes(1);
    expect(callbacks.onApprove.mock.calls[0][0]).toBe(shown);

    await act(async () => button('Cancel')?.click());
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
  });

  it('says how many requests are open for the account, when each was opened and its code, and that only one is real', async () => {
    const opened = (requestId: Hex, createdAt: string) => ({ requestId, createdAt }) as unknown as CeremonyListEntry;
    const yesterday = new Date(Date.now() - 24 * HOUR).toISOString();
    const other = `0x${'11'.repeat(32)}` as Hex;
    const text = await show({
      openRequests: [opened(REQUEST_ID, new Date().toISOString()), opened(other, yesterday)],
    });

    expect(text).toContain('2 recovery requests are open for this account');
    expect(text).toMatch(new RegExp(`This one: opened today, .+, code ${recoveryRequestCode(REQUEST_ID)}`));
    expect(text).toMatch(new RegExp(`Another: opened yesterday, .+, code ${recoveryRequestCode(other)}`));
    expect(text).toContain(
      'Only one of them can be the real one. Approve only the request whose code angelo.justan.id reads you.'
    );
  });

  it('says nothing about other requests when this is the only one', async () => {
    const text = await show({
      openRequests: [{ requestId: REQUEST_ID, createdAt: new Date().toISOString() } as unknown as CeremonyListEntry],
    });

    expect(text).not.toContain('requests are open');
  });
});

describe('when this guardian can’t approve', () => {
  it('says the account isn’t a guardian of the account being recovered, and offers only Close', async () => {
    const text = await show({ block: 'not-guardian' });

    expect(text).toContain('This account isn’t a guardian of angelo.justan.id');
    expect(checkboxes()).toHaveLength(0);
    expect(button('Approve')).toBeUndefined();
    await act(async () => button('Close')?.click());
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['waiting out its delay', [chain(8453, 'REQUESTED')], 'Enough guardians already approved it.'],
    ['recovered', [chain(8453, 'EXECUTED')], 'The recovery already went through.'],
    ['cancelled', [chain(8453, 'CANCELLED')], 'An owner of this account cancelled the request.'],
    ['expired', [chain(8453, 'EXPIRED')], 'It closed before it could finish.'],
    ['that failed', [chain(8453, 'FAILED')], 'Something went wrong on the network. Nothing in the account changed.'],
    ['no network holds any more', [chain(8453, 'SKIPPED'), chain(1, 'SKIPPED')], 'This request is no longer open.'],
  ] as const)('says a request %s no longer takes approvals', async (_, chains, detail) => {
    const text = await show({ ceremony: ceremony({ chains: [...chains] }), block: 'closed' });

    expect(text).toContain('This request can’t be approved any more');
    expect(text).toContain(detail);
    expect(button('Approve')).toBeUndefined();
    expect(button('Close')).toBeDefined();
  });

  it('says the guardians could not be loaded and offers only Close, naming the network', async () => {
    const text = await show({
      ceremony: ceremony({ threshold: null, collected: null, guardians: null }),
      block: 'unreadable',
    });

    expect(text).toContain('This request’s guardians couldn’t be loaded');
    expect(text).toContain('Base didn’t answer, so you can’t approve until they load.');
    expect(text).toContain('Waiting periodCouldn’t be loaded');
    expect(text).not.toMatch(/Not set|NaN|null/);
    expect(checkboxes()).toHaveLength(0);
    expect(button('Approve')).toBeUndefined();
    expect(button('Close')).toBeDefined();
  });

  it('says a request is paused, and when it expires if it stays paused, not that it can’t be approved any more', async () => {
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'DISABLED')] }), block: 'closed' });

    expect(text).toContain('This request is paused');
    expect(text).toContain('Recovery is paused on Base. It picks up again there once it’s switched back on.');
    expect(text).toContain('If it stays paused, the request expires on');
    expect(text).not.toContain('can’t be approved any more');
    expect(button('Approve')).toBeUndefined();
  });

  it.each([
    ['expired', 'This request has expired', 'It can no longer be approved.'],
    ['unverified', 'This request couldn’t be verified', 'Don’t approve it.'],
  ] as const)('says a request %s can’t be approved, and offers only Close', async (block, title, detail) => {
    const text = await show({ block });

    expect(text).toContain(title);
    expect(text).toContain(detail);
    expect(text).not.toContain('isn’t a guardian');
    expect(button('Approve')).toBeUndefined();
    expect(button('Close')).toBeDefined();
  });

  it.each([
    ['not-found', 'This request doesn’t exist or is no longer available'],
    ['unverified', 'This request couldn’t be verified'],
  ] as const)('shows nothing of a request that is %s, and offers only Close', async (problem, title) => {
    const text = await show({ problem });

    expect(text).toContain(title);
    expect(text).not.toContain('Approve a new passkey');
    expect(button('Approve')).toBeUndefined();
    expect(button('Close')).toBeDefined();
  });

  it('keeps Approve after an approval that could not be sent, with why on screen', async () => {
    const text = await show({
      error: 'Your approval couldn’t be sent. Check your connection and press Approve to try again.',
    });

    expect(text).toContain('Your approval couldn’t be sent.');
    expect(button('Approve')).toBeDefined();
  });

  it('says the request could not be loaded and that it tries again, while a read failed', async () => {
    const text = await show({ ceremony: null, failed: true });

    expect(text).toContain('This request couldn’t be loaded');
    expect(text).toContain('Check your connection. This screen tries again on its own.');
    expect(button('Approve')?.disabled ?? true).toBe(true);
  });

  it('says the waiting period is not set when the request needs more approvals than it has guardians', async () => {
    const text = await show({ ceremony: ceremony({ threshold: 4 }) });

    expect(text).toContain('Waiting periodNot set');
  });

  it('waits on a spinner until the request is read, with Approve off', async () => {
    const text = await show({ ceremony: null });

    expect(text).not.toContain('Approve angelo');
    expect(button('Approve')?.disabled).toBe(true);
  });
});

describe('a request on hold after enough approvals', () => {
  it('says approving again sends it, and keeps Approve', async () => {
    const text = await show({
      ceremony: ceremony({ collected: 2, chains: [chain(8453, 'QUEUE_BLOCKED'), chain(1, 'QUEUE_BLOCKED')] }),
    });

    expect(text).toContain('This request is on hold');
    expect(text).toContain('Approving again sends it on, even if you already approved.');
    expect(text).not.toContain('can’t be approved any more');
    for (const box of checkboxes()) await act(async () => box.click());
    expect(button('Approve')?.disabled).toBe(false);
  });
});

describe('once approved', () => {
  it('shows who approved, the count and the networks it counts on, then Done', async () => {
    const text = await show({ approval: { collected: 1, threshold: 2, queued: false } });

    expect(text).toContain('You approved.');
    expect(text).toContain('Your approval counts on the networks listed.');
    expect(text).toContain('NetworksBase and Ethereum');
    expect(text).toContain('Approved as');
    expect(text).toContain('ghadi.justan.id');
    expect(text).toContain('1 of 2');
    expect(text).toContain('Once 2 guardians approve, the request waits 2 days on the networks listed.');
    expect(text).toContain('angelo.justan.id can cancel it during that wait if they see it.');
    expect(text).not.toContain('every network');

    await act(async () => button('Done')?.click());
    expect(callbacks.onDone).toHaveBeenCalledTimes(1);
  });

  it('names no wait once approved when the guardians could not be read again', async () => {
    const text = await show({
      ceremony: ceremony({ threshold: null, collected: null, guardians: null }),
      approval: { collected: 2, threshold: 2, queued: true },
    });

    expect(text).toContain(
      'Enough guardians approved, so the request waits on the networks listed before it can complete.'
    );
    expect(text).not.toMatch(/waits 0h|waits no wait|NaN|null/);
  });

  it('says the request can complete with no wait, and that the owner has no time to cancel, for guardians with no wait', async () => {
    const instant = ceremony();
    instant.guardians = (instant.guardians ?? []).map((guardian) => ({ ...guardian, delay: 0 }));
    const text = await show({ ceremony: instant, approval: { collected: 1, threshold: 2, queued: false } });

    expect(text).toContain('Once 2 guardians approve, the request can complete on the networks listed with no wait.');
    expect(text).toContain('angelo.justan.id has no time to cancel it.');
    expect(text).not.toContain('during that wait');
  });

  it('says the wait starts when this approval was the last one needed', async () => {
    const text = await show({ approval: { collected: 2, threshold: 2, queued: true } });

    expect(text).toContain('2 of 2');
    expect(text).toContain('Enough guardians approved, so the request waits 2 days on the networks listed.');
  });
});

describe('the guardian’s screen after an approval failed', () => {
  const guardian = { viewer: 'guardian', step: 'approve', ownerName: 'alice.eth' } as const;
  const quota = (stored: boolean) =>
    new RecoveryBackendError({
      code: 'quota_exceeded',
      status: 429,
      detail: 'account',
      route: 'APPROVE_CEREMONY',
      retry: { kind: 'later' },
      stored,
    });
  const view = (error: unknown, onRetry = vi.fn()): RecoveryFailureView => {
    const failed = recoveryFailure(error, guardian);
    return { copy: failed.copy, details: failed.details, onRetry };
  };
  const tick = async () => {
    for (const box of checkboxes()) await act(async () => box.click());
  };

  it('shows an approval saved and on hold as where it stands, not as a failure, and offers nothing to press', async () => {
    const text = await show({ failure: view(quota(true)) });
    await tick();

    expect(text).toContain(
      'Your approval was saved. The request is on hold because a daily limit was reached. It moves again when a guardian approves again tomorrow.'
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Your approval was saved');
    expect(button('Approve')?.disabled).toBe(true);
    expect(button('Try again')).toBeUndefined();
  });

  it('offers no way to approve again today after a daily limit refused the approval', async () => {
    const text = await show({ failure: view(quota(false)) });
    await tick();

    expect(text).toContain('This account has reached today’s limit for recovery requests.');
    expect(button('Approve')?.disabled).toBe(true);
    expect(button('Try again')).toBeUndefined();
    expect(button('Try again later')?.disabled).toBe(true);
  });

  it('keeps the code under Details, never in what the guardian reads first', async () => {
    await show({ failure: view(quota(false)) });

    const alert = container.querySelector('[role="alert"]');
    const details = alert?.querySelector('details');
    expect(details?.textContent).toContain('quota_exceeded');
    expect((alert?.textContent ?? '').replace(details?.textContent ?? '', '')).not.toContain('quota_exceeded');
  });

  it('counts down before a busy service may be asked again, then sends the same approval from the notice', async () => {
    vi.useFakeTimers();
    try {
      const onRetry = vi.fn();
      const busy = new RecoveryBackendError({
        code: 'quota_busy',
        status: 503,
        detail: null,
        route: 'APPROVE_CEREMONY',
        retry: { kind: 'soon', afterMs: 3_000 },
        stored: false,
      });
      const text = await show({ failure: view(busy, onRetry) });

      expect(text).toContain('The service is busy.');
      expect(button('Try again in 3s')?.disabled).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(button('Try again')?.disabled).toBe(false);
      await act(async () => button('Try again')?.click());
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(callbacks.onApprove).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the guardian’s screen when the request can’t be read', () => {
  it('says why once the reads stopped for good, instead of promising to try again', async () => {
    const stopped = recoveryFailure(
      new RecoveryBackendError({
        code: 'access_refused',
        status: 403,
        detail: null,
        route: 'GET_CEREMONY',
        retry: { kind: 'no' },
        stored: false,
      }),
      { viewer: 'guardian', step: 'approve' }
    );
    const text = await show({ ceremony: null, failed: true, readFailure: { copy: stopped.copy } });

    expect(text).toContain('This app isn’t allowed to use recovery right now. Contact the app.');
    expect(text).not.toContain('tries again on its own');
  });
});

describe('while the approval is signed', () => {
  it('says the passkey is asked, in place of the review, with nothing to press', async () => {
    const text = await show({ isApproving: true });

    expect(text).toContain('Approving recovery');
    expect(text).toContain('Confirm with your passkey');
    expect(button('Approve')).toBeUndefined();
    expect(button('Cancel')).toBeUndefined();
  });
});
