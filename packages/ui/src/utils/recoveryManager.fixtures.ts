// The recovery manager on each network, faked at the network edge for the tests that read a
// request on chain through core: a `fetch` that answers JAW's RPC as the manager would, through its
// ABI, alone or folded into a Multicall3 `aggregate3`, so core's own read and decoding run.

import { JAW_RPC_URL, RECOVERY_MANAGER_ABI, type RecoveryRequestOnChain } from '@jaw.id/core';
import {
  decodeFunctionData,
  encodeFunctionResult,
  multicall3Abi,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';

const AGGREGATE3 = toFunctionSelector('aggregate3((address,bool,bytes)[])');

/** What a network's manager holds for a request: the account and when it can execute, or the read fails. */
export type ManagerHold = { account: Address; executeAt: string } | 'fails' | null;

/** Every request read, by network and id, in the order they reached the fake. */
export type ManagerReads = Array<{ chainId: number; requestId: Hex }>;

/**
 * A `fetch` for JAW's RPC that answers `recoveryRequest(requestId)` with what `holds` says the
 * manager on that network holds; a network or id it returns null for holds nothing. Any other
 * request rejects, so a read the test did not expect fails loudly.
 */
export function recoveryManagerFetch(holds: (chainId: number, requestId: Hex) => ManagerHold): {
  fetch: typeof fetch;
  reads: ManagerReads;
} {
  const reads: ManagerReads = [];
  const answer = (chainId: number, data: Hex): Hex => {
    const { functionName, args } = decodeFunctionData({ abi: RECOVERY_MANAGER_ABI, data });
    if (functionName !== 'recoveryRequest') throw new Error(`unexpected ${functionName}`);
    const requestId = (args as readonly [Hex])[0];
    reads.push({ chainId, requestId });
    const held = holds(chainId, requestId);
    if (held === 'fails') throw new Error('rpc down');
    return encodeFunctionResult({
      abi: RECOVERY_MANAGER_ABI,
      functionName: 'recoveryRequest',
      result: held
        ? { account: held.account, executeAt: BigInt(Date.parse(held.executeAt) / 1000), subject: '0x' }
        : { account: zeroAddress, executeAt: 0n, subject: '0x' },
    });
  };

  const fake = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (`${url.origin}${url.pathname}` !== JAW_RPC_URL) throw new Error(`unexpected fetch ${url.href}`);
    const chainId = Number(url.searchParams.get('chainId'));
    const respond = (body: { id: number; method: string; params: [{ to: Address; data: Hex }] }) => {
      if (body.method !== 'eth_call') throw new Error(`unexpected ${body.method}`);
      const { data } = body.params[0];
      try {
        if (!data.startsWith(AGGREGATE3)) return { jsonrpc: '2.0', id: body.id, result: answer(chainId, data) };
        const { args } = decodeFunctionData({ abi: multicall3Abi, data });
        const folded = (args as readonly [ReadonlyArray<{ callData: Hex }>])[0];
        const results = folded.map((call) => {
          try {
            return { success: true, returnData: answer(chainId, call.callData) };
          } catch {
            return { success: false, returnData: '0x' as Hex };
          }
        });
        return {
          jsonrpc: '2.0',
          id: body.id,
          result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results }),
        };
      } catch (error) {
        return { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: String(error) } };
      }
    };
    const body = JSON.parse(String(init?.body));
    const result = Array.isArray(body) ? body.map(respond) : respond(body);
    return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: fake as typeof fetch, reads };
}

/** The manager's answer as core reports it, for a test's expected value. */
export function managerAnswer(chainId: number, held: ManagerHold): RecoveryRequestOnChain {
  if (held === 'fails') return { chainId, pending: null, executeAt: null };
  return held
    ? { chainId, pending: true, executeAt: new Date(Date.parse(held.executeAt)).toISOString() }
    : { chainId, pending: false, executeAt: null };
}
