// @vitest-environment jsdom
// The owner's cancel screen: the request someone opened, every network of it as a cancel signed
// now would treat it (in the cancel, or left out and why), a red line wherever the request can
// still complete but the cancel can't be sent, and the outcome per network. The reads a cancel
// makes before it signs (the manager per network, the config, the key's ownership) are the
// network, stubbed here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  recoveryCancelNetworks,
  type Ceremony,
  type CeremonyChain,
  type RecoveryCancelNetwork,
  type RecoveryCancelResult,
  type RecoveryChainConfig,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';
import type { RecoveryNetworkCancel } from './types';
import { formatRecoveryMoment } from '../../utils/recoveryRequest';

const getAdminBatch = vi.fn();
const readRecoveryRequestNetworks = vi.fn();
const readRecoveryRequest = vi.fn();
const getRecoveryConfig = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getAdminBatch: (...args: unknown[]) => getAdminBatch(...args),
  readRecoveryRequestNetworks: (...args: unknown[]) => readRecoveryRequestNetworks(...args),
  readRecoveryRequest: (...args: unknown[]) => readRecoveryRequest(...args),
  getRecoveryConfig: (...args: unknown[]) => getRecoveryConfig(...args),
}));
/** Whether the signing key owns the account, by chain id: an Error is a read that failed. */
const owners = new Map<number, boolean | Error>();
const ownershipReads: Array<{ chainId: number; args: unknown }> = [];
vi.mock('../../utils/publicClient', () => ({
  getJawPublicClient: (chainId: number) => ({
    readContract: async ({ args }: { args: unknown }) => {
      ownershipReads.push({ chainId, args });
      const owned = owners.get(chainId) ?? true;
      if (owned instanceof Error) throw owned;
      return owned;
    },
  }),
}));
vi.mock('../../hooks/useReverseIdentity', () => ({
  useReverseIdentity: (address?: string) => ({
    name: address?.toLowerCase() === ACCOUNT.toLowerCase() ? 'angelo.justan.id' : null,
    plainName: null,
    avatar: null,
  }),
}));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
// The coin's price is the network, stubbed here: one ETH is 2,000 dollars.
vi.mock('../../hooks/useFeeTokenPrice', () => ({ useFeeTokenPrice: (symbol?: string) => (symbol ? 2_000 : 0) }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const { RecoveryCancelDialog } = await import('./index');

const HOUR = 3_600_000;
const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const NEW_KEY = `0x04a1${'00'.repeat(60)}77c2` as Hex;
const OWNER_KEY = `0x${'cc'.repeat(64)}` as Hex;
const DUE = new Date(Date.now() + 47 * HOUR).toISOString();

const chain = (chainId: number, status: CeremonyChain['status'], executeAt: string | null = null): CeremonyChain => ({
  chainId,
  status,
  executeAt,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});
const on = (chainId: number): RecoveryChainConfig => ({
  chainId,
  status: 'OK',
  deployed: true,
  enrolled: true,
  threshold: 2,
  recoveries: [],
});

function ceremony(overrides: Partial<Ceremony> = {}): Ceremony {
  return {
    requestId: `0x${'7f'.repeat(32)}`,
    account: ACCOUNT,
    subject: NEW_KEY,
    salt: `0x${'01'.repeat(32)}`,
    expiry: new Date(Date.now() + 30 * 24 * HOUR).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 8453,
    threshold: 2,
    collected: 2,
    guardians: [1, 2].map((n) => ({
      recoveryId: `0x${String(n).repeat(64)}` as Hex,
      provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
      commitment: `0x${String(n).repeat(64)}` as Hex,
      delay: 172_800,
      recognized: true,
      approvedAt: new Date().toISOString(),
    })),
    chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'PENDING')],
    ...overrides,
  };
}

/** What each network's manager answers: holds the request until `DUE`, holds none, or no answer. */
let manager: Record<number, 'held' | 'gone' | 'unread'> = {};
const read = (chainId: number): RecoveryRequestOnChain => {
  const answer = manager[chainId] ?? 'gone';
  return {
    chainId,
    pending: answer === 'held' ? true : answer === 'gone' ? false : null,
    executeAt: answer === 'held' ? DUE : null,
  };
};

let container: HTMLDivElement;
let root: Root;
const callbacks = { onConfirm: vi.fn(), onCancel: vi.fn(), onDone: vi.fn(), onAwaitingUserChange: vi.fn() };

async function show(
  props: {
    ceremony?: Ceremony | null;
    result?: RecoveryCancelResult;
    error?: string;
    ownerKey?: Hex | null;
    problem?: 'not-found' | 'unverified';
    failed?: boolean;
    readFailure?: RecoveryFailureView | null;
    isCancelling?: boolean;
    onCancelOnNetwork?: (chainId: number, shown: RecoveryCancelNetwork[]) => void;
    canCancelOnNetwork?: (chainId: number) => boolean;
    connectedChainId?: number;
    networkCancel?: RecoveryNetworkCancel | null;
    estimateCancelOnNetwork?: (chainId: number) => Promise<string>;
    sponsoredOn?: (chainId: number) => boolean;
    account?: Address;
  } = {}
) {
  await act(async () =>
    root.render(
      <RecoveryCancelDialog
        open
        onOpenChange={() => undefined}
        origin="https://playground.jaw.id"
        appName="JAW Playground"
        mainnetRpcUrl="https://rpc"
        ceremony={props.ceremony === undefined ? ceremony() : props.ceremony}
        problem={props.problem}
        failed={props.failed}
        readFailure={props.readFailure}
        ownerKey={props.ownerKey === null ? undefined : (props.ownerKey ?? OWNER_KEY)}
        onConfirm={callbacks.onConfirm}
        isCancelling={props.isCancelling ?? false}
        result={props.result}
        error={props.error}
        onCancel={callbacks.onCancel}
        onDone={callbacks.onDone}
        onAwaitingUserChange={callbacks.onAwaitingUserChange}
        onCancelOnNetwork={props.onCancelOnNetwork}
        canCancelOnNetwork={props.canCancelOnNetwork}
        connectedChainId={props.connectedChainId}
        networkCancel={props.networkCancel}
        estimateCancelOnNetwork={props.estimateCancelOnNetwork}
        sponsoredOn={props.sponsoredOn}
        account={props.account}
      />
    )
  );
  // The review's reads land.
  await act(async () => undefined);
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
  manager = { 8453: 'held', 1: 'gone' };
  owners.clear();
  ownershipReads.length = 0;
  readRecoveryRequestNetworks.mockImplementation(async (request: Ceremony) =>
    request.chains.map((entry) => read(entry.chainId))
  );
  // The account's networks the request doesn't list hold nothing, unless a test says otherwise.
  readRecoveryRequest.mockImplementation(async (_requestId: Hex, chainId: number) => read(chainId));
  getRecoveryConfig.mockResolvedValue({ chains: [on(8453), on(1), on(10)] });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('reviewing the request', () => {
  it('shows when it was requested, the new passkey, the approvals and when it could finish', async () => {
    const text = await show();

    expect(text).toContain('Cancel this recovery?');
    expect(text).toContain('Someone asked to add a new passkey to angelo.justan.id. If it wasn’t you, cancel it.');
    expect(text).not.toContain('Your account stays as it is.');
    expect(text).toContain('RequestedToday,');
    expect(text).toContain('0x04a1...77c2');
    expect(text).toContain('Approvals2 of 2');
    expect(text).toContain('Could finish');
  });

  it('lists every network as the cancel will treat it, with the fees paid by JAW', async () => {
    const text = await show({
      ceremony: ceremony({ chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'PENDING'), chain(10, 'EXECUTED')] }),
    });

    expect(text).toContain('BaseIncluded');
    expect(text).toContain('EthereumIncluded');
    expect(text).toContain('OP MainnetNothing to cancel hereNot included');
    expect(text).not.toContain('OP MainnetIncluded');
    expect(text).toContain('Paid by JAW');
    // Ownership is read with the key that signs, where nothing else rules a network out.
    expect(ownershipReads).toEqual([
      { chainId: 8453, args: [OWNER_KEY] },
      { chainId: 1, args: [OWNER_KEY] },
    ]);
  });

  it('never lists as included a network where this passkey is not an owner, and says it can still complete there', async () => {
    owners.set(1, false);
    const text = await show();

    expect(text).toContain('BaseIncluded');
    expect(text).toContain('EthereumThis passkey isn’t an owner hereNot included');
    expect(text).not.toContain('EthereumIncluded');
    expect(text).toContain(
      'This request can still complete on Ethereum after its waiting period. A cancel can’t be sent there right now. Sign in with a passkey that controls the account on Ethereum, then cancel it there.'
    );
  });

  // The review folds the reads with core's own recoveryCancelNetworks, the function the cancel
  // itself runs, so no network reads one way here and goes another way when signed.
  it('lists each network exactly as core’s cancel decides it from the same reads, a not-owner network left out', async () => {
    const request = ceremony({
      chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'REQUESTED', DUE), chain(10, 'REQUESTED', DUE)],
    });
    manager = { 8453: 'held', 1: 'held', 10: 'held' };
    owners.set(1, false);
    owners.set(10, new Error('rpc down'));
    const text = await show({ ceremony: request });

    const decided = recoveryCancelNetworks(
      request,
      request.chains.map((entry) => read(entry.chainId)),
      [on(8453), on(1), on(10)],
      new Map<number, boolean | null>([
        [8453, true],
        [1, false],
        [10, null],
      ])
    );
    expect(decided).toEqual([
      { chainId: 8453, status: 'cancel-requested' },
      { chainId: 1, status: 'skipped', reason: 'not-owner' },
      { chainId: 10, status: 'skipped', reason: 'unreachable' },
    ]);
    expect(text).toContain('BaseIncluded');
    expect(text).toContain('EthereumThis passkey isn’t an owner hereNot included');
    expect(text).toContain('OP MainnetCouldn’t be reachedNot included');
    expect(text).not.toContain('EthereumIncluded');
  });

  it('says in red where recovery is paused but the request can still complete, and to try again later', async () => {
    manager = { 8453: 'held', 1: 'held' };
    getRecoveryConfig.mockResolvedValue({ chains: [on(8453)] });
    const text = await show({
      ceremony: ceremony({ chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'DISABLED', DUE)] }),
    });

    expect(text).toContain('EthereumRecovery is paused hereNot included');
    expect(text).toMatch(
      /This request can still complete on Ethereum after .+ \(4[67]h \d+m left\)\. A cancel can’t be sent there right now\. Try again later\./
    );
    expect(button('Cancel recovery')?.disabled).toBe(false);
  });

  it('cancels on Cancel recovery, and Not now declines', async () => {
    await show();

    await act(async () => button('Cancel recovery')?.click());
    expect(callbacks.onConfirm).toHaveBeenCalledTimes(1);

    await act(async () => button('Not now')?.click());
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
  });

  it('includes a network the manager holds the request on though the backend says it failed there', async () => {
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'FAILED')] }) });

    expect(text).toContain('BaseIncluded');
    expect(text).not.toContain('Nothing to cancel');
    expect(button('Cancel recovery')?.disabled).toBe(false);
  });

  it('says a network could not be checked, with a retry, and never that there is nothing to cancel', async () => {
    manager = { 8453: 'unread' };
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'FAILED')] }) });

    expect(text).toContain('We couldn’t check Base');
    expect(text).toContain('BaseCouldn’t be reachedNot included');
    expect(text).not.toContain('Nothing to cancel');
    expect(button('Cancel recovery')?.disabled).toBe(true);

    manager = { 8453: 'held' };
    await act(async () => button('Try again')?.click());
    await act(async () => undefined);
    expect(readRecoveryRequestNetworks).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('BaseIncluded');
  });

  it('says where the request stands could not be checked when the config read fails, and offers a retry', async () => {
    getRecoveryConfig.mockRejectedValue(new Error('Network Error'));
    const text = await show();

    expect(text).toContain('We couldn’t check where this request stands');
    expect(text).not.toContain('Included');
    expect(button('Cancel recovery')?.disabled).toBe(true);
    expect(button('Try again')).toBeDefined();
  });

  it('counts no network as owned when the device doesn’t know the signing key', async () => {
    const text = await show({ ownerKey: null });

    expect(text).not.toContain('BaseIncluded');
    expect(text).toContain('BaseCouldn’t be reachedNot included');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('has nothing to cancel while the guardians are still approving, and says what the wait allows', async () => {
    manager = {};
    const text = await show({
      ceremony: ceremony({ collected: 1, chains: [chain(8453, 'COLLECTING'), chain(1, 'COLLECTING')] }),
    });

    expect(text).toContain('Approvals1 of 2');
    expect(text).toContain('2 days after the next approval');
    expect(text).toContain('Nothing to cancel yet');
    expect(text).toContain('Then it waits 2 days before it can complete, and you can cancel it during that wait.');
    expect(text).toContain('tell your guardians not to approve it');
    expect(text).not.toContain('Paid by JAW');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('says a request with no wait can complete with no time to cancel', async () => {
    manager = {};
    const instant = ceremony({ chains: [chain(8453, 'COLLECTING')] });
    const text = await show({
      ceremony: {
        ...instant,
        collected: 1,
        guardians: (instant.guardians ?? []).map((guardian) => ({ ...guardian, delay: 0 })),
      },
    });

    expect(text).toContain('Then it can complete right away, with no time to cancel.');
  });

  it('says an earlier cancel did not go through and offers to cancel again', async () => {
    manager = { 8453: 'held' };
    const text = await show({
      ceremony: ceremony({ chains: [chain(8453, 'CANCEL_NOT_DELIVERED', DUE), chain(1, 'CANCELLED')] }),
    });

    expect(text).toContain('An earlier cancel didn’t go through on Base');
    expect(text).toContain('The request is still open there. Cancel again to stop it.');
    expect(text).toContain('BaseEarlier cancel didn’t go throughIncluded');
    expect(text).toContain('EthereumNothing to cancel hereNot included');
    expect(button('Cancel again')?.disabled).toBe(false);

    await act(async () => button('Cancel again')?.click());
    expect(callbacks.onConfirm).toHaveBeenCalledTimes(1);
  });

  it('can’t send a cancel while recovery is paused everywhere the request would move, and says so', async () => {
    manager = {};
    getRecoveryConfig.mockResolvedValue({ chains: [] });
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'DISABLED')] }) });

    expect(text).toContain('BaseRecovery is paused hereNot included');
    expect(text).toContain('A cancel can’t be sent right now');
    expect(text).not.toContain('Nothing to cancel');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('has nothing to cancel yet while the request is on hold, and says when approving again can work', async () => {
    manager = {};
    const text = await show({
      ceremony: ceremony({ chains: [chain(8453, 'QUEUE_BLOCKED'), chain(1, 'QUEUE_BLOCKED')] }),
    });

    expect(text).toContain('Nothing to cancel yet');
    expect(text).toContain('a daily limit is holding the request, so it hasn’t reached any network');
    expect(text).toContain('It goes out if a guardian approves again later today.');
    expect(text).toContain('tell your guardians not to approve it again.');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('says the approvals and the wait could not be loaded, never a count it does not have', async () => {
    // No network holds it yet, so no network knows when it could finish either.
    manager = { 8453: 'gone', 1: 'gone' };
    const text = await show({
      ceremony: ceremony({
        threshold: null,
        collected: null,
        guardians: null,
        chains: [chain(8453, 'PENDING')],
      }),
    });

    expect(text).toContain('ApprovalsCouldn’t be loaded');
    expect(text).toContain('Could finishCouldn’t be loaded');
    expect(text).not.toMatch(/NaN|null|0 of 0|Not set/);
    // The cancel needs only the request's networks.
    expect(button('Cancel recovery')?.disabled).toBe(false);
  });

  it('says a request found closed on every network is no longer open, claiming neither a cancel nor a failure', async () => {
    manager = {};
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'SKIPPED'), chain(1, 'SKIPPED')] }) });

    expect(text).toContain('Nothing to cancel');
    expect(text).toContain(
      'This request is no longer open. It was cancelled, or it was completed outside this wallet. Check who controls your account.'
    );
    expect(text).not.toContain('An owner of this account cancelled the request.');
  });

  // A cancel sent straight to the manager leaves the backend reporting the network as waiting out
  // the delay until that wait would have ended.
  it('has nothing to cancel where the backend still reports the request waiting while the manager holds none, and says it is closed there', async () => {
    manager = { 8453: 'gone' };
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'REQUESTED', DUE)] }) });

    expect(text).toContain('Nothing to cancel');
    expect(text).toContain(
      'This request is no longer open. It was cancelled, or it was completed outside this wallet. Check who controls your account.'
    );
    expect(text).toContain('Closed on Base.');
    expect(text).not.toContain('A cancel can’t be sent right now');
    expect(text).not.toContain('Paid by JAW');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('cancels where the manager still holds the request, and says it is closed where the manager holds none', async () => {
    manager = { 8453: 'gone', 1: 'held' };
    const text = await show({
      ceremony: ceremony({ chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'REQUESTED', DUE)] }),
    });

    expect(text).toContain('EthereumIncluded');
    expect(text).toContain('BaseNothing to cancel hereNot included');
    expect(text).toContain('Closed on Base.');
    expect(text).not.toContain('Closed on Ethereum');
    expect(button('Cancel recovery')?.disabled).toBe(false);
  });

  it('has nothing to cancel once the request ended', async () => {
    manager = {};
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'EXECUTED')] }) });

    expect(text).toContain('Nothing to cancel');
    expect(text).toContain('The recovery already went through.');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it.each([
    ['not-found', 'This request doesn’t exist or is no longer available'],
    ['unverified', 'This request couldn’t be verified'],
  ] as const)('says when the request is %s, and offers no cancel', async (problem, title) => {
    const text = await show({ problem });

    expect(text).toContain(title);
    expect(text).not.toContain('Approvals');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });
});

describe('before the request is on screen', () => {
  it('waits on a spinner until the request is read, with no cancel', async () => {
    const text = await show({ ceremony: null });

    expect(text).not.toContain('Approvals');
    expect(container.querySelector('svg')).not.toBeNull();
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('says the request could not be loaded, and that it tries again, while a read failed', async () => {
    const text = await show({ ceremony: null, failed: true });

    expect(text).toContain('This request couldn’t be loaded');
    expect(text).toContain('Check your connection. This screen tries again on its own.');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('says why once the reads stopped for good, instead of promising to try again', async () => {
    const text = await show({
      ceremony: null,
      failed: true,
      readFailure: {
        copy: {
          title: 'This app can’t use recovery',
          body: 'This app isn’t allowed to use recovery right now. Contact the app.',
          action: { kind: 'close' },
          check: false,
          failed: true,
        },
      },
    });

    expect(text).toContain('This app isn’t allowed to use recovery right now. Contact the app.');
    expect(text).not.toContain('tries again on its own');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('says a request no network lists could not be loaded, and offers no cancel', async () => {
    manager = {};
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'NOT_INCLUDED')] }) });

    expect(text).toContain('This request couldn’t be loaded');
    expect(text).toContain('No network is listed for it. This screen tries again on its own.');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  // The manager on Base holds the request although the backend lists it on no network: the cancel
  // would go to Base, so the screen that offers it names Base.
  it('names every network a cancel goes to before it offers one', async () => {
    manager = { 8453: 'held' };
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'NOT_INCLUDED')] }) });

    const offered = button('Cancel recovery')?.disabled === false;
    expect(offered && !text.includes('BaseIncluded')).toBe(false);
  });

  it('lists a network the backend leaves out of the request while its manager holds it, and includes it like any other', async () => {
    manager = { 8453: 'held', 1: 'gone' };
    const text = await show({
      ceremony: ceremony({ chains: [chain(8453, 'NOT_INCLUDED'), chain(1, 'NOT_INCLUDED')] }),
    });

    expect(text).not.toContain('No network is listed for it');
    expect(text).toContain('BaseIncluded');
    expect(text).toContain('EthereumNothing to cancel hereNot included');
    expect(text).toContain('Paid by JAW');
    expect(button('Cancel recovery')?.disabled).toBe(false);

    await act(async () => button('Cancel recovery')?.click());
    expect(callbacks.onConfirm).toHaveBeenCalledTimes(1);
  });

  it('says in red where a manager the backend leaves out holds the request but this passkey is not an owner', async () => {
    manager = { 8453: 'held' };
    owners.set(8453, false);
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'NOT_INCLUDED')] }) });

    expect(text).toContain('BaseThis passkey isn’t an owner hereNot included');
    expect(text).toMatch(
      /This request can still complete on Base after .+ \(4[67]h \d+m left\)\. A cancel can’t be sent there right now\. Sign in with a passkey that controls the account on Base, then cancel it there\./
    );
    expect(text).not.toContain('BaseIncluded');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('offers no cancel while the review lists no network, and reads the networks again on Try again', async () => {
    manager = { 8453: 'unread' };
    const text = await show({ ceremony: ceremony({ chains: [chain(8453, 'NOT_INCLUDED')] }) });

    expect(text).toContain('No network is listed for it.');
    expect(text).not.toContain('Included');
    expect(button('Cancel recovery')?.disabled).toBe(true);

    manager = { 8453: 'held' };
    await act(async () => button('Try again')?.click());
    await act(async () => undefined);

    expect(readRecoveryRequestNetworks).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('BaseIncluded');
    expect(button('Cancel recovery')?.disabled).toBe(false);
  });

  it('offers no cancel for a request that lists no network at all', async () => {
    manager = {};
    const text = await show({ ceremony: ceremony({ chains: [] }) });

    expect(text).toContain('No network is listed for it.');
    expect(button('Cancel recovery')?.disabled).toBe(true);
    expect(button('Try again')).toBeDefined();
  });
});

describe('a request for another account than the one the cancel is signed for', () => {
  const OTHER: Address = '0x8313000000000000000000000000000000031fF0';

  it('says the request is for another account that only its owner can cancel, and offers no cancel', async () => {
    const text = await show({ ceremony: ceremony({ account: OTHER }), account: ACCOUNT });

    expect(text).toContain('This request is for another account');
    expect(text).toContain('It asks to add a new passkey to 0x8313...1fF0. Only that account’s owner can cancel it.');
    // Never spoken to as the request's owner, nor asked whether to cancel it.
    expect(text).toContain('Recovery request');
    expect(text).not.toContain('Cancel this recovery?');
    expect(text).not.toContain('If it wasn’t you');
    expect(button('Cancel recovery')).toBeUndefined();
    expect(button('Cancel again')).toBeUndefined();
    expect(button('Not now')).toBeUndefined();
    // Nothing is read for a cancel that can't be signed here.
    expect(getRecoveryConfig).not.toHaveBeenCalled();
    expect(ownershipReads).toEqual([]);

    await act(async () => button('Close')?.click());
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
    expect(callbacks.onConfirm).not.toHaveBeenCalled();
  });

  it('reviews the request as before when it is for the account the cancel is signed for, in any case', async () => {
    const text = await show({ account: ACCOUNT.toLowerCase() as Address });

    expect(text).toContain('Someone asked to add a new passkey to angelo.justan.id. If it wasn’t you, cancel it.');
    expect(text).not.toContain('This request is for another account');
    expect(button('Cancel recovery')?.disabled).toBe(false);
  });
});

describe('the review, around the cancel', () => {
  it('says there is nothing to cancel yet, with a wait it can’t name, while the guardians could not be read', async () => {
    manager = {};
    const text = await show({
      ceremony: ceremony({ threshold: null, collected: null, guardians: null, chains: [chain(8453, 'COLLECTING')] }),
    });

    expect(text).toContain('Nothing to cancel yet');
    expect(text).toContain('Then it waits before it can complete, and you can cancel it during that wait.');
    expect(text).not.toMatch(/NaN|null|waits 0/);
  });

  it('shows the error it is given under the review', async () => {
    const text = await show({ error: 'The cancel couldn’t be sent. Try again.' });

    expect(text).toContain('The cancel couldn’t be sent. Try again.');
  });

  it('says the passkey is asked, in place of the review, while the cancel is signed', async () => {
    const text = await show({ isCancelling: true });

    expect(text).toContain('Cancelling recovery');
    expect(text).toContain('Confirm with your passkey');
    expect(button('Cancel recovery')).toBeUndefined();
  });
});

describe('after cancelling', () => {
  const result: RecoveryCancelResult = {
    door: 'relay',
    batchId: `0x${'cd'.repeat(32)}`,
    chains: [
      { chainId: 8453, status: 'COMPLETED', txHash: null },
      { chainId: 1, status: 'PENDING', txHash: null },
    ],
    networks: [
      { chainId: 8453, status: 'cancel-requested' },
      { chainId: 1, status: 'cancel-requested' },
    ],
  };

  it('says the cancel is on its way, not that it is cancelled, while a network is still updating', async () => {
    const text = await show({ result });

    expect(text).toContain('Cancel on its way');
    expect(text).not.toContain('Recovery cancelled');
    expect(text).toContain('BaseCancelled');
    expect(text).toContain('EthereumOn its way…');
    expect(text).toContain('Your cancel is on its way.');
  });

  it('says the recovery is cancelled once every network that had the request reads cancelled', async () => {
    const text = await show({
      result: { ...result, chains: result.chains.map((entry) => ({ ...entry, status: 'COMPLETED' as const })) },
    });

    expect(text).toContain('Recovery cancelled');
    expect(text).toContain('That new passkey can’t be added now.');
  });

  it('takes the request’s own cancelled status for a network the relayer has not confirmed yet', async () => {
    const text = await show({
      result,
      ceremony: ceremony({ chains: [chain(8453, 'CANCELLED'), chain(1, 'CANCELLED')] }),
    });

    expect(text).toContain('Recovery cancelled');
  });

  it('ends on Done with the latest statuses and whether it cancelled everywhere', async () => {
    await show({ result });
    await act(async () => button('Done')?.click());

    expect(callbacks.onDone).toHaveBeenCalledWith(result, { cancelledEverywhere: false });
  });

  it('names a network the cancel did not go through on, and offers to cancel again there', async () => {
    const text = await show({
      result: {
        ...result,
        chains: [
          { chainId: 8453, status: 'COMPLETED', txHash: null },
          { chainId: 1, status: 'NOT_DELIVERED', txHash: null },
        ],
      },
    });

    expect(text).toContain('Not cancelled everywhere');
    expect(text).toContain('BaseCancelled');
    expect(text).toContain('EthereumDidn’t go through');
    expect(text).toContain('It didn’t go through on Ethereum. The request is still open there.');
    expect(text).not.toContain('Recovery cancelled');
    expect(text).not.toContain('That new passkey can’t be added now.');

    await act(async () => button('Cancel again')?.click());
    expect(callbacks.onConfirm).toHaveBeenCalledTimes(1);
    // It waits on the user: a host holding the screen open doesn't close it under them.
    expect(callbacks.onAwaitingUserChange).toHaveBeenLastCalledWith(true);
  });

  it('waits on nobody once every network that had the request reads cancelled', async () => {
    await show({
      result: { ...result, chains: result.chains.map((entry) => ({ ...entry, status: 'COMPLETED' as const })) },
    });

    expect(callbacks.onAwaitingUserChange).toHaveBeenLastCalledWith(false);
  });

  // The relay refuses a cancel naming a paused network, so "Cancel again" there would fail the same
  // way: with nothing to press now, the held screen does not wait on the user.
  it('says a paused network has not taken the cancel yet, names it, and says to try again later, with no cancel again', async () => {
    const text = await show({
      result: {
        ...result,
        chains: [
          { chainId: 8453, status: 'COMPLETED', txHash: null },
          { chainId: 1, status: 'DISABLED', txHash: null },
        ],
      },
    });

    expect(text).toContain('Not cancelled everywhere');
    expect(text).toContain('EthereumPaused, not cancelled');
    expect(text).toContain('Recovery is paused on Ethereum. Try again later.');
    expect(button('Cancel again')).toBeUndefined();
    expect(callbacks.onAwaitingUserChange).toHaveBeenLastCalledWith(false);
  });

  it('says how to cancel where this passkey is not an owner, with no cancel again that could not help', async () => {
    const text = await show({
      result: {
        ...result,
        chains: [{ chainId: 8453, status: 'COMPLETED', txHash: null }],
        networks: [
          { chainId: 8453, status: 'cancel-requested' },
          { chainId: 1, status: 'skipped', reason: 'not-owner' },
        ],
      },
    });

    expect(text).toContain('Not cancelled everywhere');
    expect(text).toContain('EthereumThis passkey isn’t an owner hereNot sent');
    expect(text).toContain('To cancel it on Ethereum, sign in with a passkey that controls the account there.');
    expect(button('Cancel again')).toBeUndefined();
  });
});

describe('cancelling with a transaction where a relayed cancel can’t reach the request', () => {
  const sendOnNetwork = vi.fn();
  // Base holds it and takes the relay; on Ethereum recovery is paused while the manager holds it.
  const pausedOnEthereum = () => {
    manager = { 8453: 'held', 1: 'held' };
    return ceremony({ chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'DISABLED', DUE)] });
  };
  const offer = (name: string) => button(`Cancel on ${name} with a transaction`);

  beforeEach(() => sendOnNetwork.mockReset());

  it('offers a transaction on a network where recovery is paused, and sends it there with the networks shown', async () => {
    const text = await show({ ceremony: pausedOnEthereum(), onCancelOnNetwork: sendOnNetwork, connectedChainId: 1 });

    expect(text).toContain(
      'Recovery is paused there, so a cancel can’t be sent there the usual way.This is a transaction on Ethereum with a network fee.'
    );
    await act(async () => offer('Ethereum')?.click());

    expect(sendOnNetwork).toHaveBeenCalledTimes(1);
    expect(sendOnNetwork).toHaveBeenCalledWith(1, [
      { chainId: 8453, status: 'cancel-requested' },
      { chainId: 1, status: 'skipped', reason: 'switched-off' },
    ]);
  });

  it('offers a transaction on a network whose manager holds the request although the request does not list it', async () => {
    readRecoveryRequest.mockImplementation(async (_requestId: Hex, chainId: number) =>
      chainId === 10 ? { chainId, pending: true, executeAt: DUE } : read(chainId)
    );
    const text = await show({ onCancelOnNetwork: sendOnNetwork, canCancelOnNetwork: () => true });

    expect(readRecoveryRequest).toHaveBeenCalledWith(`0x${'7f'.repeat(32)}`, 10, undefined);
    expect(text).toContain(
      'It isn’t listed for OP Mainnet, so a cancel can’t be sent there the usual way.This is a transaction on OP Mainnet with a network fee.'
    );
    await act(async () => offer('OP Mainnet')?.click());

    expect(sendOnNetwork).toHaveBeenCalledWith(10, expect.any(Array));
  });

  it('offers no transaction where this passkey is not an owner: another passkey has to cancel it there', async () => {
    owners.set(1, false);
    const text = await show({ onCancelOnNetwork: sendOnNetwork, canCancelOnNetwork: () => true });

    expect(text).toContain('Sign in with a passkey that controls the account on Ethereum, then cancel it there.');
    expect(offer('Ethereum')).toBeUndefined();
  });

  it('says to connect on the network when the screen can’t send a transaction there', async () => {
    const text = await show({ ceremony: pausedOnEthereum(), onCancelOnNetwork: sendOnNetwork, connectedChainId: 8453 });

    expect(text).toContain('Connect on Ethereum to cancel it there.');
    expect(offer('Ethereum')).toBeUndefined();
  });

  it('says to try again later when the host sends no transactions', async () => {
    const text = await show({ ceremony: pausedOnEthereum() });

    expect(text).toContain('A cancel can’t be sent there right now. Try again later.');
    expect(offer('Ethereum')).toBeUndefined();
  });

  it('says the transaction is on its way, then that it cancelled the request there, and reads the networks again', async () => {
    const request = pausedOnEthereum();
    await show({
      ceremony: request,
      onCancelOnNetwork: sendOnNetwork,
      connectedChainId: 1,
      networkCancel: { chainId: 1, state: 'sending' },
    });
    expect(offer('Ethereum')?.disabled).toBe(true);
    const reads = readRecoveryRequestNetworks.mock.calls.length;

    const text = await show({
      ceremony: request,
      onCancelOnNetwork: sendOnNetwork,
      connectedChainId: 1,
      networkCancel: { chainId: 1, state: 'done' },
    });

    expect(text).toContain('Cancelled on Ethereum. The request can no longer complete there.');
    expect(readRecoveryRequestNetworks.mock.calls.length).toBeGreaterThan(reads);
  });

  it('keeps saying it cancelled the request there once the networks read again find the manager holds none', async () => {
    manager = { 1: 'gone' };
    getRecoveryConfig.mockResolvedValue({ chains: [on(8453)] });
    const text = await show({
      ceremony: ceremony({ chains: [chain(1, 'DISABLED', DUE)] }),
      onCancelOnNetwork: sendOnNetwork,
      connectedChainId: 1,
      networkCancel: { chainId: 1, state: 'done' },
    });

    expect(text.match(/Cancelled on Ethereum\. The request can no longer complete there\./g)).toHaveLength(1);
    expect(text).not.toContain('Closed on Ethereum');
    expect(text).not.toContain('A cancel can’t be sent right now');
    expect(offer('Ethereum')).toBeUndefined();
  });

  it('says the cancel it sent landed once, beside a network that is closed without it', async () => {
    manager = { 8453: 'gone', 1: 'gone' };
    const text = await show({
      ceremony: ceremony({ chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'DISABLED', DUE)] }),
      onCancelOnNetwork: sendOnNetwork,
      connectedChainId: 1,
      networkCancel: { chainId: 1, state: 'done' },
    });

    expect(text.match(/Cancelled on Ethereum\. The request can no longer complete there\./g)).toHaveLength(1);
    expect(text).toContain('Closed on Base.');
  });

  it('says why the transaction failed and offers to send it again', async () => {
    const onRetry = vi.fn();
    const request = pausedOnEthereum();
    const text = await show({
      ceremony: request,
      onCancelOnNetwork: sendOnNetwork,
      connectedChainId: 1,
      networkCancel: {
        chainId: 1,
        state: 'failed',
        failure: {
          copy: {
            title: 'Ethereum didn’t answer',
            body: 'Ethereum didn’t answer. Nothing was sent.',
            action: { kind: 'retry-now' },
            check: false,
            failed: true,
          },
          details: null,
          onRetry,
        },
      },
    });

    expect(text).toContain('The cancel may not have gone through on Ethereum.');
    expect(text).toContain('Ethereum didn’t answer. Nothing was sent.');
    expect(text).not.toContain('Cancelled on Ethereum');
    // One way to send it again: the offer's own button, never turned off for good.
    expect(button('Try again')).toBeUndefined();
    expect(offer('Ethereum')?.disabled).toBe(false);
    await act(async () => offer('Ethereum')?.click());
    expect(sendOnNetwork).toHaveBeenCalledWith(1, expect.any(Array));
  });

  it.each([
    [
      'the transaction reverted',
      'reverted' as const,
      'The cancel didn’t go through on Ethereum. The request is still open there. Try again to cancel it there.',
    ],
    [
      'the manager there still holds the request after it landed',
      'still-open' as const,
      'The transaction went through, but the request is still open on Ethereum. Try again to cancel it there.',
    ],
    [
      'the manager there could not be read again after it landed',
      'unchecked' as const,
      'The transaction went through, but we couldn’t check Ethereum afterwards, so the request may still be open there. Try again to cancel it there.',
    ],
  ])('never says cancelled when %s, and offers to send it again', async (_, state, line) => {
    const text = await show({
      ceremony: pausedOnEthereum(),
      onCancelOnNetwork: sendOnNetwork,
      connectedChainId: 1,
      networkCancel: { chainId: 1, state },
    });

    expect(text).toContain(line);
    expect(text).not.toContain('Cancelled on Ethereum');
    expect(offer('Ethereum')?.disabled).toBe(false);
    await act(async () => offer('Ethereum')?.click());
    expect(sendOnNetwork).toHaveBeenCalledTimes(1);
  });

  it('says the recovery already completed on the network once its new passkey owns the account there, with nothing to send', async () => {
    const text = await show({
      ceremony: pausedOnEthereum(),
      onCancelOnNetwork: sendOnNetwork,
      connectedChainId: 1,
      networkCancel: { chainId: 1, state: 'completed' },
    });

    expect(text).toContain(
      'The recovery already completed on Ethereum. Its new passkey is an owner of this account there.'
    );
    expect(text).not.toContain('Cancelled on Ethereum');
    expect(offer('Ethereum')).toBeUndefined();
  });

  describe('the network fee of the transaction', () => {
    it('shows the estimate for that network in the fee row, in its coin and in dollars', async () => {
      const estimate = vi.fn().mockResolvedValue('0.0004');
      const text = await show({
        ceremony: pausedOnEthereum(),
        onCancelOnNetwork: sendOnNetwork,
        connectedChainId: 1,
        estimateCancelOnNetwork: estimate,
      });

      expect(estimate).toHaveBeenCalledWith(1);
      expect(text).toContain('This is a transaction on Ethereum with a network fee.Network fee');
      expect(text).toContain('$0.8000');
      expect(text).toContain('0.0004 ETH');
    });

    it('says the fee couldn’t be estimated, and estimates again on Retry', async () => {
      const estimate = vi.fn().mockRejectedValueOnce(new Error('bundler down')).mockResolvedValue('0.0004');
      const text = await show({
        ceremony: pausedOnEthereum(),
        onCancelOnNetwork: sendOnNetwork,
        connectedChainId: 1,
        estimateCancelOnNetwork: estimate,
      });

      expect(text).toContain('Fee estimation failed');
      // The transaction can still be sent: the fee is only shown.
      expect(offer('Ethereum')?.disabled).toBe(false);
      await act(async () => button('Retry')?.click());
      await act(async () => undefined);

      expect(estimate).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('0.0004 ETH');
    });

    it('says the app pays the fee where its paymaster does', async () => {
      const text = await show({
        ceremony: pausedOnEthereum(),
        onCancelOnNetwork: sendOnNetwork,
        connectedChainId: 1,
        estimateCancelOnNetwork: async () => '0.0004',
        sponsoredOn: (chainId) => chainId === 1,
      });

      expect(text).toContain('This is a transaction on Ethereum. Its network fee is paid by this app.');
      expect(text).toContain('Sponsored');
    });
  });

  it('uses the time the network holds the request to for when it could finish, not a wait after the next approval', async () => {
    manager = { 8453: 'held' };
    const text = await show({
      ceremony: ceremony({ collected: 1, threshold: 2, chains: [chain(8453, 'FAILED')] }),
    });

    expect(text).toContain(`Could finish${formatRecoveryMoment(DUE)}`);
    expect(text).not.toContain('after the next approval');
  });

  describe('after a relayed cancel', () => {
    const relayed = (networks: RecoveryCancelNetwork[]): RecoveryCancelResult => ({
      door: 'relay',
      batchId: `0x${'cd'.repeat(32)}`,
      chains: [{ chainId: 8453, status: 'COMPLETED', txHash: null }],
      networks,
    });

    it('offers the transaction for a paused network, not "Cancel again", and waits on the user while it can be sent', async () => {
      const text = await show({
        result: relayed([
          { chainId: 8453, status: 'cancel-requested' },
          { chainId: 1, status: 'skipped', reason: 'switched-off' },
        ]),
        onCancelOnNetwork: sendOnNetwork,
        connectedChainId: 1,
      });

      expect(text).toContain('Recovery is paused on Ethereum, so the cancel didn’t reach it there.');
      expect(button('Cancel again')).toBeUndefined();
      expect(offer('Ethereum')).toBeDefined();
      expect(callbacks.onAwaitingUserChange).toHaveBeenLastCalledWith(true);
    });

    it('waits on nobody once the only network left can’t be cancelled from here', async () => {
      const text = await show({
        result: relayed([
          { chainId: 8453, status: 'cancel-requested' },
          { chainId: 1, status: 'skipped', reason: 'switched-off' },
        ]),
        onCancelOnNetwork: sendOnNetwork,
        connectedChainId: 8453,
      });

      expect(text).toContain('Connect on Ethereum to cancel it there.');
      expect(button('Cancel again')).toBeUndefined();
      expect(callbacks.onAwaitingUserChange).toHaveBeenLastCalledWith(false);
    });

    it('still offers "Cancel again" while a network the relay can reach did not take it', async () => {
      await show({
        result: relayed([
          { chainId: 8453, status: 'cancel-requested' },
          { chainId: 1, status: 'skipped', reason: 'switched-off' },
          { chainId: 10, status: 'skipped', reason: 'unreachable' },
        ]),
      });

      expect(button('Cancel again')).toBeDefined();
      expect(callbacks.onAwaitingUserChange).toHaveBeenLastCalledWith(true);
    });
  });
});
