// @vitest-environment jsdom
// The owner's cancel in keys, with the SDK's own cancel screen rendered for real: every network of
// the request is listed as the cancel will treat it, read with the key the cancel is signed with,
// and the cancel signed is the one of the request on screen. The reads a cancel makes before it
// signs (the request, the manager per network, the config, the key's ownership) are the network,
// stubbed here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, type ReactNode } from 'react';
import {
  Account,
  RecoveryBackendError,
  RecoveryNetworkCancelError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  buildCancelRecoveryRequestCall,
  computeRequestId,
  standardErrorCodes,
  type Ceremony,
  type CeremonyChain,
  type RecoveryChainConfig,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import { recoveryAnswer } from '../../lib/recovery-error';

const getCeremony = vi.fn();
const readRecoveryRequestNetworks = vi.fn();
const readRecoveryRequest = vi.fn();
const getRecoveryConfig = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getCeremony: (...args: unknown[]) => getCeremony(...args),
  readRecoveryRequestNetworks: (...args: unknown[]) => readRecoveryRequestNetworks(...args),
  readRecoveryRequest: (...args: unknown[]) => readRecoveryRequest(...args),
  getRecoveryConfig: (...args: unknown[]) => getRecoveryConfig(...args),
}));

/** Which keys own the account, by network. */
const owners = new Map<number, Hex[]>();
vi.mock('../../../../../packages/ui/src/utils/publicClient', () => ({
  getJawPublicClient: (chainId: number) => ({
    readContract: async ({ args }: { args: [Hex] }) =>
      (owners.get(chainId) ?? []).some((key) => key.toLowerCase() === args[0].toLowerCase()),
  }),
}));
vi.mock('../../../../../packages/ui/src/components/ShellDialog', () => ({
  ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const cancelRecovery = vi.fn();
const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
/** The key the session's account signs with. */
const SESSION_KEY = `0x${'cc'.repeat(64)}` as Hex;
/** Another passkey of the account, an owner everywhere. */
const OTHER_KEY = `0x${'dd'.repeat(64)}` as Hex;
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({ account: { address: ACCOUNT, cancelRecovery }, isLoading: false, error: null }),
  useAuth: () => ({ publicKey: SESSION_KEY, credentialId: 'session-credential' }),
}));

const { RecoveryCancelModal } = await import('./index');

const HOUR = 3_600_000;
const SUBJECT = `0x04a1${'00'.repeat(60)}77c2` as Hex;
const SALT = `0x${'01'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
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
  threshold: 1,
  recoveries: [],
});

/** The request waiting out its delay on Base and Ethereum. */
const REQUEST: Ceremony = {
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: SUBJECT,
  salt: SALT,
  expiry: new Date(Date.now() + 20 * 24 * HOUR).toISOString(),
  createdAt: new Date().toISOString(),
  configChainId: 8453,
  threshold: 1,
  collected: 1,
  guardians: [
    {
      recoveryId: `0x${'11'.repeat(32)}`,
      provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
      commitment: `0x${'11'.repeat(64)}`,
      delay: 172_800,
      recognized: true,
      approvedAt: new Date().toISOString(),
    },
  ],
  chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'REQUESTED', DUE)],
};

let root: Root;
let container: HTMLDivElement;
let onCancelled: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;

async function open(params: unknown = [{ requestId: REQUEST_ID }]) {
  await act(async () =>
    root.render(
      <RecoveryCancelModal
        params={params}
        chain={{ id: 8453, rpcUrl: 'https://rpc.example?api-key=test-key' }}
        apiKey="test-key"
        origin="https://dapp.example"
        appName="Dapp"
        onCancelled={onCancelled}
        onDone={vi.fn()}
        onError={onError}
      />
    )
  );
  // The request lands, then the review's reads.
  for (let round = 0; round < 3; round++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return container.textContent ?? '';
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  vi.clearAllMocks();
  getCeremony.mockResolvedValue(REQUEST);
  readRecoveryRequestNetworks.mockImplementation(async (request: Ceremony) =>
    request.chains.map((entry) => ({ chainId: entry.chainId, pending: true, executeAt: DUE }))
  );
  getRecoveryConfig.mockResolvedValue({ chains: [on(8453), on(1)] });
  // The account's networks a request doesn't list hold nothing.
  readRecoveryRequest.mockImplementation(async (_requestId: Hex, chainId: number) => ({
    chainId,
    pending: false,
    executeAt: null,
  }));
  // The session's key owns the account on Base only; the account's other passkey everywhere.
  owners.clear();
  owners.set(8453, [SESSION_KEY, OTHER_KEY]);
  owners.set(1, [OTHER_KEY]);
  onCancelled = vi.fn();
  onError = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('the cancel review in keys', () => {
  it('lists a network where the signing key is no owner as left out, and one where it is as included', async () => {
    const text = await open();

    expect(text).toContain('BaseIncluded');
    expect(text).toContain('EthereumThis passkey isn’t an owner hereNot included');
    expect(text).not.toContain('EthereumIncluded');
    // The request can still complete there, and the screen says so in red.
    expect(text).toContain('This request can still complete on Ethereum after');
  });

  it('signs the cancel of the request on screen, once, and answers with the outcome', async () => {
    const result = {
      door: 'relay',
      batchId: `0x${'bb'.repeat(32)}`,
      chains: [],
      networks: [
        { chainId: 8453, status: 'cancel-requested' },
        { chainId: 1, status: 'skipped', reason: 'not-owner' },
      ],
    };
    cancelRecovery.mockResolvedValue(result);
    await open();

    await act(async () => {
      button('Cancel recovery')?.click();
      button('Cancel recovery')?.click();
    });

    expect(cancelRecovery).toHaveBeenCalledTimes(1);
    expect(cancelRecovery).toHaveBeenCalledWith(REQUEST_ID);
    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(onCancelled).toHaveBeenCalledWith(result);
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps a cancel the recovery service refused on screen in plain words, and answers it once on close', async () => {
    cancelRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'cancel_already_queued',
        status: 409,
        detail: `0x${'bb'.repeat(32)}`,
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'no' },
        stored: false,
      })
    );
    await open();

    await act(async () => button('Cancel recovery')?.click());

    const text = container.textContent ?? '';
    expect(text).toContain('A cancel is already on its way');
    expect(text).toContain('Nothing new was sent. The earlier cancel is still going out to the networks.');
    // The batch id and the code stay out of the words.
    expect(text).not.toContain('bbbb');
    // Nothing is offered that would send a second one.
    expect(button('Cancel recovery')?.disabled).toBe(true);
    expect(button('Try again')).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();

    await act(async () => button('Not now')?.click());
    await act(async () => button('Not now')?.click());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(recoveryAnswer(onError.mock.calls[0][0])).toMatchObject({
      code: standardErrorCodes.rpc.internal,
      data: { code: 'cancel_already_queued', status: 409, retry: { kind: 'no' }, stored: false },
    });
  });

  it('names the network a manager holds the request on before it offers a cancel, though the backend leaves it out', async () => {
    getCeremony.mockResolvedValue({ ...REQUEST, chains: [chain(8453, 'NOT_INCLUDED')] });
    cancelRecovery.mockResolvedValue({ door: 'relay', batchId: `0x${'bb'.repeat(32)}`, chains: [], networks: [] });
    const text = await open();

    expect(text).not.toContain('No network is listed for it');
    expect(text).toContain('BaseIncluded');
    await act(async () => button('Cancel recovery')?.click());
    expect(cancelRecovery).toHaveBeenCalledWith(REQUEST_ID);
  });

  it('offers no cancel while the review lists no network of the request', async () => {
    getCeremony.mockResolvedValue({ ...REQUEST, chains: [chain(8453, 'NOT_INCLUDED')] });
    readRecoveryRequestNetworks.mockImplementation(async (request: Ceremony) =>
      request.chains.map((entry) => ({ chainId: entry.chainId, pending: null, executeAt: null }))
    );
    const text = await open();

    expect(text).toContain('No network is listed for it.');
    expect(button('Cancel recovery')?.disabled).toBe(true);
    await act(async () => button('Cancel recovery')?.click());
    expect(cancelRecovery).not.toHaveBeenCalled();
  });

  it('shows a request that is not the one its id names as unverified, with nothing to cancel', async () => {
    getCeremony.mockResolvedValue({ ...REQUEST, salt: `0x${'02'.repeat(32)}` });
    const text = await open();

    expect(text).toContain('This request couldn’t be verified');
    expect(button('Cancel recovery')?.disabled).toBe(true);
  });

  it('says a request for another account is only that account’s owner’s to cancel, and answers core’s -32602 once on close', async () => {
    const other: Address = '0x8313000000000000000000000000000000031fF0';
    const otherId = computeRequestId(other, SUBJECT, SALT);
    getCeremony.mockResolvedValue({ ...REQUEST, account: other, requestId: otherId });
    const text = await open([{ requestId: otherId }]);

    expect(text).toContain('This request is for another account');
    expect(text).toContain('Only that account’s owner can cancel it.');
    expect(text).not.toContain('If it wasn’t you');
    expect(button('Cancel recovery')).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();

    await act(async () => button('Close')?.click());
    await act(async () => button('Close')?.click());

    expect(cancelRecovery).not.toHaveBeenCalled();
    expect(onCancelled).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(recoveryAnswer(onError.mock.calls[0][0])).toEqual({
      code: standardErrorCodes.rpc.invalidParams,
      message: `Recovery request ${otherId} is not for this account`,
    });
  });

  it('refuses a request id that is not 32 bytes with -32602, once, before anything shows', async () => {
    const text = await open([{ requestId: '0x1234' }]);

    expect(text).toBe('');
    expect(getCeremony).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(recoveryAnswer(onError.mock.calls[0][0]).code).toBe(standardErrorCodes.rpc.invalidParams);
  });

  it('says a cancel whose answer never arrived went through when every network that had the request reads it cancelled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cancelRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    await open();
    // Read again after the cancel: cancelled on both networks, and no manager holds it any more.
    getCeremony.mockResolvedValue({ ...REQUEST, chains: [chain(8453, 'CANCELLED'), chain(1, 'CANCELLED')] });
    readRecoveryRequestNetworks.mockImplementation(async (request: Ceremony) =>
      request.chains.map((entry) => ({ chainId: entry.chainId, pending: false, executeAt: null }))
    );

    await act(async () => button('Cancel recovery')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const text = container.textContent ?? '';
    expect(text).toContain('Your cancel went through');
    expect(text).toContain('Every network that had the request reads it as cancelled. Nothing more to do.');
    // Looked for, not signed again.
    expect(cancelRecovery).toHaveBeenCalledTimes(1);
    expect(onCancelled).not.toHaveBeenCalled();

    // Closing answers the app with the cancel that went through, not the error its answer was lost to.
    await act(async () => button('Not now')?.click());
    expect(onError).not.toHaveBeenCalled();
    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(onCancelled).toHaveBeenCalledWith({
      door: 'relay',
      chains: [],
      networks: [
        { chainId: 8453, status: 'cancel-requested' },
        { chainId: 1, status: 'cancel-requested' },
      ],
    });
  });

  // The backend's word alone is not the chain's: a manager that still holds the request lets it
  // complete there.
  it('does not take a cancel as gone through while a network still holds the request, whatever the backend says', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cancelRecovery.mockRejectedValue(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    await open();
    getCeremony.mockResolvedValue({ ...REQUEST, chains: [chain(8453, 'CANCELLED'), chain(1, 'CANCELLED')] });
    readRecoveryRequestNetworks.mockImplementation(async (request: Ceremony) =>
      request.chains.map((entry) => ({ chainId: entry.chainId, pending: entry.chainId === 1, executeAt: null }))
    );

    await act(async () => button('Cancel recovery')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const text = container.textContent ?? '';
    expect(text).toContain('The cancel isn’t there yet');
    expect(text).not.toContain('Your cancel went through');
    await act(async () => button('Not now')?.click());
    expect(onCancelled).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('cancelling with a transaction in keys, where the relay can’t reach the request', () => {
  const cancelRecoveryOnNetwork = vi.fn();
  const listOwners = vi.fn();
  const calculateGasCost = vi.fn();
  const TX = `0x${'ee'.repeat(32)}` as Hex;
  const PAUSED_ON_ETHEREUM = { ...REQUEST, chains: [chain(8453, 'REQUESTED', DUE), chain(1, 'DISABLED', DUE)] };
  /** The session passkey's account on Ethereum. */
  const restoreOnEthereum = () =>
    vi.spyOn(Account, 'restore').mockResolvedValue({
      address: ACCOUNT,
      cancelRecoveryOnNetwork,
      listOwners,
      calculateGasCost,
    } as unknown as Account);

  beforeEach(() => {
    cancelRecoveryOnNetwork.mockReset();
    // The request's new passkey owns the account nowhere: the recovery has not completed.
    listOwners.mockReset().mockResolvedValue([{ index: 0, ownerBytes: OTHER_KEY, kind: 'other' }]);
    calculateGasCost.mockReset().mockResolvedValue('0.0004');
  });

  it('cancels on a paused network with the session passkey’s account there, and answers the app with it', async () => {
    getCeremony.mockResolvedValue(PAUSED_ON_ETHEREUM);
    cancelRecoveryOnNetwork.mockResolvedValue({ chainId: 1, transactionHash: TX, gone: true });
    const restore = restoreOnEthereum();
    const text = await open();
    expect(text).toContain('This is a transaction on Ethereum with a network fee.');

    await act(async () => button('Cancel on Ethereum with a transaction')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(restore).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 1, apiKey: 'test-key' }),
      'session-credential',
      SESSION_KEY
    );
    expect(cancelRecoveryOnNetwork).toHaveBeenCalledWith(REQUEST_ID);
    expect(cancelRecovery).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Cancelled on Ethereum. The request can no longer complete there.');
    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(onCancelled).toHaveBeenCalledWith({
      door: 'relay',
      chains: [],
      networks: [
        { chainId: 8453, status: 'cancel-requested' },
        { chainId: 1, status: 'cancel-requested' },
      ],
    });
    restore.mockRestore();
  });

  it('keeps a transaction that failed on screen in plain words, answering nothing, and offers to send it again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    getCeremony.mockResolvedValue(PAUSED_ON_ETHEREUM);
    cancelRecoveryOnNetwork.mockRejectedValue(new Error('execution reverted'));
    const restore = restoreOnEthereum();
    await open();

    await act(async () => button('Cancel on Ethereum with a transaction')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const text = container.textContent ?? '';
    expect(text).toContain('The cancel may not have gone through on Ethereum.');
    expect(text).toContain('Something went wrong');
    expect(text).not.toContain('execution reverted');
    expect(text).not.toContain('Cancelled on Ethereum');
    expect(button('Cancel on Ethereum with a transaction')?.disabled).toBe(false);
    expect(onCancelled).not.toHaveBeenCalled();

    await act(async () => button('Cancel on Ethereum with a transaction')?.click());
    expect(cancelRecoveryOnNetwork).toHaveBeenCalledTimes(2);
    restore.mockRestore();
  });

  it('never says cancelled while the manager there still holds the request, answers the app nothing, and offers to send it again', async () => {
    getCeremony.mockResolvedValue(PAUSED_ON_ETHEREUM);
    cancelRecoveryOnNetwork.mockResolvedValue({ chainId: 1, transactionHash: TX, gone: false });
    const restore = restoreOnEthereum();
    await open();

    await act(async () => button('Cancel on Ethereum with a transaction')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const text = container.textContent ?? '';
    expect(text).toContain(
      'The transaction went through, but the request is still open on Ethereum. Try again to cancel it there.'
    );
    expect(text).not.toContain('Cancelled on Ethereum');
    expect(button('Cancel on Ethereum with a transaction')?.disabled).toBe(false);
    expect(onCancelled).not.toHaveBeenCalled();
    restore.mockRestore();
  });

  it('says the transaction reverted, and that the recovery already completed there once its new passkey owns the account', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    getCeremony.mockResolvedValue(PAUSED_ON_ETHEREUM);
    cancelRecoveryOnNetwork.mockRejectedValue(new RecoveryNetworkCancelError(REQUEST_ID, 1, TX));
    const restore = restoreOnEthereum();
    await open();

    await act(async () => button('Cancel on Ethereum with a transaction')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).toContain(
      'The cancel didn’t go through on Ethereum. The request is still open there. Try again to cancel it there.'
    );

    listOwners.mockResolvedValue([{ index: 4, ownerBytes: SUBJECT.toUpperCase().replace('0X', '0x'), kind: 'other' }]);
    await act(async () => button('Cancel on Ethereum with a transaction')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const text = container.textContent ?? '';
    expect(text).toContain(
      'The recovery already completed on Ethereum. Its new passkey is an owner of this account there.'
    );
    expect(text).not.toContain('Cancelled on Ethereum');
    expect(button('Cancel on Ethereum with a transaction')).toBeUndefined();
    expect(onCancelled).not.toHaveBeenCalled();
    restore.mockRestore();
  });

  it('shows the network fee of the transaction, estimated with the account on that network', async () => {
    getCeremony.mockResolvedValue(PAUSED_ON_ETHEREUM);
    const restore = restoreOnEthereum();
    const text = await open();

    expect(calculateGasCost).toHaveBeenCalledWith([buildCancelRecoveryRequestCall(REQUEST_ID)]);
    expect(text).toContain('Network fee');
    expect(text).toContain('0.0004 ETH');
    restore.mockRestore();
  });
});
