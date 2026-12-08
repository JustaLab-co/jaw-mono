// @vitest-environment jsdom
// The guardian and the owner in App-Specific mode. `wallet_approveRecovery` approves one request
// with the signed-in guardian's passkey, signing the very request on screen; `wallet_cancelRecovery`
// cancels one with the owner's. On the connect screen, a request someone opened for the account on
// offer shows a warning whose "Review and cancel" opens the cancel for the most urgent one, and a
// check that failed says so with a retry.
//
// The approve and cancel dialogs are stubbed rather than driven through their buttons, as in the
// setup test: what is under test is what the wrappers read, sign and settle. The warning is the
// real component, rendered where the stubbed connect screen puts it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import {
  JAW,
  Mode,
  RecoveryBackendError,
  RecoveryNetworkCancelError,
  buildCancelRecoveryRequestCall,
  describeRecoveryError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRequestId,
  deriveAccountRecordV1,
  deriveAccountRecordV2,
  standardErrors,
  type Ceremony,
  type CeremonyApproval,
  type CeremonyChain,
  type CeremonyListEntry,
  type RecoveryCancelResult,
} from '@jaw.id/core';
import { getAddress, type Address, type Hex } from 'viem';
import axios from 'axios';
import type { RecoveryFailureView } from '../components/RecoveryErrorNotice';

const approveRecovery = vi.fn();
const cancelRecovery = vi.fn();
const cancelRecoveryOnNetwork = vi.fn();
const listOwners = vi.fn();
const calculateGasCost = vi.fn();
const getAccount = vi.fn();
const restoreAccount = vi.fn();
const getCeremony = vi.fn();
const listAllCeremonies = vi.fn();
const readRecoveryRequestNetworks = vi.fn();
const getRecoveryConfig = vi.fn();
// The account's requests open somewhere, as core's reader sorts them: here every request the list
// mock serves, with the managers' answers the network mock gives.
const readRecoveryRequests = vi.fn();
/** What that read could not cover: the open requests past its page cap, or the recent ones. */
let readGaps = { pendingIncomplete: false, recentIncomplete: false };
const currentAccount = vi.fn();
const authenticatedAddress = vi.fn();
const storedAccounts = vi.fn();

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: {
      get: (...args: unknown[]) => getAccount(...args),
      restore: (...args: unknown[]) => restoreAccount(...args),
      getStoredAccounts: () => storedAccounts(),
      getCurrentAccount: () => currentAccount(),
      getAuthenticatedAddress: () => authenticatedAddress(),
      backfillStoredAccountAddresses: async () => [],
    },
    getCeremony: (...args: unknown[]) => getCeremony(...args),
    listAllCeremonies: (...args: unknown[]) => listAllCeremonies(...args),
    readRecoveryRequestNetworks: (...args: unknown[]) => readRecoveryRequestNetworks(...args),
    getRecoveryConfig: (...args: unknown[]) => getRecoveryConfig(...args),
    readRecoveryRequests: (...args: unknown[]) => readRecoveryRequests(...args),
  };
});
vi.mock('../hooks/useChainIconURI', () => ({ useChainIconURI: () => null }));
vi.mock('../hooks/useReverseIdentity', () => ({
  useReverseIdentity: () => ({ name: null, plainName: null, avatar: null }),
}));

type ApproveProps = {
  ceremony?: Ceremony | null;
  problem?: string | null;
  openRequests?: CeremonyListEntry[] | null;
  guardian?: Address;
  block?: string | null;
  approval?: CeremonyApproval | null;
  error?: string;
  failure?: RecoveryFailureView | null;
  onApprove?: (shown: Ceremony) => Promise<void>;
  onCancel?: () => void;
  onDone?: () => void;
};
let approveDialog: ApproveProps | null = null;
vi.mock('../components/GuardianApproveDialog', () => ({
  GuardianApproveDialog: (props: ApproveProps) => {
    approveDialog = props;
    return null;
  },
}));

type CancelProps = {
  ceremony?: Ceremony | null;
  ownerKey?: Hex;
  account?: Address;
  result?: RecoveryCancelResult | null;
  error?: string;
  failure?: RecoveryFailureView | null;
  onConfirm?: () => Promise<void>;
  onCancel?: () => void;
  onDone?: (result: RecoveryCancelResult, outcome: { cancelledEverywhere: boolean }) => void;
  onAwaitingUserChange?: (waiting: boolean) => void;
  onCancelOnNetwork?: (chainId: number, shown: RecoveryCancelResult['networks']) => void;
  canCancelOnNetwork?: (chainId: number) => boolean;
  networkCancel?: { chainId: number; state: string } | null;
  estimateCancelOnNetwork?: (chainId: number) => Promise<string>;
  sponsoredOn?: (chainId: number) => boolean;
};
let cancelDialog: CancelProps | null = null;
vi.mock('../components/RecoveryCancelDialog', () => ({
  RecoveryCancelDialog: (props: CancelProps) => {
    cancelDialog = props;
    return null;
  },
}));

type StartProps = { approveUrl?: string; chainId?: number };
let startDialog: StartProps | null = null;
vi.mock('../components/RecoveryStartDialog', () => ({
  RecoveryStartDialog: (props: StartProps) => {
    startDialog = props;
    return null;
  },
}));

type OnboardingProps = {
  onLostPasskey?: () => void;
  onAccountSelect?: (account: { credentialId: string; username: string }) => Promise<void>;
  notice?: ReactNode;
  switchPasskey?: boolean;
  expectedAccount?: string;
  onClose?: () => void;
};
let onboarding: OnboardingProps | null = null;
vi.mock('../components/OnboardingDialog', () => ({
  OnboardingDialog: (props: OnboardingProps) => {
    onboarding = props;
    return <div data-testid="onboarding">{props.notice}</div>;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const GUARDIAN: Address = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const GUARDIAN_KEY = `0x${'51'.repeat(64)}` as Hex;
const OTHER_KEY = `0x${'8f'.repeat(64)}` as Hex;
const SUBJECT = `0x${'ab'.repeat(64)}` as Hex;
const SALT = `0x${'01'.repeat(32)}` as Hex;
const OLDER_SALT = `0x${'02'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const OLDER_ID = computeRequestId(ACCOUNT, SUBJECT, OLDER_SALT);

const chain = (chainId: number, status: CeremonyChain['status'], executeAt: string | null = null): CeremonyChain => ({
  chainId,
  status,
  executeAt,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});

function ceremony(requestId: Hex = REQUEST_ID, chains: CeremonyChain[] = [chain(84_532, 'COLLECTING')]): Ceremony {
  return {
    requestId,
    account: ACCOUNT,
    subject: SUBJECT,
    salt: requestId === OLDER_ID ? OLDER_SALT : SALT,
    expiry: '2030-12-04T12:00:00.000Z',
    createdAt: '2026-11-04T12:00:00.000Z',
    configChainId: 84_532,
    threshold: 2,
    collected: 0,
    guardians: [GUARDIAN_KEY, `0x${'00'.repeat(12)}${'aa'.repeat(20)}` as Hex].map((commitment, n) => ({
      recoveryId: `0x${String(n + 1).repeat(64)}` as Hex,
      provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
      commitment,
      delay: 172_800,
      recognized: true,
      approvedAt: null,
    })),
    chains,
  };
}

const entry = (
  requestId: Hex,
  createdAt: string,
  chains: CeremonyChain[] = [chain(84_532, 'COLLECTING')]
): CeremonyListEntry => ({
  requestId,
  account: ACCOUNT,
  subject: SUBJECT,
  expiry: '2030-12-04T12:00:00.000Z',
  createdAt,
  chains,
});

function handler(config: Record<string, unknown> = {}) {
  const instance = new ReactUIHandler();
  instance.init({ apiKey: 'test-key', defaultChainId: 84_532, paymasters: {}, ...config });
  return instance;
}

/** Send a request to the handler and return the dApp's pending answer. */
async function send(type: string, data: Record<string, unknown>, config?: Record<string, unknown>) {
  let answer!: Promise<unknown>;
  await act(async () => {
    answer = handler(config).request({ id: `req-${type}`, type, data } as Parameters<ReactUIHandler['request']>[0]);
  });
  let settled = false;
  void answer.then(() => (settled = true));
  // Wrapped: an async function returning the pending answer would wait for it to settle.
  return { answer, isSettled: () => settled };
}

/** Lets the reads a screen started on render land: the account's lookup, then its requests. */
async function flush() {
  for (let tick = 0; tick < 10; tick++) await act(async () => undefined);
}

const openApprove = () => send('wallet_approveRecovery', { address: GUARDIAN, chainId: 84_532, requestId: REQUEST_ID });

/** The account's owner signed in on this device, with the passkey whose key is `key`. */
function signedInOwner(key: Hex = `0x${'cc'.repeat(64)}`) {
  authenticatedAddress.mockReturnValue(ACCOUNT);
  currentAccount.mockReturnValue({ credentialId: 'owner', publicKey: key, username: 'angelo', address: ACCOUNT });
}
const openCancel = () => send('wallet_cancelRecovery', { address: ACCOUNT, chainId: 84_532, requestId: REQUEST_ID });

/** The guardian signed in on this device with the passkey whose key is `key`. */
function signedInAs(key: Hex) {
  authenticatedAddress.mockReturnValue(GUARDIAN);
  currentAccount.mockReturnValue({ credentialId: 'guardian', publicKey: key, username: 'ghadi', address: GUARDIAN });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  for (const mock of [
    approveRecovery,
    cancelRecovery,
    cancelRecoveryOnNetwork,
    listOwners,
    calculateGasCost,
    getAccount,
    restoreAccount,
    getCeremony,
    listAllCeremonies,
    readRecoveryRequestNetworks,
    getRecoveryConfig,
    readRecoveryRequests,
  ]) {
    mock.mockReset();
  }
  getRecoveryConfig.mockResolvedValue({ chains: [] });
  // The owners on the network a cancel is sent on: the request's new passkey is none of them.
  listOwners.mockResolvedValue([{ index: 0, ownerBytes: `0x${'cc'.repeat(64)}`, kind: 'signer' }]);
  readRecoveryRequests.mockImplementation(async (account: Address, _chains: unknown, apiKey?: string) => {
    const listed = (await listAllCeremonies(account, undefined, apiKey)) as CeremonyListEntry[];
    const pending = await Promise.all(
      listed.map(async (request) => ({ ...request, onChain: await readRecoveryRequestNetworks(request, apiKey) }))
    );
    return { pending, closedWithValidApprovals: [], ...readGaps };
  });
  readGaps = { pendingIncomplete: false, recentIncomplete: false };
  readRecoveryRequestNetworks.mockImplementation(async (request: { chains: CeremonyChain[] }) =>
    request.chains.map((entryChain) => ({ chainId: entryChain.chainId, pending: false, executeAt: null }))
  );
  // The passkey signed in here: the guardian's for an approval, the owner's for a cancel.
  getAccount.mockImplementation(async () => ({
    address: authenticatedAddress() ?? GUARDIAN,
    approveRecovery,
    cancelRecovery,
    cancelRecoveryOnNetwork,
    listOwners,
    calculateGasCost,
  }));
  restoreAccount.mockResolvedValue({ address: ACCOUNT, cancelRecovery });
  getCeremony.mockImplementation(async (requestId: Hex) => ceremony(requestId));
  listAllCeremonies.mockResolvedValue([]);
  currentAccount.mockReturnValue(null);
  authenticatedAddress.mockReturnValue(null);
  storedAccounts.mockReturnValue([]);
  approveDialog = null;
  cancelDialog = null;
  startDialog = null;
  onboarding = null;
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('ReactUIHandler approves a recovery for wallet_approveRecovery', () => {
  const APPROVAL: CeremonyApproval = { collected: 1, threshold: 2, queued: false };

  it('reads the request and the account’s open requests, and shows who approves', async () => {
    signedInAs(GUARDIAN_KEY);
    await openApprove();

    expect(getCeremony).toHaveBeenCalledWith(REQUEST_ID, 'test-key');
    expect(approveDialog?.ceremony?.requestId).toBe(REQUEST_ID);
    expect(readRecoveryRequests).toHaveBeenCalledWith(ACCOUNT, [], 'test-key');
    expect(approveDialog?.guardian).toBe(GUARDIAN);
    expect(approveDialog?.block).toBeNull();
  });

  it('approves the very request on screen with the guardian’s account and answers with the approval', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockResolvedValue(APPROVAL);
    const { answer } = await openApprove();
    const shown = approveDialog?.ceremony as Ceremony;
    await act(async () => approveDialog?.onApprove?.(shown));

    expect(getAccount).toHaveBeenCalledWith(expect.objectContaining({ chainId: 84_532, apiKey: 'test-key' }));
    expect(approveRecovery).toHaveBeenCalledWith(REQUEST_ID, shown);
    expect(approveRecovery.mock.calls[0][1]).toBe(shown);
    await expect(answer).resolves.toEqual({ id: 'req-wallet_approveRecovery', approved: true, data: APPROVAL });
    // The count stays on screen until Done.
    expect(approveDialog?.approval).toEqual(APPROVAL);
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();

    await act(async () => approveDialog?.onDone?.());
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('approves once however fast the button is pressed', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockResolvedValue(APPROVAL);
    await openApprove();
    const shown = approveDialog?.ceremony as Ceremony;
    await act(async () => {
      void approveDialog?.onApprove?.(shown);
      void approveDialog?.onApprove?.(shown);
    });

    expect(approveRecovery).toHaveBeenCalledTimes(1);
  });

  it('signs the request on screen after the screen read it again', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockResolvedValue(APPROVAL);
    await openApprove();
    const refreshed = { ...ceremony(), collected: 1 };
    await act(async () => approveDialog?.onApprove?.(refreshed));

    expect(approveRecovery.mock.calls[0][1]).toBe(refreshed);
  });

  it('refuses a key known here that is none of the guardians, before any prompt, and answers -32602', async () => {
    signedInAs(OTHER_KEY);
    const { answer } = await openApprove();

    expect(approveDialog?.block).toBe('not-guardian');
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
    expect(approveRecovery).not.toHaveBeenCalled();

    await act(async () => approveDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: -32602 } });
  });

  it('shows core’s refusal of a key it could not judge here as not a guardian, and answers with it', async () => {
    approveRecovery.mockRejectedValue(
      standardErrors.rpc.invalidParams({ message: `This signer is not a guardian of recovery request ${REQUEST_ID}` })
    );
    const { answer, isSettled } = await openApprove();
    expect(approveDialog?.block).toBeNull();

    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
    expect(approveDialog?.block).toBe('not-guardian');
    expect(isSettled()).toBe(false);

    await act(async () => approveDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({
      approved: false,
      error: { code: -32602, message: expect.stringContaining('not a guardian') },
    });
  });

  it('blocks approving while the request’s guardians could not be read, and says so on close', async () => {
    signedInAs(GUARDIAN_KEY);
    getCeremony.mockResolvedValue({ ...ceremony(), threshold: null, collected: null, guardians: null });
    const { answer } = await openApprove();

    expect(approveDialog?.block).toBe('unreadable');
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
    expect(approveRecovery).not.toHaveBeenCalled();

    await act(async () => approveDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({
      approved: false,
      error: { code: -32602, message: expect.stringContaining('could not be read') },
    });
  });

  it('approves a request held back after enough approvals', async () => {
    signedInAs(GUARDIAN_KEY);
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'QUEUE_BLOCKED')]));
    approveRecovery.mockResolvedValue({ collected: 2, threshold: 2, queued: true });
    await openApprove();

    expect(approveDialog?.block).toBeNull();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
    expect(approveRecovery).toHaveBeenCalledWith(REQUEST_ID, approveDialog?.ceremony);
  });

  it('blocks a request that no longer collects approvals', async () => {
    signedInAs(GUARDIAN_KEY);
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    const { answer } = await openApprove();

    expect(approveDialog?.block).toBe('closed');
    await act(async () => approveDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: -32602 } });
  });

  it('goes back to the review when the passkey prompt is cancelled, and rejects with 4001 on close and when declined', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }));
    const first = await openApprove();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
    // A dismissed prompt is no failure: nothing is said, and the review is there to approve again.
    expect(first.isSettled()).toBe(false);
    expect(approveDialog?.failure).toBeFalsy();
    await act(async () => approveDialog?.onCancel?.());
    await expect(first.answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });

    const second = await openApprove();
    await act(async () => approveDialog?.onCancel?.());
    await expect(second.answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it.each([
    [
      'an expired request',
      `Recovery request ${REQUEST_ID} expired at 2026-11-01T00:00:00.000Z; it can no longer be approved`,
      'expired',
    ],
    [
      'guardians whose network did not answer',
      `The guardians of recovery request ${REQUEST_ID} could not be read: chain 84532 did not answer; try again`,
      'unreadable',
    ],
    [
      'a request that is not the one its id names',
      `Recovery request ${REQUEST_ID} does not match the ceremony returned for it`,
      'unverified',
    ],
  ])('says core refused %s for what it is, not that the account isn’t a guardian', async (_, message, block) => {
    approveRecovery.mockRejectedValue(standardErrors.rpc.invalidParams({ message }));
    const { answer } = await openApprove();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(approveDialog?.block).toBe(block);
    await act(async () => approveDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: -32602, message } });
  });

  it('lets the next read of the request decide again after core could not read the guardians', async () => {
    vi.useFakeTimers();
    try {
      approveRecovery.mockRejectedValueOnce(
        standardErrors.rpc.invalidParams({
          message: `The guardians of recovery request ${REQUEST_ID} could not be read: chain 84532 did not answer; try again`,
        })
      );
      await openApprove();
      await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
      expect(approveDialog?.block).toBe('unreadable');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(approveDialog?.block).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the screen open with why when the approval could not be sent, and tries again from the notice', async () => {
    approveRecovery.mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(APPROVAL);
    const { answer, isSettled } = await openApprove();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(isSettled()).toBe(false);
    expect(approveDialog?.block).toBeNull();
    // Whether it went out is not known, and without the guardian's key here the request read again
    // cannot tell: the screen offers to send it again.
    expect(approveDialog?.failure?.copy).toMatchObject({
      title: 'We couldn’t tell if your approval was saved',
      action: { kind: 'retry-now' },
    });

    await act(async () => approveDialog?.failure?.onRetry?.());
    await expect(answer).resolves.toMatchObject({ approved: true, data: APPROVAL });
  });

  it('answers that the approval failed, not that it was declined, when closed after a failed send', async () => {
    approveRecovery.mockRejectedValue(new Error('Network Error'));
    const { answer } = await openApprove();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
    await act(async () => approveDialog?.onCancel?.());

    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: -32603 } });
  });

  it('asks for the guardian’s own passkey when the one signed in is another account’s, and approves nothing as it', async () => {
    authenticatedAddress.mockReturnValue(ACCOUNT);
    currentAccount.mockReturnValue({
      credentialId: 'owner',
      publicKey: OTHER_KEY,
      username: 'angelo',
      address: ACCOUNT,
    });
    const { answer } = await openApprove();

    expect(onboarding?.switchPasskey).toBe(true);
    expect(onboarding?.expectedAccount).toBe(GUARDIAN);
    expect(approveRecovery).not.toHaveBeenCalled();

    await act(async () => onboarding?.onClose?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('shows nothing of a request the backend does not have, and answers that it does not exist', async () => {
    getCeremony.mockRejectedValue(Object.assign(new Error('ceremony_not_found'), { status: 404 }));
    const { answer } = await openApprove();

    expect(approveDialog?.problem).toBe('not-found');
    expect(approveDialog?.ceremony).toBeNull();
    await act(async () => approveDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: -32602 } });
  });
});

describe('ReactUIHandler after an approval the recovery service refused or never answered', () => {
  const APPROVAL: CeremonyApproval = { collected: 1, threshold: 2, queued: false };
  const backendError = (init: Partial<ConstructorParameters<typeof RecoveryBackendError>[0]>) =>
    new RecoveryBackendError({
      code: 'network',
      status: null,
      detail: null,
      route: 'APPROVE_CEREMONY',
      retry: { kind: 'soon', afterMs: 1_000 },
      stored: null,
      ...init,
    });

  it('keeps a refusal on screen in plain words, and answers the app once with it when closed', async () => {
    signedInAs(GUARDIAN_KEY);
    const refused = backendError({
      code: 'chain_unreachable',
      status: 502,
      detail: '84532',
      retry: { kind: 'soon', afterMs: 2_000 },
      stored: false,
    });
    approveRecovery.mockRejectedValue(refused);
    const { answer, isSettled } = await openApprove();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(isSettled()).toBe(false);
    expect(approveDialog?.failure?.copy).toMatchObject({
      title: 'Base Sepolia didn’t answer',
      body: 'Base Sepolia didn’t answer. Nothing was sent.',
      action: { kind: 'retry-after', afterMs: 2_000 },
    });
    await act(async () => approveDialog?.onCancel?.());
    const response = (await answer) as { approved: boolean; error: unknown };
    expect(response.approved).toBe(false);
    // The error itself: the provider gives it its numeric code and carries its fields as `data`.
    expect(response.error).toBe(refused);
    expect(describeRecoveryError(response.error)).toMatchObject({ kind: 'network-down', chainIds: [84_532] });
  });

  it('reads the request again before anything is signed again when no answer arrived, and shows the approval it finds', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockRejectedValue(backendError({}));
    const { answer } = await openApprove();
    getCeremony.mockClear();
    const recorded = ceremony();
    recorded.collected = 1;
    recorded.guardians = recorded.guardians!.map((guardian) =>
      guardian.commitment === GUARDIAN_KEY ? { ...guardian, approvedAt: '2026-11-04T13:00:00.000Z' } : guardian
    );
    getCeremony.mockResolvedValueOnce(recorded);
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(getCeremony).toHaveBeenCalledWith(REQUEST_ID, 'test-key');
    expect(approveRecovery).toHaveBeenCalledTimes(1);
    expect(approveDialog?.failure).toBeFalsy();
    await expect(answer).resolves.toMatchObject({
      approved: true,
      data: { collected: 1, threshold: 2, queued: false },
    });
  });

  it('offers to send an approval again only once a read shows it is not on the request', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockRejectedValueOnce(backendError({})).mockResolvedValue(APPROVAL);
    const { answer, isSettled } = await openApprove();
    getCeremony.mockClear();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(getCeremony).toHaveBeenCalledTimes(1);
    expect(approveRecovery).toHaveBeenCalledTimes(1);
    expect(isSettled()).toBe(false);
    expect(approveDialog?.failure?.copy).toMatchObject({
      title: 'Your approval didn’t go through',
      action: { kind: 'retry-now' },
    });
    await act(async () => approveDialog?.failure?.onRetry?.());
    expect(approveRecovery).toHaveBeenCalledTimes(2);
    await expect(answer).resolves.toMatchObject({ approved: true, data: APPROVAL });
  });

  // Without the guardian's key on this device, a count that went up may be another guardian's
  // approval: it is never taken as this one.
  it('offers to send the approval again when the guardian’s key is not known here, whatever the count', async () => {
    authenticatedAddress.mockReturnValue(GUARDIAN);
    currentAccount.mockReturnValue(null);
    approveRecovery.mockRejectedValueOnce(backendError({})).mockResolvedValue(APPROVAL);
    const { answer, isSettled } = await openApprove();
    getCeremony.mockClear();
    const counted = ceremony();
    counted.collected = 2;
    getCeremony.mockResolvedValueOnce(counted);
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(getCeremony).toHaveBeenCalledTimes(1);
    expect(isSettled()).toBe(false);
    expect(approveDialog?.failure?.copy).toMatchObject({
      title: 'We couldn’t tell if your approval was saved',
      body: 'Send it again and confirm it once more. An approval sent twice still counts once.',
      action: { kind: 'retry-now' },
    });
    await act(async () => approveDialog?.failure?.onRetry?.());
    expect(approveRecovery).toHaveBeenCalledTimes(2);
    await expect(answer).resolves.toMatchObject({ approved: true, data: APPROVAL });
  });

  // `Account.approveRecovery` asks for the guardian's passkey each time it is called, so its calls
  // count the prompts. An approval already signed is the same approval: the backend takes it again
  // as it is, as the guardian page does for a wallet's signature.
  it.fails('sends an approval again without asking for the guardian’s passkey a second time', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockRejectedValueOnce(backendError({})).mockResolvedValue(APPROVAL);
    const { answer } = await openApprove();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));
    expect(approveDialog?.failure?.copy.action).toEqual({ kind: 'retry-now' });

    await act(async () => approveDialog?.failure?.onRetry?.());

    await expect(answer).resolves.toMatchObject({ approved: true, data: APPROVAL });
    expect(approveRecovery).toHaveBeenCalledTimes(1);
  });

  it('keeps the failure, with its offer to look, when the look itself fails, and shows the approval a later look finds', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockRejectedValue(backendError({}));
    const { answer, isSettled } = await openApprove();
    getCeremony.mockClear();
    getCeremony.mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(getCeremony).toHaveBeenCalledTimes(1);
    expect(isSettled()).toBe(false);
    expect(approveDialog?.failure?.copy).toMatchObject({
      title: 'You’re offline or the service can’t be reached',
      check: true,
    });

    const recorded = ceremony();
    recorded.collected = 1;
    recorded.guardians = (recorded.guardians ?? []).map((guardian) =>
      guardian.commitment === GUARDIAN_KEY ? { ...guardian, approvedAt: '2026-11-04T13:00:00.000Z' } : guardian
    );
    getCeremony.mockResolvedValueOnce(recorded);
    await act(async () => approveDialog?.failure?.onCheck?.());

    expect(approveRecovery).toHaveBeenCalledTimes(1);
    expect(approveDialog?.failure).toBeFalsy();
    await expect(answer).resolves.toMatchObject({
      approved: true,
      data: { collected: 1, threshold: 2, queued: false },
    });
  });

  it('shows an approval saved and on hold as no failure, and answers the app with what happened when closed', async () => {
    signedInAs(GUARDIAN_KEY);
    const held = backendError({
      code: 'quota_exceeded',
      status: 429,
      detail: 'account',
      retry: { kind: 'later' },
      stored: true,
    });
    approveRecovery.mockRejectedValue(held);
    const { answer } = await openApprove();
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    expect(approveDialog?.failure?.copy).toMatchObject({ title: 'Your approval was saved', failed: false });
    await act(async () => approveDialog?.onCancel?.());
    const response = (await answer) as { error: unknown };
    expect(describeRecoveryError(response.error).kind).toBe('already-approved-held');
  });
});

describe('ReactUIHandler cancels a recovery for wallet_cancelRecovery', () => {
  beforeEach(() => signedInOwner());

  const RESULT: RecoveryCancelResult = {
    door: 'relay',
    batchId: `0x${'cd'.repeat(32)}`,
    chains: [{ chainId: 84_532, status: 'PENDING', txHash: null }],
    networks: [{ chainId: 84_532, status: 'cancel-requested' }],
  };

  it('cancels the request the app named and answers with the outcome per network as soon as it is relayed', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    cancelRecovery.mockResolvedValue(RESULT);
    signedInOwner();
    const { answer } = await openCancel();

    expect(cancelDialog?.ceremony?.requestId).toBe(REQUEST_ID);
    // The review reads ownership with the key that signs.
    expect(cancelDialog?.ownerKey).toBe(`0x${'cc'.repeat(64)}`);
    await act(async () => cancelDialog?.onConfirm?.());

    expect(getAccount).toHaveBeenCalledWith(expect.objectContaining({ chainId: 84_532, apiKey: 'test-key' }));
    expect(cancelRecovery).toHaveBeenCalledWith(REQUEST_ID);
    await expect(answer).resolves.toEqual({ id: 'req-wallet_cancelRecovery', approved: true, data: RESULT });
    expect(cancelDialog?.result).toEqual(RESULT);

    await act(async () => cancelDialog?.onDone?.(RESULT, { cancelledEverywhere: false }));
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('cancels again from the outcome, answering the app only once and keeping a failure on screen', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    cancelRecovery.mockResolvedValueOnce(RESULT).mockRejectedValueOnce(new Error('relayer down'));
    const { answer } = await openCancel();
    await act(async () => cancelDialog?.onConfirm?.());
    await act(async () => cancelDialog?.onConfirm?.());

    expect(cancelRecovery).toHaveBeenCalledTimes(2);
    await expect(answer).resolves.toEqual({ id: 'req-wallet_cancelRecovery', approved: true, data: RESULT });
    // In plain words, never the error's own message: whether it went out is not known, and the
    // request read again shows it still open.
    expect(cancelDialog?.failure?.copy.title).toBe('The cancel isn’t there yet');
    expect(JSON.stringify(cancelDialog?.failure?.copy)).not.toMatch(/relayer down/);
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();
  });

  it('reads the request again when a cancel’s answer never arrived, and says it went through once every network that had it reads cancelled', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED'), chain(10, 'NOT_INCLUDED')]));
    cancelRecovery.mockRejectedValue(new Error('Network Error'));
    const { isSettled } = await openCancel();
    getCeremony.mockClear();
    getCeremony.mockResolvedValueOnce(ceremony(REQUEST_ID, [chain(84_532, 'CANCELLED'), chain(10, 'NOT_INCLUDED')]));
    await act(async () => cancelDialog?.onConfirm?.());

    expect(getCeremony).toHaveBeenCalledWith(REQUEST_ID, 'test-key');
    expect(cancelRecovery).toHaveBeenCalledTimes(1);
    expect(cancelDialog?.failure?.copy).toEqual({
      title: 'Your cancel went through',
      body: 'Every network that had the request reads it as cancelled. Nothing more to do.',
      action: { kind: 'none' },
      check: false,
      failed: false,
    });
    expect(isSettled()).toBe(false);
  });

  it('answers the app with the cancel it found went through when the screen closes, not the error it lost the answer to', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED'), chain(10, 'NOT_INCLUDED')]));
    cancelRecovery.mockRejectedValue(new Error('Network Error'));
    const { answer } = await openCancel();
    getCeremony.mockResolvedValueOnce(ceremony(REQUEST_ID, [chain(84_532, 'CANCELLED'), chain(10, 'NOT_INCLUDED')]));
    await act(async () => cancelDialog?.onConfirm?.());
    expect(cancelDialog?.failure?.copy.title).toBe('Your cancel went through');

    await act(async () => cancelDialog?.onCancel?.());

    await expect(answer).resolves.toEqual({
      id: 'req-wallet_cancelRecovery',
      approved: true,
      data: {
        door: 'relay',
        chains: [],
        networks: [
          { chainId: 84_532, status: 'cancel-requested' },
          { chainId: 10, status: 'skipped', reason: 'nothing-to-cancel' },
        ],
      },
    });
  });

  // The backend's word alone is not the chain's: a manager that still holds the request lets it
  // complete there.
  it('does not take a cancel as gone through while a network still holds the request, whatever the backend says', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    cancelRecovery.mockRejectedValue(new Error('Network Error'));
    const { answer } = await openCancel();
    getCeremony.mockResolvedValueOnce(ceremony(REQUEST_ID, [chain(84_532, 'CANCELLED')]));
    readRecoveryRequestNetworks.mockResolvedValueOnce([{ chainId: 84_532, pending: true, executeAt: null }]);
    await act(async () => cancelDialog?.onConfirm?.());

    expect(cancelDialog?.failure?.copy.title).toBe('The cancel isn’t there yet');
    await act(async () => cancelDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false });
  });

  it('cancels with a transaction from the same account on the network the screen names, and answers the app with it', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED'), chain(8453, 'DISABLED')]));
    cancelRecoveryOnNetwork.mockResolvedValue({ chainId: 8453, transactionHash: `0x${'ee'.repeat(32)}`, gone: true });
    const { answer } = await openCancel();
    expect(cancelDialog?.canCancelOnNetwork?.(8453)).toBe(true);
    const shown: RecoveryCancelResult['networks'] = [
      { chainId: 84_532, status: 'cancel-requested' },
      { chainId: 8453, status: 'skipped', reason: 'switched-off' },
    ];

    await act(async () => cancelDialog?.onCancelOnNetwork?.(8453, shown));

    expect(getAccount).toHaveBeenLastCalledWith(expect.objectContaining({ chainId: 8453, apiKey: 'test-key' }));
    expect(cancelRecoveryOnNetwork).toHaveBeenCalledWith(REQUEST_ID);
    expect(cancelRecovery).not.toHaveBeenCalled();
    expect(cancelDialog?.networkCancel).toMatchObject({ chainId: 8453, state: 'done' });
    await expect(answer).resolves.toEqual({
      id: 'req-wallet_cancelRecovery',
      approved: true,
      data: {
        door: 'relay',
        chains: [],
        networks: [
          { chainId: 84_532, status: 'cancel-requested' },
          { chainId: 8453, status: 'cancel-requested' },
        ],
      },
    });
  });

  describe('a cancel sent as a transaction that did not leave the request gone', () => {
    const SHOWN: RecoveryCancelResult['networks'] = [
      { chainId: 84_532, status: 'cancel-requested' },
      { chainId: 8453, status: 'skipped', reason: 'switched-off' },
    ];
    const TX = `0x${'ee'.repeat(32)}` as Hex;

    beforeEach(() => {
      getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED'), chain(8453, 'DISABLED')]));
    });

    it.each([
      ['the manager there still holds the request', { chainId: 8453, transactionHash: TX, gone: false }, 'still-open'],
      ['the manager there could not be read again', { chainId: 8453, transactionHash: TX, gone: null }, 'unchecked'],
    ])('answers the app nothing when %s, and closing answers as it did before', async (_, sent, state) => {
      cancelRecoveryOnNetwork.mockResolvedValue(sent);
      const { answer, isSettled } = await openCancel();

      await act(async () => cancelDialog?.onCancelOnNetwork?.(8453, SHOWN));

      expect(cancelDialog?.networkCancel).toMatchObject({ chainId: 8453, state });
      expect(isSettled()).toBe(false);
      await act(async () => cancelDialog?.onCancel?.());
      await expect(answer).resolves.toMatchObject({ approved: false });
    });

    it('says the transaction reverted, answering the app nothing, and sends it again when asked', async () => {
      cancelRecoveryOnNetwork
        .mockRejectedValueOnce(new RecoveryNetworkCancelError(REQUEST_ID, 8453, TX))
        .mockResolvedValueOnce({ chainId: 8453, transactionHash: TX, gone: true });
      const { answer, isSettled } = await openCancel();

      await act(async () => cancelDialog?.onCancelOnNetwork?.(8453, SHOWN));
      expect(cancelDialog?.networkCancel).toMatchObject({ chainId: 8453, state: 'reverted' });
      expect(isSettled()).toBe(false);

      await act(async () => cancelDialog?.onCancelOnNetwork?.(8453, SHOWN));
      expect(cancelRecoveryOnNetwork).toHaveBeenCalledTimes(2);
      expect(cancelDialog?.networkCancel).toMatchObject({ chainId: 8453, state: 'done' });
      await expect(answer).resolves.toMatchObject({ approved: true });
    });

    it('says the recovery already completed there once the request’s new passkey owns the account there', async () => {
      cancelRecoveryOnNetwork.mockRejectedValue(new RecoveryNetworkCancelError(REQUEST_ID, 8453, TX));
      listOwners.mockResolvedValue([
        { index: 0, ownerBytes: `0x${'cc'.repeat(64)}`, kind: 'signer' },
        { index: 3, ownerBytes: SUBJECT.toUpperCase().replace('0X', '0x'), kind: 'other' },
      ]);
      const { isSettled } = await openCancel();

      await act(async () => cancelDialog?.onCancelOnNetwork?.(8453, SHOWN));

      expect(listOwners).toHaveBeenCalled();
      expect(cancelDialog?.networkCancel).toMatchObject({ chainId: 8453, state: 'completed' });
      expect(isSettled()).toBe(false);
    });
  });

  it('estimates the fee of a cancel sent as a transaction with the account on that network, and says where the app pays it', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED'), chain(8453, 'DISABLED')]));
    calculateGasCost.mockResolvedValue('0.0004');
    await send(
      'wallet_cancelRecovery',
      { address: ACCOUNT, chainId: 84_532, requestId: REQUEST_ID },
      { paymasters: { 84_532: { url: 'https://paymaster.example' } } }
    );

    await expect(cancelDialog?.estimateCancelOnNetwork?.(8453)).resolves.toBe('0.0004');
    expect(getAccount).toHaveBeenLastCalledWith(expect.objectContaining({ chainId: 8453, apiKey: 'test-key' }));
    expect(calculateGasCost).toHaveBeenCalledWith([buildCancelRecoveryRequestCall(REQUEST_ID)]);
    expect(cancelDialog?.sponsoredOn?.(84_532)).toBe(true);
    expect(cancelDialog?.sponsoredOn?.(8453)).toBe(false);
  });

  it('sends nothing on another network when the passkey there signs for another account, and says why', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED'), chain(8453, 'DISABLED')]));
    const { isSettled } = await openCancel();
    getAccount.mockImplementationOnce(async () => ({ address: GUARDIAN, cancelRecoveryOnNetwork }));

    await act(async () => cancelDialog?.onCancelOnNetwork?.(8453, []));

    expect(cancelRecoveryOnNetwork).not.toHaveBeenCalled();
    expect(cancelDialog?.networkCancel).toMatchObject({ chainId: 8453, state: 'failed' });
    expect(isSettled()).toBe(false);
  });

  it('keeps the failure, with its offer to look, when the look itself fails, and looks again from the notice', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    cancelRecovery.mockRejectedValue(new Error('Network Error'));
    await openCancel();
    getCeremony.mockClear();
    getCeremony.mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => cancelDialog?.onConfirm?.());

    expect(cancelDialog?.failure?.copy).toMatchObject({ title: 'Something went wrong', check: true });

    getCeremony.mockResolvedValueOnce(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    await act(async () => cancelDialog?.failure?.onCheck?.());

    expect(cancelRecovery).toHaveBeenCalledTimes(1);
    expect(cancelDialog?.failure?.copy).toMatchObject({
      title: 'The cancel isn’t there yet',
      action: { kind: 'retry-now' },
    });
  });

  it('signs the cancel again from the notice and answers the app with the outcome', async () => {
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    cancelRecovery.mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(RESULT);
    const { answer, isSettled } = await openCancel();
    await act(async () => cancelDialog?.onConfirm?.());
    expect(cancelDialog?.failure?.copy.title).toBe('The cancel isn’t there yet');
    expect(isSettled()).toBe(false);

    await act(async () => cancelDialog?.failure?.onRetry?.());

    expect(cancelRecovery).toHaveBeenCalledTimes(2);
    expect(cancelRecovery).toHaveBeenLastCalledWith(REQUEST_ID);
    await expect(answer).resolves.toEqual({ id: 'req-wallet_cancelRecovery', approved: true, data: RESULT });
    expect(cancelDialog?.failure).toBeFalsy();
    expect(cancelDialog?.result).toEqual(RESULT);
  });

  it('asks for the account’s own passkey when the one signed in is another account’s, and cancels nothing as it', async () => {
    authenticatedAddress.mockReturnValue(GUARDIAN);
    currentAccount.mockReturnValue({
      credentialId: 'guardian',
      publicKey: OTHER_KEY,
      username: 'ghadi',
      address: GUARDIAN,
    });
    const { answer } = await openCancel();

    expect(onboarding?.switchPasskey).toBe(true);
    expect(onboarding?.expectedAccount).toBe(ACCOUNT);
    expect(cancelRecovery).not.toHaveBeenCalled();

    await act(async () => onboarding?.onClose?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('keeps the outcome up past its hold while "Cancel again" is waiting on a signature', async () => {
    vi.useFakeTimers();
    try {
      getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
      let sign!: (result: RecoveryCancelResult) => void;
      cancelRecovery.mockResolvedValueOnce(RESULT).mockReturnValueOnce(new Promise((resolve) => (sign = resolve)));
      await openCancel();
      await act(async () => cancelDialog?.onConfirm?.());
      // "Cancel again": the passkey prompt is open while the hold runs out.
      let again!: Promise<void> | undefined;
      await act(async () => {
        again = cancelDialog?.onConfirm?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6 * 60_000);
      });
      expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();

      await act(async () => {
        sign(RESULT);
        await again;
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the outcome up past its hold while it waits on the user, and closes once it no longer does', async () => {
    vi.useFakeTimers();
    try {
      getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
      cancelRecovery.mockResolvedValue(RESULT);
      await openCancel();
      await act(async () => cancelDialog?.onConfirm?.());
      await act(async () => cancelDialog?.onAwaitingUserChange?.(true));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11 * 60_000);
      });
      expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();

      await act(async () => cancelDialog?.onAwaitingUserChange?.(false));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the outcome when its hold runs out with nothing waiting', async () => {
    vi.useFakeTimers();
    try {
      getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
      cancelRecovery.mockResolvedValue(RESULT);
      await openCancel();
      await act(async () => cancelDialog?.onConfirm?.());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects with 4001 on Not now, with nothing signed', async () => {
    const { answer } = await openCancel();
    await act(async () => cancelDialog?.onCancel?.());

    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
    expect(cancelRecovery).not.toHaveBeenCalled();
  });

  it('shows a request for another account as that, and answers core’s -32602 for it on close, signing nothing', async () => {
    const other = getAddress('0x8313000000000000000000000000000000031ff0');
    const otherId = computeRequestId(other, SUBJECT, SALT);
    getCeremony.mockResolvedValue({ ...ceremony(otherId, [chain(84_532, 'REQUESTED')]), account: other });
    const { answer, isSettled } = await send('wallet_cancelRecovery', {
      address: ACCOUNT,
      chainId: 84_532,
      requestId: otherId,
    });

    expect(cancelDialog?.ceremony?.account).toBe(other);
    // The screen is told which account the cancel is signed for, so it can say the request is not for it.
    expect(cancelDialog?.account).toBe(ACCOUNT);
    expect(isSettled()).toBe(false);
    await act(async () => cancelDialog?.onCancel?.());

    await expect(answer).resolves.toMatchObject({
      approved: false,
      error: { code: -32602, message: `Recovery request ${otherId} is not for this account` },
    });
    expect(cancelRecovery).not.toHaveBeenCalled();
  });

  it('keeps a cancel the recovery service refused on screen in plain words, and answers the app once on close', async () => {
    const refused = new RecoveryBackendError({
      code: 'chain_disabled',
      status: 409,
      detail: '84532',
      route: 'SUBMIT_ADMIN_BATCH',
      retry: { kind: 'after-fix' },
      stored: false,
    });
    cancelRecovery.mockRejectedValue(refused);
    const { answer, isSettled } = await openCancel();
    await act(async () => cancelDialog?.onConfirm?.());

    expect(isSettled()).toBe(false);
    expect(cancelDialog?.failure?.copy).toMatchObject({
      title: 'Recovery is paused on Base Sepolia',
      action: { kind: 'fix-and-retry' },
    });
    expect(cancelDialog?.failure?.copy.body).toContain('Nothing was cancelled.');
    await act(async () => cancelDialog?.onCancel?.());
    const response = (await answer) as { error: unknown };
    expect(response.error).toBe(refused);
  });

  it('keeps core’s -32602 on screen when the request can’t be cancelled, and answers with it on close', async () => {
    cancelRecovery.mockRejectedValue(standardErrors.rpc.invalidParams({ message: 'not pending on any chain' }));
    const { answer, isSettled } = await openCancel();
    await act(async () => cancelDialog?.onConfirm?.());

    expect(isSettled()).toBe(false);
    expect(cancelDialog?.failure?.copy).toMatchObject({
      title: 'This request can’t be cancelled from here',
      body: 'It isn’t waiting on a network this passkey can cancel it on. Nothing was signed.',
    });
    await act(async () => cancelDialog?.onCancel?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: -32602 } });
  });
});

describe('wallet_approveRecovery and wallet_cancelRecovery through an App-Specific provider', () => {
  // With no session, the provider serves each with a signer of its own and cleans it up as soon as
  // the app has its answer. The outcome is still the user's to read, and "Cancel again" to press.
  const APPROVAL: CeremonyApproval = { collected: 1, threshold: 2, queued: false };
  const RESULT: RecoveryCancelResult = {
    door: 'relay',
    batchId: `0x${'cd'.repeat(32)}`,
    chains: [{ chainId: 84_532, status: 'PENDING', txHash: null }],
    networks: [{ chainId: 84_532, status: 'cancel-requested' }],
  };
  const containers = () => document.querySelectorAll('[data-jaw-modal-container]');

  function appProvider() {
    return JAW.create({
      apiKey: 'test-key',
      defaultChainId: 84_532,
      preference: { mode: Mode.AppSpecific, uiHandler: new ReactUIHandler() },
    }).provider;
  }

  /** Sends `method` from the app and returns its pending answer. */
  async function fromApp(provider: ReturnType<typeof appProvider>, method: string, params: unknown[]) {
    let answer!: Promise<unknown>;
    await act(async () => {
      answer = provider.request({ method, params });
    });
    // Wrapped: an async function returning the pending answer would wait for it to settle.
    return { answer };
  }

  // Building the provider reads the keys app's list of trusted hosts. It names none here, and any
  // other request is refused.
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/trusted-hosts') return Response.json({ hosts: [] });
      throw new Error(`${url} is not part of this test`);
    });
  });
  afterEach(() => {
    vi.mocked(globalThis.fetch).mockRestore();
    localStorage.clear();
  });

  it('approves for an app with no session, and keeps the count on screen after the app has it, until Done', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockResolvedValue(APPROVAL);
    const provider = appProvider();
    const { answer } = await fromApp(provider, 'wallet_approveRecovery', [{ requestId: REQUEST_ID }]);
    // The guardian is signed in without a screen, then reviews the request.
    await vi.waitFor(() => expect(approveDialog?.ceremony?.requestId).toBe(REQUEST_ID));
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    await expect(answer).resolves.toEqual(APPROVAL);
    expect(approveDialog?.approval).toEqual(APPROVAL);
    expect(containers()).toHaveLength(1);

    await act(async () => approveDialog?.onDone?.());
    expect(containers()).toHaveLength(0);
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
  });

  it('cancels for an app with no session, and keeps the outcome and "Cancel again" on screen after the app has it, until Done', async () => {
    signedInOwner();
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    cancelRecovery.mockResolvedValue(RESULT);
    const provider = appProvider();
    const { answer } = await fromApp(provider, 'wallet_cancelRecovery', [{ requestId: REQUEST_ID }]);
    await vi.waitFor(() => expect(cancelDialog?.ceremony?.requestId).toBe(REQUEST_ID));
    await act(async () => cancelDialog?.onConfirm?.());

    await expect(answer).resolves.toEqual(RESULT);
    expect(cancelDialog?.result).toEqual(RESULT);
    expect(containers()).toHaveLength(1);

    await act(async () => cancelDialog?.onConfirm?.());
    expect(cancelRecovery).toHaveBeenCalledTimes(2);
    expect(containers()).toHaveLength(1);

    await act(async () => cancelDialog?.onDone?.(RESULT, { cancelledEverywhere: true }));
    expect(containers()).toHaveLength(0);
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
  });

  it('keeps the count on screen for a connected guardian as well, and keeps the session', async () => {
    signedInAs(GUARDIAN_KEY);
    approveRecovery.mockResolvedValue(APPROVAL);
    const provider = appProvider();
    const { answer: connected } = await fromApp(provider, 'eth_requestAccounts', []);
    await vi.waitFor(() => expect(onboarding?.onAccountSelect).toBeDefined());
    await act(async () => onboarding?.onAccountSelect?.({ credentialId: 'guardian', username: 'ghadi' }));
    await expect(connected).resolves.toEqual([GUARDIAN]);

    const { answer } = await fromApp(provider, 'wallet_approveRecovery', [{ requestId: REQUEST_ID }]);
    await vi.waitFor(() => expect(approveDialog?.ceremony?.requestId).toBe(REQUEST_ID));
    await act(async () => approveDialog?.onApprove?.(approveDialog.ceremony as Ceremony));

    await expect(answer).resolves.toEqual(APPROVAL);
    expect(containers()).toHaveLength(1);
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([GUARDIAN]);

    await act(async () => approveDialog?.onDone?.());
    expect(containers()).toHaveLength(0);
  });
});

describe('ReactUIHandler warns the owner on the connect screen', () => {
  const OWNER = {
    username: 'angelo.justan.id',
    creationDate: '2026-01-01T00:00:00.000Z',
    credentialId: 'owner-credential',
    isImported: false,
    publicKey: `0x${'cc'.repeat(64)}` as Hex,
    address: ACCOUNT,
  };
  const openConnect = () => send('wallet_connect', { chainId: 84_532 });
  const reviewButton = () =>
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Review and cancel');

  beforeEach(() => {
    storedAccounts.mockReturnValue([OWNER]);
  });

  it('shows no warning while nobody is recovering the account', async () => {
    await openConnect();

    expect(readRecoveryRequests).toHaveBeenCalledWith(ACCOUNT, [], 'test-key');
    expect(onboarding?.notice).toBeUndefined();
    expect(document.body.textContent).not.toContain('Someone is recovering this account');
  });

  it('warns about the open requests, and "Review and cancel" opens the cancel for the one that can complete first', async () => {
    const soon = new Date(Date.now() + 3 * 3_600_000).toISOString();
    listAllCeremonies.mockResolvedValue([
      entry(REQUEST_ID, '2026-11-04T14:36:00.000Z'),
      entry(OLDER_ID, '2026-11-03T09:00:00.000Z', [chain(84_532, 'REQUESTED', soon)]),
    ]);
    // The older request landed: the manager holds it until it can complete.
    readRecoveryRequestNetworks.mockImplementation(async (request: { chains: CeremonyChain[] }) =>
      request.chains.map((entryChain) =>
        entryChain.status === 'REQUESTED'
          ? { chainId: entryChain.chainId, pending: true, executeAt: entryChain.executeAt }
          : { chainId: entryChain.chainId, pending: false, executeAt: null }
      )
    );
    getCeremony.mockImplementation(async (requestId: Hex) => ceremony(requestId));
    await openConnect();

    expect(document.body.textContent).toContain('2 recovery requests are open for this account');
    expect(document.body.textContent).toContain('Your guardians approved a request to add a new passkey.');
    expect(cancelDialog).toBeNull();

    await act(async () => reviewButton()?.click());
    expect(getCeremony).toHaveBeenCalledWith(OLDER_ID, 'test-key');
    expect(cancelDialog?.ceremony?.requestId).toBe(OLDER_ID);
  });

  it('says it couldn’t check every recent request, never that none is open, and checks again on Try again', async () => {
    readGaps = { pendingIncomplete: false, recentIncomplete: true };
    await openConnect();

    expect(document.body.textContent).toContain(
      'We couldn’t check every recent recovery request for this account. Try again.'
    );
    expect(reviewButton()).toBeUndefined();
    readGaps = { pendingIncomplete: false, recentIncomplete: false };
    const tryAgain = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Try again');
    await act(async () => tryAgain?.click());

    expect(readRecoveryRequests).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain('We couldn’t check every recent recovery request');
  });

  it('warns about the requests it read, says there may be more under it, and opens the cancel of the one it shows', async () => {
    readGaps = { pendingIncomplete: true, recentIncomplete: false };
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, '2026-11-04T14:36:00.000Z')]);
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    await openConnect();

    const text = document.body.textContent ?? '';
    expect(text).toContain('Someone is recovering this account');
    expect(text.indexOf('There may be more requests than we could read. Try again.')).toBeGreaterThan(
      text.indexOf('Someone is recovering this account')
    );
    await act(async () => reviewButton()?.click());
    expect(cancelDialog?.ceremony?.requestId).toBe(REQUEST_ID);
  });

  it('says it could not check for requests, never nothing, and checks again on Try again', async () => {
    listAllCeremonies.mockRejectedValue(new Error('Network Error'));
    await openConnect();

    expect(document.body.textContent).toContain('We couldn’t check for recovery requests on this account. Try again.');
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, '2026-11-04T14:36:00.000Z')]);
    const tryAgain = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Try again');
    await act(async () => tryAgain?.click());

    expect(document.body.textContent).toContain('Someone is recovering this account');
  });

  it('cancels with the passkey stored here, prompting only to sign, and stops warning once it cancelled everywhere', async () => {
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, '2026-11-04T14:36:00.000Z')]);
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    const result: RecoveryCancelResult = { door: 'relay', chains: [], networks: [] };
    cancelRecovery.mockResolvedValue(result);
    const { isSettled } = await openConnect();
    await act(async () => reviewButton()?.click());
    expect(cancelDialog?.ownerKey).toBe(OWNER.publicKey);
    await act(async () => cancelDialog?.onConfirm?.());

    expect(restoreAccount).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 84_532, apiKey: 'test-key' }),
      'owner-credential',
      OWNER.publicKey
    );
    expect(cancelRecovery).toHaveBeenCalledWith(REQUEST_ID);
    expect(isSettled()).toBe(false);

    onboarding = null;
    await act(async () => cancelDialog?.onDone?.(result, { cancelledEverywhere: true }));
    expect(onboarding).not.toBeNull();
    expect(document.body.textContent).not.toContain('Someone is recovering this account');
  });

  it('goes back to the connect, still warning and still open, on Not now with nothing signed', async () => {
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, '2026-11-04T14:36:00.000Z')]);
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    const { isSettled } = await openConnect();
    await act(async () => reviewButton()?.click());
    expect(cancelDialog?.ceremony?.requestId).toBe(REQUEST_ID);

    onboarding = null;
    await act(async () => cancelDialog?.onCancel?.());

    expect(cancelRecovery).not.toHaveBeenCalled();
    expect(onboarding).not.toBeNull();
    expect(document.body.textContent).toContain('Someone is recovering this account');
    expect(isSettled()).toBe(false);
  });

  it('keeps warning about a request its cancel did not reach everywhere, after the outcome closes', async () => {
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, '2026-11-04T14:36:00.000Z')]);
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    const result: RecoveryCancelResult = { door: 'relay', chains: [], networks: [] };
    cancelRecovery.mockResolvedValue(result);
    await openConnect();
    await act(async () => reviewButton()?.click());
    await act(async () => cancelDialog?.onConfirm?.());
    await act(async () => cancelDialog?.onDone?.(result, { cancelledEverywhere: false }));

    expect(document.body.textContent).toContain('Someone is recovering this account');
    // Read again, so the warning says how the request stands now.
    expect(readRecoveryRequests).toHaveBeenCalledTimes(2);
  });

  it('warns about, and cancels for, the account the connect screen shows for the request, not the last one signed in', async () => {
    const EXPECTED: Address = '0x3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c';
    const expectedOwner = {
      ...OWNER,
      username: 'expected.justan.id',
      credentialId: 'expected-credential',
      publicKey: `0x${'dd'.repeat(64)}` as Hex,
      address: EXPECTED,
    };
    storedAccounts.mockReturnValue([OWNER, expectedOwner]);
    listAllCeremonies.mockImplementation(async (account: Address) =>
      account.toLowerCase() === EXPECTED
        ? [{ ...entry(REQUEST_ID, '2026-11-04T14:36:00.000Z'), account: EXPECTED }]
        : []
    );
    getCeremony.mockResolvedValue(ceremony(REQUEST_ID, [chain(84_532, 'REQUESTED')]));
    const instance = new ReactUIHandler({ expectedAccount: EXPECTED });
    instance.init({ apiKey: 'test-key', defaultChainId: 84_532, paymasters: {} } as never);
    await act(async () => {
      void instance.request({ id: 'req-connect', type: 'wallet_connect', data: { chainId: 84_532 } } as Parameters<
        ReactUIHandler['request']
      >[0]);
    });
    await flush();

    // The stored address, checksummed as core gives it.
    expect(readRecoveryRequests).toHaveBeenCalledWith(getAddress(EXPECTED), [], 'test-key');
    expect(readRecoveryRequests).not.toHaveBeenCalledWith(ACCOUNT, expect.anything(), expect.anything());
    await act(async () => reviewButton()?.click());
    expect(cancelDialog?.ownerKey).toBe(expectedOwner.publicKey);
    await act(async () => cancelDialog?.onConfirm?.());
    expect(restoreAccount).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 84_532 }),
      'expected-credential',
      expectedOwner.publicKey
    );
  });

  // An entry stored without its address or record: the account it signs for is the passkey
  // service's record for its credential, looked up with no prompt. Accounts made now use the second
  // recipe, so deriving the first recipe's address from the key would watch the wrong account.
  describe('for an account stored without its address', () => {
    const SECOND_RECIPE = deriveAccountRecordV2(OWNER.publicKey).address;
    /** What the passkey service answers for the owner's credential; null while it is down. */
    let service: { record: unknown } | null;
    let lookups: string[];
    const original = axios.defaults.adapter;

    beforeEach(() => {
      storedAccounts.mockReturnValue([{ ...OWNER, address: undefined }]);
      service = { record: deriveAccountRecordV2(OWNER.publicKey) };
      lookups = [];
      axios.defaults.adapter = async (config) => {
        if (config.method !== 'get' || config.url !== '/wallet/v2/accounts') {
          throw new Error(`unexpected ${config.method} ${config.url}`);
        }
        lookups.push((config.params as { credentialId: string }).credentialId);
        if (!service) throw new Error('Network Error');
        return {
          data: { result: { data: service.record, error: null } },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      };
    });
    afterEach(() => {
      axios.defaults.adapter = original;
    });

    it('warns about the account the passkey service says it signs for, the second recipe’s', async () => {
      listAllCeremonies.mockImplementation(async (account: Address) =>
        account === SECOND_RECIPE ? [{ ...entry(REQUEST_ID, '2026-11-04T14:36:00.000Z'), account: SECOND_RECIPE }] : []
      );
      await openConnect();
      await flush();

      expect(lookups).toEqual(['owner-credential']);
      expect(readRecoveryRequests).toHaveBeenCalledWith(SECOND_RECIPE, [], 'test-key');
      expect(readRecoveryRequests).not.toHaveBeenCalledWith(
        deriveAccountRecordV1(OWNER.publicKey).address,
        expect.anything(),
        expect.anything()
      );
      expect(document.body.textContent).toContain('Someone is recovering this account');
      expect(reviewButton()).toBeDefined();
      expect(getAccount).not.toHaveBeenCalled();
      expect(restoreAccount).not.toHaveBeenCalled();
    });

    it('says it is checking while the account is looked up, never nothing', async () => {
      let answer: (value: unknown) => void = () => undefined;
      axios.defaults.adapter = (config) =>
        new Promise((resolve) => {
          answer = (data) =>
            resolve({ data: { result: { data, error: null } }, status: 200, statusText: 'OK', headers: {}, config });
        });
      await openConnect();

      expect(document.body.textContent).toContain('Checking this account for recovery requests…');
      expect(readRecoveryRequests).not.toHaveBeenCalled();
      await act(async () => answer(deriveAccountRecordV2(OWNER.publicKey)));
    });

    it('says it could not check when the account cannot be looked up, and looks again on Try again', async () => {
      service = null;
      await openConnect();
      await flush();

      expect(document.body.textContent).toContain(
        'We couldn’t check for recovery requests on this account. Try again.'
      );
      expect(readRecoveryRequests).not.toHaveBeenCalled();

      service = { record: deriveAccountRecordV2(OWNER.publicKey) };
      const tryAgain = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Try again');
      await act(async () => tryAgain?.click());
      await flush();

      expect(readRecoveryRequests).toHaveBeenCalledWith(SECOND_RECIPE, [], 'test-key');
      expect(document.body.textContent).not.toContain('We couldn’t check');
    });
  });

  it('keeps a failed veto on screen with the connect still open', async () => {
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, '2026-11-04T14:36:00.000Z')]);
    cancelRecovery.mockRejectedValue(new Error('relayer down'));
    const { isSettled } = await openConnect();
    await act(async () => reviewButton()?.click());
    await act(async () => cancelDialog?.onConfirm?.());

    expect(cancelDialog?.failure?.copy.title).toBe('The cancel isn’t there yet');
    expect(isSettled()).toBe(false);
  });
});

describe('ReactUIHandler starts a recovery from the connect screen', () => {
  it('links guardians to the page the SDK handed over in init', async () => {
    await send('wallet_connect', { chainId: 84_532 }, { recoveryApproveUrl: 'https://app.example/guardians' });
    await act(async () => onboarding?.onLostPasskey?.());

    expect(startDialog?.approveUrl).toBe('https://app.example/guardians');
  });

  it('tells the status which network the recovered passkey signs in on', async () => {
    await send('wallet_connect', { chainId: 84_532 }, { recoveryApproveUrl: 'https://app.example/guardians' });
    await act(async () => onboarding?.onLostPasskey?.());

    expect(startDialog?.chainId).toBe(84_532);
  });
});
