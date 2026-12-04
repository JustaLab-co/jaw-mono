// @vitest-environment jsdom
// A request names the account it is for. The popup signs with the passkey the app connected with,
// so a request for an account that passkey can't sign for is refused before its screen opens,
// instead of opening a screen that can only fail. Each screen is stubbed: what is under test is
// which one the popup shows and what the app is told.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { standardErrors } from '@jaw.id/core';
import { createSiweMessage } from 'viem/siwe';

import { SDKRequestType } from '../../lib/sdk-types';
import type { PendingRequest } from '../../utils/types';
import type { TransactionRequestData } from '../TransactionModal';

/** The account the app connected with: passkey B's own. */
const CONNECTED = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
/** An account passkey B doesn't own. */
const NOT_OWNED = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
/** Another account passkey B is an owner of. */
const CO_OWNED = '0xcccccccccccccccccccccccccccccccccccccccc';

const world = {
  owned: new Set<string>(),
  offline: false,
  restoreFailed: false,
  /** Restoring the app's passkey never finishes, as on a slow network. */
  restoreHangs: false,
  /** Core's owner lookup never answers, as on a slow network. */
  checkHangs: false,
  /** Core's owner lookup answers once this settles. */
  checkWaitsFor: null as Promise<void> | null,
  /** How often the popup read the app's session, and asked core about an account. */
  sessionReads: 0,
  ownerChecks: 0,
  /** The connected account's name, if it has one. */
  connectedName: 'bee.justan.id' as string | null,
};

/** Passkey B restored for this app, resolving other accounts the way core does. */
const sessionAccount = {
  address: CONNECTED,
  getSmartAccountFor: async (address?: string) => {
    world.ownerChecks++;
    if (world.checkHangs) await new Promise(() => undefined);
    if (world.checkWaitsFor) await world.checkWaitsFor;
    if (world.offline) throw new Error('fetch failed');
    if (!address || world.owned.has(address.toLowerCase())) return {};
    throw standardErrors.rpc.invalidParams(`Signer is not an owner on account ${address}`);
  },
};

vi.mock('../../hooks', () => ({
  useSessionAccount: () => {
    world.sessionReads++;
    return {
      account: world.restoreFailed || world.restoreHangs ? null : sessionAccount,
      isLoading: world.restoreHangs,
      error: world.restoreFailed ? new Error('restore failed') : null,
      walletAddress: CONNECTED,
      isAuthenticated: true,
    };
  },
}));

vi.mock('../TransactionModal', () => ({ TransactionModal: () => <div data-screen="transaction" /> }));
vi.mock('../PermissionModal', () => ({ PermissionModal: () => <div data-screen="permission" /> }));
vi.mock('../SignatureModal', () => ({ SignatureModal: () => <div data-screen="signature" /> }));
vi.mock('../SiweModal', () => ({ SiweModal: () => <div data-screen="siwe" /> }));
vi.mock('../Eip712Modal', () => ({ Eip712Modal: () => <div data-screen="typed-data" /> }));
type PrivacyModalProps = {
  requestOrigin: string;
  params: unknown;
  onSuccess: (account: Record<string, string>) => Promise<void> | void;
  onError: (error: Error, code?: number) => Promise<void> | void;
};
let privacyProps: PrivacyModalProps | null = null;
vi.mock('../PrivacyAccountModal', () => ({
  PrivacyAccountModal: (props: PrivacyModalProps) => {
    privacyProps = props;
    return <div data-screen="privacy-account" />;
  },
}));

type SpendModalProps = {
  kind: 'transfer' | 'withdraw';
  requestOrigin: string;
  params: unknown;
  onSuccess: (result: Record<string, string>) => Promise<void> | void;
  onError: (error: Error, code?: number) => Promise<void> | void;
};
let spendProps: SpendModalProps | null = null;
vi.mock('../PrivateSpendModal', () => ({
  PrivateSpendModal: (props: SpendModalProps) => {
    spendProps = props;
    return <div data-screen={`private-${props.kind}`} />;
  },
}));

const { RequestModals } = await import('./index');

const ORIGIN = 'https://app.example';
const CHAIN = { id: 8453, rpcUrl: 'https://rpc.example' };

let root: Root;
let container: HTMLDivElement;

function sendFrom(from: string | undefined, method: TransactionRequestData['method'] = 'wallet_sendCalls') {
  const pendingRequest: PendingRequest = {
    origin: ORIGIN,
    type: SDKRequestType.SEND_TRANSACTION,
    requestId: 'req-1',
    correlationId: 'corr-1',
    metadata: { appName: 'Example App' } as PendingRequest['metadata'],
    method,
    params: [{ from, calls: [{ to: NOT_OWNED, value: '0x0' }] }],
    chain: CHAIN,
    onApprove: vi.fn(async () => undefined),
    onReject: vi.fn(async () => undefined),
  };
  const txData: TransactionRequestData = {
    method,
    transactions: [{ to: NOT_OWNED, value: '0', chainId: CHAIN.id }],
    chainId: CHAIN.id,
    from: from as `0x${string}` | undefined,
  };
  return { pendingRequest, txData };
}

async function open({
  pendingRequest,
  txData,
}: {
  pendingRequest: PendingRequest;
  txData: TransactionRequestData | null;
}) {
  const communicator = { requestClose: vi.fn() };
  await act(async () => {
    root.render(
      <RequestModals
        pendingRequest={pendingRequest}
        communicator={communicator as never}
        apiKey="test-key"
        currentOrigin={ORIGIN}
        txData={txData}
        setPhase={vi.fn()}
        setError={vi.fn()}
        scheduleClose={vi.fn()}
        finishDeliveredFlow={vi.fn()}
        closeDelayMs={0}
        signDelivered={false}
        connectedAccount={{ address: CONNECTED, name: world.connectedName }}
      />
    );
  });
  // The ownership check is async.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return { communicator };
}

const screenShown = (name: string) => container.querySelector(`[data-screen="${name}"]`) !== null;
/** The placeholder shown while the account is checked. */
const waiting = () => container.querySelector('[data-slot="skeleton"]') !== null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  world.owned = new Set([CONNECTED, CO_OWNED]);
  world.offline = false;
  world.restoreFailed = false;
  world.restoreHangs = false;
  world.checkHangs = false;
  world.checkWaitsFor = null;
  world.sessionReads = 0;
  world.ownerChecks = 0;
  world.connectedName = 'bee.justan.id';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function click(label: string) {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
  if (!button) throw new Error(`No "${label}" button`);
  return act(async () => button.click());
}

describe.each(['wallet_sendCalls', 'eth_sendTransaction'] as const)('RequestModals %s', (method) => {
  it('refuses a send for an account the connected passkey cannot sign for, instead of opening a send screen that can only fail', async () => {
    await open(sendFrom(NOT_OWNED, method));

    expect(screenShown('transaction')).toBe(false);
    expect(container.textContent).toContain('This request is for 0xaaaa...aaaa');
    expect(container.textContent).toContain('Example App is connected as bee.justan.id');
  });

  // -32602 is what core answers in app-specific mode when the passkey can't sign for the account.
  // Not 4100: the SDK disconnects on 4100 from the popup, and the app's connection is fine.
  it('rejects the request as invalid params when the refusal is closed, and closes', async () => {
    const request = sendFrom(NOT_OWNED, method);
    const { communicator } = await open(request);

    await click('Close');

    expect(request.pendingRequest.onReject).toHaveBeenCalledWith(expect.stringContaining(NOT_OWNED), -32602);
    expect(request.pendingRequest.onApprove).not.toHaveBeenCalled();
    expect(communicator.requestClose).toHaveBeenCalledTimes(1);
  });

  it('opens the send screen for the connected account', async () => {
    await open(sendFrom(CONNECTED, method));
    expect(screenShown('transaction')).toBe(true);
  });

  it('opens the send screen for another account the connected passkey owns', async () => {
    await open(sendFrom(CO_OWNED, method));
    expect(screenShown('transaction')).toBe(true);
  });

  it('opens the send screen when the request names no account', async () => {
    await open(sendFrom(undefined, method));
    expect(screenShown('transaction')).toBe(true);
  });

  it('opens the send screen as before when the check itself fails, so a network error is not read as the wrong account', async () => {
    world.offline = true;
    await open(sendFrom(NOT_OWNED, method));
    expect(screenShown('transaction')).toBe(true);
    expect(container.textContent).not.toContain('This request is for');
  });
});

/** A request of `type` for `address`, shaped the way the SDK sends it. */
function requestFor(type: SDKRequestType, method: string, params: unknown[]) {
  const pendingRequest: PendingRequest = {
    origin: ORIGIN,
    type,
    requestId: `req-${method}`,
    correlationId: 'corr-1',
    metadata: { appName: 'Example App' } as PendingRequest['metadata'],
    method,
    params,
    chain: CHAIN,
    onApprove: vi.fn(async () => undefined),
    onReject: vi.fn(async () => undefined),
  };
  return { pendingRequest, txData: null };
}

const PERMISSIONS = [
  {
    name: 'wallet_grantPermissions',
    screen: 'permission',
    request: (address: string) =>
      requestFor(SDKRequestType.GRANT_PERMISSIONS, 'wallet_grantPermissions', [
        {
          address,
          spender: '0x2222222222222222222222222222222222222222',
          expiry: 2_000_000_000,
          permissions: { calls: [], spends: [] },
          chainId: '0x2105',
        },
      ]),
  },
  {
    name: 'wallet_revokePermissions',
    screen: 'permission',
    request: (address: string) =>
      requestFor(SDKRequestType.REVOKE_PERMISSIONS, 'wallet_revokePermissions', [
        { id: `0x${'ab'.repeat(32)}`, address },
      ]),
  },
];

const TYPED_DATA = {
  domain: { name: 'Example', version: '1', chainId: 8453 },
  types: { Mail: [{ name: 'contents', type: 'string' }] },
  primaryType: 'Mail',
  message: { contents: 'Hello' },
};

const SIGNS = [
  {
    name: 'personal_sign',
    screen: 'signature',
    request: (address: string) => requestFor(SDKRequestType.SIGN_MESSAGE, 'personal_sign', ['0x48656c6c6f', address]),
  },
  {
    name: 'wallet_sign 0x45',
    screen: 'signature',
    request: (address: string) =>
      requestFor(SDKRequestType.SIGN_MESSAGE, 'wallet_sign', [
        { request: { type: '0x45', data: { message: 'Hello' } }, address },
      ]),
  },
  {
    name: 'personal_sign with a SIWE message',
    screen: 'siwe',
    request: (address: string) =>
      requestFor(SDKRequestType.SIGN_MESSAGE, 'personal_sign', [
        createSiweMessage({
          address: address as `0x${string}`,
          chainId: CHAIN.id,
          domain: 'app.example',
          nonce: 'abcdefgh12',
          uri: ORIGIN,
          version: '1',
        }),
        address,
      ]),
  },
  {
    name: 'wallet_sign 0x45 with a SIWE message',
    screen: 'siwe',
    request: (address: string) =>
      requestFor(SDKRequestType.SIGN_MESSAGE, 'wallet_sign', [
        {
          request: {
            type: '0x45',
            data: {
              message: createSiweMessage({
                address: address as `0x${string}`,
                chainId: CHAIN.id,
                domain: 'app.example',
                nonce: 'abcdefgh12',
                uri: ORIGIN,
                version: '1',
              }),
            },
          },
          address,
        },
      ]),
  },
  {
    name: 'eth_signTypedData_v4',
    screen: 'typed-data',
    request: (address: string) =>
      requestFor(SDKRequestType.SIGN_TYPED_DATA, 'eth_signTypedData_v4', [address, JSON.stringify(TYPED_DATA)]),
  },
  {
    name: 'wallet_sign 0x01',
    screen: 'typed-data',
    request: (address: string) =>
      requestFor(SDKRequestType.SIGN_TYPED_DATA, 'wallet_sign', [
        { request: { type: '0x01', data: TYPED_DATA }, address },
      ]),
  },
];

describe.each([...PERMISSIONS, ...SIGNS])('RequestModals $name', ({ screen, request }) => {
  it('refuses it for an account the connected passkey cannot sign for', async () => {
    const opened = request(NOT_OWNED);
    const { communicator } = await open(opened);

    expect(screenShown(screen)).toBe(false);
    expect(container.textContent).toContain('This request is for 0xaaaa...aaaa');

    await click('Close');
    expect(opened.pendingRequest.onReject).toHaveBeenCalledWith(expect.stringContaining(NOT_OWNED), -32602);
    expect(communicator.requestClose).toHaveBeenCalledTimes(1);
  });

  it('opens its screen for the connected account and for one the passkey co-owns', async () => {
    await open(request(CONNECTED));
    expect(screenShown(screen)).toBe(true);

    await open(request(CO_OWNED));
    expect(screenShown(screen)).toBe(true);
  });
});

describe('RequestModals with a request that names no account', () => {
  it.each([SIGNS[1], PERMISSIONS[0]])('opens $name for the connected account', async ({ screen, request }) => {
    await open(request(undefined as unknown as string));
    expect(screenShown(screen)).toBe(true);
  });
});

describe('RequestModals when the connected passkey cannot be restored', () => {
  it('opens the screen as before, which reports the failure itself', async () => {
    world.restoreFailed = true;
    await open(sendFrom(NOT_OWNED));
    expect(screenShown('transaction')).toBe(true);
    expect(container.textContent).not.toContain('This request is for');
  });
});

describe('RequestModals refusing a request for an account the connected passkey cannot sign for', () => {
  it('names the connected account by its address when it has no name', async () => {
    world.connectedName = null;
    await open(sendFrom(NOT_OWNED));
    expect(container.textContent).toContain('Example App is connected as 0xbbbb...bbbb');
  });

  it('shows neither the screen nor the refusal while the check is still running', async () => {
    world.checkHangs = true;
    await open(sendFrom(NOT_OWNED));
    expect(waiting()).toBe(true);
    expect(screenShown('transaction')).toBe(false);
    expect(container.textContent).not.toContain('This request is for');
  });
});

describe('RequestModals with a request for the connected account', () => {
  it.each([
    ['as the session holds it', CONNECTED],
    ['in a different case', CONNECTED.toUpperCase().replace('0X', '0x')],
  ])('opens the screen without reading the session or asking core, %s', async (_, from) => {
    await open(sendFrom(from));
    expect(screenShown('transaction')).toBe(true);
    expect(world.sessionReads).toBe(0);
    expect(world.ownerChecks).toBe(0);
  });
});

describe('RequestModals when the ownership check takes too long', () => {
  it.each([
    ['the owner check', 'checkHangs'],
    ['restoring the passkey', 'restoreHangs'],
  ] as const)(
    'opens the screen after 8 seconds when %s hangs, as when the check fails, so the person can still reject it',
    async (_, hang) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      world[hang] = true;
      await open(sendFrom(NOT_OWNED));

      await act(async () => vi.advanceTimersByTimeAsync(7_900));
      expect(waiting()).toBe(true);
      expect(screenShown('transaction')).toBe(false);

      await act(async () => vi.advanceTimersByTimeAsync(100));
      expect(screenShown('transaction')).toBe(true);
      expect(container.textContent).not.toContain('This request is for');
    }
  );

  it('keeps the screen open when a refusal arrives after it opened', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer!: () => void;
    world.checkWaitsFor = new Promise((resolve) => (answer = resolve));
    await open(sendFrom(NOT_OWNED));
    await act(async () => vi.advanceTimersByTimeAsync(8_000));
    expect(screenShown('transaction')).toBe(true);

    await act(async () => answer());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(screenShown('transaction')).toBe(true);
    expect(container.textContent).not.toContain('This request is for');
  });
});

describe('RequestModals when the next request arrives in the same popup', () => {
  it('checks the new request rather than reusing the verdict on the last one', async () => {
    await open(sendFrom(CO_OWNED));
    expect(screenShown('transaction')).toBe(true);

    world.checkHangs = true;
    const next = sendFrom(NOT_OWNED);
    next.pendingRequest.requestId = 'req-2';
    await open(next);
    expect(waiting()).toBe(true);
    expect(screenShown('transaction')).toBe(false);
  });
});

describe('RequestModals wallet_getPrivacyAccount', () => {
  // Shape only: what the modal returns is tested where it is built.
  const ACCOUNT_VIEW = { protocol: 'privacy-pools/v1', viewingKey: `0x${'07'.repeat(32)}` };

  async function openDerive(onApprove = vi.fn(async () => undefined)) {
    privacyProps = null;
    const { pendingRequest } = requestFor(SDKRequestType.GET_PRIVACY_ACCOUNT, 'wallet_getPrivacyAccount', []);
    pendingRequest.onApprove = onApprove;
    const communicator = { requestClose: vi.fn() };
    const finishDeliveredFlow = vi.fn();
    const setPhase = vi.fn();
    const setError = vi.fn();
    await act(async () => {
      root.render(
        <RequestModals
          pendingRequest={pendingRequest}
          communicator={communicator as never}
          apiKey="test-key"
          currentOrigin={ORIGIN}
          txData={null}
          setPhase={setPhase}
          setError={setError}
          scheduleClose={vi.fn()}
          finishDeliveredFlow={finishDeliveredFlow}
          closeDelayMs={0}
          signDelivered={false}
          connectedAccount={{ address: CONNECTED, name: world.connectedName }}
        />
      );
    });
    return { pendingRequest, communicator, finishDeliveredFlow, setPhase, setError };
  }

  it('hands the modal the verified origin and the raw params, which it checks itself', async () => {
    await openDerive();
    expect(screenShown('privacy-account')).toBe(true);
    expect(privacyProps?.requestOrigin).toBe(ORIGIN);
    expect(privacyProps?.params).toEqual([]);
  });

  it('sends the account view back and finishes the flow on approval', async () => {
    const opened = await openDerive();
    await act(async () => privacyProps?.onSuccess(ACCOUNT_VIEW));
    expect(opened.pendingRequest.onApprove).toHaveBeenCalledWith(ACCOUNT_VIEW);
    expect(opened.finishDeliveredFlow).toHaveBeenCalledTimes(1);
    expect(opened.pendingRequest.onReject).not.toHaveBeenCalled();
  });

  it('reports a failed delivery instead of finishing', async () => {
    const opened = await openDerive(
      vi.fn(async () => {
        throw new Error('channel closed');
      })
    );
    await act(async () => privacyProps?.onSuccess(ACCOUNT_VIEW));
    expect(opened.setError).toHaveBeenCalledWith('channel closed');
    expect(opened.setPhase).toHaveBeenLastCalledWith('failed');
    expect(opened.finishDeliveredFlow).not.toHaveBeenCalled();
  });

  it('rejects with the code the modal gives and closes', async () => {
    const opened = await openDerive();
    await act(async () => privacyProps?.onError(new Error('not available to this page'), 4100));
    expect(opened.pendingRequest.onReject).toHaveBeenCalledWith('not available to this page', 4100);
    expect(opened.communicator.requestClose).toHaveBeenCalledTimes(1);
    expect(opened.pendingRequest.onApprove).not.toHaveBeenCalled();
  });

  it('rejects as the user declining when the modal gives no code', async () => {
    const opened = await openDerive();
    await act(async () => privacyProps?.onError(new Error('User rejected the request')));
    expect(opened.pendingRequest.onReject).toHaveBeenCalledWith('User rejected the request', 4001);
    expect(opened.communicator.requestClose).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  [SDKRequestType.PRIVATE_TRANSFER, 'wallet_privateTransfer', 'transfer'],
  [SDKRequestType.PRIVATE_WITHDRAW, 'wallet_privateWithdraw', 'withdraw'],
] as const)('RequestModals %s', (type, method, kind) => {
  const PARAMS = [{ token: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', amount: '0x1', to: CONNECTED }];
  const RESULT = { transactionHash: `0x${'01'.repeat(32)}`, fee: '0x64' };

  async function openSpend(onApprove = vi.fn(async () => undefined)) {
    spendProps = null;
    const { pendingRequest } = requestFor(type, method, PARAMS);
    pendingRequest.onApprove = onApprove;
    const communicator = { requestClose: vi.fn() };
    const finishDeliveredFlow = vi.fn();
    const setPhase = vi.fn();
    const setError = vi.fn();
    await act(async () => {
      root.render(
        <RequestModals
          pendingRequest={pendingRequest}
          communicator={communicator as never}
          apiKey="test-key"
          currentOrigin={ORIGIN}
          txData={null}
          setPhase={setPhase}
          setError={setError}
          scheduleClose={vi.fn()}
          finishDeliveredFlow={finishDeliveredFlow}
          closeDelayMs={0}
          signDelivered={false}
          connectedAccount={{ address: CONNECTED, name: world.connectedName }}
        />
      );
    });
    return { pendingRequest, communicator, finishDeliveredFlow, setPhase, setError };
  }

  it('opens the payment screen with the verified origin and the raw params', async () => {
    await openSpend();
    expect(screenShown(`private-${kind}`)).toBe(true);
    expect(spendProps?.kind).toBe(kind);
    expect(spendProps?.requestOrigin).toBe(ORIGIN);
    expect(spendProps?.params).toEqual(PARAMS);
  });

  it('sends the transaction hash and fee back and finishes the flow', async () => {
    const opened = await openSpend();
    await act(async () => spendProps?.onSuccess(RESULT));
    expect(opened.pendingRequest.onApprove).toHaveBeenCalledWith(RESULT);
    expect(opened.finishDeliveredFlow).toHaveBeenCalledTimes(1);
  });

  it('reports a failed delivery instead of finishing', async () => {
    const opened = await openSpend(
      vi.fn(async () => {
        throw new Error('channel closed');
      })
    );
    await act(async () => spendProps?.onSuccess(RESULT));
    expect(opened.setError).toHaveBeenCalledWith('channel closed');
    expect(opened.setPhase).toHaveBeenLastCalledWith('failed');
  });

  it('rejects with the code the modal gives, or as declined, and closes', async () => {
    const opened = await openSpend();
    await act(async () => spendProps?.onError(new Error('not registered'), 4100));
    expect(opened.pendingRequest.onReject).toHaveBeenCalledWith('not registered', 4100);
    await act(async () => spendProps?.onError(new Error('User rejected the request')));
    expect(opened.pendingRequest.onReject).toHaveBeenLastCalledWith('User rejected the request', 4001);
    expect(opened.communicator.requestClose).toHaveBeenCalledTimes(2);
  });
});
