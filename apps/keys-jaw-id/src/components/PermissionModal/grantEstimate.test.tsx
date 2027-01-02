// @vitest-environment jsdom
// The network fee on the grant screen has to be the fee of the transaction the owner signs. The
// account and its grant are real here, only the bundler and the node are faked, so the calls the
// screen estimated are compared with the ones that were sent.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { Account } from '@jaw.id/core';

type Call = { to: string; value?: bigint; data?: string };

const OWNER = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const CALL_RULES = '0xc2aca3D292Ef9d322bf82DdC79db16399B6F1c7d';
const MANAGER = '0xf1b40E3D5701C04d86F7828f0EB367B9C90901D8';
/** transfer(address,uint256) with the spender as the only recipient: the rule of the fee permission. */
const TO_SPENDER = `0xa9059cbb000001${'0'.repeat(24)}${SPENDER.slice(2)}`;

let estimated: Call[] = [];
let sent: Call[] = [];

vi.mock('../../../../../packages/core/src/account/smartAccount', async (importActual) => ({
  ...(await importActual<typeof import('../../../../../packages/core/src/account/smartAccount')>()),
  createSmartAccount: async () => ({ address: OWNER, getAddress: async () => OWNER }),
}));
vi.mock('viem/account-abstraction', async (importActual) => ({
  ...(await importActual<typeof import('viem/account-abstraction')>()),
  createBundlerClient: () => ({
    sendUserOperation: async ({ calls }: { calls: Call[] }) => {
      sent = calls;
      throw new Error('stopped at the send');
    },
  }),
}));
vi.mock('../../../../../packages/core/src/api/rest', () => ({ restCall: async () => ({}) }));
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  handleGetCapabilitiesRequest: async () => ({}),
}));

let confirm: (() => void) | undefined;
vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
  PermissionDialog: (props: { onConfirm?: () => void }) => {
    confirm = props.onConfirm;
    return null;
  },
  useGasEstimation: ({ transactionCalls }: { transactionCalls: Call[] }) => {
    estimated = transactionCalls;
    return {
      gasFee: '',
      gasFeeLoading: false,
      gasEstimationError: '',
      tokenEstimates: [],
      estimatingTokenCosts: false,
      selectedFeeToken: null,
      setSelectedFeeToken: () => undefined,
      isPayingWithErc20: false,
      refetch: () => undefined,
      markFeeRefused: () => false,
    };
  },
}));
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({ account, isLoading: false, walletAddress: OWNER }),
}));

const { PermissionModal } = await import('./index');

/** A node where every contract has code and every balance is 1,000 USDC, and a paymaster that takes USDC. */
async function node(_url: unknown, init?: RequestInit) {
  const { id, method } = JSON.parse(String(init?.body));
  const word = `0x${(1_000_000_000).toString(16).padStart(64, '0')}`;
  const answers: Record<string, unknown> = {
    eth_getCode: '0x6080',
    jaw_getTokenQuotes: { quotes: [{ token: USDC, postOpGas: '0x1', exchangeRate: '0x1', paymaster: USDC }] },
  };
  const result = answers[method] ?? word;
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    headers: { 'content-type': 'application/json' },
  });
}

let account: Account;
let root: Root;

/** Opens the grant screen and confirms it. */
async function grant(permissions: object, capabilities: object) {
  const params = [{ expiry: 1_900_000_000, spender: SPENDER, permissions, capabilities }];
  await act(async () => {
    root.render(
      <PermissionModal
        permissionRequest={{ method: 'wallet_grantPermissions', params } as never}
        chain={{ id: 84532, rpcUrl: 'https://rpc.example' }}
        apiKey="test-key"
        onSuccess={vi.fn()}
        onError={vi.fn()}
      />
    );
  });
  await act(async () => confirm?.());
  await vi.waitFor(() => expect(sent).not.toEqual([]));
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The salt and the start of a permission are made again at the send, so both are held still.
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.stubGlobal('fetch', node);
  account = await Account.fromLocalAccount({ chainId: 84532, apiKey: 'test-key' }, { address: OWNER } as never);
  vi.spyOn(account, 'quoteSpenderPrefund').mockResolvedValue({
    kind: 'transfer',
    token: USDC,
    spender: SPENDER,
    amount: 6_000n,
  });
  estimated = [];
  sent = [];
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PLAIN = { target: USDC, functionSignature: 'transfer(address,uint256)' };
const FEES = { feeRefill: { monthlyLimit: '1000000' } };
const FIRST_DEPOSIT = { prefundSpender: true };

describe('PermissionModal and the fee of a grant', () => {
  it.each([
    ['a plain grant', PLAIN, {}, [MANAGER]],
    ['a first deposit', PLAIN, FIRST_DEPOSIT, [USDC, MANAGER]],
    ['a rule', { ...PLAIN, rule: TO_SPENDER }, {}, [CALL_RULES, MANAGER]],
    ['network fees', PLAIN, FEES, [CALL_RULES, MANAGER, MANAGER]],
    ['network fees and a first deposit', PLAIN, { ...FEES, ...FIRST_DEPOSIT }, [USDC, CALL_RULES, MANAGER, MANAGER]],
    ['network fees with a rule both share', { ...PLAIN, rule: TO_SPENDER }, FEES, [CALL_RULES, MANAGER, MANAGER]],
  ])('estimates the calls it sends for %s', async (_, call, capabilities, targets) => {
    await grant({ calls: [call], spends: [{ token: USDC, allowance: '500000000', unit: 'day' }] }, capabilities);

    expect(sent.map(({ to }) => to)).toEqual(targets);
    // The send writes out a value of zero.
    expect(estimated.map((each) => ({ value: 0n, ...each }))).toEqual(sent);
  });
});
