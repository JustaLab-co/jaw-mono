// @vitest-environment jsdom
// The setup screen: the guardians as the account will hold them, every network and why it does or
// doesn't take the change, the repair for networks that are behind or hold other guardians (only
// ever started by the user), the outcome that says recovery is on only once a network took it,
// and the activation when the account is deployed nowhere.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRecoveryId,
  type ReachableRecoveryChainConfig,
  type RecoveryNetwork,
  type RecoveryNetworksPlan,
  type RecoverySetupResult,
} from '@jaw.id/core';
import type { RecoveryDialogProps } from './types';

const getAdminBatch = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getAdminBatch: (...args: unknown[]) => getAdminBatch(...args),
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
