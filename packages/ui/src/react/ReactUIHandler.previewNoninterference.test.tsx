// @vitest-environment jsdom
// The asset preview is display only. Whatever state it is in, both transaction wrappers hand the
// fee estimate the same inputs, so the fee selection cannot depend on it, and hand the dialog the
// same props apart from the ones it displays.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import fc from 'fast-check';

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: { get: async () => ({}) },
    handleGetCapabilitiesRequest: async () => ({}),
  };
});

let estimateInputs: unknown;
vi.mock('../hooks/useGasEstimation', () => ({
  useGasEstimation: (config: unknown) => {
    estimateInputs = config;
    return {
      gasFee: '',
      gasFeeLoading: false,
      gasEstimationError: '',
      tokenEstimates: [],
      estimatingTokenCosts: false,
      selectedFeeToken: null,
      setSelectedFeeToken: () => undefined,
      isPayingWithErc20: true,
      refetch: () => undefined,
      markFeeRefused: () => undefined,
    };
  },
}));

let preview: Record<string, unknown> = {};
vi.mock('../hooks/useAssetPreview', () => ({ useAssetPreview: () => preview }));
vi.mock('../hooks/usePermissionExecution', () => ({
  usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
}));

let dialogProps: Record<string, unknown> = {};
vi.mock('../components/TransactionDialog', () => ({
  TransactionDialog: (props: Record<string, unknown>) => {
    dialogProps = props;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

/** The dialog props that show the preview. Every other prop must not move with it. */
const DISPLAY_PROPS = ['assetsOut', 'assetsIn', 'assetPreviewError', 'assetPreviewSimulated', 'assetPreviewWillRevert'];

const FROM = '0x1111111111111111111111111111111111111111';
const TO = '0x2222222222222222222222222222222222222222';
const calls = (capabilities?: unknown) => ({
  id: 'req-calls',
  type: 'wallet_sendCalls',
  data: { from: FROM, chainId: 8453, calls: [{ to: TO, value: '0x0' }], capabilities },
});
const tx = { id: 'req-tx', type: 'eth_sendTransaction', data: { from: FROM, chainId: 8453, to: TO, value: '0x0' } };
const requests = [calls(), tx, calls({ permissions: { id: `0x${'1'.repeat(64)}` } })];

const delta = fc.record({
  address: fc.constantFrom(TO, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  symbol: fc.constant('USDC'),
  decimals: fc.constant(6),
  diff: fc.bigInt({ min: -(10n ** 12n), max: -1n }),
  direction: fc.constant('out'),
  amountFormatted: fc.constant('1'),
  isNative: fc.boolean(),
});
const previewState = fc.record({
  assetsOut: fc.array(delta, { maxLength: 2 }),
  assetsIn: fc.constant([]),
  error: fc.boolean(),
  simulated: fc.boolean(),
  willRevert: fc.boolean(),
});
const IDLE = { assetsOut: [], assetsIn: [], error: false, simulated: false, willRevert: false };

/** Props as comparable text: callbacks are recreated per render and carry no preview state. */
function snapshot(props: unknown, skip: string[] = []): string {
  return JSON.stringify(props, (key, value) => {
    if (skip.includes(key) || typeof value === 'function') return undefined;
    return typeof value === 'bigint' ? value.toString() : value;
  });
}

async function open(request: unknown, state: Record<string, unknown>) {
  preview = state;
  document.body.innerHTML = '';
  const handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 8453,
    paymasters: {},
  };
  await act(async () => {
    void handler
      .request(request as Parameters<InstanceType<typeof ReactUIHandler>['request']>[0])
      // eslint-disable-next-line ci-checks/no-swallowed-errors -- the request settles only when the user acts
      .catch(() => undefined);
  });
  return { estimate: snapshot(estimateInputs), dialog: snapshot(dialogProps, DISPLAY_PROPS) };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

describe('the asset preview never reaches the fee estimate or the dialog gates', () => {
  it('hands the same estimate inputs and dialog props whatever the preview says', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...requests), previewState, async (request, state) => {
        const idle = await open(request, IDLE);
        const shown = await open(request, state);
        expect(shown.estimate).toBe(idle.estimate);
        expect(shown.dialog).toBe(idle.dialog);
      }),
      { numRuns: 40 }
    );
  });
});
