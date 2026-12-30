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

const account = vi.hoisted(() => ({ calculateGasCost: async () => '0.0002' }));
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({ account, isLoading: false, walletAddress: OWNER }),
}));

const { PermissionModal } = await import('./index');

type Node = { decimals: bigint; symbol: string; balance: bigint };
const APP_NODE: Node = { decimals: 18n, symbol: 'APPNAME', balance: 9_000_000n };
let jawNode: Node | 'down';
/** The eth_call requests the JAW node got that read a token's name or decimals. */
let tokenReads: string[];

function answerCall(node: Node, data: Hex): Hex {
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

/** Opens a grant and returns what the screen says once its reads have settled. */
async function openGrant(tokens: string[], chainId = BASE_SEPOLIA, apiKey = `key-${Math.random()}`, rpcUrl = APP_RPC) {
  const request = {
    method: 'wallet_grantPermissions' as const,
    params: [
      {
        expiry: 2_000_000_000,
        spender: SPENDER,
        permissions: { spends: tokens.map((token) => ({ token, allowance: '5000000', unit: 'day' })) },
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
});
