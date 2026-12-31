// @vitest-environment jsdom
// What the send and permission screens hand their dialog while the token a request names is read and
// priced. The dialogs, the estimate and the token read are stand-ins, so each state can be held.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JAW_PAYMASTER_URL, type Chain } from '@jaw.id/core';
import { FEE_TOKEN_UNREAD_ERROR } from '@jaw.id/ui';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const EURC = '0x4444444444444444444444444444444444444444';
const USDC = '0x5555555555555555555555555555555555555555';

type DialogProps = {
  feeTokens: { address: string }[];
  gasFeeLoading: boolean;
  gasEstimationError: string;
  onRetryEstimation: () => void;
};
let dialog: DialogProps | undefined;
let estimate: {
  gasFeeLoading: boolean;
  estimatingTokenCosts: boolean;
  isPayingWithErc20: boolean;
  gasEstimationError: string;
};
const refetch = vi.fn();
let accountLoading: boolean;
/** The reads of a named token, in order, each settled by the test. */
let reads: { token: string; account: string; answer: () => Promise<void>; fail: () => Promise<void> }[];

vi.mock('@jaw.id/ui', async (importActual) => {
  const show = (props: DialogProps) => {
    dialog = props;
    return null;
  };
  return {
    ...(await importActual<typeof import('@jaw.id/ui')>()),
    TransactionDialog: show,
    PermissionDialog: show,
    useAssetPreview: () => ({}),
    usePermissionExecution: () => ({}),
    useGasEstimation: () => ({
      gasFee: '',
      tokenEstimates: [],
      selectedFeeToken: null,
      setSelectedFeeToken: () => undefined,
      refetch,
      markFeeRefused: () => false,
      ...estimate,
    }),
  };
});
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  handleGetCapabilitiesRequest: async () => ({}),
}));
vi.mock('../hooks', () => ({
  useSessionAccount: () => ({ account: {}, isLoading: accountLoading, walletAddress: ACCOUNT }),
}));
vi.mock('../lib/named-fee-token', async (importActual) => ({
  ...(await importActual<typeof import('../lib/named-fee-token')>()),
  loadNamedFeeToken: (token: string, account: string) =>
    new Promise((resolve, reject) =>
      reads.push({
        token,
        account,
        answer: () => act(async () => resolve([{ address: token }])),
        fail: () => act(async () => reject(new Error('offline'))),
      })
    ),
}));

const { PermissionModal } = await import('./PermissionModal');
const { TransactionModal } = await import('./TransactionModal');

const naming = (token: string) =>
  ({ id: 8453, paymaster: { url: `${JAW_PAYMASTER_URL}?chainId=8453`, context: { token } } }) as unknown as Chain;
const PLAIN = { id: 8453 } as Chain;
const callbacks = { apiKey: 'test-key', onSuccess: () => undefined, onError: () => undefined };

const send = (chain: Chain, from = ACCOUNT) => (
  <TransactionModal
    transactionRequest={
      { method: 'wallet_sendCalls', transactions: [{ to: OTHER, chainId: 8453 }], chainId: 8453, from } as never
    }
    chain={chain}
    {...callbacks}
  />
);
const grant = (chain: Chain, address = ACCOUNT) => (
  <PermissionModal
    permissionRequest={
      {
        method: 'wallet_grantPermissions',
        params: [
          {
            address,
            chainId: '0x2105',
            expiry: 4_000_000_000,
            spender: OTHER,
            permissions: { spends: [], calls: [{ target: OTHER, selector: '0xa9059cbb' }] },
          },
        ],
      } as never
    }
    chain={chain}
    origin="https://dapp.test"
    {...callbacks}
  />
);

let root: Root;
const render = (screen: React.ReactElement) => act(async () => root.render(screen));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  dialog = undefined;
  estimate = { gasFeeLoading: false, estimatingTokenCosts: false, isPayingWithErc20: false, gasEstimationError: '' };
  refetch.mockClear();
  accountLoading = false;
  reads = [];
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([
  ['send', send],
  ['grant', grant],
])('%s', (_name, screen) => {
  it('is loading while the named token is read', async () => {
    await render(screen(naming(EURC)));
    expect(dialog).toMatchObject({ gasFeeLoading: true, feeTokens: [] });

    await reads[0].answer();
    expect(dialog).toMatchObject({ gasFeeLoading: false, feeTokens: [{ address: EURC }] });
  });

  it('is loading while the named token is priced, until it is the one that pays', async () => {
    estimate.estimatingTokenCosts = true;
    await render(screen(naming(EURC)));
    await reads[0].answer();
    expect(dialog!.gasFeeLoading).toBe(true);

    estimate.isPayingWithErc20 = true;
    await render(screen(naming(EURC)));
    expect(dialog!.gasFeeLoading).toBe(false);
  });

  it('is not loading for the price of a token the request does not name', async () => {
    estimate.estimatingTokenCosts = true;
    await render(screen(PLAIN));
    expect(dialog!.gasFeeLoading).toBe(false);
  });

  it('is loading while the fee itself is estimated', async () => {
    estimate.gasFeeLoading = true;
    await render(screen(PLAIN));
    expect(dialog!.gasFeeLoading).toBe(true);
  });

  it('says the named token could not be read only once the read failed', async () => {
    await render(screen(naming(EURC)));
    expect(dialog!.gasEstimationError).not.toBe(FEE_TOKEN_UNREAD_ERROR);

    await reads[0].fail();
    expect(dialog).toMatchObject({ gasFeeLoading: false, gasEstimationError: FEE_TOKEN_UNREAD_ERROR });
  });

  it('says the estimate failed when the token was read and does not pay', async () => {
    await render(screen(naming(EURC)));
    await reads[0].answer();
    expect(dialog!.gasEstimationError).toBe('Failed to estimate gas');

    estimate.isPayingWithErc20 = true;
    await render(screen(naming(EURC)));
    expect(dialog!.gasEstimationError).toBe('');
  });

  it('shows the error of the estimate, and none of its own, when no token is named', async () => {
    await render(screen(PLAIN));
    expect(dialog).toMatchObject({ feeTokens: [], gasEstimationError: '' });

    estimate.gasEstimationError = 'Insufficient funds';
    await render(screen(PLAIN));
    expect(dialog!.gasEstimationError).toBe('Insufficient funds');
  });

  it('keeps the error of the estimate when the named token was read', async () => {
    estimate.gasEstimationError = 'Insufficient funds';
    await render(screen(naming(EURC)));
    await reads[0].answer();
    expect(dialog!.gasEstimationError).toBe('Insufficient funds');
  });

  it('Retry reads the token again when it could not be read, and estimates again otherwise', async () => {
    await render(screen(naming(EURC)));
    for (const attempt of [0, 1]) {
      await reads[attempt].fail();
      await act(async () => dialog!.onRetryEstimation());
      expect(reads).toHaveLength(attempt + 2);
    }
    expect(refetch).not.toHaveBeenCalled();

    await reads[2].answer();
    await act(async () => dialog!.onRetryEstimation());
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(reads).toHaveLength(3);
  });

  it('shows the token named last, whatever the order of the answers', async () => {
    await render(screen(naming(EURC)));
    await render(screen(naming(USDC)));
    expect(reads.map((r) => r.token)).toEqual([EURC, USDC]);

    await reads[1].answer();
    await reads[0].answer();
    expect(dialog!.feeTokens).toEqual([{ address: USDC }]);
  });

  it('reads the balance of the account the request names, and again when it changes', async () => {
    const chain = naming(EURC);
    await render(screen(chain));
    await render(screen(chain, OTHER));
    expect(reads.map((r) => r.account)).toEqual([ACCOUNT, OTHER]);
  });
});

it('send: is loading while the account loads', async () => {
  accountLoading = true;
  await render(send(PLAIN));
  expect(dialog!.gasFeeLoading).toBe(true);
});

it('both screens open with no request', async () => {
  await render(<TransactionModal chain={naming(EURC)} {...callbacks} />);
  expect(reads.map((r) => r.account)).toEqual([ACCOUNT]);
  await render(<PermissionModal chain={naming(EURC)} origin="" {...callbacks} />);
  expect(reads.map((r) => r.account)).toEqual([ACCOUNT, ACCOUNT]);
});
