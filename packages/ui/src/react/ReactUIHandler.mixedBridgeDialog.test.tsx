// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { hashStruct } from 'viem';
import { RELAY_USDC_DEPOSIT, RELAY_USDC_ORDER, SIGNER } from '../utils/bridgeCalls/fixtures';
import { ORDER_TYPES } from '../utils/bridgeCalls/relayOrder';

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
vi.mock('../hooks/useBridgeContracts', async () => {
  const { snapshotContracts } = await import('../utils/bridgeCalls/table');
  return { useBridgeContracts: () => ({ contracts: snapshotContracts(), settled: true }) };
});

const { ReactUIHandler } = await import('./ReactUIHandler');
type Handler = InstanceType<typeof ReactUIHandler>;

const REASON = 'This bridge mixes a real network and a test network: Base and Sepolia. Use networks of the same kind.';

/** The Relay deposit of the quote with this order, whose hash is its id. */
const relayDeposit = (orderData: typeof RELAY_USDC_ORDER) => {
  const id = hashStruct({ types: ORDER_TYPES, primaryType: 'Order', data: orderData as never });
  return {
    call: {
      to: RELAY_USDC_DEPOSIT.to,
      value: RELAY_USDC_DEPOSIT.value,
      data: (RELAY_USDC_DEPOSIT.data ?? '').slice(0, -64) + id.slice(2),
    },
    capabilities: {
      jawRelayOrder: { optional: true, orderData },
      paymasterService: { url: 'https://paymaster.test' },
    },
  };
};
const VALID = relayDeposit(RELAY_USDC_ORDER);
const MIXED = relayDeposit({ ...RELAY_USDC_ORDER, output: { ...RELAY_USDC_ORDER.output, chainId: 'sepolia' } });

const requests = [
  [
    'wallet_sendCalls',
    ({ call, capabilities }: typeof VALID) => ({ from: SIGNER, chainId: 8453, calls: [call], capabilities }),
  ],
  [
    'eth_sendTransaction',
    ({ call, capabilities }: typeof VALID) => ({ from: SIGNER, chainId: 8453, ...call, capabilities }),
  ],
] as const;

const button = (name: string) =>
  [...document.querySelectorAll('button')].filter((b) => b.textContent === name).at(-1) as HTMLButtonElement;
const shown = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));

let handler: Handler;
async function ask(type: string, data: object) {
  let answer!: ReturnType<Handler['request']>;
  await act(async () => {
    answer = handler.request({ id: type, type, data } as unknown as Parameters<Handler['request']>[0]);
  });
  return { answer };
}

describe('given a Relay order in the request of an app', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = () => undefined;
        unobserve = () => undefined;
        disconnect = () => undefined;
      }
    );
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    handler = new ReactUIHandler();
    handler.init({ apiKey: 'test-key', defaultChainId: 8453 } as Parameters<Handler['init']>[0]);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    document.body.innerHTML = '';
  });

  it.each(requests)('when %s bridges to a test network, then it cannot be confirmed', async (type, data) => {
    const { answer } = await ask(type, data(MIXED));
    await act(async () => shown(REASON));
    expect(button('Confirm').disabled).toBe(true);
    await act(async () => button('Confirm').click());
    await act(async () => button('Cancel').click());
    expect(await answer).toMatchObject({ approved: false, error: { code: -32602, message: REASON } });
    expect(send).not.toHaveBeenCalled();
  });

  it.each(requests)('when %s bridges to a real network, then its terms show and it can go', async (type, data) => {
    const { answer } = await ask(type, data(VALID));
    await act(async () => shown('You get on Arbitrum'));
    expect(document.body.textContent).toContain('≥ 9.7764');
    expect(button('Confirm').disabled).toBe(false);
    await act(async () => button('Cancel').click());
    expect(await answer).toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('when a valid request follows a refused one, then it is not refused', async () => {
    const [type, data] = requests[0];
    const first = await ask(type, data(MIXED));
    await act(async () => shown(REASON));
    await act(async () => button('Cancel').click());
    await first.answer;
    await ask(type, data(VALID));
    await act(async () => shown('You get on Arbitrum'));
    expect(document.body.textContent).not.toContain(REASON);
    expect(button('Confirm').disabled).toBe(false);
    await act(async () => button('Cancel').click());
  });
});
