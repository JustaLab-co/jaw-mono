// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

const send = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: { get: async () => ({ sendCalls: send, sendTransaction: send }), getAuthenticatedAddress: () => null },
    handleGetCapabilitiesRequest: async () => ({}),
  };
});

vi.mock('../hooks/useGasEstimation', () => ({
  useGasEstimation: () => ({
    gasFee: '0.0002',
    gasFeeLoading: false,
    gasEstimationError: '',
    tokenEstimates: [],
    estimatingTokenCosts: false,
    selectedFeeToken: null,
    setSelectedFeeToken: () => undefined,
    isPayingWithErc20: false,
    refetch: () => undefined,
    markFeeRefused: () => false,
  }),
}));
vi.mock('../hooks/useAssetPreview', () => ({
  useAssetPreview: () => ({ assetsOut: [], assetsIn: [], error: false, simulated: true }),
}));
vi.mock('../hooks/usePermissionExecution', () => ({
  usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
}));
let cancel: (refusal?: string) => void = () => undefined;
vi.mock('../components/TransactionDialog', () => ({
  TransactionDialog: ({ onCancel }: { onCancel: typeof cancel }) => {
    cancel = onCancel;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const REASON = 'This bridge mixes a real network and a test network: Base and Sepolia. Use networks of the same kind.';
const FROM = '0x1111111111111111111111111111111111111111';
const CALL = { to: '0x2222222222222222222222222222222222222222', data: '0x', value: '0x0' };
const requests = [
  ['wallet_sendCalls', { from: FROM, calls: [CALL], chainId: 8453 }],
  ['eth_sendTransaction', { from: FROM, chainId: 8453, ...CALL }],
] as const;

async function closeWith(refusal: string | undefined, type: string, data: object) {
  const handler = new ReactUIHandler();
  handler.init({ apiKey: 'test-key', defaultChainId: 8453 } as Parameters<typeof handler.init>[0]);
  let answer!: ReturnType<typeof handler.request>;
  await act(async () => {
    answer = handler.request({ id: 'req', type, data } as unknown as Parameters<typeof handler.request>[0]);
  });
  await act(async () => cancel(refusal));
  return answer;
}

describe('given a transaction the screen refuses', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it.each(requests)('when %s closes, then the app gets invalid parameters with the reason', async (type, data) => {
    const answer = await closeWith(REASON, type, data);
    expect(answer).toMatchObject({ approved: false, error: { code: -32602, message: REASON } });
  });

  it.each(requests)('when %s closes with no refusal, then the app gets a user rejection', async (type, data) => {
    const answer = await closeWith(undefined, type, data);
    expect(answer).toMatchObject({ approved: false, error: { code: 4001, message: 'User rejected the request' } });
  });
});
