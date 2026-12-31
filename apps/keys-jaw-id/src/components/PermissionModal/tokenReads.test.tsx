// @vitest-environment jsdom
// The real permission screen over two servers: the JAW node and the rpc url in the request. The
// token's name, its decimals and the fee token balances shown are the ones the JAW node answers.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  multicall3Abi,
  pad,
  toFunctionSelector,
  toHex,
  type Hex,
} from 'viem';
import { JAW_RPC_URL, type Chain } from '@jaw.id/core';

const OWNER = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const OTHER_TOKEN = '0x4444444444444444444444444444444444444444';
const FEE_TOKEN = '0x5555555555555555555555555555555555555555';
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const APP_RPC = 'https://rpc.app.example/?api-key=app-key';
const BASE_SEPOLIA = 84532;
const UNKNOWN_CHAIN = 999_999;

const { PermissionDialog } = vi.hoisted(() => ({ PermissionDialog: vi.fn() }));
vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  PermissionDialog.mockImplementation(actual.PermissionDialog);
  return { ...actual, PermissionDialog };
});

let feeToken: object = { supported: false };
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  handleGetCapabilitiesRequest: async () => ({ [toHex(BASE_SEPOLIA)]: { feeToken } }),
}));

const account = vi.hoisted(() => ({
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 84532 }),
}));
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({ account, isLoading: false, walletAddress: OWNER }),
}));

const { PermissionModal } = await import('./index');

type Node = { decimals: bigint; symbol: string; balance: bigint; coin?: bigint };
const APP_NODE: Node = { decimals: 18n, symbol: 'APPNAME', balance: 9_000_000n };
let jawNode: Node | 'down';
/** The eth_call requests the JAW node got that read a token's name or decimals. */
let tokenReads: string[];

const GET_ETH_BALANCE = toFunctionSelector('getEthBalance(address)');

function answerCall(node: Node, data: Hex): Hex {
  if (data.startsWith(GET_ETH_BALANCE)) return pad(toHex(node.coin ?? 0n));
  const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
  if (functionName === 'decimals') return pad(toHex(node.decimals));
  if (functionName === 'symbol') return encodeAbiParameters([{ type: 'string' }], [node.symbol]);
  if (functionName === 'balanceOf') return pad(toHex(node.balance));
  throw new Error(`unexpected read ${functionName}`);
}

function answerEthCall(node: Node, data: Hex): Hex {
  if (!data.startsWith('0x82ad56cb')) return answerCall(node, data);
  const { args } = decodeFunctionData({ abi: multicall3Abi, data });
  const [calls] = args as unknown as [Array<{ callData: Hex }>];
  return encodeFunctionResult({
    abi: multicall3Abi,
    functionName: 'aggregate3',
    result: calls.map(({ callData }) => ({ success: true, returnData: answerCall(node, callData) })),
  });
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const isJaw = url.startsWith(`${JAW_RPC_URL}?`);
  const node = isJaw ? jawNode : url.startsWith('https://rpc.app.example') ? APP_NODE : 'down';
  if (node === 'down') return new Response('unavailable', { status: 400 });

  const { id, method, params } = JSON.parse(String(init?.body));
  if (method !== 'eth_call') throw new Error(`unexpected method ${method}`);
  const { data } = params[0];
  if (isJaw && data.includes('313ce567')) tokenReads.push(url);
  return Response.json({ jsonrpc: '2.0', id, result: answerEthCall(node, data) });
}

let root: Root;
let container: HTMLDivElement;

type Extra = { calls?: object[]; swapDestination?: string };

/** Opens a grant and returns what the screen says once its reads have settled. */
async function openGrant(
  tokens: string[],
  chainId: number | undefined = BASE_SEPOLIA,
  apiKey = `key-${Math.random()}`,
  rpcUrl = APP_RPC,
  { calls = [], swapDestination }: Extra = {}
) {
  const request = {
    method: 'wallet_grantPermissions' as const,
    params: [
      {
        expiry: 2_000_000_000,
        spender: SPENDER,
        permissions: { spends: tokens.map((token) => ({ token, allowance: '5000000', unit: 'day' })), calls },
        ...(swapDestination && { capabilities: { swapDestination } }),
      },
    ],
  };
  await act(async () => {
    root.render(
      <PermissionModal permissionRequest={request as never} chain={{ id: chainId, rpcUrl } as Chain} apiKey={apiKey} />
    );
  });
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(PermissionDialog.mock.lastCall?.[0]).toMatchObject({ isLoadingTokenInfo: false, feeTokensLoading: false });
  });
  return document.body.textContent ?? '';
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', fakeFetch);
  jawNode = { decimals: 6n, symbol: 'JAWNAME', balance: 7_000_000n };
  feeToken = { supported: false };
  tokenReads = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('PermissionModal token reads', () => {
  it('shows the name and the decimals the JAW node answers', async () => {
    const screen = await openGrant([TOKEN]);

    expect(screen).toContain('JAWNAME');
    expect(screen).not.toContain('APPNAME');
    expect(screen).not.toContain('decimals unknown');
    expect(PermissionDialog.mock.lastCall?.[0].spends[0]).toMatchObject({ amount: '5', limit: '5 JAWNAME' });
  });

  it('takes the key from the request when the page has none', async () => {
    await openGrant([TOKEN], BASE_SEPOLIA, '');

    expect(tokenReads).toEqual([`${JAW_RPC_URL}?chainId=${BASE_SEPOLIA}&api-key=app-key`]);
  });

  it.each(['k%26chainId%3D1', 'k&chainId=1'])('reads on the network of the request with the key %s', async (key) => {
    await openGrant([TOKEN], BASE_SEPOLIA, '', `https://rpc.app.example/?api-key=${key}`);

    expect(tokenReads.length).toBeGreaterThan(0);
    for (const url of tokenReads) expect(new URL(url).searchParams.getAll('chainId')).toEqual([String(BASE_SEPOLIA)]);
  });

  it('reads every token in one request', async () => {
    await openGrant([TOKEN, OTHER_TOKEN]);

    expect(tokenReads).toHaveLength(1);
  });

  it.each([
    ['the JAW node fails', () => (jawNode = 'down')],
    ['the decimals are over 255', () => (jawNode = { decimals: 256n, symbol: 'JAWNAME', balance: 0n })],
    ['the decimals are no safe number', () => (jawNode = { decimals: 2n ** 200n, symbol: 'JAWNAME', balance: 0n })],
  ])('says the decimals are unknown when %s', async (_name, setUp) => {
    setUp();
    const screen = await openGrant([TOKEN]);

    expect(screen).toContain('decimals unknown');
    expect(screen).toContain('5000000base units');
    expect(screen).not.toContain('APPNAME');
  });

  it('says the decimals are unknown on a network JAW does not cover, native coin included', async () => {
    jawNode = 'down';
    await openGrant([TOKEN, NATIVE], UNKNOWN_CHAIN);

    const { spends } = PermissionDialog.mock.lastCall?.[0] ?? {};
    expect(spends).toHaveLength(2);
    for (const spend of spends) {
      expect(spend).toMatchObject({ amount: '5000000', decimalsUnknown: true, limit: '5000000 base units' });
    }
  });

  it('keeps the decimals the network defines for its native coin, with no node', async () => {
    jawNode = 'down';
    await openGrant([NATIVE]);

    expect(PermissionDialog.mock.lastCall?.[0].spends[0]).toMatchObject({
      amount: '0.000000000005',
      decimalsUnknown: false,
    });
  });

  it('shows the fee token balance the JAW node answers', async () => {
    feeToken = {
      supported: true,
      tokens: [{ uid: 'usdc', symbol: 'USDC', address: FEE_TOKEN, decimals: 6 }],
    };
    await openGrant([TOKEN]);

    expect(PermissionDialog.mock.lastCall?.[0].feeTokens[0]).toMatchObject({ balanceFormatted: '7' });
  });

  it('names the target of a call that is a token', async () => {
    await openGrant([], BASE_SEPOLIA, undefined, APP_RPC, { calls: [{ target: TOKEN, selector: '0xa9059cbb' }] });

    expect(PermissionDialog.mock.lastCall?.[0].tokenMeta).toEqual({ [TOKEN]: { decimals: 6, symbol: 'JAWNAME' } });
  });

  it('names the token a swap may buy', async () => {
    await openGrant([], BASE_SEPOLIA, undefined, APP_RPC, { swapDestination: TOKEN });

    expect(PermissionDialog.mock.lastCall?.[0].tokenMeta).toEqual({ [TOKEN]: { decimals: 6, symbol: 'JAWNAME' } });
  });

  it('leaves the native coin of an unknown network unnamed', async () => {
    await openGrant([NATIVE], UNKNOWN_CHAIN);

    expect(PermissionDialog.mock.lastCall?.[0].tokenMeta).toEqual({ [NATIVE]: { decimals: null, symbol: '' } });
  });

  it.each([
    [BASE_SEPOLIA, { amount: '0.000000000005', decimalsUnknown: false, limit: '0.000000000005 ETH' }],
    [UNKNOWN_CHAIN, { amount: '5000000', decimalsUnknown: true, limit: '5000000 base units' }],
  ])('guesses no decimals before the reads settle on network %d', async (chainId, coin) => {
    PermissionDialog.mockClear();
    await openGrant([TOKEN, NATIVE], chainId);

    const [first] = PermissionDialog.mock.calls[0];
    expect(first.isLoadingTokenInfo).toBe(true);
    expect(first.spends[0]).toMatchObject({ token: '', amount: '5000000', decimalsUnknown: true });
    expect(first.spends[1]).toMatchObject(coin);
  });

  it('waits for no token when the request names no network', async () => {
    PermissionDialog.mockClear();
    const request = {
      method: 'wallet_grantPermissions' as const,
      params: [{ expiry: 2_000_000_000, spender: SPENDER, permissions: { spends: [], calls: [{ target: TOKEN }] } }],
    };
    await act(async () => root.render(<PermissionModal permissionRequest={request as never} apiKey="key" />));

    expect(PermissionDialog.mock.lastCall?.[0].isLoadingTokenInfo).toBe(false);
    expect(tokenReads).toEqual([]);
  });

  it('does not go back to loading when a new request has no token to read', async () => {
    await openGrant([]);
    PermissionDialog.mockClear();
    await openGrant([]);

    expect(PermissionDialog.mock.calls.length).toBeGreaterThan(0);
    for (const [props] of PermissionDialog.mock.calls) expect(props.isLoadingTokenInfo).toBe(false);
  });

  it('reads the new token when the request on screen changes', async () => {
    await openGrant([TOKEN]);
    await openGrant([OTHER_TOKEN]);

    await vi.waitFor(() => expect(PermissionDialog.mock.lastCall?.[0].spends[0]).toMatchObject({ amount: '5' }));
  });
});

describe('PermissionModal fee token balances', () => {
  const ETH = { uid: 'eth', symbol: 'ETH', address: '0x0000000000000000000000000000000000000000', decimals: 18 };
  const USDC = { uid: 'usdc', symbol: 'USDC', address: FEE_TOKEN, decimals: 6 };
  const CALLS = [{ target: OTHER_TOKEN, selector: '0xa9059cbb' }];

  /** Opens a grant that can be accepted, and returns its Confirm button once the fee has settled. */
  async function confirmButton() {
    feeToken = { supported: true, tokens: [ETH, USDC] };
    await openGrant([TOKEN], BASE_SEPOLIA, undefined, APP_RPC, { calls: CALLS });
    await vi.waitFor(() =>
      expect(PermissionDialog.mock.lastCall?.[0]).toMatchObject({ gasFeeLoading: false, estimatingTokenCosts: false })
    );
    return Array.from(document.querySelectorAll('button')).find((b) =>
      /^(Grant|Insufficient Funds)$/.test(b.textContent ?? '')
    );
  }

  it('does not let the owner accept when no balance could be read', async () => {
    jawNode = 'down';
    const confirm = await confirmButton();

    expect(confirm?.textContent).toBe('Grant');
    expect(confirm?.disabled).toBe(true);
    expect(document.body.textContent).toContain('Balance could not be read');
  });

  it('says the funds are missing when the balances are zero', async () => {
    jawNode = { decimals: 6n, symbol: 'JAWNAME', balance: 0n, coin: 0n };
    const confirm = await confirmButton();

    expect(confirm?.textContent).toBe('Insufficient Funds');
    expect(confirm?.disabled).toBe(true);
  });
});
