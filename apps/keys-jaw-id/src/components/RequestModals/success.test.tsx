// @vitest-environment jsdom
// A delivered transaction or permission ends like a delivered signature: the dApp gets the answer
// first, then the page holds the success tick (finishDeliveredFlow) and the modal shows it. Each
// screen is stubbed so the test drives it through its props.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';

import { SDKRequestType } from '../../lib/sdk-types';
import type { PendingRequest } from '../../utils/types';
import type { TransactionRequestData } from '../TransactionModal';

const CONNECTED = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({
    account: { address: CONNECTED, getSmartAccountFor: async () => ({}) },
    isLoading: false,
    error: null,
    walletAddress: CONNECTED,
    isAuthenticated: true,
  }),
}));

type ScreenProps = {
  onSuccess: (result: unknown) => Promise<void>;
  isSuccess?: boolean;
};
let screen: ScreenProps | null = null;
function capture(name: string) {
  return function Screen(props: ScreenProps) {
    screen = props;
    return <div data-screen={name} />;
  };
}
vi.mock('../TransactionModal', () => ({ TransactionModal: capture('transaction') }));
vi.mock('../PermissionModal', () => ({ PermissionModal: capture('permission') }));

const { RequestModals } = await import('./index');

const ORIGIN = 'https://app.example';
const CHAIN = { id: 8453, rpcUrl: 'https://rpc.example' };

function request(type: SDKRequestType, method: string, params: unknown[]): PendingRequest {
  return {
    origin: ORIGIN,
    type,
    requestId: 'req-1',
    correlationId: 'corr-1',
    metadata: { appName: 'Example App' } as PendingRequest['metadata'],
    method,
    params,
    chain: CHAIN,
    onApprove: vi.fn(async () => undefined),
    onReject: vi.fn(async () => undefined),
  };
}

const TX: TransactionRequestData = {
  method: 'wallet_sendCalls',
  transactions: [{ to: CONNECTED, value: '0', chainId: CHAIN.id }],
  chainId: CHAIN.id,
};

const ZERO_ID = `0x${'0'.repeat(64)}`;

const cases = [
  ['a transaction', request(SDKRequestType.SEND_TRANSACTION, 'wallet_sendCalls', [{ calls: [] }]), TX, { id: '0x1' }],
  [
    'a permission grant',
    request(SDKRequestType.GRANT_PERMISSIONS, 'wallet_grantPermissions', [{ spender: CONNECTED }]),
    null,
    { permissionId: '0x2' },
  ],
] as const;

/** A revoke shows no tick: core does not report whether it reverted, so it closes as before. */
const REVOKE = [
  'a permission revoke',
  request(SDKRequestType.REVOKE_PERMISSIONS, 'wallet_revokePermissions', [{ id: '0x3' }]),
  null,
  { success: true },
] as const;

let root: Root;
let container: HTMLDivElement;

async function open(pendingRequest: PendingRequest, txData: TransactionRequestData | null, signDelivered = false) {
  const page = {
    setPhase: vi.fn(),
    scheduleClose: vi.fn(),
    finishDeliveredFlow: vi.fn(),
    setError: vi.fn(),
    communicator: { requestClose: vi.fn() },
  };
  await act(async () => {
    root.render(
      <RequestModals
        pendingRequest={pendingRequest}
        communicator={page.communicator as never}
        apiKey="test-key"
        currentOrigin={ORIGIN}
        txData={txData}
        setPhase={page.setPhase}
        setError={page.setError}
        scheduleClose={page.scheduleClose}
        finishDeliveredFlow={page.finishDeliveredFlow}
        closeDelayMs={300}
        signDelivered={signDelivered}
        connectedAccount={{ address: CONNECTED, name: null }}
      />
    );
  });
  return page;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  screen = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RequestModals success tick', () => {
  it.each(cases)(
    'after %s is delivered, holds the tick instead of closing at once',
    async (_n, pending, tx, result) => {
      const page = await open(pending, tx);

      await act(() => screen!.onSuccess(result));

      expect(pending.onApprove).toHaveBeenCalledTimes(1);
      // The page shows the tick only while this request is still the one on screen.
      expect(page.finishDeliveredFlow).toHaveBeenCalledExactlyOnceWith(pending.requestId);
      expect(page.scheduleClose).not.toHaveBeenCalled();
      // 'done' renders no screen, which is what blanked the dialog before it closed.
      expect(page.setPhase).not.toHaveBeenCalledWith('done');
    }
  );

  it.each(cases)('answers the dApp before holding the tick for %s', async (_n, pending, tx, result) => {
    const page = await open(pending, tx);
    const order: string[] = [];
    vi.mocked(pending.onApprove).mockImplementation(async () => void order.push('answered'));
    page.finishDeliveredFlow.mockImplementation(() => void order.push('tick'));

    await act(() => screen!.onSuccess(result));

    expect(order).toEqual(['answered', 'tick']);
  });

  it.each(cases)('shows no tick for %s when the answer cannot be delivered', async (_n, pending, tx, result) => {
    vi.mocked(pending.onApprove).mockRejectedValue(new Error('dApp gone'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const page = await open(pending, tx);

    await act(() => screen!.onSuccess(result));

    expect(page.finishDeliveredFlow).not.toHaveBeenCalled();
    expect(page.setPhase).toHaveBeenCalledWith('failed');
  });

  it.each([
    [cases[0], 'Failed to send transaction'],
    [cases[1], 'Failed to grant permission'],
    [REVOKE, 'Failed to revoke permission'],
  ] as const)('says what failed when %s cannot be delivered for a reason that is not an Error', async (c, message) => {
    const [, pending, tx, result] = c;
    vi.mocked(pending.onApprove).mockRejectedValue('channel closed');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const page = await open(pending, tx);

    await act(() => screen!.onSuccess(result));

    expect(page.setError).toHaveBeenCalledWith(message);
    expect(page.finishDeliveredFlow).not.toHaveBeenCalled();
  });

  it.each([
    ['wallet_sendCalls', { id: '0x1', chainId: CHAIN.id }, { id: '0x1', chainId: CHAIN.id }],
    ['wallet_sendCalls', { chainId: CHAIN.id }, { id: ZERO_ID, chainId: CHAIN.id }],
    ['eth_sendTransaction', { hash: '0xabc' }, '0xabc'],
    ['eth_sendTransaction', {}, ZERO_ID],
  ] as const)('answers %s with what the send returned, before the tick (%o)', async (method, result, answer) => {
    const pending = request(SDKRequestType.SEND_TRANSACTION, method, [{}]);
    const page = await open(pending, { ...TX, method });

    await act(() => screen!.onSuccess(result));

    expect(pending.onApprove).toHaveBeenCalledWith(answer);
    expect(page.finishDeliveredFlow).toHaveBeenCalledTimes(1);
  });

  it.each(cases)('hands the page tick to the screen for %s', async (_n, pending, tx) => {
    await open(pending, tx, true);

    expect(screen?.isSuccess).toBe(true);
  });

  // A green tick on a revoke that reverted would tell the user the spender is cut off when it is
  // not, and core returns without reading whether it did. So a revoke closes as before.
  it('closes a delivered revoke at once, with no tick', async () => {
    const [, , tx, result] = REVOKE;
    const pending = request(SDKRequestType.REVOKE_PERMISSIONS, 'wallet_revokePermissions', [{ id: '0x3' }]);
    const page = await open(pending, tx, true);
    expect(screen?.isSuccess).toBeFalsy();

    await act(() => screen!.onSuccess(result));

    expect(pending.onApprove).toHaveBeenCalledTimes(1);
    expect(page.finishDeliveredFlow).not.toHaveBeenCalled();
    expect(page.setPhase).toHaveBeenCalledWith('done');
    expect(page.scheduleClose).toHaveBeenCalledWith(300);
  });
});
