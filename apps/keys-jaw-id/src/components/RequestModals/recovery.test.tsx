// @vitest-environment jsdom
// The recovery requests, through the component that answers them: each answers its request exactly
// once, with what the dApp's method returns, signs what its screen shows, keeps its outcome on
// screen until Done, and a cancelled passkey prompt is the user's no (4001). The dialogs are
// stubbed and driven through their props; the signing account is a stub whose calls are counted.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import {
  Account,
  RecoveryPasskeyNotLinkedError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  standardErrorCodes,
  standardErrors,
  type Ceremony,
  type RecoveryCancelResult,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';

type Props = Record<string, unknown> & { [key: string]: unknown };
const dialogs: Record<'setup' | 'start' | 'approve' | 'cancel', Props | null> = {
  setup: null,
  start: null,
  approve: null,
  cancel: null,
};
let ceremony: Ceremony | null = null;
let problem: 'not-found' | 'unverified' | null = null;

vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    RecoveryDialog: (props: Props) => {
      dialogs.setup = props;
      return null;
    },
    RecoveryStartDialog: (props: Props) => {
      dialogs.start = props;
      return null;
    },
    GuardianApproveDialog: (props: Props) => {
      dialogs.approve = props;
      return null;
    },
    RecoveryCancelDialog: (props: Props) => {
      dialogs.cancel = props;
      return null;
    },
    useRecoveryRequest: () => ({ ceremony, failed: false, problem, settled: false }),
    usePendingRecoveries: () => ({ status: 'none', retry: () => undefined }),
    useGasEstimation: () => ({
      gasFee: '',
      gasFeeLoading: false,
      gasEstimationError: '',
      tokenEstimates: [],
      selectedFeeToken: null,
      setSelectedFeeToken: () => undefined,
      isPayingWithErc20: false,
    }),
  };
});

const approveRecovery = vi.fn();
const cancelRecovery = vi.fn();
const getRecoveryNetworks = vi.fn();
const setupRecovery = vi.fn();
const passkeyLogin = vi.fn();
const refetchAccounts = vi.fn();
const restoreAccount = vi.fn();
const GUARDIAN_ADDRESS = '0x1111111111111111111111111111111111111111' as Address;
let signedInKey: Hex | null = null;
/** The passkey this app connected with, restored once: one object across renders, as the hook keeps it. */
const sessionAccount = {
  address: GUARDIAN_ADDRESS,
  approveRecovery,
  cancelRecovery,
  getRecoveryNetworks,
  setupRecovery,
  listOwners: async () => [],
  removeOwner: vi.fn(),
};
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({
    account: sessionAccount,
    isLoading: false,
    error: null,
    walletAddress: GUARDIAN_ADDRESS,
    isAuthenticated: true,
  }),
  useAuth: () => ({ publicKey: signedInKey }),
  usePasskeyLogin: () => ({ mutateAsync: passkeyLogin, isPending: false }),
  usePasskeys: () => ({ refetchAccounts, restoreAccount }),
}));

const { RequestModals } = await import('./index');
const { SDKRequestType } = await import('../../lib/sdk-types');

const ACCOUNT = '0x2222222222222222222222222222222222222222' as Address;
const REQUEST_ID = `0x${'ab'.repeat(32)}` as Hex;
const GUARDIAN_KEY = `0x${'44'.repeat(64)}` as Hex;
const CREATED = {
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: `0x${'55'.repeat(64)}` as Hex,
  salt: `0x${'22'.repeat(32)}` as Hex,
  expiry: '2030-01-01T00:00:00.000Z',
};
const COLLECTING: Ceremony = {
  ...CREATED,
  createdAt: '2029-12-01T00:00:00.000Z',
  configChainId: 84532,
  threshold: 2,
  collected: 0,
  guardians: [
    {
      recoveryId: `0x${'0a'.repeat(32)}`,
      provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
      commitment: GUARDIAN_KEY,
      delay: 172_800,
      approvedAt: null,
      recognized: true,
    },
  ],
  chains: [
    { chainId: 84532, status: 'COLLECTING', executeAt: null, requestTxHash: null, executeTxHash: null, reason: null },
  ],
};

const notAllowed = () =>
  Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });

let root: Root;
let container: HTMLDivElement;
let onApprove: ReturnType<typeof vi.fn>;
let onReject: ReturnType<typeof vi.fn>;
let scheduleClose: ReturnType<typeof vi.fn>;

async function open(type: (typeof SDKRequestType)[keyof typeof SDKRequestType], method: string, params: unknown[]) {
  await act(async () => {
    root.render(
      <RequestModals
        pendingRequest={{
          origin: 'https://dapp.example',
          type,
          requestId: 'req-1',
          correlationId: 'corr-1',
          metadata: { appName: 'Dapp', appLogoUrl: '' },
          method,
          params,
          chain: { id: 84532, rpcUrl: 'https://rpc.example?api-key=test-key' },
          onApprove,
          onReject,
        }}
        communicator={{ requestClose: vi.fn() } as never}
        apiKey="test-key"
        currentOrigin="https://dapp.example"
        txData={null}
        setPhase={vi.fn()}
        setError={vi.fn()}
        scheduleClose={scheduleClose}
        finishDeliveredFlow={vi.fn()}
        closeDelayMs={300}
        signDelivered={false}
        connectedAccount={{ address: GUARDIAN_ADDRESS, name: null }}
      />
    );
  });
  // The account check is async.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  dialogs.setup = dialogs.start = dialogs.approve = dialogs.cancel = null;
  getRecoveryNetworks.mockReset();
  setupRecovery.mockReset();
  passkeyLogin.mockReset();
  refetchAccounts.mockReset();
  restoreAccount.mockReset();
  ceremony = COLLECTING;
  problem = null;
  signedInKey = GUARDIAN_KEY;
  approveRecovery.mockReset();
  cancelRecovery.mockReset();
  onApprove = vi.fn(async () => undefined);
  onReject = vi.fn(async () => undefined);
  scheduleClose = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('wallet_startRecovery', () => {
  const PARAMS = [{ account: ACCOUNT, approveUrl: 'https://app.example/guardians' }];

  it('makes the passkey on keys, answers once with the request as created, and keeps the status until Done', async () => {
    const start = vi
      .spyOn(Account, 'startRecovery')
      .mockResolvedValue({ ...CREATED, credentialId: 'cred-new', publicKey: `0x${'66'.repeat(64)}` });
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    expect(dialogs.start?.account).toBe(ACCOUNT);
    expect(dialogs.start?.approveUrl).toBe('https://app.example/guardians');

    const onStart = dialogs.start?.onStart as (account: Address, username: string) => Promise<void>;
    await act(async () => {
      // A second tap while the first is in flight opens nothing more.
      await Promise.all([onStart(ACCOUNT, 'alice.eth'), onStart(ACCOUNT, 'alice.eth')]);
    });

    expect(start).toHaveBeenCalledTimes(1);
    const [config, options] = start.mock.calls[0];
    // keys' own domain, never the dApp's.
    expect(config.rpId).toBe(window.location.hostname);
    expect(config.rpId).not.toBe('dapp.example');
    expect(options).toEqual({ account: ACCOUNT, username: 'alice.eth' });

    // What the method returns: the request, not the new passkey's details.
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(CREATED);
    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
    expect(scheduleClose).not.toHaveBeenCalled();

    // Done, or closing the status, only closes: the dApp already has its answer.
    await act(async () => (dialogs.start?.onDone as () => void)());
    await act(async () => (dialogs.start?.onClose as () => void)());
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
    expect(scheduleClose).toHaveBeenCalled();
  });

  it("names the requesting app's origin, and shows the guardian link's host", async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    expect(dialogs.start?.origin).toBe('https://dapp.example');
    expect(dialogs.start?.showApproveHost).toBe(true);
  });

  it('rejects with 4001 when the passkey prompt is cancelled', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(notAllowed());
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  it("keeps core's -32602 when it refuses the start, said on screen and answered once on close", async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      standardErrors.rpc.invalidParams({ message: 'Recovery is not set up for this account' })
    );
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    expect(dialogs.start?.error).toBe('Error: Recovery is not set up for this account');
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onClose as () => void)());
    await act(async () => (dialogs.start?.onClose as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0]).toEqual([
      'Recovery is not set up for this account',
      standardErrorCodes.rpc.invalidParams,
    ]);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('follows a request that opened although its passkey could not be linked, and says what that means', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      new RecoveryPasskeyNotLinkedError(
        { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 'cred-new', publicKey: CREATED.subject },
        new Error('link refused')
      )
    );
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
    expect(dialogs.start?.error).toBe(
      'Your request is open and your guardians can approve it, but your new passkey couldn’t be linked to the account. Signing in with it won’t find the account until it is linked.'
    );
    await act(async () => (dialogs.start?.onDone as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.internal);
  });

  it('offers to remove the old passkey once the recovered passkey signs in, and Continue only closes', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({
      ...CREATED,
      credentialId: 'cred-new',
      publicKey: CREATED.subject,
    });
    passkeyLogin.mockResolvedValue({ address: ACCOUNT, credentialId: 'cred-new' });
    refetchAccounts.mockResolvedValue({ data: [{ credentialId: 'cred-new', publicKey: CREATED.subject }] });
    restoreAccount.mockResolvedValue({ address: ACCOUNT, listOwners: async () => [], removeOwner: vi.fn() });
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    expect(restoreAccount).toHaveBeenCalledWith(
      expect.objectContaining({ id: 84532 }),
      'cred-new',
      CREATED.subject,
      'test-key'
    );
    expect(dialogs.start?.oldPasskey).toBeTruthy();
    expect(scheduleClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onContinue as () => void)());
    expect(scheduleClose).toHaveBeenCalled();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('says why signing in with the recovered passkey failed, on the status screen', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({
      ...CREATED,
      credentialId: 'cred-new',
      publicKey: CREATED.subject,
    });
    passkeyLogin.mockRejectedValue(new Error('fetch failed'));
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    expect(dialogs.start?.error).toBe('Couldn’t sign in with this passkey. Check your connection and try again.');
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
  });

  it("links guardians to keys' own page when the request names none", async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', []);

    expect(dialogs.start?.account).toBeUndefined();
    expect(dialogs.start?.approveUrl).toBe(`${window.location.origin}/recover/approve`);
  });

  it('refuses a guardian page that is not an absolute https URL with -32602, before anything shows', async () => {
    for (const approveUrl of ['http://app.example/guardians', 'javascript:alert(1)', '/guardians']) {
      onReject.mockClear();
      dialogs.start = null;
      await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', [{ account: ACCOUNT, approveUrl }]);

      expect(dialogs.start).toBeNull();
      expect(onReject).toHaveBeenCalledTimes(1);
      expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.invalidParams);
      await act(async () => root.render(<></>));
    }
  });

  it('accepts a guardian page on localhost over http', async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', [
      { account: ACCOUNT, approveUrl: 'http://localhost:3000/guardians' },
    ]);

    expect(dialogs.start?.approveUrl).toBe('http://localhost:3000/guardians');
  });

  it('closing before anything started is a 4001', async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onClose as () => void)());

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });
});

describe('wallet_approveRecovery', () => {
  const PARAMS = [{ requestId: REQUEST_ID }];
  const APPROVAL = { collected: 1, threshold: 2, queued: false };

  it('signs the very request the screen shows, once, and answers with the approval', async () => {
    approveRecovery.mockResolvedValue(APPROVAL);
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    expect(dialogs.approve?.block).toBeNull();
    expect(dialogs.approve?.guardian).toBe(GUARDIAN_ADDRESS);

    const shown = dialogs.approve?.ceremony as Ceremony;
    const approve = dialogs.approve?.onApprove as (ceremony: Ceremony) => Promise<void>;
    await act(async () => {
      await Promise.all([approve(shown), approve(shown)]);
    });

    expect(approveRecovery).toHaveBeenCalledTimes(1);
    expect(approveRecovery.mock.calls[0][0]).toBe(REQUEST_ID);
    // The object on screen, not one read again.
    expect(approveRecovery.mock.calls[0][1]).toBe(shown);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(APPROVAL);
    expect(dialogs.approve?.approval).toEqual(APPROVAL);

    await act(async () => (dialogs.approve?.onDone as () => void)());
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
    expect(scheduleClose).toHaveBeenCalled();
  });

  it('rejects with 4001 when the passkey prompt is cancelled', async () => {
    approveRecovery.mockRejectedValue(notAllowed());
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  it('refuses a signed-in key that is no guardian before any prompt, and answers -32602', async () => {
    signedInKey = `0x${'99'.repeat(64)}`;
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    expect(dialogs.approve?.block).toBe('not-guardian');
    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    expect(approveRecovery).not.toHaveBeenCalled();

    await act(async () => (dialogs.approve?.onCancel as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.invalidParams);
  });

  it('passes on a request that could not be verified, offers nothing to sign, and answers -32602 on close', async () => {
    ceremony = null;
    problem = 'unverified';
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    expect(dialogs.approve?.problem).toBe('unverified');
    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    expect(approveRecovery).not.toHaveBeenCalled();

    await act(async () => (dialogs.approve?.onCancel as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0]).toEqual([
      'This recovery request could not be verified',
      standardErrorCodes.rpc.invalidParams,
    ]);
  });

  it("names core's refusal for what it is: an expired request is not a guardian problem", async () => {
    approveRecovery.mockRejectedValue(
      standardErrors.rpc.invalidParams({ message: `Recovery request ${REQUEST_ID} expired at 2029-01-01` })
    );
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    expect(dialogs.approve?.block).toBe('expired');
    expect(onReject).not.toHaveBeenCalled();
  });

  it('keeps a failed approval on screen in plain words, and Approve tries again', async () => {
    approveRecovery.mockRejectedValueOnce(Object.assign(new Error('CEREMONY_STORE_FAILED'), { status: 500 }));
    approveRecovery.mockResolvedValueOnce(APPROVAL);
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    expect(dialogs.approve?.error).toBe('Something went wrong on our side. Try again in a moment.');
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(APPROVAL);
  });

  it('says a request the backend no longer has does not exist', async () => {
    approveRecovery.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    expect(dialogs.approve?.problem).toBe('not-found');
  });
});

describe('wallet_cancelRecovery', () => {
  const PARAMS = [{ requestId: REQUEST_ID }];
  const RESULT: RecoveryCancelResult = {
    door: 'relay',
    batchId: `0x${'bb'.repeat(32)}`,
    chains: [],
    networks: [{ chainId: 84532, status: 'cancel-requested' }],
  };

  it('cancels the request on screen once, by its id, and answers with the outcome', async () => {
    cancelRecovery.mockResolvedValue(RESULT);
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);

    const confirm = dialogs.cancel?.onConfirm as () => Promise<void>;
    await act(async () => {
      await Promise.all([confirm(), confirm()]);
    });

    expect(cancelRecovery).toHaveBeenCalledTimes(1);
    // The id of the request on screen.
    expect(cancelRecovery).toHaveBeenCalledWith((dialogs.cancel?.ceremony as Ceremony).requestId);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(RESULT);
    expect(dialogs.cancel?.result).toEqual(RESULT);

    await act(async () =>
      (dialogs.cancel?.onDone as (r: unknown, o: { cancelledEverywhere: boolean }) => void)(RESULT, {
        cancelledEverywhere: true,
      })
    );
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(scheduleClose).toHaveBeenCalled();
  });

  it('reviews the networks with the key the cancel is signed with', async () => {
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);

    expect(dialogs.cancel?.ownerKey).toBe(GUARDIAN_KEY);
  });

  it('a "Cancel again" that fails after the first answer stays on screen and answers nothing more', async () => {
    cancelRecovery.mockResolvedValueOnce(RESULT).mockRejectedValueOnce(new Error('relay down'));
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);

    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());
    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());

    expect(cancelRecovery).toHaveBeenCalledTimes(2);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
    expect(dialogs.cancel?.error).toBe('Error: relay down');
  });

  it('rejects with 4001 when the passkey prompt is cancelled', async () => {
    cancelRecovery.mockRejectedValue(notAllowed());
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);

    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());

    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });
});

describe('wallet_setupRecovery', () => {
  const DAY = 86_400;
  const BASE = {
    chainId: 84532,
    status: 'OK' as const,
    deployed: true,
    enrolled: true,
    threshold: 1,
    recoveries: [] as never[],
  };
  const PLAN = { base: BASE, networks: [{ chainId: 84532, status: 'ready' as const, config: BASE }] };
  const PARAMS = [
    { recoveries: [{ commitment: '0x3333333333333333333333333333333333333333', delay: 2 * DAY }], threshold: 1 },
  ];
  const RELAYED = { door: 'relay', batchId: `0x${'ba'.repeat(32)}`, chains: [{ chainId: 84532, status: 'PENDING' }] };

  it('answers once as soon as the change is relayed, keeps the outcome on screen, and Done closes', async () => {
    getRecoveryNetworks.mockResolvedValue(PLAN);
    setupRecovery.mockResolvedValue(RELAYED);
    await open(SDKRequestType.SETUP_RECOVERY, 'wallet_setupRecovery', PARAMS);

    await act(async () => (dialogs.setup?.onConfirm as () => void)());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(RELAYED);
    expect(dialogs.setup?.result).toEqual(RELAYED);
    expect(scheduleClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.setup?.onDone as (r: unknown) => void)(RELAYED));
    expect(scheduleClose).toHaveBeenCalled();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('answers closing before anything is signed as a rejection, once', async () => {
    getRecoveryNetworks.mockResolvedValue(PLAN);
    await open(SDKRequestType.SETUP_RECOVERY, 'wallet_setupRecovery', PARAMS);

    await act(async () => (dialogs.setup?.onCancel as () => void)());
    await act(async () => (dialogs.setup?.onCancel as () => void)());

    expect(setupRecovery).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });
});

describe('wallet_cancelRecovery closed before anything is signed', () => {
  it('answers as a rejection, once', async () => {
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', [{ requestId: REQUEST_ID }]);

    await act(async () => (dialogs.cancel?.onCancel as () => void)());
    await act(async () => (dialogs.cancel?.onCancel as () => void)());

    expect(cancelRecovery).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });
});
