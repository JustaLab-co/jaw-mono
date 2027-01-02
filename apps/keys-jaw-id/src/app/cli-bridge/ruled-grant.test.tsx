// @vitest-environment jsdom
// Replays the grants with call rules that the CLI and the MCP server send through the real page, SDK,
// UI handler and dialog. Only the network, the account and the gas estimate are fake.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import {
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  type Hex,
  numberToHex,
  parseAbi,
  toFunctionSelector,
} from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = '0x1111111111111111111111111111111111111111';
const grantPermissions = vi.fn();
const estimatedCalls = vi.fn();

// The owner is signed in already. The SDK reads this when it loads, so it is stored before the imports.
vi.hoisted(() => {
  const account = {
    accounts: ['0x1111111111111111111111111111111111111111'],
    chain: { id: 84532, rpcUrl: 'https://rpc.test' },
  };
  localStorage.setItem('jawsdk.store', JSON.stringify({ state: { account }, version: 0 }));
  localStorage.setItem('JAWSDK:SignerConfig:SignerType', 'appSpecific');
});

vi.mock('next/navigation', async () => (await import('./harness-state')).navigationMock);
vi.mock('../../../../../packages/ui/src/hooks/useGasEstimation', () => ({
  useGasEstimation: ({ transactionCalls }: { transactionCalls: unknown[] }) => {
    estimatedCalls(transactionCalls);
    return {
      gasFee: '0.0001',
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

import { Account, standardErrors } from '@jaw.id/core';
import { recordKeysAndConsole } from '../../testing/printed-keys';
import { answers, deliver, setUp, start, tearDown } from './test-harness';

const DECIMALS = toFunctionSelector('decimals()');
const SYMBOL = toFunctionSelector('symbol()');
const AGGREGATE = toFunctionSelector('aggregate3((address,bool,bytes)[])');
const multicallAbi = parseAbi([
  'struct Call { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call[] calls) view returns (Result[])',
]);

/** The token reads of the dialog, alone or inside a Multicall3 batch. Any other read fails. */
function readContract(data: Hex): Hex {
  if (data === DECIMALS) return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 6 });
  if (data === SYMBOL) return encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: 'USDC' });
  if (!data.startsWith(AGGREGATE)) return '0x';
  const { args } = decodeFunctionData({ abi: multicallAbi, data });
  const result = args[0].map(({ callData }) => {
    const returnData = readContract(callData);
    return { success: returnData !== '0x', returnData };
  });
  return encodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', result });
}

type Rpc = { id: number; method: string; params?: [{ data: Hex }] };

/** A chain where every contract has code, so CallRules counts as deployed, and every token is USDC. */
function rpcResult({ method, params }: Rpc) {
  if (method === 'eth_getCode') return '0x6080';
  if (method === 'eth_chainId') return numberToHex(84532);
  if (method === 'eth_call') return readContract(params![0].data);
  if (method === 'wallet_getCapabilities') return {};
  return null;
}

const answerRpc = (rpc: Rpc) => ({ jsonrpc: '2.0', id: rpc.id, result: rpcResult(rpc) });

async function fakeFetch(_url: unknown, options?: { body?: string }) {
  const body = options?.body ? JSON.parse(options.body) : {};
  const reply = Array.isArray(body) ? body.map(answerRpc) : answerRpc(body);
  return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  setUp();
  // Before the expiry both fixtures carry. Only Date is fixed, timers stay real.
  vi.setSystemTime('2026-12-17T12:00:00Z');
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  estimatedCalls.mockReset();
  grantPermissions.mockReset().mockResolvedValue({ permissionId: '0xabc' });
  vi.spyOn(Account, 'get').mockResolvedValue({
    address: OWNER,
    grantPermissions,
    quoteSpenderPrefund: async () => undefined,
  } as unknown as Account);
});

afterEach(() => {
  tearDown();
  vi.useRealTimers();
});

type Grant = { spender: string; expiry: number; permissions: { calls: unknown[] } };
type Frame = { type: string; id: string; params: [Grant] };
const frameIn = (file: string): Frame => JSON.parse(readFileSync(join(__dirname, 'fixtures', file), 'utf8')).frame;

/** The Grant button, once the dialog can be confirmed. */
const grantButton = () =>
  vi.waitFor(
    () => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Grant');
      expect(button?.disabled).toBe(false);
      return button!;
    },
    { timeout: 3_000 }
  );

it.each([
  ['CLI', frameIn('rpc-request-cli-grant-rule.json')],
  ['MCP server', frameIn('rpc-request-mcp-grant-rule.json')],
])('shows the rules of a grant from the %s in words and grants them as sent', async (_client, frame) => {
  const ws = await start();
  // The session is on another chain than the grant, which names its own.
  await deliver(ws, { type: 'init', chainId: 8453, apiKey: 'k' });
  await deliver(ws, frame);

  const ready = await grantButton();
  const text = document.querySelector('[role="dialog"]')!.textContent;
  expect(text).toMatch(
    /transfer\(address,uint256\)\s*To must be 0x0000\.\.\.1a4d\.\s*Amount at most 0\.25 USDC per call/
  );
  expect(text).toMatch(/approve\(address,uint256\)\s*Amount at most 4 USDC per call/);
  expect(text).toMatch(/Spend limit.*USDC\s*10\/day/);
  // One call creates each rule and the last one approves the permission.
  expect(estimatedCalls.mock.lastCall![0]).toHaveLength(3);

  await act(async () => ready.click());
  await vi.waitFor(async () => expect(await answers(ws, frame.id)).toHaveLength(1));
  // The owner may close the tab on reading this, and the relay socket goes with it, so the answer is
  // sent by the time it shows.
  expect(document.body.textContent).toContain('Permission granted');
  expect(await answers(ws, frame.id)).toMatchObject([{ success: true, data: { permissionId: '0xabc' } }]);

  const { expiry, spender, permissions } = frame.params[0];
  expect(vi.mocked(Account.get).mock.lastCall![0]).toMatchObject({ chainId: 84532 });
  expect(grantPermissions).toHaveBeenCalledOnce();
  expect(grantPermissions.mock.calls[0].slice(0, 3)).toEqual([expiry, spender, permissions]);

  // Let the card go within the test, so nothing it schedules runs after jsdom is gone.
  await act(() =>
    vi.waitFor(() => expect(document.querySelector('[data-jaw-modal-container]')).toBeNull(), { timeout: 2_000 })
  );
});

// The hosted server ends the session as soon as it has stored the grant.
it('shows the success tick to its end when the server ends the session on the answer', async () => {
  const tickAtClose = vi.fn();
  vi.stubGlobal('close', () => tickAtClose(document.querySelector('[data-jaw-modal-container]')));
  const frame = frameIn('rpc-request-mcp-grant-rule.json');
  const ws = await start();
  await deliver(ws, { type: 'init', chainId: 8453, apiKey: 'k' });
  await deliver(ws, frame);
  const ready = await grantButton();
  await act(async () => ready.click());
  await vi.waitFor(async () => expect(await answers(ws, frame.id)).toHaveLength(1));

  expect(document.body.textContent).toContain('Permission granted');

  await deliver(ws, { type: 'shutdown' });

  await vi.waitFor(() => expect(tickAtClose).toHaveBeenCalledOnce(), { timeout: 2_000 });
  expect(tickAtClose).toHaveBeenCalledWith(null);
});

describe('a grant that also asks for the monthly network fees', () => {
  const frame = frameIn('rpc-request-mcp-grant-rule.json');
  const asked = {
    ...frame,
    params: [{ ...frame.params[0], capabilities: { feeRefill: { monthlyLimit: '1000000' } } }],
  };
  const feeRefill = { ready: false, permission: { permissionId: '0xfee', spender: frame.params[0].spender } };

  async function grant() {
    const ws = await start();
    await deliver(ws, { type: 'init', chainId: 8453, apiKey: 'k' });
    await deliver(ws, asked);
    const ready = await grantButton();
    await act(async () => ready.click());
    await vi.waitFor(async () => expect(await answers(ws, frame.id)).toHaveLength(1));
    const [answer] = await answers(ws, frame.id);
    await act(() =>
      vi.waitFor(() => expect(document.querySelector('[data-jaw-modal-container]')).toBeNull(), { timeout: 2_000 })
    );
    return answer;
  }

  it('answers with the fee permission as the account gave it', async () => {
    grantPermissions.mockResolvedValue({ permissionId: '0xabc', feeRefill });

    expect(await grant()).toMatchObject({ success: true, data: { permissionId: '0xabc', feeRefill } });
  });

  it('answers a failed grant with the fee permission left to revoke, and no other data', async () => {
    grantPermissions.mockRejectedValue(
      standardErrors.rpc.internal({ message: 'not saved', data: { feeRefill, other: 'internal' } })
    );

    expect((await grant()).error).toEqual({ code: -32603, message: 'not saved', data: { feeRefill } });
  });

  it('answers a failed grant without data when there is nothing left to revoke', async () => {
    grantPermissions.mockRejectedValue(
      standardErrors.rpc.internal({ message: 'reverted', data: { other: 'internal' } })
    );

    expect((await grant()).error).toEqual({ code: -32603, message: 'reverted' });
  });

  it('keeps the private keys and the session key of the page out of the console', async () => {
    const recorded = recordKeysAndConsole();
    grantPermissions.mockRejectedValue(standardErrors.rpc.internal({ message: 'not saved', data: { feeRefill } }));

    await grant();

    const output = recorded.output();
    const keys = await recorded.keys();
    recorded.restore();
    expect(output).toContain('not saved');
    expect(keys.privateKeys).toBeGreaterThan(0);
    expect(keys.sessionKeys).toBeGreaterThan(0);
    for (const key of keys.forms) expect(output).not.toContain(key);
  });
});
