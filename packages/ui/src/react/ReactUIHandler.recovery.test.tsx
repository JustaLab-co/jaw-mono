// @vitest-environment jsdom
// `wallet_setupRecovery` changes who can take over the account. The screen only shows and
// approves, as for permissions (R16): the wrapper reads where the change can go, hands
// `setupRecovery` exactly the config the app sent once, and answers the dApp the moment it is
// relayed. When no network can take a change yet, it prices and sends the one activation
// transaction, then reads the networks again, with the request still open (R18).
//
// The dialog is stubbed rather than driven through its buttons, as in the prefund test: what is
// under test is what the wrapper estimates, signs, sends and settles.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import {
  JAW,
  Mode,
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  describeRecoveryError,
  type ReachableRecoveryChainConfig,
  type RecoveryConfig,
  type RecoveryNetworksPlan,
  type RecoverySetupResult,
  type TransactionCall,
} from '@jaw.id/core';
import type { RecoverySyncOutcome } from '../components/RecoveryDialog/types';
import type { RecoveryFailureView } from '../components/RecoveryErrorNotice';

const setupRecovery = vi.fn();
const syncRecovery = vi.fn();
const getRecoveryNetworks = vi.fn();
const sendTransaction = vi.fn();
const listOwners = vi.fn();
const removeOwner = vi.fn();
/** The account of the passkey signed in on this device. */
let signedIn = '0x1111111111111111111111111111111111111111';

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: {
      get: async () => ({
        address: signedIn,
        setupRecovery,
        syncRecovery,
        getRecoveryNetworks,
        sendTransaction,
        listOwners,
        removeOwner,
      }),
      getStoredAccounts: () => [],
      getAuthenticatedAddress: () => signedIn,
      getCurrentAccount: () => null,
      backfillStoredAccountAddresses: async () => [],
    },
    handleGetCapabilitiesRequest: async () => ({}),
  };
});

type OnboardingProps = { switchPasskey?: boolean; expectedAccount?: string; onClose?: () => void };
let onboarding: OnboardingProps | null = null;
vi.mock('../components/OnboardingDialog', () => ({
  OnboardingDialog: (props: OnboardingProps) => {
    onboarding = props;
    return null;
  },
}));

/** What the wrapper asked to be estimated, and whether as sponsored, on the last render. */
let estimated: { calls: TransactionCall[]; skipped: boolean } = { calls: [], skipped: true };
vi.mock('../hooks/useGasEstimation', () => ({
  useGasEstimation: ({
    transactionCalls,
    isSponsored,
  }: {
    transactionCalls: TransactionCall[];
    isSponsored: boolean;
  }) => {
    estimated = { calls: transactionCalls, skipped: isSponsored };
    return {
      gasFee: '',
      gasFeeLoading: false,
      gasEstimationError: '',
      tokenEstimates: [],
      estimatingTokenCosts: false,
      selectedFeeToken: null,
      setSelectedFeeToken: () => undefined,
      isPayingWithErc20: false,
      refetch: () => undefined,
    };
  },
}));

type DialogProps = {
  config?: RecoveryConfig;
  plan?: RecoveryNetworksPlan | null;
  problem?: string | null;
  status?: string;
  onConfirm?: () => void;
  onRetry?: () => void;
  onActivate?: () => Promise<void>;
  onSync?: (chainIds?: number[]) => Promise<void>;
  onSyncDone?: () => void;
  onCancel?: () => void;
  onDone?: (result: RecoverySetupResult) => void;
  onOpenChange?: (open: boolean) => void;
  result?: RecoverySetupResult | null;
  syncOutcome?: RecoverySyncOutcome | null;
  isCheckingActivation?: boolean;
  isActivating?: boolean;
  ownersSection?: ReactElement<{ account?: unknown }> | null;
  failure?: RecoveryFailureView | null;
};
/** Props the wrapper hands the dialog on the last render; `rendered` is false until it renders. */
let dialogProps: DialogProps = {};
let rendered = false;
vi.mock('../components/RecoveryDialog', () => ({
  RecoveryDialog: (props: DialogProps) => {
    dialogProps = props;
    rendered = true;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const ALICE = `0x${'00'.repeat(12)}${'aa'.repeat(20)}` as const;
const EMPTY: ReachableRecoveryChainConfig = {
  chainId: 84_532,
  status: 'OK',
  deployed: true,
  enrolled: true,
  threshold: 1,
  recoveries: [],
};
const ENROLLED: ReachableRecoveryChainConfig = {
  chainId: 84_532,
  status: 'OK',
  deployed: true,
  enrolled: true,
  threshold: 1,
  recoveries: [
    {
      recoveryId: `0x${'01'.repeat(32)}`,
      provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
      commitment: ALICE,
      delay: 172_800,
      recognized: true,
    },
  ],
};
/** A first setup: the connected network can take the change and holds no guardian yet. */
const FIRST_SETUP: RecoveryNetworksPlan = {
  base: EMPTY,
  networks: [{ chainId: 84_532, status: 'ready', config: EMPTY }],
};
/** An edit: the connected network holds a guardian. */
const EDIT: RecoveryNetworksPlan = {
  base: ENROLLED,
  networks: [{ chainId: 84_532, status: 'ready', config: ENROLLED }],
};
/** No network can take a change: the account is deployed nowhere, and one transaction fixes that. */
const NOT_YET: RecoveryNetworksPlan = {
  networks: [
    {
      chainId: 84_532,
      status: 'not-deployed',
      enabledByTransaction: true,
      config: { ...EMPTY, deployed: false, enrolled: false },
    },
  ],
};
const CONFIG: RecoveryConfig = { recoveries: [{ commitment: ALICE, delay: 172_800 }], threshold: 1 };
const LANDED: RecoverySetupResult = {
  door: 'relay',
  batchId: `0x${'cd'.repeat(32)}`,
  chains: [{ chainId: 84_532, status: 'PENDING', txHash: null }],
};

/** Open the recovery dialog, settle the networks read, and return the dApp's pending answer. */
async function openSetup(data: Record<string, unknown> = {}) {
  const handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84_532,
    paymasters: {},
  };
  const request = {
    id: 'req-recovery',
    type: 'wallet_setupRecovery' as const,
    data: { address: ACCOUNT, chainId: 84_532, ...CONFIG, ...data },
  };
  let answer!: Promise<unknown>;
  await act(async () => {
    answer = handler.request(request as Parameters<ReactUIHandler['request']>[0]);
  });
  let settled = false;
  void answer.then(() => (settled = true));
  // Wrapped: an async function returning the pending answer would wait for it to settle.
  return { answer, isSettled: () => settled };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  setupRecovery.mockReset();
  setupRecovery.mockResolvedValue(LANDED);
  getRecoveryNetworks.mockReset();
  getRecoveryNetworks.mockResolvedValue(FIRST_SETUP);
  sendTransaction.mockReset();
  sendTransaction.mockResolvedValue(`0x${'ef'.repeat(32)}`);
  syncRecovery.mockReset();
  listOwners.mockReset();
  listOwners.mockResolvedValue([]);
  signedIn = ACCOUNT;
  dialogProps = {};
  rendered = false;
  onboarding = null;
  estimated = { calls: [], skipped: true };
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('ReactUIHandler signs and settles the recovery the user reviewed', () => {
  it('opens on the networks the account’s key can change', async () => {
    await openSetup();

    expect(getRecoveryNetworks).toHaveBeenCalled();
    expect(dialogProps.plan).toEqual(FIRST_SETUP);
  });

  it('shows the config the app sent, as it is', async () => {
    await openSetup();

    expect(dialogProps.config).toEqual(CONFIG);
  });

  // A first setup and an edit are one signature the relayer lands: the user pays nothing.
  it.each([
    ['a first setup', FIRST_SETUP],
    ['an edit', EDIT],
  ])('prices nothing for %s', async (_, plan) => {
    getRecoveryNetworks.mockResolvedValue(plan);
    await openSetup();

    expect(estimated.calls).toEqual([]);
    expect(estimated.skipped).toBe(true);
  });

  it('signs exactly the config the app sent, once, however fast the button is pressed', async () => {
    await openSetup();
    await act(async () => {
      dialogProps.onConfirm?.();
      dialogProps.onConfirm?.();
    });

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(setupRecovery.mock.calls[0]).toEqual([CONFIG]);
  });

  // Answered the moment the change is relayed, so nothing after it (closing the window, a crash
  // on the outcome screen) can report a rejection for a change that happened. The outcome screen
  // stays up as information; a relayed batch is the dApp's to poll with `getAdminBatch`.
  it('answers the dApp as soon as the change is relayed and keeps the outcome screen up', async () => {
    const { answer } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());

    await expect(answer).resolves.toMatchObject({ approved: true, data: LANDED });
    expect(dialogProps.result).toEqual(LANDED);
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();
  });

  it('closes the outcome screen on Done without answering again', async () => {
    const { answer } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());
    await act(async () => dialogProps.onDone?.({ ...LANDED, chains: [] }));

    await expect(answer).resolves.toMatchObject({ approved: true, data: LANDED });
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('settles closing the outcome screen as done, not rejected', async () => {
    const { answer } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());
    await act(async () => dialogProps.onOpenChange?.(false));

    await expect(answer).resolves.toMatchObject({ approved: true, data: LANDED });
  });

  // The confirm screen showed a plan from the networks read when the dialog opened; Account plans
  // again from a fresh read when it signs. Nothing is signed that the screen did not show.
  it('refuses to sign when the config changed since the screen showed it', async () => {
    const { answer, isSettled } = await openSetup();
    getRecoveryNetworks.mockResolvedValue(EDIT);
    await act(async () => dialogProps.onConfirm?.());

    expect(setupRecovery).not.toHaveBeenCalled();
    // The screen stays up and says so; the app hears of it when the screen closes.
    expect(dialogProps.status).toMatch(/changed since/);
    expect(isSettled()).toBe(false);
    await act(async () => dialogProps.onCancel?.());
    await expect(answer).resolves.toMatchObject({
      approved: false,
      error: { code: -32603, message: expect.stringMatching(/changed since/) },
    });
  });

  // A managed config already in place: the dialog answers without signing, as Account does for
  // an edit that changes nothing.
  it('answers a no-op without signing anything', async () => {
    const { answer } = await openSetup();
    await act(async () => dialogProps.onDone?.({ door: 'relay', chains: [] }));

    expect(setupRecovery).not.toHaveBeenCalled();
    await expect(answer).resolves.toMatchObject({ approved: true, data: { door: 'relay', chains: [] } });
  });

  it('goes back to the review when the passkey prompt is cancelled, and rejects with 4001 on close', async () => {
    setupRecovery.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }));
    const { answer, isSettled } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());

    // A dismissed prompt is no failure: nothing is said, and the review is there to confirm again.
    expect(isSettled()).toBe(false);
    expect(dialogProps.failure).toBeFalsy();
    expect(dialogProps.status).toBe('');
    await act(async () => dialogProps.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('rejects with 4001 on Cancel before anything is signed', async () => {
    const { answer } = await openSetup();
    await act(async () => dialogProps.onCancel?.());

    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
    expect(setupRecovery).not.toHaveBeenCalled();
  });
});

describe('ReactUIHandler after a setup the recovery service refused or never answered', () => {
  const backendError = (init: Partial<ConstructorParameters<typeof RecoveryBackendError>[0]>) =>
    new RecoveryBackendError({
      code: 'timeout',
      status: null,
      detail: null,
      route: 'SUBMIT_ADMIN_BATCH',
      retry: { kind: 'soon', afterMs: 2_000 },
      stored: null,
      ...init,
    });

  it('keeps a refusal on screen in plain words with the action it allows, and answers the app once with it on close', async () => {
    const refused = backendError({
      code: 'quota_exceeded',
      status: 429,
      detail: 'account',
      retry: { kind: 'later' },
      stored: false,
    });
    setupRecovery.mockRejectedValue(refused);
    const { answer, isSettled } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());

    expect(isSettled()).toBe(false);
    expect(dialogProps.failure?.copy).toMatchObject({
      title: 'Today’s limit was reached',
      body: 'This account has reached today’s limit for recovery requests. Nothing was changed. Try again tomorrow.',
      action: { kind: 'try-later' },
    });
    expect(dialogProps.failure?.details).toBe('quota_exceeded');
    await act(async () => dialogProps.onCancel?.());
    const response = (await answer) as { approved: boolean; error: unknown };
    expect(response.approved).toBe(false);
    expect(response.error).toBe(refused);
    expect(describeRecoveryError(response.error)).toMatchObject({ kind: 'daily-limit', bucket: 'account' });
  });

  it('looks at the networks again before offering to sign again when no answer arrived, and shows a change already in place', async () => {
    setupRecovery.mockRejectedValue(backendError({}));
    const { isSettled } = await openSetup();
    getRecoveryNetworks.mockClear();
    // The read before signing still plans the change shown; the look after finds it in place.
    getRecoveryNetworks.mockResolvedValueOnce(FIRST_SETUP).mockResolvedValue(EDIT);
    await act(async () => dialogProps.onConfirm?.());

    // One read to check the plan before signing, one to look after the answer never came.
    expect(getRecoveryNetworks).toHaveBeenCalledTimes(2);
    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(dialogProps.failure).toBeFalsy();
    expect(dialogProps.plan).toEqual(EDIT);
    expect(isSettled()).toBe(false);
  });

  it('keeps the failure, with its offer to look, when the look at the networks fails too, and finds the change from the notice', async () => {
    setupRecovery.mockRejectedValue(backendError({}));
    const { isSettled } = await openSetup();
    getRecoveryNetworks.mockClear();
    getRecoveryNetworks.mockResolvedValueOnce(FIRST_SETUP).mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => dialogProps.onConfirm?.());

    expect(getRecoveryNetworks).toHaveBeenCalledTimes(2);
    expect(dialogProps.failure?.copy).toMatchObject({
      title: 'You’re offline or the service can’t be reached',
      check: true,
    });

    getRecoveryNetworks.mockResolvedValue(EDIT);
    await act(async () => dialogProps.failure?.onCheck?.());

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(dialogProps.failure).toBeFalsy();
    expect(dialogProps.plan).toEqual(EDIT);
    expect(isSettled()).toBe(false);
  });

  it('says a change not there yet may still be on its way, and only then offers to sign it again', async () => {
    setupRecovery.mockRejectedValueOnce(backendError({})).mockResolvedValue(LANDED);
    const { answer } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(dialogProps.failure?.copy).toMatchObject({
      title: 'The change isn’t there yet',
      action: { kind: 'retry-now' },
    });
    await act(async () => dialogProps.failure?.onRetry?.());
    expect(setupRecovery).toHaveBeenCalledTimes(2);
    await expect(answer).resolves.toMatchObject({ approved: true, data: LANDED });
  });
});

describe('ReactUIHandler activates the connected network when no network can take a change', () => {
  // The fee shown is the fee of the transaction that goes out: one call to the account itself.
  it('prices the activation transaction', async () => {
    getRecoveryNetworks.mockResolvedValue(NOT_YET);
    await openSetup();

    expect(estimated.skipped).toBe(false);
    expect(estimated.calls).toEqual([{ to: ACCOUNT, value: 0n, data: '0x' }]);
  });

  it('sends the transaction it priced, reads the networks again, and keeps the request open', async () => {
    // Read on open, then again when Activate is pressed: still needed; then after it lands.
    getRecoveryNetworks.mockResolvedValueOnce(NOT_YET).mockResolvedValueOnce(NOT_YET).mockResolvedValue(FIRST_SETUP);
    const { isSettled } = await openSetup();
    const priced = estimated.calls;
    await act(async () => dialogProps.onActivate?.());

    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(sendTransaction.mock.calls[0][0]).toBe(priced);
    expect(dialogProps.plan).toEqual(FIRST_SETUP);
    expect(setupRecovery).not.toHaveBeenCalled();
    expect(isSettled()).toBe(false);
  });

  it('keeps the request open when the fee can’t be paid, saying what is missing and on which network', async () => {
    getRecoveryNetworks.mockResolvedValue(NOT_YET);
    sendTransaction.mockRejectedValue(new Error('insufficient funds'));
    const { isSettled } = await openSetup();
    await act(async () => dialogProps.onActivate?.());

    expect(dialogProps.status).toBe(
      'Error: This account doesn’t hold enough ETH on Base Sepolia to pay the network fee. Add ETH there, or pick another token to pay with, and try again.'
    );
    expect(dialogProps.plan).toEqual(NOT_YET);
    expect(isSettled()).toBe(false);
  });

  // What the account holds on a network that did not answer is unknown, and may be recovery
  // already set up: no activation is priced or sent.
  it('prices nothing while a network did not answer', async () => {
    getRecoveryNetworks.mockResolvedValue({
      networks: [
        ...NOT_YET.networks,
        {
          chainId: 8453,
          status: 'unreachable',
          config: {
            chainId: 8453,
            status: 'UNREACHABLE',
            deployed: null,
            enrolled: null,
            threshold: null,
            recoveries: null,
          },
        },
      ],
    } satisfies RecoveryNetworksPlan);
    await openSetup();

    expect(estimated.calls).toEqual([]);
    expect(estimated.skipped).toBe(true);
  });

  it('sends one transaction however fast the button is pressed', async () => {
    getRecoveryNetworks.mockResolvedValueOnce(NOT_YET).mockResolvedValueOnce(NOT_YET).mockResolvedValue(FIRST_SETUP);
    await openSetup();
    await act(async () => {
      dialogProps.onActivate?.();
      dialogProps.onActivate?.();
    });

    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('ReactUIHandler acts for the account the setup request is for', () => {
  it('asks for that account’s own passkey when another is signed in, and reads or signs nothing as it', async () => {
    signedIn = '0x2222222222222222222222222222222222222222';
    const { answer } = await openSetup();

    expect(onboarding?.switchPasskey).toBe(true);
    expect(onboarding?.expectedAccount).toBe(ACCOUNT);
    expect(getRecoveryNetworks).not.toHaveBeenCalled();
    expect(setupRecovery).not.toHaveBeenCalled();

    await act(async () => onboarding?.onClose?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('offers to remove another passkey of the account it acts for', async () => {
    await openSetup();

    expect((dialogProps.ownersSection?.props.account as { address?: string } | undefined)?.address).toBe(ACCOUNT);
  });
});

describe('ReactUIHandler checks an activation is still needed', () => {
  it('reads the networks again when Activate is pressed, and only refreshes when none is needed any more', async () => {
    getRecoveryNetworks.mockResolvedValueOnce(NOT_YET).mockResolvedValue(FIRST_SETUP);
    await openSetup();
    await act(async () => dialogProps.onActivate?.());

    expect(sendTransaction).not.toHaveBeenCalled();
    expect(dialogProps.plan).toEqual(FIRST_SETUP);
  });

  it('holds the screen on "Checking" while the networks are read again after the activation landed', async () => {
    let answerRead!: (plan: RecoveryNetworksPlan) => void;
    getRecoveryNetworks
      .mockResolvedValueOnce(NOT_YET)
      .mockResolvedValueOnce(NOT_YET)
      .mockReturnValueOnce(new Promise((resolve) => (answerRead = resolve)));
    await openSetup();
    let pressed!: Promise<void> | undefined;
    await act(async () => {
      pressed = dialogProps.onActivate?.();
    });

    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(dialogProps.isActivating).toBe(false);
    expect(dialogProps.isCheckingActivation).toBe(true);

    await act(async () => {
      answerRead(FIRST_SETUP);
      await pressed;
    });
    expect(dialogProps.isCheckingActivation).toBe(false);
  });
});

describe('ReactUIHandler retries a setup no network took', () => {
  it('signs again on Try again, answering the app only once', async () => {
    const failed: RecoverySetupResult = { door: 'relay', chains: [{ chainId: 84_532, status: 'DEAD', txHash: null }] };
    setupRecovery.mockResolvedValueOnce(failed).mockResolvedValueOnce(LANDED);
    const { answer } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());
    await act(async () => dialogProps.onRetry?.());

    expect(setupRecovery).toHaveBeenCalledTimes(2);
    expect(setupRecovery.mock.calls[1]).toEqual([CONFIG]);
    await expect(answer).resolves.toMatchObject({ approved: true, data: failed });
    expect(dialogProps.result).toEqual(LANDED);
  });
});

describe('ReactUIHandler brings networks into line only when the user confirms', () => {
  const BEHIND: ReachableRecoveryChainConfig = { ...EMPTY, chainId: 8453 };
  const DIFFERENT: ReachableRecoveryChainConfig = {
    ...ENROLLED,
    chainId: 10,
    recoveries: [{ ...ENROLLED.recoveries[0], commitment: `0x${'00'.repeat(12)}${'bb'.repeat(20)}` }],
  };
  const DRIFTED: RecoveryNetworksPlan = {
    base: ENROLLED,
    networks: [
      { chainId: 84_532, status: 'ready', config: ENROLLED },
      { chainId: 8453, status: 'behind', config: BEHIND },
      { chainId: 10, status: 'out-of-sync', config: DIFFERENT },
    ],
  };
  const batch = (chainIds: number[]) => ({
    batches: [
      {
        batchId: `0x${String(chainIds[0]).padStart(64, '0')}`,
        chainIds,
        chains: chainIds.map((chainId) => ({ chainId, status: 'PENDING', txHash: null })),
      },
    ],
    skipped: [],
  });

  beforeEach(() => {
    getRecoveryNetworks.mockResolvedValue(DRIFTED);
    syncRecovery.mockImplementation(async ({ chainIds }: { chainIds: number[] }) => batch(chainIds));
  });

  it('signs nothing on its own, then one confirmation per group of networks, and shows where each went', async () => {
    const { isSettled } = await openSetup({ recoveries: [{ commitment: ALICE, delay: 172_800 }], threshold: 1 });
    expect(syncRecovery).not.toHaveBeenCalled();

    await act(async () => dialogProps.onSync?.());

    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: [10] }], [{ chainIds: [8453] }]]);
    expect(dialogProps.syncOutcome).toEqual({
      batches: [...batch([10]).batches, ...batch([8453]).batches],
      notSent: [],
      skipped: [],
    });
    // The repair is not the app's request: it is not answered.
    expect(isSettled()).toBe(false);
    expect(setupRecovery).not.toHaveBeenCalled();
  });

  it('signs the repair for the networks the screen showed, and nothing else', async () => {
    await openSetup();
    await act(async () => dialogProps.onSync?.([8453]));

    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: [8453] }]]);
  });

  it('closes on Done after a repair opened from the outcome of a change the app already has', async () => {
    const { answer } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());
    await act(async () => dialogProps.onSync?.([8453]));
    await act(async () => dialogProps.onSyncDone?.());

    await expect(answer).resolves.toMatchObject({ approved: true, data: LANDED });
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('keeps a repair the recovery service refused on screen, and answers the app with it on close', async () => {
    const refused = new RecoveryBackendError({
      code: 'chain_disabled',
      status: 409,
      detail: '10',
      route: 'SUBMIT_ADMIN_BATCH',
      retry: { kind: 'after-fix' },
      stored: false,
    });
    syncRecovery.mockRejectedValue(refused);
    const { answer, isSettled } = await openSetup();
    await act(async () => dialogProps.onSync?.());

    expect(isSettled()).toBe(false);
    expect(dialogProps.failure?.copy).toMatchObject({
      title: 'Recovery is paused on OP Mainnet',
      action: { kind: 'fix-and-retry' },
    });
    await act(async () => dialogProps.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: refused });
  });

  it('says which networks were not sent when a later confirmation is refused', async () => {
    syncRecovery
      .mockImplementationOnce(async ({ chainIds }: { chainIds: number[] }) => batch(chainIds))
      .mockRejectedValueOnce(Object.assign(new Error('dismissed'), { name: 'NotAllowedError' }));
    await openSetup();
    await act(async () => dialogProps.onSync?.());

    expect(dialogProps.syncOutcome).toEqual({
      batches: batch([10]).batches,
      notSent: [8453],
      stopped: 'refused',
      skipped: [],
    });
  });

  it('changes nothing and says so when the first confirmation is refused', async () => {
    syncRecovery.mockRejectedValue(Object.assign(new Error('dismissed'), { name: 'NotAllowedError' }));
    await openSetup();
    await act(async () => dialogProps.onSync?.());

    expect(dialogProps.syncOutcome ?? null).toBeNull();
    expect(dialogProps.status).toBe('Error: The confirmation was refused. Nothing was changed.');
  });

  it('refuses to sign a repair planned from guardians that changed since the screen showed them', async () => {
    await openSetup();
    getRecoveryNetworks.mockResolvedValue({
      ...DRIFTED,
      networks: [
        DRIFTED.networks[0],
        { chainId: 8453, status: 'out-of-sync', config: { ...DIFFERENT, chainId: 8453 } },
      ],
    } satisfies RecoveryNetworksPlan);
    await act(async () => dialogProps.onSync?.());

    expect(syncRecovery).not.toHaveBeenCalled();
    expect(dialogProps.status).toMatch(/changed since this screen opened/);
  });
});

describe('wallet_setupRecovery through an App-Specific provider with no session', () => {
  // The provider serves the setup with a signer of its own and cleans it up as soon as the app has
  // its answer. The outcome per network, the repair it offers and the old passkey step are still
  // the user's to read and act on.
  const WITH_ONE_BEHIND: RecoveryNetworksPlan = {
    base: ENROLLED,
    networks: [
      { chainId: 84_532, status: 'ready', config: ENROLLED },
      { chainId: 8453, status: 'behind', config: { ...EMPTY, chainId: 8453 } },
    ],
  };
  const REPAIRED = {
    batches: [{ batchId: `0x${'8453'.padStart(64, '0')}`, chainIds: [8453], chains: [] }],
    skipped: [],
  };
  const containers = () => document.querySelectorAll('[data-jaw-modal-container]');

  beforeEach(() => {
    // Chain icons go to the network; nothing here depends on them.
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    getRecoveryNetworks.mockResolvedValue(WITH_ONE_BEHIND);
    syncRecovery.mockResolvedValue(REPAIRED);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('answers the app once the change is relayed, and keeps the outcome, its repair and the old passkey step until Done', async () => {
    const { provider } = JAW.create({
      apiKey: 'test-key',
      defaultChainId: 84_532,
      preference: { mode: Mode.AppSpecific, uiHandler: new ReactUIHandler() },
    });
    let answer!: Promise<unknown>;
    await act(async () => {
      answer = provider.request({ method: 'wallet_setupRecovery', params: [CONFIG] });
    });
    // The owner signs in without a screen, then reviews the change.
    await vi.waitFor(() => expect(dialogProps.plan).toEqual(WITH_ONE_BEHIND));
    await act(async () => dialogProps.onConfirm?.());

    await expect(answer).resolves.toEqual(LANDED);
    expect(dialogProps.result).toEqual(LANDED);
    expect((dialogProps.ownersSection?.props.account as { address?: string } | undefined)?.address).toBe(ACCOUNT);
    expect(containers()).toHaveLength(1);

    await act(async () => dialogProps.onSync?.([8453]));
    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: [8453] }]]);
    expect(dialogProps.syncOutcome?.batches).toEqual(REPAIRED.batches);
    expect(containers()).toHaveLength(1);

    await act(async () => dialogProps.onSyncDone?.());
    expect(containers()).toHaveLength(0);
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
  });
});
