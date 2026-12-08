// @vitest-environment jsdom
// `wallet_setupRecovery` changes who can take over the account. The screen only shows and
// approves, as for permissions (R16): the wrapper reads where the change can go and the plan core
// signs, hands `setupRecovery` exactly the config the app sent once with that same plan as
// `expected`, and answers the dApp the moment it is relayed. A repair is read, shown and handed
// back the same way. When no network can take a change yet, it prices and sends the one activation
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
  RecoverySyncIncompleteError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRecoveryId,
  describeRecoveryError,
  planRecoveryNetworks,
  planRecoverySetup,
  planRecoverySync,
  standardErrors,
  type ReachableRecoveryChainConfig,
  type RecoveryAcknowledgement,
  type RecoveryConfig,
  type RecoveryNetworksPlan,
  type RecoverySetupPlan,
  type RecoverySetupResult,
  type RecoverySyncPlan,
  type TransactionCall,
} from '@jaw.id/core';
import type { RecoverySyncOutcome } from '../components/RecoveryDialog/types';
import type { RecoveryFailureView } from '../components/RecoveryErrorNotice';

const setupRecovery = vi.fn();
const syncRecovery = vi.fn();
const getRecoveryNetworks = vi.fn();
// The plans core reads for the screen: planned here by core's own planners from `planNetworks`.
const getRecoverySetupPlan = vi.fn();
const getRecoverySyncPlan = vi.fn();
let planNetworks: RecoveryNetworksPlan;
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
        getRecoverySetupPlan,
        getRecoverySyncPlan,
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

type Acknowledge = { acknowledgeOpenableRequests?: readonly RecoveryAcknowledgement[] };
type DialogProps = {
  config?: RecoveryConfig;
  plan?: RecoveryNetworksPlan | null;
  setupPlan?: RecoverySetupPlan | null;
  syncPlan?: RecoverySyncPlan | null;
  syncNetworks?: RecoveryNetworksPlan | null;
  canEditGuardians?: boolean;
  problem?: string | null;
  status?: string;
  onConfirm?: (options?: Acknowledge) => void;
  onRetry?: () => void;
  onActivate?: () => Promise<void>;
  onSync?: (chainIds?: number[], options?: Acknowledge) => Promise<void>;
  onPlanRepair?: (chainIds?: number[], options?: { baseChainId?: number }) => Promise<void>;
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
      recoveryId: computeRecoveryId(
        '0x1111111111111111111111111111111111111111',
        SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        ALICE
      ),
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
  planNetworks = FIRST_SETUP;
  getRecoverySetupPlan.mockReset();
  getRecoverySetupPlan.mockImplementation(async (config: RecoveryConfig) =>
    planRecoverySetup(planNetworks, config, [])
  );
  getRecoverySyncPlan.mockReset();
  getRecoverySyncPlan.mockImplementation(async ({ chainIds }: { chainIds?: number[] }) =>
    planRecoverySync(planNetworks, chainIds, [])
  );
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
  it('opens on the networks the account’s key can change, and the plan core signs for the config', async () => {
    await openSetup();

    expect(getRecoveryNetworks).toHaveBeenCalled();
    expect(dialogProps.plan).toEqual(FIRST_SETUP);
    expect(getRecoverySetupPlan.mock.calls).toEqual([[CONFIG]]);
    expect(dialogProps.setupPlan).toEqual(planRecoverySetup(FIRST_SETUP, CONFIG, []));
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
    const shown = dialogProps.setupPlan;
    await act(async () => {
      dialogProps.onConfirm?.();
      dialogProps.onConfirm?.();
    });

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(setupRecovery.mock.calls[0]).toEqual([CONFIG, { expected: shown }]);
  });

  // What core signs is the plan on screen: the very object, not one read again at Confirm.
  it('hands setupRecovery the plan the screen showed, as it is, and acknowledges nothing on its own', async () => {
    await openSetup();
    const shown = dialogProps.setupPlan;
    expect(shown).toBeTruthy();
    // Read again meanwhile, core would plan otherwise: the shown plan is still the one sent.
    planNetworks = EDIT;
    await act(async () => dialogProps.onConfirm?.());

    expect(setupRecovery.mock.calls[0][1].expected).toBe(shown);
    expect(setupRecovery.mock.calls[0][1]).not.toHaveProperty('acknowledgeOpenableRequests');
  });

  it('hands setupRecovery exactly what the screen says it showed and the user went ahead from', async () => {
    const OPENABLE = {
      requestId: `0x${'0a'.repeat(32)}` as const,
      expiry: '2030-01-31T00:00:00.000Z',
      chainIds: [84_532],
    };
    getRecoverySetupPlan.mockImplementation(async (config: RecoveryConfig) => ({
      ...planRecoverySetup(planNetworks, config, []),
      openableRequests: [OPENABLE],
      unreadRequests: true,
    }));
    await openSetup();
    expect(dialogProps.setupPlan?.openableRequests).toEqual([OPENABLE]);
    const shown: RecoveryAcknowledgement[] = [OPENABLE.requestId, 'unread-requests'];
    await act(async () => dialogProps.onConfirm?.({ acknowledgeOpenableRequests: shown }));

    expect(setupRecovery.mock.calls[0]).toEqual([
      CONFIG,
      { expected: dialogProps.setupPlan, acknowledgeOpenableRequests: [OPENABLE.requestId, 'unread-requests'] },
    ]);
  });

  it('tells the screen the app chose the guardians, so the person can go back but not edit them', async () => {
    await openSetup();

    expect(dialogProps.canEditGuardians).toBe(false);
  });

  it('reads the plan again and signs nothing more when core refuses for a request the screen did not show', async () => {
    const SHOWN = {
      requestId: `0x${'0a'.repeat(32)}` as const,
      expiry: '2030-01-31T00:00:00.000Z',
      chainIds: [84_532],
    };
    const NEW = { requestId: `0x${'0b'.repeat(32)}` as const, expiry: '2030-02-28T00:00:00.000Z', chainIds: [84_532] };
    let openable = [SHOWN];
    getRecoverySetupPlan.mockImplementation(async (config: RecoveryConfig) => ({
      ...planRecoverySetup(planNetworks, config, []),
      openableRequests: openable,
    }));
    const { isSettled } = await openSetup();
    openable = [SHOWN, NEW];
    setupRecovery.mockRejectedValueOnce(
      standardErrors.rpc.invalidParams({
        message: 'This change would let recovery requests whose guardian approvals are still valid be opened',
        data: { openableRequests: [NEW], unreadRequests: false },
      })
    );
    await act(async () => dialogProps.onConfirm?.({ acknowledgeOpenableRequests: [SHOWN.requestId] }));

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(setupRecovery.mock.calls[0][1].acknowledgeOpenableRequests).toEqual([SHOWN.requestId]);
    expect(dialogProps.setupPlan?.openableRequests).toEqual([SHOWN, NEW]);
    expect(dialogProps.status).toBe(
      'Error: Recovery settings changed since this screen opened. Check the change above and confirm again.'
    );
    expect(isSettled()).toBe(false);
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

  // The confirm screen showed the plan core read when the dialog opened; core plans again when it
  // signs and refuses a plan other than the one shown. Nothing is signed that the screen did not
  // show: it reads the plan again, shows it and asks again.
  const CHANGED = standardErrors.rpc.invalidParams({
    message: 'The recovery change changed since it was shown: read it again and show the new one before signing',
  });

  it('shows the new plan and asks again when core refuses a plan that changed since it was shown', async () => {
    const { answer, isSettled } = await openSetup();
    const first = dialogProps.setupPlan;
    setupRecovery.mockRejectedValueOnce(CHANGED);
    planNetworks = EDIT;
    getRecoveryNetworks.mockResolvedValue(EDIT);
    await act(async () => dialogProps.onConfirm?.());

    expect(setupRecovery.mock.calls).toEqual([[CONFIG, { expected: first }]]);
    expect(dialogProps.setupPlan).toEqual(planRecoverySetup(EDIT, CONFIG, []));
    expect(dialogProps.plan).toEqual(EDIT);
    expect(dialogProps.status).toBe(
      'Error: Recovery settings changed since this screen opened. Check the change above and confirm again.'
    );
    expect(dialogProps.failure).toBeFalsy();
    expect(isSettled()).toBe(false);

    const shownAgain = dialogProps.setupPlan;
    await act(async () => dialogProps.onConfirm?.());
    expect(setupRecovery.mock.calls[1]).toEqual([CONFIG, { expected: shownAgain }]);
    await expect(answer).resolves.toMatchObject({ approved: true, data: LANDED });
  });

  it('answers the app that the plan changed when the screen closes without confirming again', async () => {
    const { answer } = await openSetup();
    setupRecovery.mockRejectedValueOnce(CHANGED);
    await act(async () => dialogProps.onConfirm?.());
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

  it('looks at the plan again before offering to sign again when no answer arrived, and shows a change already in place', async () => {
    setupRecovery.mockRejectedValue(backendError({}));
    const { isSettled } = await openSetup();
    getRecoveryNetworks.mockClear();
    getRecoverySetupPlan.mockClear();
    // The look after the answer never came finds the config in place: core plans no change.
    getRecoveryNetworks.mockResolvedValue(EDIT);
    planNetworks = EDIT;
    await act(async () => dialogProps.onConfirm?.());

    // Nothing is read before signing: core checks the plan shown. One look after.
    expect(getRecoveryNetworks).toHaveBeenCalledTimes(1);
    expect(getRecoverySetupPlan).toHaveBeenCalledTimes(1);
    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(dialogProps.failure).toBeFalsy();
    expect(dialogProps.plan).toEqual(EDIT);
    expect(dialogProps.setupPlan?.changes).toEqual([]);
    expect(isSettled()).toBe(false);
  });

  // The change went through although its answer was lost: closing says so to the app, never the
  // failure the screen showed before it looked, nor a refusal.
  it('answers the app with the change in place when the screen closes after a look found it', async () => {
    setupRecovery.mockRejectedValue(backendError({}));
    const { answer } = await openSetup();
    getRecoveryNetworks.mockResolvedValue(EDIT);
    planNetworks = EDIT;
    await act(async () => dialogProps.onConfirm?.());
    await act(async () => dialogProps.onCancel?.());

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    await expect(answer).resolves.toEqual({
      id: 'req-recovery',
      approved: true,
      data: { door: 'relay', chains: [], skipped: [] },
    });
  });

  it('keeps the failure, with its offer to look, when the look at the plan fails too, and finds the change from the notice', async () => {
    setupRecovery.mockRejectedValue(backendError({}));
    const { isSettled } = await openSetup();
    getRecoverySetupPlan.mockClear();
    getRecoverySetupPlan.mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => dialogProps.onConfirm?.());

    expect(getRecoverySetupPlan).toHaveBeenCalledTimes(1);
    expect(dialogProps.failure?.copy).toMatchObject({
      title: 'You’re offline or the service can’t be reached',
      check: true,
    });

    getRecoveryNetworks.mockResolvedValue(EDIT);
    planNetworks = EDIT;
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
    expect(setupRecovery.mock.calls[1]).toEqual([CONFIG, { expected: dialogProps.setupPlan }]);
    await expect(answer).resolves.toMatchObject({ approved: true, data: failed });
    expect(dialogProps.result).toEqual(LANDED);
  });
});

describe('ReactUIHandler brings networks into line only when the user confirms', () => {
  const BEHIND: ReachableRecoveryChainConfig = { ...EMPTY, chainId: 8453 };
  const BOB = `0x${'00'.repeat(12)}${'bb'.repeat(20)}` as const;
  const DIFFERENT: ReachableRecoveryChainConfig = {
    ...ENROLLED,
    chainId: 10,
    recoveries: [
      {
        ...ENROLLED.recoveries[0],
        recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, BOB),
        commitment: BOB,
      },
    ],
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
    batchId: `0x${String(chainIds[0]).padStart(64, '0')}` as `0x${string}`,
    chainIds,
    chains: chainIds.map((chainId) => ({ chainId, status: 'PENDING' as const, txHash: null })),
  });
  const dismissed = () => Object.assign(new Error('dismissed'), { name: 'NotAllowedError' });

  beforeEach(() => {
    getRecoveryNetworks.mockResolvedValue(DRIFTED);
    planNetworks = DRIFTED;
    syncRecovery.mockImplementation(async ({ expected }: { expected: RecoverySyncPlan }) => ({
      batches: expected.groups.map((group) => batch(group.chainIds)),
      skipped: [],
    }));
  });

  /** Opens the repair's review as the screen does: core's repair for `chainIds` is read first. */
  const openRepair = async (chainIds?: number[]) => {
    await act(async () => dialogProps.onPlanRepair?.(chainIds));
    return dialogProps.syncPlan;
  };

  it('reads the repair core would sign only when the user opens it, and shows that one', async () => {
    await openSetup();
    expect(getRecoverySyncPlan).not.toHaveBeenCalled();

    const shown = await openRepair();

    expect(getRecoverySyncPlan.mock.calls).toEqual([[{ chainIds: undefined }]]);
    expect(shown).toEqual(planRecoverySync(DRIFTED, undefined, []));
    expect(shown?.groups.map((group) => group.chainIds)).toEqual([[10], [8453]]);
  });

  it('signs nothing on its own, then the repair shown, one call that takes a confirmation per group', async () => {
    const { isSettled } = await openSetup({ recoveries: [{ commitment: ALICE, delay: 172_800 }], threshold: 1 });
    const shown = await openRepair();
    expect(syncRecovery).not.toHaveBeenCalled();

    await act(async () => dialogProps.onSync?.());

    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: undefined, expected: shown }]]);
    expect(syncRecovery.mock.calls[0][0].expected).toBe(shown);
    expect(dialogProps.syncOutcome).toEqual({ batches: [batch([10]), batch([8453])], notSent: [], skipped: [] });
    // The repair is not the app's request: it is not answered.
    expect(isSettled()).toBe(false);
    expect(setupRecovery).not.toHaveBeenCalled();
  });

  it('signs the repair for the networks the screen showed, and nothing else', async () => {
    await openSetup();
    const shown = await openRepair([8453]);
    await act(async () => dialogProps.onSync?.([8453]));

    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: [8453], expected: shown }]]);
  });

  it('hands syncRecovery exactly what the screen says it showed and the user went ahead from', async () => {
    await openSetup();
    const shown = await openRepair([8453]);
    const REQUEST = `0x${'0a'.repeat(32)}` as const;
    await act(async () => dialogProps.onSync?.([8453], { acknowledgeOpenableRequests: [REQUEST] }));

    expect(syncRecovery.mock.calls).toEqual([
      [{ chainIds: [8453], expected: shown, acknowledgeOpenableRequests: [REQUEST] }],
    ]);
  });

  it('reads the networks and the repair planned from the list the user picked, and signs the repair with it', async () => {
    const CHAINS = [ENROLLED, BEHIND, DIFFERENT];
    const networksFrom = (baseChainId?: number) =>
      planRecoveryNetworks(CHAINS, new Map(CHAINS.map((chain) => [chain.chainId, true])), 84_532, baseChainId);
    getRecoveryNetworks.mockImplementation(async (options?: { baseChainId?: number }) =>
      networksFrom(options?.baseChainId)
    );
    getRecoverySyncPlan.mockImplementation(
      async ({ chainIds, baseChainId }: { chainIds?: number[]; baseChainId?: number }) =>
        planRecoverySync(networksFrom(baseChainId), chainIds, [])
    );
    await openSetup();
    getRecoveryNetworks.mockClear();

    await act(async () => dialogProps.onPlanRepair?.(undefined, { baseChainId: 10 }));

    expect(getRecoveryNetworks.mock.calls).toEqual([[{ baseChainId: 10 }]]);
    expect(getRecoverySyncPlan.mock.calls).toEqual([[{ chainIds: undefined, baseChainId: 10 }]]);
    expect(dialogProps.syncNetworks).toEqual(networksFrom(10));
    const shown = dialogProps.syncPlan;
    expect(shown).toEqual(planRecoverySync(networksFrom(10), undefined, []));
    expect(shown?.base?.chainId).toBe(10);

    await act(async () => dialogProps.onSync?.());
    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: undefined, expected: shown, baseChainId: 10 }]]);
    expect(syncRecovery.mock.calls[0][0].expected).toBe(shown);
  });

  it('signs a repair read without a pick from the list most networks share, naming no network', async () => {
    await openSetup();
    await openRepair();
    await act(async () => dialogProps.onSync?.());

    expect(dialogProps.syncNetworks ?? null).toBeNull();
    expect(syncRecovery.mock.calls[0][0]).not.toHaveProperty('baseChainId');
  });

  it('closes on Done after a repair opened from the outcome of a change the app already has', async () => {
    const { answer } = await openSetup();
    await act(async () => dialogProps.onConfirm?.());
    await openRepair([8453]);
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
    await openRepair();
    await act(async () => dialogProps.onSync?.());

    expect(isSettled()).toBe(false);
    expect(dialogProps.failure?.copy).toMatchObject({
      title: 'Recovery is paused on OP Mainnet',
      action: { kind: 'fix-and-retry' },
    });
    await act(async () => dialogProps.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: refused });
  });

  // Core signs the groups in turn; when a later one is refused or fails, it says which it sent.
  it.each([
    ['refused', dismissed(), 'refused'],
    ['failed', new Error('relayer down'), 'failed'],
  ] as const)(
    'says exactly which networks were sent and which were not when a later confirmation is %s',
    async (_how, cause, stopped) => {
      syncRecovery.mockRejectedValue(new RecoverySyncIncompleteError([batch([10])], cause));
      await openSetup();
      await openRepair();
      await act(async () => dialogProps.onSync?.());

      expect(dialogProps.syncOutcome).toEqual({ batches: [batch([10])], notSent: [8453], stopped, skipped: [] });
      expect(dialogProps.failure).toBeFalsy();
    }
  );

  it('changes nothing and says so when the first confirmation is refused', async () => {
    syncRecovery.mockRejectedValue(dismissed());
    await openSetup();
    await openRepair();
    await act(async () => dialogProps.onSync?.());

    expect(dialogProps.syncOutcome ?? null).toBeNull();
    expect(dialogProps.status).toBe('Error: The confirmation was refused. Nothing was changed.');
  });

  it('reads the repair again and asks again when core refuses one that changed since it was shown', async () => {
    syncRecovery.mockRejectedValueOnce(
      standardErrors.rpc.invalidParams({
        message: 'The recovery change changed since it was shown: read it again and show the new one before signing',
      })
    );
    await openSetup();
    const first = await openRepair();
    const changed: RecoveryNetworksPlan = {
      ...DRIFTED,
      networks: [
        DRIFTED.networks[0],
        { chainId: 8453, status: 'out-of-sync', config: { ...DIFFERENT, chainId: 8453 } },
      ],
    };
    planNetworks = changed;
    await act(async () => dialogProps.onSync?.());

    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: undefined, expected: first }]]);
    expect(dialogProps.syncPlan).toEqual(planRecoverySync(changed, undefined, []));
    expect(dialogProps.status).toBe(
      'Error: Recovery settings changed since this screen opened. Check the change above and confirm again.'
    );
    expect(dialogProps.syncOutcome ?? null).toBeNull();

    const shownAgain = dialogProps.syncPlan;
    await act(async () => dialogProps.onSync?.());
    expect(syncRecovery.mock.calls[1]).toEqual([{ chainIds: undefined, expected: shownAgain }]);
  });

  it('says why the repair could not be read, and reads it again from the notice', async () => {
    getRecoverySyncPlan.mockRejectedValueOnce(
      new RecoveryBackendError({
        code: 'network',
        status: null,
        detail: null,
        route: 'GET_RECOVERY_CONFIG',
        retry: { kind: 'soon', afterMs: 1_000 },
        stored: false,
      })
    );
    await openSetup();
    await openRepair([8453]);

    expect(dialogProps.syncPlan ?? null).toBeNull();
    expect(dialogProps.failure?.copy.title).toBe('You’re offline or the service can’t be reached');
    await act(async () => dialogProps.failure?.onRetry?.());
    expect(getRecoverySyncPlan.mock.calls).toEqual([[{ chainIds: [8453] }], [{ chainIds: [8453] }]]);
    expect(dialogProps.syncPlan).toEqual(planRecoverySync(DRIFTED, [8453], []));
    expect(syncRecovery).not.toHaveBeenCalled();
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
    planNetworks = WITH_ONE_BEHIND;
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
    await vi.waitFor(() => expect(dialogProps.setupPlan).toBeTruthy());
    await act(async () => dialogProps.onConfirm?.());

    await expect(answer).resolves.toEqual(LANDED);
    expect(dialogProps.result).toEqual(LANDED);
    expect((dialogProps.ownersSection?.props.account as { address?: string } | undefined)?.address).toBe(ACCOUNT);
    expect(containers()).toHaveLength(1);

    await act(async () => dialogProps.onPlanRepair?.([8453]));
    const shown = dialogProps.syncPlan;
    await act(async () => dialogProps.onSync?.([8453]));
    expect(syncRecovery.mock.calls).toEqual([[{ chainIds: [8453], expected: shown }]]);
    expect(dialogProps.syncOutcome?.batches).toEqual(REPAIRED.batches);
    expect(containers()).toHaveLength(1);

    await act(async () => dialogProps.onSyncDone?.());
    expect(containers()).toHaveLength(0);
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
  });
});
