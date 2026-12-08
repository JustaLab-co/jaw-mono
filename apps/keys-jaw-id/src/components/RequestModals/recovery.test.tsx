// @vitest-environment jsdom
// The recovery requests, through the component that answers them: each answers its request exactly
// once, with what the dApp's method returns, signs what its screen shows, keeps its outcome on
// screen until Done, keeps a failure on screen until it closes, and a cancelled passkey prompt
// goes back to the screen and is the user's no (4001) once it closes. The dialogs are stubbed and
// driven through their props; the signing account is a stub whose calls are counted.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import {
  Account,
  RecoveryBackendError,
  RecoveryPasskeyNotLinkedError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRequestId,
  decryptContent,
  deriveSharedSecret,
  describeRecoveryError,
  exportKeyToHexString,
  generateKeyPair,
  importKeyFromHexString,
  planRecoverySetup,
  serializeError,
  standardErrorCodes,
  standardErrors,
  type Ceremony,
  type MessageID,
  type RPCRequestMessage,
  type RPCResponse,
  type RPCResponseMessage,
  type RecoveryCancelResult,
} from '@jaw.id/core';
import { RecoveryErrorNotice, recoveryAppError, type RecoveryFailureView } from '@jaw.id/ui';
import type { Address, Hex } from 'viem';
import type { PendingRequest } from '../../utils/types';

/** The request as the backend answers a read of it, when a screen looks whether something went through. */
const getCeremony = vi.fn();
/** The request as each network's manager holds it, read with it: none holds it unless a test says so. */
const readRecoveryRequestNetworks = vi.fn(async (request: Ceremony) =>
  request.chains.map((chain) => ({ chainId: chain.chainId, pending: false, executeAt: null }))
);
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getCeremony: (...args: unknown[]) => getCeremony(...args),
  readRecoveryRequestNetworks: (...args: [Ceremony]) => readRecoveryRequestNetworks(...args),
}));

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
const getRecoverySetupPlan = vi.fn();
const passkeyLogin = vi.fn();
const refetchAccounts = vi.fn();
const restoreAccount = vi.fn();
const GUARDIAN_ADDRESS = '0x1111111111111111111111111111111111111111' as Address;
let signedInKey: Hex | null = null;
/** The passkey this app connected with, restored once: one object across renders, as the hook keeps it. */
const sessionAccount = {
  address: GUARDIAN_ADDRESS as Address,
  approveRecovery,
  cancelRecovery,
  getRecoveryNetworks,
  getRecoverySetupPlan,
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
const { CryptoHandler } = await import('../../lib/crypto-handler');
const { sessionManager } = await import('../../lib/session-manager');
const { buildHandshakeFailure } = await import('../../lib/handshake-route');
const { startRecoveryHandshake } = await import('../../lib/start-recovery-handshake');

const ACCOUNT = '0x2222222222222222222222222222222222222222' as Address;
const SUBJECT = `0x${'55'.repeat(64)}` as Hex;
const SALT = `0x${'22'.repeat(32)}` as Hex;
// The id the request's tuple hashes to: what a read of it is checked against.
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const GUARDIAN_KEY = `0x${'44'.repeat(64)}` as Hex;
const CREATED = {
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: SUBJECT,
  salt: SALT,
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
let requestClose: ReturnType<typeof vi.fn>;
let setPhase: ReturnType<typeof vi.fn>;
let setError: ReturnType<typeof vi.fn>;

/**
 * What the user reads in the failure a screen holds: the notice rendered as the dialog renders it,
 * with Details closed.
 */
async function failureText(dialog: Props | null): Promise<string> {
  const view = dialog?.failure as RecoveryFailureView | null | undefined;
  if (!view) return '';
  const host = document.createElement('div');
  const notice = createRoot(host);
  await act(async () => notice.render(<RecoveryErrorNotice failure={view} />));
  // The code sits under a closed Details disclosure, for support: not what the user reads.
  host.querySelector('details')?.remove();
  const text = host.textContent ?? '';
  act(() => notice.unmount());
  return text;
}

async function open(
  type: (typeof SDKRequestType)[keyof typeof SDKRequestType],
  method: string,
  params: unknown[],
  answers: Partial<Pick<PendingRequest, 'onApprove' | 'onReject' | 'onRecoveryStartActive'>> = {}
) {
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
          ...answers,
        }}
        communicator={{ requestClose } as never}
        apiKey="test-key"
        currentOrigin="https://dapp.example"
        txData={null}
        setPhase={setPhase}
        setError={setError}
        scheduleClose={scheduleClose}
        finishDeliveredFlow={vi.fn()}
        closeDelayMs={300}
        signDelivered={false}
        connectedAccount={{ address: sessionAccount.address, name: null }}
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
  sessionAccount.address = GUARDIAN_ADDRESS;
  approveRecovery.mockReset();
  cancelRecovery.mockReset();
  onApprove = vi.fn(async () => undefined);
  onReject = vi.fn(async () => undefined);
  scheduleClose = vi.fn();
  requestClose = vi.fn();
  setPhase = vi.fn();
  setError = vi.fn();
  getCeremony.mockReset();
  getCeremony.mockImplementation(async () => ceremony ?? COLLECTING);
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

  // The status shows the guardian link's host above every link it shows, so keys asks for nothing more.
  it("names the requesting app's origin, and hands the status the guardian page the app sent", async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    expect(dialogs.start?.origin).toBe('https://dapp.example');
    expect(dialogs.start?.approveUrl).toBe('https://app.example/guardians');
  });

  it('goes back to the review when the passkey prompt is cancelled, and rejects with 4001 on close', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(notAllowed());
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    // A dismissed prompt is no failure: nothing is said, and nothing is answered yet.
    expect(dialogs.start?.failure).toBeFalsy();
    expect(onReject).not.toHaveBeenCalled();
    await act(async () => (dialogs.start?.onClose as () => void)());

    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  // What a request taking this screen tells the app depends on whether a start may have opened one.
  it('reports a start going ahead from the tap until it ends having opened nothing, when the passkey prompt is dismissed', async () => {
    let dismiss!: (error: Error) => void;
    vi.spyOn(Account, 'startRecovery').mockImplementation(() => new Promise((_resolve, reject) => (dismiss = reject)));
    const onRecoveryStartActive = vi.fn();
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS, { onRecoveryStartActive });

    let started!: Promise<void>;
    await act(async () => {
      started = (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth');
    });
    expect(onRecoveryStartActive.mock.calls).toEqual([[true]]);

    await act(async () => {
      dismiss(notAllowed());
      await started;
    });
    expect(onRecoveryStartActive.mock.calls).toEqual([[true], [false]]);
  });

  it('reports a start going ahead and never that it ended, when it opens its request', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({
      requestId: `0x${'cd'.repeat(32)}`,
      account: ACCOUNT,
      subject: `0x${'66'.repeat(64)}`,
      salt: `0x${'11'.repeat(32)}`,
      expiry: '2030-01-01T00:00:00.000Z',
      credentialId: 'credential-1',
      publicKey: `0x${'66'.repeat(64)}`,
    } as never);
    const onRecoveryStartActive = vi.fn();
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS, { onRecoveryStartActive });

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    expect(onRecoveryStartActive.mock.calls).toEqual([[true]]);
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  // The error the sign-up flow switches to a popup on: this browser cannot create a passkey here.
  it('continues in a popup, as sign-up does, when the embedded dialog cannot create the passkey', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      new Error('The origin of the document is not the same as its ancestors.')
    );
    const escapes = vi.fn();
    window.addEventListener('jaw:webauthn-iframe-unsupported', escapes);
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));
    window.removeEventListener('jaw:webauthn-iframe-unsupported', escapes);

    expect(escapes).toHaveBeenCalledTimes(1);
    // Nothing was started here and nothing failed: the popup takes the request on.
    expect(dialogs.start?.failure).toBeFalsy();
    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it("keeps core's -32602 when it refuses the start, said on screen and answered once on close", async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      standardErrors.rpc.invalidParams({ message: 'Recovery is not set up for this account' })
    );
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    expect(await failureText(dialogs.start)).toBe(
      'This account can’t be recovered from hereRecovery isn’t set up for it on a network that answered. Nothing was started.'
    );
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

  it('keeps a start the recovery service refused on screen in plain words, and answers it once on close', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      new RecoveryBackendError({
        code: 'chain_unreachable',
        status: 502,
        detail: '8453',
        route: 'GET_RECOVERY_CONFIG',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: false,
      })
    );
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    expect(await failureText(dialogs.start)).toBe('Base didn’t answerBase didn’t answer. Nothing was sent.');
    // A network that did not answer passes soon: the start screen's retry counts down this long.
    expect((dialogs.start?.failure as RecoveryFailureView).copy.action).toEqual({
      kind: 'retry-after',
      afterMs: 2_000,
    });
    expect(onReject).not.toHaveBeenCalled();
    expect(requestClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onClose as () => void)());
    await act(async () => (dialogs.start?.onClose as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requestClose).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.resourceUnavailable);
    expect(onReject.mock.calls[0][2]).toEqual({
      code: 'chain_unreachable',
      status: 502,
      detail: '8453',
      retry: { kind: 'soon', afterMs: 2_000 },
      stored: false,
    });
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
    expect(await failureText(dialogs.start)).toBe(
      'Your request is openYour guardians can approve it, but your new passkey couldn’t be linked to the account yet. Signing in with it won’t find the account until it is linked.'
    );
    await act(async () => (dialogs.start?.onDone as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.internal);
    // The request it names travels too, so the app can follow it.
    expect(describeRecoveryError({ code: onReject.mock.calls[0][1], data: onReject.mock.calls[0][2] })).toMatchObject({
      kind: 'passkey-not-linked',
      requestId: REQUEST_ID,
    });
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

    // In plain words, never the error's own message.
    expect(await failureText(dialogs.start)).toBe(
      'Something went wrongSomething went wrong on our side. Nothing was changed. Try again in a moment.'
    );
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

  it('answers core’s -32602 once when closed while the screen says recovery isn’t set up for the account', async () => {
    const start = vi.spyOn(Account, 'startRecovery');
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    await act(async () =>
      (dialogs.start?.onRefusalChange as ((refusal: 'not-set-up' | null) => void) | undefined)?.('not-set-up')
    );
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onClose as () => void)());
    await act(async () => (dialogs.start?.onClose as () => void)());

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0]).toEqual([
      'Recovery is not set up for this account',
      standardErrorCodes.rpc.invalidParams,
    ]);
    expect(start).not.toHaveBeenCalled();
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('answers a 4001 when closed once the screen no longer says recovery isn’t set up', async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    const refusal = dialogs.start?.onRefusalChange as ((refusal: 'not-set-up' | null) => void) | undefined;
    await act(async () => refusal?.('not-set-up'));
    await act(async () => refusal?.(null));

    await act(async () => (dialogs.start?.onClose as () => void)());

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  it('closing before anything started is a 4001', async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    await act(async () => (dialogs.start?.onClose as () => void)());

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  it('answers a 4001 once when the window is closed before anything started, and nothing while it stays open', async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    const openChange = dialogs.start?.onOpenChange as (open: boolean) => void;

    await act(async () => openChange(true));
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => openChange(false));
    await act(async () => openChange(false));

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('refuses an account that is not an address with -32602, once, before anything shows', async () => {
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', [{ account: '0x1234' }]);

    expect(dialogs.start).toBeNull();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.invalidParams);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('answers nothing when the screen is closed while the passkey is being made, then answers the request once', async () => {
    let finish: () => void = () => undefined;
    vi.spyOn(Account, 'startRecovery').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ...CREATED, credentialId: 'cred-new', publicKey: SUBJECT });
        })
    );
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);

    let started: Promise<void> = Promise.resolve();
    await act(async () => {
      started = (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth');
      (dialogs.start?.onClose as () => void)();
    });
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => {
      finish();
      await started;
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(CREATED);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('closes once the passkey that signs in is for another account, offering nothing to remove', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({ ...CREATED, credentialId: 'cred-new', publicKey: SUBJECT });
    passkeyLogin.mockResolvedValue({ address: '0x9999999999999999999999999999999999999999', credentialId: 'cred-x' });
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    expect(restoreAccount).not.toHaveBeenCalled();
    expect(dialogs.start?.oldPasskey).toBeUndefined();
    expect(scheduleClose).toHaveBeenCalled();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('leaves the status screen as it was when the passkey prompt to sign in is dismissed', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({ ...CREATED, credentialId: 'cred-new', publicKey: SUBJECT });
    passkeyLogin.mockRejectedValue(notAllowed());
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    expect(dialogs.start?.failure).toBeFalsy();
    expect(dialogs.start?.isOpeningAccount).toBe(false);
    expect(scheduleClose).not.toHaveBeenCalled();
  });

  // The offer is the SDK's own RemoveOldPasskey, rendered for real from what keys hands the screen.
  it('removes the old passkey the screen shows as chosen, from the recovered account, and answers nothing more', async () => {
    const OLD = `0x4f1a${'44'.repeat(60)}9c2e` as Hex;
    const OLDER = `0x5b2c${'55'.repeat(60)}3d4f` as Hex;
    const removeOwner = vi.fn().mockResolvedValue(`0x${'ef'.repeat(32)}`);
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({ ...CREATED, credentialId: 'cred-new', publicKey: SUBJECT });
    passkeyLogin.mockResolvedValue({ address: ACCOUNT, credentialId: 'cred-new' });
    refetchAccounts.mockResolvedValue({ data: [{ credentialId: 'cred-new', publicKey: SUBJECT }] });
    restoreAccount.mockResolvedValue({
      address: ACCOUNT,
      listOwners: async () => [
        { index: 0, ownerBytes: SUBJECT, kind: 'signer' },
        { index: 1, ownerBytes: OLD, kind: 'other' },
        { index: 2, ownerBytes: OLDER, kind: 'other' },
      ],
      removeOwner,
    });
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));
    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    const host = document.createElement('div');
    document.body.appendChild(host);
    const offer = createRoot(host);
    await act(async () => offer.render(<>{dialogs.start?.oldPasskey}</>));
    const press = async (label: string) =>
      act(async () =>
        [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === label)?.click()
      );
    await press('Remove old passkey');
    // The second passkey, picked on screen.
    await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]?.click());
    const chosen = host.querySelector('[role="radio"][aria-checked="true"]');
    expect(chosen?.textContent).toContain(`${OLDER.slice(0, 6)}…${OLDER.slice(-4)}`);
    expect(host.textContent).toContain('This is a transaction on Base Sepolia with a network fee.');

    await press('Remove passkey');
    await press('Remove passkey');

    expect(removeOwner).toHaveBeenCalledTimes(1);
    expect(removeOwner).toHaveBeenCalledWith(OLDER);
    // From the recovered account, restored on the request's network.
    expect(restoreAccount.mock.calls[0][0]).toEqual(expect.objectContaining({ id: 84532 }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
    act(() => offer.unmount());
    host.remove();
  });

  it('says a removal it could not confirm was sent, and checks again without sending another', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const OLD = `0x4f1a${'44'.repeat(60)}9c2e` as Hex;
    const TX = `0x${'ef'.repeat(32)}` as Hex;
    let owners = [
      { index: 0, ownerBytes: SUBJECT, kind: 'signer' },
      { index: 1, ownerBytes: OLD, kind: 'other' },
    ];
    const removeOwner = vi.fn().mockRejectedValue(
      Object.assign(new Error('the owners could not be read afterwards'), {
        name: 'OwnerRemovalUnconfirmedError',
        code: -32603,
        transactionHash: TX,
      })
    );
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({ ...CREATED, credentialId: 'cred-new', publicKey: SUBJECT });
    passkeyLogin.mockResolvedValue({ address: ACCOUNT, credentialId: 'cred-new' });
    refetchAccounts.mockResolvedValue({ data: [{ credentialId: 'cred-new', publicKey: SUBJECT }] });
    restoreAccount.mockResolvedValue({ address: ACCOUNT, listOwners: async () => owners, removeOwner });
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', PARAMS);
    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));
    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    const host = document.createElement('div');
    document.body.appendChild(host);
    const offer = createRoot(host);
    await act(async () => offer.render(<>{dialogs.start?.oldPasskey}</>));
    const press = async (label: string) =>
      act(async () =>
        [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === label)?.click()
      );
    await press('Remove old passkey');
    await press('Remove passkey');

    expect(host.textContent).toContain('The removal was sent, but we couldn’t confirm it yet. Check again.');
    expect(host.textContent).not.toContain('couldn’t be removed');

    owners = owners.filter((owner) => owner.ownerBytes !== OLD);
    await press('Check again');

    expect(removeOwner).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Old passkey removed on Base Sepolia');
    act(() => offer.unmount());
    host.remove();
  });
});

describe('answering a recovery request', () => {
  it('marks the flow failed when its answer cannot reach the app, and answers nothing else', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({ ...CREATED, credentialId: 'cred-new', publicKey: SUBJECT });
    onApprove.mockRejectedValue(new Error('the channel is closed'));
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', [{ account: ACCOUNT }]);

    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));

    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(setError).toHaveBeenCalledWith('the channel is closed');
    expect(setPhase).toHaveBeenCalledWith('failed');
    expect(onReject).not.toHaveBeenCalled();
  });

  it('still closes the window when the error answer cannot reach the app', async () => {
    onReject.mockRejectedValue(new Error('the channel is closed'));
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', [{ account: ACCOUNT }]);

    await act(async () => (dialogs.start?.onClose as () => void)());

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requestClose).toHaveBeenCalledTimes(1);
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

  it('goes back to the review when the passkey prompt is cancelled, and rejects with 4001 on close', async () => {
    approveRecovery.mockRejectedValue(notAllowed());
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    // A dismissed prompt is no failure: nothing is said, and nothing is answered yet.
    expect(dialogs.approve?.failure).toBeFalsy();
    expect(onReject).not.toHaveBeenCalled();
    await act(async () => (dialogs.approve?.onCancel as () => void)());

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

  it('keeps a failed approval on screen in plain words, looks for it on the request, and sends it again', async () => {
    approveRecovery.mockRejectedValueOnce(Object.assign(new Error('CEREMONY_STORE_FAILED'), { status: 500 }));
    approveRecovery.mockResolvedValueOnce(APPROVAL);
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    // Whether it went out is not known: the request was read again, and the approval is not on it.
    expect(getCeremony).toHaveBeenCalledWith(REQUEST_ID, 'test-key');
    expect(await failureText(dialogs.approve)).toBe(
      'Your approval didn’t go throughIt isn’t on the request, so nothing was saved. Try again and confirm it once more.Try again'
    );
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => ((dialogs.approve?.failure as RecoveryFailureView).onRetry as () => void)());
    expect(approveRecovery).toHaveBeenCalledTimes(2);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(APPROVAL);
  });

  it('shows an approval whose answer never arrived as approved when the request read again holds it', async () => {
    approveRecovery.mockRejectedValueOnce(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'APPROVE_CEREMONY',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    getCeremony.mockResolvedValue({
      ...COLLECTING,
      collected: 1,
      guardians: COLLECTING.guardians?.map((guardian) => ({ ...guardian, approvedAt: '2029-12-02T00:00:00.000Z' })),
    });
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    // Found on the request: approved, with no second signature asked for.
    expect(approveRecovery).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith({ collected: 1, threshold: 2, queued: false });
    expect(dialogs.approve?.approval).toEqual({ collected: 1, threshold: 2, queued: false });
    expect(onReject).not.toHaveBeenCalled();
  });

  it('keeps an approval saved and held by a daily limit on screen as saved, and answers it once on close', async () => {
    approveRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'quota_exceeded',
        status: 429,
        detail: 'account',
        route: 'APPROVE_CEREMONY',
        retry: { kind: 'later' },
        stored: true,
      })
    );
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    expect(await failureText(dialogs.approve)).toBe(
      'Your approval was savedYour approval was saved. The request is on hold because a daily limit was reached. It moves again when a guardian approves again tomorrow.'
    );
    expect((dialogs.approve?.failure as RecoveryFailureView).copy.failed).toBe(false);
    expect(onReject).not.toHaveBeenCalled();
    expect(requestClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.approve?.onCancel as () => void)());
    await act(async () => (dialogs.approve?.onCancel as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requestClose).toHaveBeenCalledTimes(1);
    const [message, code, data] = onReject.mock.calls[0];
    expect(typeof message).toBe('string');
    expect(code).toBe(standardErrorCodes.rpc.limitExceeded);
    expect(data).toEqual({
      code: 'quota_exceeded',
      status: 429,
      detail: 'account',
      retry: { kind: 'later' },
      stored: true,
    });
    expect(describeRecoveryError({ code, message, data })).toMatchObject({ kind: 'already-approved-held' });
  });

  it('says a request the backend no longer has does not exist', async () => {
    approveRecovery.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    expect(dialogs.approve?.problem).toBe('not-found');
  });

  it('answers a request the backend no longer has as one that does not exist, once, on close', async () => {
    approveRecovery.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);
    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    await act(async () => (dialogs.approve?.onCancel as () => void)());
    await act(async () => (dialogs.approve?.onCancel as () => void)());

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0]).toEqual([
      'This recovery request does not exist',
      standardErrorCodes.rpc.invalidParams,
    ]);
  });

  it.each([
    ['expired', `Recovery request ${REQUEST_ID} expired at 2029-01-01`],
    ['not-guardian', `This signer is not a guardian of recovery request ${REQUEST_ID}`],
  ])("answers core's %s refusal with core's own error on close, once", async (block, message) => {
    approveRecovery.mockRejectedValue(standardErrors.rpc.invalidParams({ message }));
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);
    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    expect(dialogs.approve?.block).toBe(block);

    await act(async () => (dialogs.approve?.onCancel as () => void)());
    await act(async () => (dialogs.approve?.onCancel as () => void)());

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0]).toEqual([message, standardErrorCodes.rpc.invalidParams]);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('refuses a request id that is not 32 bytes with -32602, once, before anything shows', async () => {
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', [{ requestId: '0x1234' }]);

    expect(dialogs.approve).toBeNull();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.invalidParams);
  });

  it('answers nothing when the screen is closed while the approval is being signed, then answers it once', async () => {
    let finish: () => void = () => undefined;
    approveRecovery.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(APPROVAL))));
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    let approving: Promise<void> = Promise.resolve();
    await act(async () => {
      approving = (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING);
      (dialogs.approve?.onCancel as () => void)();
    });
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => {
      finish();
      await approving;
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(APPROVAL);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('keeps the failure and its offer to look again when looking for the approval fails too', async () => {
    approveRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'APPROVE_CEREMONY',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    getCeremony.mockRejectedValue(new Error('offline'));
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);

    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));

    const failure = dialogs.approve?.failure as RecoveryFailureView;
    expect(failure.copy.check).toBe(true);
    expect(failure.onCheck).toBeDefined();
    expect(failure.checking).toBe(false);
    expect(dialogs.approve?.approval).toBeNull();
    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('takes an approval a second look finds on the request as the approval, asking for no signature again', async () => {
    approveRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'APPROVE_CEREMONY',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    // The first look gets no answer; by the second, the approval is on the request.
    getCeremony.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      ...COLLECTING,
      collected: 1,
      guardians: COLLECTING.guardians?.map((guardian) => ({ ...guardian, approvedAt: '2029-12-02T00:00:00.000Z' })),
    });
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);
    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    expect(onApprove).not.toHaveBeenCalled();

    await act(async () => ((dialogs.approve?.failure as RecoveryFailureView).onCheck as () => void)());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(approveRecovery).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith({ collected: 1, threshold: 2, queued: false });
    expect(dialogs.approve?.approval).toEqual({ collected: 1, threshold: 2, queued: false });
    expect(onReject).not.toHaveBeenCalled();
  });

  it('answers a 4001 once when the guardian closes the window, and nothing while it stays open', async () => {
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', PARAMS);
    const openChange = dialogs.approve?.onOpenChange as (open: boolean) => void;

    await act(async () => openChange(true));
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => openChange(false));
    await act(async () => openChange(false));

    expect(approveRecovery).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });
});

describe('wallet_cancelRecovery', () => {
  // The account's owner is signed in: the request on screen is for the account it cancels for.
  beforeEach(() => {
    sessionAccount.address = ACCOUNT;
  });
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
    // In plain words, never the error's own message: whether it went out is not known, and the
    // request read again shows it still open.
    expect(await failureText(dialogs.cancel)).toBe(
      'The cancel isn’t there yetA cancel can take a few minutes to reach the networks. If the request still isn’t cancelled after that, try again.Try again'
    );
  });

  it('keeps a cancel the recovery service refused on screen in plain words, and answers it once on close', async () => {
    cancelRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'chain_disabled',
        status: 409,
        detail: '8453',
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'after-fix' },
        stored: false,
      })
    );
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);

    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());

    expect(await failureText(dialogs.cancel)).toBe(
      'Recovery is paused on BaseRecovery is paused on Base. Nothing was cancelled. A cancel still goes to the networks where recovery is on, so review it again and send it there.Try again'
    );
    expect(onReject).not.toHaveBeenCalled();
    expect(requestClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.cancel?.onCancel as () => void)());
    await act(async () => (dialogs.cancel?.onCancel as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requestClose).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.invalidInput);
    expect(onReject.mock.calls[0][2]).toEqual({
      code: 'chain_disabled',
      status: 409,
      detail: '8453',
      retry: { kind: 'after-fix' },
      stored: false,
    });
  });

  const TIMED_OUT = () =>
    new RecoveryBackendError({
      code: 'timeout',
      status: null,
      detail: null,
      route: 'SUBMIT_ADMIN_BATCH',
      retry: { kind: 'soon', afterMs: 2_000 },
      stored: null,
    });

  it('sends the cancel again from Try again once a look finds it is not there yet, and answers once', async () => {
    cancelRecovery.mockRejectedValueOnce(TIMED_OUT()).mockResolvedValueOnce(RESULT);
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);

    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());
    expect(await failureText(dialogs.cancel)).toBe(
      'The cancel isn’t there yetA cancel can take a few minutes to reach the networks. If the request still isn’t cancelled after that, try again.Try again'
    );
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => ((dialogs.cancel?.failure as RecoveryFailureView).onRetry as () => void)());

    expect(cancelRecovery).toHaveBeenCalledTimes(2);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(RESULT);
    expect(dialogs.cancel?.failure).toBeFalsy();
  });

  it('says a cancel went through when a second look finds the request cancelled, signing nothing again', async () => {
    cancelRecovery.mockRejectedValue(TIMED_OUT());
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);
    // The first look gets no answer; by the second, every network reads the request cancelled.
    getCeremony.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      ...COLLECTING,
      chains: COLLECTING.chains.map((chain) => ({ ...chain, status: 'CANCELLED' })),
    });

    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());
    expect((dialogs.cancel?.failure as RecoveryFailureView).copy.check).toBe(true);

    await act(async () => ((dialogs.cancel?.failure as RecoveryFailureView).onCheck as () => void)());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(await failureText(dialogs.cancel)).toBe(
      'Your cancel went throughEvery network that had the request reads it as cancelled. Nothing more to do.'
    );
    expect(cancelRecovery).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();

    // Closing answers the app with the cancel found to have gone through, not the lost answer's error.
    await act(async () => (dialogs.cancel?.onOpenChange as (open: boolean) => void)(false));
    expect(onReject).not.toHaveBeenCalled();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith({
      door: 'relay',
      chains: [],
      networks: [{ chainId: 84532, status: 'cancel-requested' }],
    });
  });

  it('does not say a cancel went through while a network still holds the request, though the backend reads it cancelled', async () => {
    cancelRecovery.mockRejectedValue(TIMED_OUT());
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);
    getCeremony.mockResolvedValue({
      ...COLLECTING,
      chains: COLLECTING.chains.map((chain) => ({ ...chain, status: 'CANCELLED' })),
    });
    readRecoveryRequestNetworks.mockImplementationOnce(async (request: Ceremony) =>
      request.chains.map((chain) => ({ chainId: chain.chainId, pending: true, executeAt: null }))
    );

    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect((dialogs.cancel?.failure as RecoveryFailureView).copy.title).toBe('The cancel isn’t there yet');
    await act(async () => (dialogs.cancel?.onOpenChange as (open: boolean) => void)(false));
    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it('takes closing the window on the outcome as Done, answering nothing again', async () => {
    cancelRecovery.mockResolvedValue(RESULT);
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);
    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());
    expect(onApprove).toHaveBeenCalledTimes(1);

    await act(async () => (dialogs.cancel?.onOpenChange as (open: boolean) => void)(false));

    expect(scheduleClose).toHaveBeenCalled();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('answers a 4001 once when the owner closes the window before cancelling, and nothing while it stays open', async () => {
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);
    const openChange = dialogs.cancel?.onOpenChange as (open: boolean) => void;

    await act(async () => openChange(true));
    expect(onReject).not.toHaveBeenCalled();

    await act(async () => openChange(false));
    await act(async () => openChange(false));

    expect(cancelRecovery).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  it('goes back to the review when the passkey prompt is cancelled, and rejects with 4001 on close', async () => {
    cancelRecovery.mockRejectedValue(notAllowed());
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', PARAMS);

    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());

    // A dismissed prompt is no failure: nothing is said, and nothing is answered yet.
    expect(dialogs.cancel?.failure).toBeFalsy();
    expect(onReject).not.toHaveBeenCalled();
    await act(async () => (dialogs.cancel?.onCancel as () => void)());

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

  // The plan core signs for the config, read for the screen and handed back when the user confirms.
  beforeEach(() => {
    getRecoverySetupPlan.mockReset();
    getRecoverySetupPlan.mockImplementation(async (config: Parameters<typeof planRecoverySetup>[1]) =>
      planRecoverySetup(PLAN, config, [])
    );
  });

  it('answers once as soon as the change is relayed, keeps the outcome on screen, and Done closes', async () => {
    getRecoveryNetworks.mockResolvedValue(PLAN);
    setupRecovery.mockResolvedValue(RELAYED);
    await open(SDKRequestType.SETUP_RECOVERY, 'wallet_setupRecovery', PARAMS);

    await act(async () => (dialogs.setup?.onConfirm as () => void)());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(setupRecovery).toHaveBeenCalledTimes(1);
    expect(setupRecovery.mock.calls[0][1]).toEqual({ expected: dialogs.setup?.setupPlan });
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(RELAYED);
    expect(dialogs.setup?.result).toEqual(RELAYED);
    expect(scheduleClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.setup?.onDone as (r: unknown) => void)(RELAYED));
    expect(scheduleClose).toHaveBeenCalled();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('keeps a change the recovery service refused on screen, and answers it once on close with its data', async () => {
    getRecoveryNetworks.mockResolvedValue(PLAN);
    setupRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'quota_exceeded',
        status: 429,
        detail: 'workspace',
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'later' },
        stored: false,
      })
    );
    await open(SDKRequestType.SETUP_RECOVERY, 'wallet_setupRecovery', PARAMS);

    await act(async () => (dialogs.setup?.onConfirm as () => void)());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(await failureText(dialogs.setup)).toBe(
      'Today’s limit was reachedThis app has reached today’s limit for recovery requests. Nothing was changed. Try again tomorrow.Try again later'
    );
    expect(onReject).not.toHaveBeenCalled();
    expect(requestClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.setup?.onCancel as () => void)());
    await act(async () => (dialogs.setup?.onCancel as () => void)());
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requestClose).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.rpc.limitExceeded);
    expect(onReject.mock.calls[0][2]).toEqual({
      code: 'quota_exceeded',
      status: 429,
      detail: 'workspace',
      retry: { kind: 'later' },
      stored: false,
    });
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
  beforeEach(() => {
    sessionAccount.address = ACCOUNT;
  });

  it('answers as a rejection, once', async () => {
    await open(SDKRequestType.CANCEL_RECOVERY, 'wallet_cancelRecovery', [{ requestId: REQUEST_ID }]);

    await act(async () => (dialogs.cancel?.onCancel as () => void)());
    await act(async () => (dialogs.cancel?.onCancel as () => void)());

    expect(cancelRecovery).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][1]).toBe(standardErrorCodes.provider.userRejectedRequest);
  });
});

describe('the failure the app reads', () => {
  const ORIGIN = 'https://dapp.example';

  /** What the app reads in App-Specific mode: the dialog's error, serialized as JAWProvider rejects with it. */
  const appSpecific = (error: unknown) => serializeError(recoveryAppError(error));

  /**
   * An approval that fails inside the keys screen with `error`, closed, answered as page.tsx
   * answers an encrypted request (`createEncryptedErrorResponse` with the error's data), then read
   * by the SDK: decrypted, `result.error` thrown, and serialized as JAWProvider rejects with it.
   */
  async function fromKeysApproval(error: unknown) {
    const sdk = await generateKeyPair();
    await sessionManager.createSession({
      origin: ORIGIN,
      peerPublicKey: await exportKeyToHexString('public', sdk.publicKey),
    });
    const handler = new CryptoHandler();
    handler.setOrigin(ORIGIN);
    const sent: RPCResponseMessage[] = [];
    approveRecovery.mockRejectedValue(error);
    await open(SDKRequestType.APPROVE_RECOVERY, 'wallet_approveRecovery', [{ requestId: REQUEST_ID }], {
      onReject: async (message, code, data) => {
        sent.push(
          await handler.createEncryptedErrorResponse(
            'req-1' as MessageID,
            'corr-1',
            code ?? standardErrorCodes.provider.userRejectedRequest,
            message,
            data
          )
        );
      },
    });
    await act(async () => (dialogs.approve?.onApprove as (c: Ceremony) => Promise<void>)(COLLECTING));
    await act(async () => (dialogs.approve?.onCancel as () => void)());

    expect(sent).toHaveLength(1);
    const content = sent[0].content as { encrypted: Parameters<typeof decryptContent>[0] };
    const secret = await deriveSharedSecret(sdk.privateKey, await importKeyFromHexString('public', sent[0].sender));
    const { result } = (await decryptContent(content.encrypted, secret)) as RPCResponse;
    expect('error' in result).toBe(true);
    return serializeError((result as { error: unknown }).error);
  }

  /**
   * A start that fails inside the keys screen with `error`, closed, answered as a start sent as its
   * own handshake is (`buildHandshakeFailure` with the error's data), then read by the SDK: the
   * unencrypted `content.failure` thrown, and serialized as JAWProvider rejects with it.
   */
  async function fromKeysStart(error: unknown) {
    const sdk = await generateKeyPair();
    const request: RPCRequestMessage = {
      id: 'start-1-1-1-1' as MessageID,
      correlationId: 'corr-start',
      sender: await exportKeyToHexString('public', sdk.publicKey),
      content: {
        handshake: { method: 'wallet_startRecovery', params: [{ account: ACCOUNT }] },
        chain: { id: 84532, rpcUrl: 'https://rpc.example?api-key=test-key' },
      },
      timestamp: new Date(),
    };
    const sent: RPCResponseMessage[] = [];
    const pending = await startRecoveryHandshake({
      request,
      origin: ORIGIN,
      metadata: null,
      chain: { id: 84532, rpcUrl: 'https://rpc.example?api-key=test-key' },
      send: (message) => sent.push(message),
      refuse: (code, message, data) => sent.push(buildHandshakeFailure(request, code, message, data)),
      release: () => undefined,
    });
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(error);
    await open(SDKRequestType.START_RECOVERY, 'wallet_startRecovery', [{ account: ACCOUNT }], {
      onReject: pending.onReject,
    });
    await act(async () => (dialogs.start?.onStart as (a: Address, u: string) => Promise<void>)(ACCOUNT, 'alice.eth'));
    await act(async () => (dialogs.start?.onClose as () => void)());

    expect(sent).toHaveLength(1);
    expect('failure' in sent[0].content).toBe(true);
    return serializeError((sent[0].content as { failure: unknown }).failure);
  }

  const held = new RecoveryBackendError({
    code: 'quota_exceeded',
    status: 429,
    detail: 'account',
    route: 'APPROVE_CEREMONY',
    retry: { kind: 'later' },
    stored: true,
  });
  const paused = new RecoveryBackendError({
    code: 'chain_disabled',
    status: 409,
    detail: '8453',
    route: 'APPROVE_CEREMONY',
    retry: { kind: 'later' },
    stored: false,
  });
  const unanswered = new RecoveryBackendError({
    code: 'network',
    status: null,
    detail: null,
    route: 'APPROVE_CEREMONY',
    retry: { kind: 'soon', afterMs: 1_000 },
    stored: null,
  });

  it.each([
    ['an approval saved and held by a daily limit', held, 'already-approved-held'],
    ['recovery switched off on a network', paused, 'network-off'],
    ['an approval that got no answer', unanswered, 'no-connection'],
  ])('describes %s from the keys popup as the App-Specific dialog does', async (_, error, kind) => {
    const fromKeys = await fromKeysApproval(error);

    expect(describeRecoveryError(fromKeys)).toEqual(describeRecoveryError(appSpecific(error)));
    expect(describeRecoveryError(fromKeys).kind).toBe(kind);
    expect(fromKeys.code).toBe(appSpecific(error).code);
  });

  it('describes a start whose request opened without its passkey linked, from the keys popup as the dialog does', async () => {
    const error = new RecoveryPasskeyNotLinkedError(
      { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 'cred-new', publicKey: SUBJECT },
      new RecoveryBackendError({
        code: 'gateway',
        status: 503,
        detail: null,
        route: 'ADD_ACCOUNT_PASSKEY',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );

    const fromKeys = await fromKeysStart(error);

    expect(describeRecoveryError(fromKeys)).toEqual(describeRecoveryError(appSpecific(error)));
    expect(describeRecoveryError(fromKeys)).toMatchObject({
      kind: 'passkey-not-linked',
      requestId: REQUEST_ID,
      retry: { kind: 'soon', afterMs: 2_000 },
    });
  });

  it('describes a start refused because a network did not answer, from the keys popup as the dialog does', async () => {
    const error = new RecoveryBackendError({
      code: 'chain_unreachable',
      status: 502,
      detail: '8453,1',
      route: 'GET_RECOVERY_CONFIG',
      retry: { kind: 'soon', afterMs: 2_000 },
      stored: false,
    });

    const fromKeys = await fromKeysStart(error);

    expect(describeRecoveryError(fromKeys)).toEqual(describeRecoveryError(appSpecific(error)));
    expect(describeRecoveryError(fromKeys)).toMatchObject({ kind: 'network-down', chainIds: [8453, 1] });
  });
});
