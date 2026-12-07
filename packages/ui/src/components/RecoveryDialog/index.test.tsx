// @vitest-environment jsdom
// The setup screen: the guardians as the account will hold them, every network and why it does or
// doesn't take the change, the repair for networks that are behind or hold other guardians (only
// ever started by the user), the outcome that says recovery is on only once a network took it,
// and the activation when the account is deployed nowhere. The review signs nothing until its
// button is pressed, and for a guardian with no wait only once the person says they understand.
// Given the plan core signs, the screen shows that plan, and a change that would let a request
// whose approvals may still be valid be opened, or one that couldn't be checked, asks first, going
// ahead only on "Add anyway" and acknowledging exactly what it showed. When the networks hold
// different guardian lists, the repair asks which one to keep before it shows what changes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, useMemo, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRecoveryId,
  computeRequestId,
  planRecoveryNetworks,
  planRecoverySetup,
  planRecoverySync,
  type ReachableRecoveryChainConfig,
  type RecoveryNetwork,
  type RecoveryNetworksPlan,
  type RecoveryOpenableRequest,
  type RecoverySetupResult,
  type RecoverySyncPlan,
  recoveryRequestCode,
} from '@jaw.id/core';
import { formatRecoveryDateTime, formatRecoveryOpenedAt } from '../../utils/recoveryRequest';
import type { RecoveryDialogProps } from './types';

const getAdminBatch = vi.fn();
/** A request as the backend answers a read of it by its id. */
const getCeremony = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getAdminBatch: (...args: unknown[]) => getAdminBatch(...args),
  getCeremony: (...args: unknown[]) => getCeremony(...args),
}));
vi.mock('../../hooks', () => ({ useChainIconURI: () => null, useFeeTokenPrice: () => null }));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
/** Names the address lookup answers with, by `address:chainId`. */
const names: Record<string, { ensName: string }> = {};
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => names }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const { RecoveryDialog } = await import('./index');

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const PROVIDER = SIGNATURE_RECOVERY_PROVIDER_ADDRESS;
const OTHER_PROVIDER = '0x9999999999999999999999999999999999999999';
const ALICE_ADDRESS = `0x${'aa'.repeat(20)}`;
const MALLORY_ADDRESS = `0x${'ee'.repeat(20)}`;
const ALICE = `0x${'00'.repeat(12)}${'aa'.repeat(20)}` as const;
const BOB = `0x${'00'.repeat(12)}${'bb'.repeat(20)}` as const;
const MALLORY = `0x${'00'.repeat(12)}${'ee'.repeat(20)}` as const;
const PASSKEY = `0x4f1a${'44'.repeat(60)}9c2e` as const;
const DAY = 86_400;

const method = (commitment: `0x${string}`, provider: `0x${string}` = PROVIDER) => ({
  recoveryId: computeRecoveryId(ACCOUNT, provider, commitment),
  provider,
  commitment,
  delay: 2 * DAY,
  recognized: provider === PROVIDER,
});
const config = (
  chainId: number,
  recoveries: ReturnType<typeof method>[],
  threshold = 1
): ReachableRecoveryChainConfig => ({ chainId, status: 'OK', deployed: true, enrolled: true, threshold, recoveries });
const network = (status: RecoveryNetwork['status'], value: ReachableRecoveryChainConfig): RecoveryNetwork => ({
  chainId: value.chainId,
  status,
  config: value,
});

const BASE = config(84_532, [method(ALICE)]);
const notDeployed: RecoveryNetwork = {
  chainId: 84_532,
  status: 'not-deployed',
  enabledByTransaction: true,
  config: { chainId: 84_532, status: 'OK', deployed: false, enrolled: false, threshold: 1, recoveries: [] },
};
const unreachable = (chainId: number): RecoveryNetwork => ({
  chainId,
  status: 'unreachable',
  config: { chainId, status: 'UNREACHABLE', deployed: null, enrolled: null, threshold: null, recoveries: null },
});

let container: HTMLDivElement;
let root: Root;

const defaults = (): RecoveryDialogProps => ({
  open: true,
  onOpenChange: () => undefined,
  accountAddress: ACCOUNT,
  origin: 'https://playground.jaw.id',
  config: { recoveries: [{ commitment: ALICE, delay: 2 * DAY }], threshold: 1 },
  plan: null,
  networkName: 'Base Sepolia',
  chainId: 84_532,
  onConfirm: () => undefined,
  onActivate: () => undefined,
  onCancel: () => undefined,
  onDone: () => undefined,
  isProcessing: false,
  mainnetRpcUrl: 'https://rpc',
});

async function show(props: Partial<RecoveryDialogProps>) {
  await act(async () => root.render(<RecoveryDialog {...defaults()} {...props} />));
  return container.textContent ?? '';
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined;
const click = async (label: string) => {
  const target = button(label);
  expect(target, `a button reading "${label}"`).toBeDefined();
  await act(async () => target?.click());
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  for (const key of Object.keys(names)) delete names[key];
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('when no network can take a change yet', () => {
  it('names the networks that did not answer and offers no transaction', async () => {
    const text = await show({ plan: { networks: [notDeployed, unreachable(8453), unreachable(1)] } });

    expect(text).toContain('Some recovery settings couldn’t be read');
    expect(text).toContain('Ethereum and Base didn’t answer, so recovery can’t be changed yet.');
    expect(text).not.toContain('isn’t on any network yet');
    expect(button('Activate on Base Sepolia')).toBeUndefined();
    expect(button('Set up recovery')?.disabled).toBe(true);
  });

  it('offers the activation when every network answered and the account is on none', async () => {
    const text = await show({ plan: { networks: [notDeployed] } });

    expect(text).toContain('Your account isn’t on any network yet');
    expect(button('Activate on Base Sepolia')).toBeDefined();
  });

  it('disables the activation and reads "Checking" while the networks are read again', async () => {
    const onActivate = vi.fn();
    await show({ plan: { networks: [notDeployed] }, isCheckingActivation: true, onActivate });

    const checking = button('Checking');
    expect(checking?.disabled).toBe(true);
    expect(button('Activate on Base Sepolia')).toBeUndefined();
    await act(async () => checking?.click());
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('says what is missing to pay the fee, and on which network', async () => {
    const text = await show({
      plan: { networks: [notDeployed] },
      feeTokens: [
        {
          uid: 'eth',
          symbol: 'ETH',
          address: '0x0000000000000000000000000000000000000000',
          decimals: 18,
          balance: 0n,
          balanceFormatted: '0',
          isNative: true,
          isSelectable: false,
        },
      ],
    });

    expect(text).toContain('Not enough to pay the fee on Base Sepolia');
    expect(text).toContain(
      'This account doesn’t hold enough ETH, or a token the fee can be paid in, on Base Sepolia to pay the network fee.'
    );
    expect(button('Not enough funds on Base Sepolia')?.disabled).toBe(true);
  });
});

describe('the guardians, as the account will hold them', () => {
  it('flags an entry using another verification contract in red, and never shows it under a name', async () => {
    names[`${MALLORY_ADDRESS}:84532`] = { ensName: 'mallory.eth' };
    names[`${ALICE_ADDRESS}:84532`] = { ensName: 'alice.eth' };
    const base = config(84_532, [method(ALICE), method(MALLORY, OTHER_PROVIDER)]);
    const text = await show({ plan: { base, networks: [network('ready', base)] } });

    expect(text).toContain('Unrecognized recovery method');
    expect(text).toContain(OTHER_PROVIDER);
    expect(text).toContain(
      'This entry can approve a recovery in a way this wallet can’t check. Remove it unless you added it on purpose.'
    );
    expect(text).not.toContain('mallory.eth');
    // The change the screen proposes removes it: the app's list doesn't hold it.
    expect(text).toContain('Removed');
    expect(text).toContain('alice.eth');
  });

  it('shows a guardian’s whole address beside its name, and a passkey as "Passkey" with its fingerprint', async () => {
    names[`${ALICE_ADDRESS}:84532`] = { ensName: 'alice.eth' };
    const base = config(84_532, []);
    const text = await show({
      plan: { base, networks: [network('ready', base)] },
      config: {
        recoveries: [
          { commitment: ALICE, delay: 2 * DAY },
          { commitment: PASSKEY, delay: 2 * DAY },
        ],
        threshold: 2,
      },
    });

    expect(text).toContain('alice.eth');
    expect(text).toContain(ALICE_ADDRESS);
    expect(text).toContain('Passkey');
    expect(text).toContain('0x4f1a…9c2e');
    expect(text).toContain('2 of 2 guardians must approve');
    const copies = [...container.querySelectorAll('button[aria-label^="Copy"]')].map((b) =>
      b.getAttribute('aria-label')
    );
    expect(copies).toEqual(['Copy address', 'Copy passkey key']);
  });
});

describe('networks that are behind or hold other guardians', () => {
  const behind = config(8453, []);
  const different = config(10, [method(BOB)]);
  const plan: RecoveryNetworksPlan = {
    base: BASE,
    networks: [network('ready', BASE), network('behind', behind), network('out-of-sync', different)],
  };

  it('says so for each, naming it, and never that every network matches', async () => {
    const text = await show({ plan });

    expect(text).toContain('Not set up on Base yet. Your guardians can’t recover the account there.');
    expect(text).toContain('OP Mainnet has different guardians.');
    expect(text).not.toContain('matches what this app asks for');
    expect(text).toContain('Already set up on Base Sepolia.');
    expect(text).not.toMatch(/after your next transaction|aren’t covered yet/i);
  });

  it('offers the repair as its own action, and starts nothing until the user confirms it', async () => {
    const onSync = vi.fn();
    await show({ plan, onSync });
    expect(onSync).not.toHaveBeenCalled();

    await click('Bring OP Mainnet and Base in line');
    const text = container.textContent ?? '';
    expect(onSync).not.toHaveBeenCalled();
    expect(text).toContain('2 confirmations, one per group of networks');
    expect(text).toContain('Paid by JAW');
    expect(text).toContain('These networks get the same guardians as Base Sepolia.');
    // What changes on each network: Alice added on both, Bob removed where he is.
    expect(text.split('Added').length - 1).toBe(2);
    expect(text).toContain('Removed');

    await click('Confirm');
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('names the networks it sets up when every one holds no guardians yet', async () => {
    await show({ plan: { base: BASE, networks: [network('ready', BASE), network('behind', behind)] } });

    await click('Set up on Base');
    expect(container.textContent).toContain('1 confirmation');
  });

  it('says which networks a repair reached and which it did not when a later confirmation was refused', async () => {
    const text = await show({
      plan,
      syncOutcome: {
        batches: [
          {
            batchId: `0x${'ab'.repeat(32)}`,
            chainIds: [10],
            chains: [{ chainId: 10, status: 'COMPLETED', txHash: null }],
          },
        ],
        notSent: [8453],
        stopped: 'refused',
        skipped: [],
      },
    });

    expect(text).toContain('Networks brought in line');
    expect(text).toContain('Not sent');
    expect(text).toContain(
      'Sent to OP Mainnet. Not sent to Base: the confirmation for them was refused. Nothing changed there.'
    );
  });
});

describe('the outcome of a setup', () => {
  const plan: RecoveryNetworksPlan = { base: config(84_532, []), networks: [network('ready', config(84_532, []))] };
  const result = (chains: RecoverySetupResult['chains'], skipped: RecoverySetupResult['skipped'] = []) => ({
    door: 'relay' as const,
    chains,
    skipped,
  });

  it('says recovery is on once a network took the change', async () => {
    const text = await show({
      plan,
      result: result([
        { chainId: 84_532, status: 'COMPLETED', txHash: null },
        { chainId: 8453, status: 'DEAD', txHash: null },
      ]),
    });

    expect(text).toContain('Recovery is on');
  });

  it('says recovery wasn’t changed when every network failed, was not delivered or is paused, and offers to try again', async () => {
    const onRetry = vi.fn();
    const text = await show({
      plan,
      onRetry,
      result: result([
        { chainId: 84_532, status: 'DEAD', txHash: null },
        { chainId: 8453, status: 'NOT_DELIVERED', txHash: null },
        { chainId: 10, status: 'DISABLED', txHash: null },
      ]),
    });

    expect(text).toContain('Recovery wasn’t changed');
    expect(text).not.toContain('Recovery is on');
    expect(text).toContain('Didn’t go through');
    expect(text).toContain('Paused, not applied');
    expect(text).toContain('No network took this change.');
    await click('Try again');
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('says when the change can no longer be looked up, keeping its last statuses, and stops checking', async () => {
    vi.useFakeTimers();
    try {
      getAdminBatch.mockRejectedValue(Object.assign(new Error('batch_not_found'), { status: 404 }));
      await show({
        plan,
        result: { ...result([{ chainId: 84_532, status: 'PENDING', txHash: null }]), batchId: `0x${'cd'.repeat(32)}` },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });

      expect(container.textContent).toContain(
        'This change can no longer be looked up. The statuses above are the last ones read.'
      );
      expect(container.textContent).toContain('Updating…');
      expect(getAdminBatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the networks the change was not relayed to, with why, and offers the repair for those it can fix', async () => {
    const onRefreshNetworks = vi.fn(async () => undefined);
    const text = await show({
      plan,
      onSync: () => undefined,
      onRefreshNetworks,
      result: result(
        [{ chainId: 84_532, status: 'COMPLETED', txHash: null }],
        [
          { chainId: 8453, reason: 'behind' },
          { chainId: 1, reason: 'unreachable' },
        ]
      ),
    });

    expect(text).toContain('Not set up on Base yet. Your guardians can’t recover the account there.');
    expect(text).toContain('Ethereum couldn’t be reached.');
    await click('Set up on Base');
    expect(onRefreshNetworks).toHaveBeenCalledTimes(1);
  });
});

describe('the review before anything is signed', () => {
  const EMPTY = config(84_532, []);
  const FIRST: RecoveryNetworksPlan = { base: EMPTY, networks: [network('ready', EMPTY)] };
  const EDIT: RecoveryNetworksPlan = { base: BASE, networks: [network('ready', BASE)] };
  const checkbox = () => container.querySelector('[role="checkbox"]') as HTMLButtonElement | null;

  it('asks for the signature only when Set up recovery is pressed, once per press', async () => {
    const onConfirm = vi.fn();
    await show({ plan: FIRST, onConfirm });
    expect(onConfirm).not.toHaveBeenCalled();

    expect(button('Set up recovery')?.disabled).toBe(false);
    await click('Set up recovery');
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('reads Confirm changes for an account that already has guardians', async () => {
    const onConfirm = vi.fn();
    const text = await show({
      plan: EDIT,
      onConfirm,
      config: { recoveries: [{ commitment: BOB, delay: 2 * DAY }], threshold: 1 },
    });

    expect(text).toContain('Update recovery');
    expect(button('Set up recovery')).toBeUndefined();
    await click('Confirm changes');
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('keeps the signature off while the settings load', async () => {
    await show({ plan: FIRST, isLoadingConfig: true });

    expect(button('Set up recovery')?.disabled).toBe(true);
  });

  it('says the settings could not be loaded, and keeps the signature off', async () => {
    const text = await show({ plan: null, problem: 'lookup-failed' });

    expect(text).toContain('Recovery settings couldn’t be loaded');
    expect(text).toContain(
      'The account’s current recovery settings couldn’t be read, so a change can’t be built against them. Close this and try again.'
    );
    expect(button('Set up recovery')?.disabled).toBe(true);
  });

  it('keeps the signature off while a failure is on screen, which offers its own next step', async () => {
    const onRetry = vi.fn();
    const text = await show({
      plan: FIRST,
      failure: {
        copy: {
          title: 'The change isn’t there yet',
          body: 'A change can take a few minutes to reach the networks. If it still isn’t there after that, try again.',
          action: { kind: 'retry-now' },
          check: false,
          failed: true,
        },
        onRetry,
      },
    });

    expect(text).toContain('The change isn’t there yet');
    expect(button('Set up recovery')?.disabled).toBe(true);
    await click('Try again');
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps the signature off for a guardian with no wait until the person says they understand', async () => {
    const onConfirm = vi.fn();
    const text = await show({
      plan: FIRST,
      onConfirm,
      config: { recoveries: [{ commitment: ALICE, delay: 0 }], threshold: 1 },
    });

    expect(text).toContain('I understand recovery can complete instantly, with no chance to cancel.');
    expect(button('Set up recovery')?.disabled).toBe(true);

    await act(async () => checkbox()?.click());
    expect(checkbox()?.getAttribute('aria-checked')).toBe('true');
    await click('Set up recovery');
    expect(onConfirm).toHaveBeenCalledTimes(1);

    await act(async () => checkbox()?.click());
    expect(button('Set up recovery')?.disabled).toBe(true);
  });

  it('asks nothing of the kind when every guardian has a wait', async () => {
    await show({ plan: FIRST });

    expect(checkbox()).toBeNull();
    expect(container.textContent).not.toContain('complete instantly, with no chance to cancel');
  });

  it('offers Done, and no signature, when the account already holds what the app asks for', async () => {
    const onDone = vi.fn();
    const onConfirm = vi.fn();
    const text = await show({ plan: EDIT, onDone, onConfirm });

    expect(text).toContain('Already set up. Recovery on this account matches what this app asks for.');
    expect(button('Set up recovery')).toBeUndefined();
    expect(button('Confirm changes')).toBeUndefined();
    await click('Done');
    expect(onDone).toHaveBeenCalledWith({ door: 'relay', chains: [] });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('cancels from the review', async () => {
    const onCancel = vi.fn();
    await show({ plan: FIRST, onCancel });

    await click('Cancel');
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows the passkey being asked, in place of the review, while the change is signed', async () => {
    await show({ plan: FIRST, isProcessing: true });

    expect(container.textContent).toContain('Setting up recovery');
    expect(container.textContent).toContain('Confirm with your passkey');
    expect(button('Set up recovery')).toBeUndefined();
    expect(button('Cancel')).toBeUndefined();
  });

  it('shows an error the status reports under the review', async () => {
    const text = await show({ plan: FIRST, status: 'Error: the activation was refused' });

    expect(text).toContain('Error: the activation was refused');
  });
});

describe('the repair and its outcome', () => {
  const behind = config(8453, []);
  const plan: RecoveryNetworksPlan = { base: BASE, networks: [network('ready', BASE), network('behind', behind)] };

  it('goes back to the review from the repair without starting it', async () => {
    const onSync = vi.fn();
    await show({ plan, onSync });
    await click('Set up on Base');
    expect(container.textContent).toContain('1 confirmation');

    await click('Back');

    expect(onSync).not.toHaveBeenCalled();
    expect(button('Set up on Base')).toBeDefined();
    expect(container.textContent).toContain('Not set up on Base yet.');
  });

  it('keeps the repair’s Confirm off while a failure is on screen', async () => {
    await show({
      plan,
      onSync: vi.fn(),
      failure: {
        copy: {
          title: 'Something went wrong',
          body: 'Try again.',
          action: { kind: 'close' },
          check: false,
          failed: true,
        },
      },
    });
    await click('Set up on Base');

    expect(button('Confirm')?.disabled).toBe(true);
  });

  it('closes the repair’s outcome on Done', async () => {
    const onSyncDone = vi.fn();
    await show({
      plan,
      onSync: vi.fn(),
      onSyncDone,
      syncOutcome: {
        batches: [
          {
            batchId: `0x${'ab'.repeat(32)}`,
            chainIds: [8453],
            chains: [{ chainId: 8453, status: 'COMPLETED', txHash: null }],
          },
        ],
        notSent: [],
        skipped: [],
      },
    });
    expect(container.textContent).toContain('Networks brought in line');

    await click('Done');
    expect(onSyncDone).toHaveBeenCalledTimes(1);
  });
});

describe('closing the outcome of a setup', () => {
  const plan: RecoveryNetworksPlan = { base: config(84_532, []), networks: [network('ready', config(84_532, []))] };

  it('hands Done the latest status of each network, not the one the submit answered with', async () => {
    vi.useFakeTimers();
    try {
      const batchId = `0x${'cd'.repeat(32)}` as const;
      getAdminBatch.mockReset();
      getAdminBatch.mockResolvedValue({
        id: batchId,
        expiry: '2030-01-01T00:00:00.000Z',
        chains: [{ chainId: 84_532, status: 'COMPLETED', txHash: `0x${'ef'.repeat(32)}` }],
      });
      const onDone = vi.fn();
      await show({
        plan,
        onDone,
        result: { door: 'relay', batchId, chains: [{ chainId: 84_532, status: 'PENDING', txHash: null }] },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(container.textContent).toContain('Recovery is on');

      await click('Done');
      expect(onDone).toHaveBeenCalledWith({
        door: 'relay',
        batchId,
        chains: [{ chainId: 84_532, status: 'COMPLETED', txHash: `0x${'ef'.repeat(32)}` }],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the plan core signs, shown before anything is signed', () => {
  const EMPTY = config(84_532, []);
  const FIRST: RecoveryNetworksPlan = { base: EMPTY, networks: [network('ready', EMPTY)] };
  const SETUP = { recoveries: [{ commitment: ALICE, delay: 2 * DAY }], threshold: 1 };
  const SUBJECT = `0x${'5e'.repeat(64)}` as const;
  const SALT = `0x${'0a'.repeat(32)}` as const;
  /** When the request was started, as the backend holds it. */
  const STARTED = '2029-12-30T09:15:00.000Z';
  const OPENABLE: RecoveryOpenableRequest = {
    requestId: computeRequestId(ACCOUNT, SUBJECT, SALT),
    expiry: '2030-01-31T10:00:00.000Z',
    chainIds: [84_532],
  };
  const sentence = `Request ${recoveryRequestCode(OPENABLE.requestId)}, started ${formatRecoveryOpenedAt(
    STARTED
  )}, still has valid approvals until ${formatRecoveryDateTime(
    OPENABLE.expiry
  )}. Adding the same guardians on Base Sepolia before then would let that request be opened there.`;

  beforeEach(() => {
    getCeremony.mockReset();
    getCeremony.mockImplementation(async (requestId: string) => ({
      requestId,
      account: ACCOUNT,
      subject: SUBJECT,
      salt: SALT,
      createdAt: STARTED,
    }));
  });

  /** Lets the reads the prompt started land. */
  const settle = async () => {
    for (let tick = 0; tick < 5; tick++) await act(async () => undefined);
  };

  it('keeps the signature off until the plan is read', async () => {
    await show({ plan: FIRST, setupPlan: null });

    expect(button('Set up recovery')?.disabled).toBe(true);
  });

  it('includes exactly the networks the plan sends the change to', async () => {
    const other = config(8453, []);
    const plan: RecoveryNetworksPlan = { base: EMPTY, networks: [network('ready', EMPTY), network('ready', other)] };
    const text = await show({ plan, setupPlan: { ...planRecoverySetup(plan, SETUP, []), chainIds: [84_532] } });

    expect(text).toContain('Included');
    expect(text).toContain('Base Sepolia');
    expect(text).not.toMatch(/\bBase\b(?! Sepolia)/);
  });

  it('signs at once, acknowledging nothing, when the plan would let no request be opened', async () => {
    const onConfirm = vi.fn();
    await show({ plan: FIRST, setupPlan: planRecoverySetup(FIRST, SETUP, []), onConfirm });
    await click('Set up recovery');

    expect(onConfirm.mock.calls).toEqual([[]]);
  });

  it('shows when a request’s approvals end and where, before anything is signed', async () => {
    const onConfirm = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] },
      onConfirm,
    });
    await click('Set up recovery');
    await settle();

    expect(container.textContent).toContain('Before you add these guardians');
    expect(container.textContent).toContain(sentence);
    expect(getCeremony).toHaveBeenCalledWith(OPENABLE.requestId, undefined);
    expect(container.textContent).not.toMatch(/cancel/i);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(button('Wait')).toBeDefined();
    expect(button('Go back')).toBeDefined();
    expect(button('Add anyway')).toBeDefined();
  });

  it('goes ahead, acknowledging the request it showed by its id, only on Add anyway', async () => {
    const onConfirm = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] },
      onConfirm,
    });
    await click('Set up recovery');
    await click('Add anyway');

    expect(onConfirm.mock.calls).toEqual([[{ acknowledgeOpenableRequests: [OPENABLE.requestId] }]]);
  });

  it('closes on Wait, signing nothing', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] },
      onConfirm,
      onCancel,
    });
    await click('Set up recovery');
    await click('Wait');

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('goes back to the guardians on Change guardians first, signing nothing', async () => {
    const onConfirm = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] },
      onConfirm,
      canEditGuardians: true,
    });
    await click('Set up recovery');
    await click('Change guardians first');

    expect(onConfirm).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(sentence);
    expect(button('Set up recovery')).toBeDefined();
  });

  it('reads Go back, not Change guardians first, when the app chose the guardians, and returns to the review', async () => {
    const onConfirm = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] },
      onConfirm,
      canEditGuardians: false,
    });
    await click('Set up recovery');

    expect(button('Change guardians first')).toBeUndefined();
    await click('Go back');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(sentence);
    expect(button('Set up recovery')).toBeDefined();
  });

  it('acknowledges only the requests it showed, never one a later read added', async () => {
    const later: RecoveryOpenableRequest = {
      requestId: `0x${'0b'.repeat(32)}`,
      expiry: '2030-03-15T10:00:00.000Z',
      chainIds: [84_532],
    };
    const onConfirm = vi.fn();
    const shownPlan = { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] };
    await show({ plan: FIRST, setupPlan: shownPlan, onConfirm });
    await click('Set up recovery');
    // The plan is read again while the prompt is open, and now names one more request.
    await show({ plan: FIRST, setupPlan: { ...shownPlan, openableRequests: [OPENABLE, later] }, onConfirm });
    await settle();

    expect(container.textContent).toContain(sentence);
    expect(container.textContent).not.toContain(formatRecoveryDateTime(later.expiry));
    await click('Add anyway');
    expect(onConfirm.mock.calls).toEqual([[{ acknowledgeOpenableRequests: [OPENABLE.requestId] }]]);
  });

  it('says a request’s approvals may still be valid when their end can’t be read, giving no date', async () => {
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [{ ...OPENABLE, expiry: '' }] },
    });
    await click('Set up recovery');
    await settle();

    expect(container.textContent).toContain(
      `Request ${recoveryRequestCode(OPENABLE.requestId)}, started ${formatRecoveryOpenedAt(
        STARTED
      )}, may still have valid approvals, and when they end couldn’t be checked. Adding the same guardians on Base Sepolia could let that request be opened there.`
    );
    expect(container.textContent).not.toMatch(/expired|Invalid Date|until/i);
  });

  const UNREAD =
    'Some recent recovery requests for this account couldn’t be checked. Adding guardians or lowering the number of approvals needed could let one of them be opened.';

  it('asks first when a request that couldn’t be checked could be opened, and acknowledges that it said so', async () => {
    const onConfirm = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [], unreadRequests: true },
      onConfirm,
    });
    await click('Set up recovery');

    expect(onConfirm).not.toHaveBeenCalled();
    expect(container.textContent).toContain(UNREAD);
    await click('Add anyway');
    expect(onConfirm.mock.calls).toEqual([[{ acknowledgeOpenableRequests: ['unread-requests'] }]]);
  });

  it('shows the unread notice beside the requests, and acknowledges each request and the notice', async () => {
    const onConfirm = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE], unreadRequests: true },
      onConfirm,
    });
    await click('Set up recovery');
    await settle();

    expect(container.textContent).toContain(sentence);
    expect(container.textContent).toContain(UNREAD);
    await click('Add anyway');
    expect(onConfirm.mock.calls).toEqual([[{ acknowledgeOpenableRequests: [OPENABLE.requestId, 'unread-requests'] }]]);
  });

  it('never acknowledges unread requests when it did not say some couldn’t be checked', async () => {
    const onConfirm = vi.fn();
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE], unreadRequests: false },
      onConfirm,
    });
    await click('Set up recovery');

    expect(container.textContent).not.toContain(UNREAD);
    await click('Add anyway');
    expect(onConfirm.mock.calls).toEqual([[{ acknowledgeOpenableRequests: [OPENABLE.requestId] }]]);
  });

  it('names the request by its code alone when it can’t be read', async () => {
    getCeremony.mockRejectedValue(new Error('offline'));
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] },
    });
    await click('Set up recovery');
    await settle();

    expect(container.textContent).toContain(
      `Request ${recoveryRequestCode(OPENABLE.requestId)} still has valid approvals until ${formatRecoveryDateTime(
        OPENABLE.expiry
      )}.`
    );
    expect(container.textContent).not.toContain('started');
  });

  it('never says when a request was started from a read that is not that request', async () => {
    getCeremony.mockImplementation(async (requestId: string) => ({
      requestId,
      account: ACCOUNT,
      subject: SUBJECT,
      salt: `0x${'0b'.repeat(32)}`,
      createdAt: STARTED,
    }));
    await show({
      plan: FIRST,
      setupPlan: { ...planRecoverySetup(FIRST, SETUP, []), openableRequests: [OPENABLE] },
    });
    await click('Set up recovery');
    await settle();

    expect(container.textContent).toContain(`Request ${recoveryRequestCode(OPENABLE.requestId)} still has`);
    expect(container.textContent).not.toContain('started');
  });

  describe('when the change lowers the approvals needed', () => {
    const TWO = config(84_532, [method(ALICE), method(BOB)], 2);
    const HELD: RecoveryNetworksPlan = { base: TWO, networks: [network('ready', TWO)] };

    it('says so in the title and the line, not that guardians are added, when it only lowers them', async () => {
      const lower = { recoveries: [{ commitment: ALICE, delay: 2 * DAY }], threshold: 1 };
      await show({
        plan: HELD,
        config: lower,
        setupPlan: { ...planRecoverySetup(HELD, lower, []), openableRequests: [OPENABLE] },
      });
      await click('Confirm changes');
      await settle();

      const text = container.textContent ?? '';
      expect(text).toContain('Before you lower the approvals needed');
      expect(text).toContain(
        'Lowering the number of approvals needed on Base Sepolia before then would let that request be opened there.'
      );
      expect(text).not.toContain('Before you add these guardians');
      expect(text).not.toContain('Adding the same guardians');
      // The button that goes ahead says what going ahead does.
      expect(button('Lower anyway')).toBeDefined();
      expect(button('Add anyway')).toBeUndefined();
    });

    it('says both when it adds a guardian and lowers them', async () => {
      const both = {
        recoveries: [
          { commitment: ALICE, delay: 2 * DAY },
          { commitment: BOB, delay: 2 * DAY },
          { commitment: MALLORY, delay: 2 * DAY },
        ],
        threshold: 1,
      };
      await show({
        plan: HELD,
        config: both,
        setupPlan: { ...planRecoverySetup(HELD, both, []), openableRequests: [OPENABLE] },
      });
      await click('Confirm changes');
      await settle();

      const text = container.textContent ?? '';
      expect(text).toContain('Before you add guardians and lower the approvals needed');
      expect(text).toContain(
        'Adding the same guardians and lowering the number of approvals needed on Base Sepolia before then would let that request be opened there.'
      );
    });
  });

  it('names the network the change is planned from, without "most", when no list is held by more networks', async () => {
    const chains = [config(84_532, []), config(8453, [method(BOB)]), config(10, [method(ALICE)])];
    const plan = planRecoveryNetworks(chains, new Map(chains.map((chain) => [chain.chainId, true])), 84_532);
    expect(plan.baseChoice).toBe('tie');
    const text = await show({ plan });

    expect(text).toContain('These are the guardians OP Mainnet has. Base Sepolia has a different list.');
    expect(text).not.toContain('most of your networks');
  });

  describe('when most networks hold another list than the connected one', () => {
    const MOST = config(8453, [method(BOB)]);
    const ALSO = config(10, [method(BOB)]);
    const CONNECTED = config(84_532, [method(ALICE)]);
    const plan: RecoveryNetworksPlan = {
      base: MOST,
      connectedIsBase: false,
      baseChoice: 'majority',
      networks: [network('out-of-sync', CONNECTED), network('ready', MOST), network('ready', ALSO)],
    };

    it('says so in one line above the guardians, naming the connected network', async () => {
      const text = await show({
        plan,
        config: { recoveries: [{ commitment: BOB, delay: 2 * DAY }], threshold: 1 },
      });
      const line = 'These are the guardians most of your networks have. Base Sepolia has a different list.';

      expect(text).toContain(line);
      expect(text.indexOf(line)).toBeGreaterThanOrEqual(0);
      expect(text.indexOf(line)).toBeLessThan(text.indexOf('Guardians'));
    });

    it('offers the repair for the connected network like any other', async () => {
      await show({
        plan,
        config: { recoveries: [{ commitment: BOB, delay: 2 * DAY }], threshold: 1 },
        onSync: vi.fn(),
      });

      expect(button('Bring Base Sepolia in line')).toBeDefined();
    });

    it('says nothing of the kind when the connected network is the base', async () => {
      const text = await show({ plan: { ...plan, connectedIsBase: true } });

      expect(text).not.toContain('most of your networks have');
    });
  });

  describe('the repair core plans', () => {
    const behind = config(8453, []);
    const plan: RecoveryNetworksPlan = { base: BASE, networks: [network('ready', BASE), network('behind', behind)] };

    it('reads the repair before its review, shows it, and hands back the networks it was read for', async () => {
      const onPlanRepair = vi.fn(async () => undefined);
      const onSync = vi.fn();
      const syncPlan = planRecoverySync(plan, [8453], []);
      await show({ plan, onPlanRepair, onSync, syncPlan });
      await click('Set up on Base');

      expect(onPlanRepair.mock.calls).toEqual([[undefined]]);
      expect(container.textContent).toContain('1 confirmation');
      expect(container.textContent).toContain('Added');
      await click('Confirm');
      expect(onSync.mock.calls).toEqual([[undefined]]);
    });

    it('asks first, and acknowledges only on Add anyway, for a repair that would let a request be opened', async () => {
      const onSync = vi.fn();
      const syncPlan = {
        ...planRecoverySync(plan, undefined, []),
        openableRequests: [{ ...OPENABLE, chainIds: [8453] }],
      };
      await show({ plan, onPlanRepair: async () => undefined, onSync, syncPlan });
      await click('Set up on Base');
      await click('Confirm');
      await settle();

      expect(onSync).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Before you add these guardians');
      expect(container.textContent).toContain(
        `Request ${recoveryRequestCode(OPENABLE.requestId)}, started ${formatRecoveryOpenedAt(
          STARTED
        )}, still has valid approvals until ${formatRecoveryDateTime(
          OPENABLE.expiry
        )}. Adding the same guardians on Base before then would let that request be opened there.`
      );
      await click('Add anyway');
      expect(onSync.mock.calls).toEqual([[undefined, { acknowledgeOpenableRequests: [OPENABLE.requestId] }]]);
    });

    it('asks first for a repair that could let a request that couldn’t be checked be opened, going back to the repair on Go back', async () => {
      const onSync = vi.fn();
      const syncPlan = { ...planRecoverySync(plan, undefined, []), unreadRequests: true };
      await show({ plan, onPlanRepair: async () => undefined, onSync, syncPlan });
      await click('Set up on Base');
      await click('Confirm');

      expect(container.textContent).toContain(UNREAD);
      await click('Go back');
      expect(onSync).not.toHaveBeenCalled();
      expect(container.textContent).toContain('1 confirmation');

      await click('Confirm');
      await click('Add anyway');
      expect(onSync.mock.calls).toEqual([[undefined, { acknowledgeOpenableRequests: ['unread-requests'] }]]);
    });

    it('shows no review while core has planned no repair', async () => {
      await show({ plan, onPlanRepair: async () => undefined, onSync: vi.fn(), syncPlan: null });
      await click('Set up on Base');

      expect(button('Confirm')).toBeUndefined();
      expect(button('Set up on Base')).toBeDefined();
    });
  });
});

describe('a repair when the networks hold different guardian lists', () => {
  const owned = (chains: ReachableRecoveryChainConfig[]) => new Map(chains.map((chain) => [chain.chainId, true]));
  /** The networks as core plans them, from Base Sepolia, planned from `baseChainId` when given. */
  const networksOf = (chains: ReachableRecoveryChainConfig[], baseChainId?: number) =>
    planRecoveryNetworks(chains, owned(chains), 84_532, baseChainId);
  // Base Sepolia (connected) holds Alice and Base holds Bob: no list is held by more networks.
  const TIE = [config(84_532, [method(ALICE)]), config(8453, [method(BOB)])];
  // Base and OP Mainnet hold Bob, Base Sepolia (connected) holds Alice: most networks hold Bob.
  const MAJORITY = [config(84_532, [method(ALICE)]), config(8453, [method(BOB)]), config(10, [method(BOB)])];
  // Base and OP Mainnet hold Bob, Base Sepolia (connected) Alice and Arbitrum Mallory: Bob is held
  // most, by two of the four, not by more than half.
  const PLURALITY = [...MAJORITY, config(42_161, [method(MALLORY)])];

  let planned: Array<[number[] | undefined, { baseChainId?: number } | undefined]>;
  let onSync: ReturnType<typeof vi.fn>;

  /** The screen as a host shows it: the repair read through `onPlanRepair` with core's own planners. */
  function Host({ chains }: { chains: ReachableRecoveryChainConfig[] }) {
    const plan = useMemo(() => networksOf(chains), [chains]);
    const [read, setRead] = useState<{ plan: RecoverySyncPlan; networks?: RecoveryNetworksPlan } | null>(null);
    return (
      <RecoveryDialog
        {...defaults()}
        plan={plan}
        onSync={onSync}
        syncPlan={read?.plan ?? null}
        syncNetworks={read?.networks ?? null}
        onPlanRepair={async (chainIds, options) => {
          planned.push([chainIds, options]);
          const networks = networksOf(chains, options?.baseChainId);
          setRead({
            plan: planRecoverySync(networks, chainIds, []),
            networks: options?.baseChainId === undefined ? undefined : networks,
          });
        }}
      />
    );
  }
  const host = async (chains: ReachableRecoveryChainConfig[]) => {
    await act(async () => root.render(<Host chains={chains} />));
  };
  const radios = () => [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
  /** What a list says it is: the networks that hold it. */
  const label = (radio: HTMLElement) => radio.querySelector('span > span')?.textContent;
  const picked = () => radios().filter((radio) => radio.getAttribute('aria-checked') === 'true');
  const pick = async (networks: string) => {
    const target = radios().find((radio) => label(radio) === `On ${networks}`);
    expect(target, `a list held on ${networks}`).toBeDefined();
    await act(async () => target?.click());
  };

  beforeEach(() => {
    planned = [];
    onSync = vi.fn();
  });

  it('shows every list with the networks that hold it, picks none on a tie, and shows no change until one is picked', async () => {
    await host(TIE);
    await click('Choose the guardians to keep');

    expect(radios().map(label)).toEqual(['On Base', 'On Base Sepolia']);
    expect(picked()).toEqual([]);
    expect(container.textContent).not.toContain('On most of your networks');
    expect(container.textContent).not.toContain('get the same guardians as');
    expect(container.textContent).not.toContain('Confirmations');
    expect(button('Confirm')?.disabled).toBe(true);
    await act(async () => button('Confirm')?.click());
    expect(onSync).not.toHaveBeenCalled();
  });

  it('reads the repair again planned from the list picked, shows that one, and confirms it', async () => {
    await host(TIE);
    await click('Choose the guardians to keep');
    await pick('Base');

    expect(planned).toEqual([
      [undefined, undefined],
      [undefined, { baseChainId: 8453 }],
    ]);
    expect(picked().map(label)).toEqual(['On Base']);
    expect(container.textContent).toContain('Bring Base Sepolia in line');
    expect(container.textContent).toContain(
      'These networks get the same guardians as Base. Nothing else in the account changes.'
    );
    expect(container.textContent).toContain('1 confirmation');
    await click('Confirm');
    expect(onSync.mock.calls).toEqual([[undefined]]);
  });

  it('picks the list most networks hold to start with, labelled so, and shows what it changes', async () => {
    await host(MAJORITY);
    await click('Bring Base Sepolia in line');

    expect(radios().map(label)).toEqual(['On OP Mainnet and Base', 'On Base Sepolia']);
    expect(picked().map(label)).toEqual(['On OP Mainnet and Base']);
    expect(picked()[0].textContent).toContain('On most of your networks');
    expect(radios()[1].textContent).not.toContain('On most of your networks');
    expect(container.textContent).toContain('These networks get the same guardians as OP Mainnet.');
    expect(button('Confirm')?.disabled).toBe(false);
  });

  it('labels each list with how many networks hold it, and picks none, when the list held most is not on more than half', async () => {
    await host(PLURALITY);
    expect(networksOf(PLURALITY).baseChoice).toBe('plurality');
    await click('Choose the guardians to keep');

    expect(radios().map(label)).toEqual(['On OP Mainnet and Base', 'On Arbitrum One', 'On Base Sepolia']);
    expect(picked()).toEqual([]);
    expect(container.textContent).not.toContain('On most of your networks');
    expect(radios().map((radio) => radio.querySelector('span > span:last-child')?.textContent)).toEqual([
      'On 2 of your 4 networks',
      'On 1 of your 4 networks',
      'On 1 of your 4 networks',
    ]);
  });

  it('says how many of the networks hold the guardians shown, never "most", when the list held most is not on more than half', async () => {
    const text = await show({
      plan: networksOf(PLURALITY),
      config: { recoveries: [{ commitment: BOB, delay: 2 * DAY }], threshold: 1 },
    });

    expect(text).toContain('These are the guardians 2 of your 4 networks have. Base Sepolia has a different list.');
    expect(text).not.toContain('most of your networks');
  });

  it('plans from another list when the user picks it over the one most networks hold', async () => {
    await host(MAJORITY);
    await click('Bring Base Sepolia in line');
    await pick('Base Sepolia');

    expect(planned[planned.length - 1]).toEqual([undefined, { baseChainId: 84_532 }]);
    expect(picked().map(label)).toEqual(['On Base Sepolia']);
    expect(container.textContent).toContain('Bring OP Mainnet and Base in line');
    expect(container.textContent).toContain('These networks get the same guardians as Base Sepolia.');
    await click('Confirm');
    expect(onSync.mock.calls).toEqual([[undefined]]);
  });
});

describe('what a repair changes on each network', () => {
  const both = (threshold: number, chainId: number) => config(chainId, [method(ALICE), method(BOB)], threshold);

  it('says when a network would need fewer approvals than it needs now', async () => {
    const base = both(1, 84_532);
    await show({
      plan: { base, networks: [network('ready', base), network('out-of-sync', both(2, 8453))] },
      onSync: vi.fn(),
    });
    await click('Bring Base in line');

    expect(container.textContent).toContain('Fewer approvals needed: 1 instead of 2');
  });

  it('names each network when one row covers several', async () => {
    const base = both(1, 84_532);
    await show({
      plan: {
        base,
        networks: [network('ready', base), network('out-of-sync', both(2, 8453)), network('out-of-sync', both(2, 10))],
      },
      onSync: vi.fn(),
    });
    await click('Bring OP Mainnet and Base in line');

    expect(container.textContent).toContain('Fewer approvals needed on OP Mainnet: 1 instead of 2');
    expect(container.textContent).toContain('Fewer approvals needed on Base: 1 instead of 2');
  });

  it('says nothing of the kind when a network would need more approvals', async () => {
    const base = both(2, 84_532);
    await show({
      plan: { base, networks: [network('ready', base), network('out-of-sync', both(1, 8453))] },
      onSync: vi.fn(),
    });
    await click('Bring Base in line');

    expect(container.textContent).toContain('2 of 2 guardians must approve');
    expect(container.textContent).not.toContain('Fewer approvals needed');
  });
});
