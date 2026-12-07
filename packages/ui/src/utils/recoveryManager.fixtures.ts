// The recovery manager on each network, faked at the network edge for the tests that read a
// request on chain through core: a `fetch` that answers JAW's RPC as the manager would, through its
// ABI, alone or folded into a Multicall3 `aggregate3`, so core's own read and decoding run. The
// same node answers the block it is at, the receipt of a request's transaction, and whether a key
// is an owner of the account, as core reads them for a request the backend says landed.

import { JAW_RPC_URL, RECOVERY_MANAGER_ABI, RECOVERY_MANAGER_ADDRESS, type RecoveryRequestOnChain } from '@jaw.id/core';
import {
  decodeFunctionData,
  encodeFunctionResult,
  multicall3Abi,
  numberToHex,
  parseAbi,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';

/** The account's own `isOwnerBytes`, as its contract declares it. */
const ACCOUNT_OWNER_ABI = parseAbi(['function isOwnerBytes(bytes account) view returns (bool)']);

/**
 * The rest of the node, for the reads core makes where the backend says a request landed:
 * - `head`: the block the node is at (`eth_blockNumber`), or `fails`; `NODE_HEAD` unless a test
 *   says so. Multicall3 is deployed on every network long before it.
 * - `landedIn`: the block a transaction is in, as the node knows it; null for one it does not know
 *   yet. Ten blocks before `NODE_HEAD` unless a test says so: a node in step with the network.
 * - `isOwner`: whether a key is an owner of the account, or `fails`; false unless a test says so.
 */
export type NodeAnswers = {
  head?: (chainId: number) => bigint | 'fails';
  landedIn?: (chainId: number, hash: Hex) => bigint | null;
  isOwner?: (chainId: number, account: Address, ownerBytes: Hex) => boolean | 'fails';
};

/** The block a node is at unless a test says otherwise. */
export const NODE_HEAD = 40_000_000n;

/** Every owner read, by network, in the order they reached the fake. */
export type OwnerReads = Array<{ chainId: number; account: Address; ownerBytes: Hex; block: string }>;

const AGGREGATE3 = toFunctionSelector('aggregate3((address,bool,bytes)[])');

/** What a network's manager holds for a request: the account and when it can execute, or the read fails. */
export type ManagerHold = { account: Address; executeAt: string } | 'fails' | null;

/** Every request read, by network and id, in the order they reached the fake. */
export type ManagerReads = Array<{ chainId: number; requestId: Hex }>;

/**
 * A `fetch` for JAW's RPC that answers `recoveryRequest(requestId)` with what `holds` says the
 * manager on that network holds; a network or id it returns null for holds nothing. The account's
 * `isOwnerBytes`, the block number and a transaction's receipt are answered as `node` says. Any
 * other request rejects, so a read the test did not expect fails loudly.
 */
export function recoveryManagerFetch(
  holds: (chainId: number, requestId: Hex) => ManagerHold,
  node: NodeAnswers = {}
): {
  fetch: typeof fetch;
  reads: ManagerReads;
  ownerReads: OwnerReads;
} {
  const reads: ManagerReads = [];
  const ownerReads: OwnerReads = [];
  const answer = (chainId: number, to: Address, data: Hex, block: string): Hex => {
    if (to.toLowerCase() !== RECOVERY_MANAGER_ADDRESS.toLowerCase()) {
      const { args } = decodeFunctionData({ abi: ACCOUNT_OWNER_ABI, data });
      const ownerBytes = (args as readonly [Hex])[0];
      ownerReads.push({ chainId, account: to, ownerBytes, block });
      const owner = node.isOwner?.(chainId, to, ownerBytes) ?? false;
      if (owner === 'fails') throw new Error('rpc down');
      return encodeFunctionResult({ abi: ACCOUNT_OWNER_ABI, functionName: 'isOwnerBytes', result: owner });
    }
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
    const respond = (body: { id: number; method: string; params: unknown[] }) => {
      const failed = (message: string) => ({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message } });
      if (body.method === 'eth_blockNumber') {
        const head = node.head?.(chainId) ?? NODE_HEAD;
        return head === 'fails' ? failed('rpc down') : { jsonrpc: '2.0', id: body.id, result: numberToHex(head) };
      }
      if (body.method === 'eth_getTransactionReceipt') {
        const hash = body.params[0] as Hex;
        const block = node.landedIn ? node.landedIn(chainId, hash) : NODE_HEAD - 10n;
        return { jsonrpc: '2.0', id: body.id, result: block === null ? null : receiptOf(hash, block) };
      }
      if (body.method !== 'eth_call') throw new Error(`unexpected ${body.method}`);
      const [{ to, data }, block = 'latest'] = body.params as [{ to: Address; data: Hex }, string | undefined];
      try {
        if (!data.startsWith(AGGREGATE3))
          return { jsonrpc: '2.0', id: body.id, result: answer(chainId, to, data, block) };
        const { args } = decodeFunctionData({ abi: multicall3Abi, data });
        const folded = (args as readonly [ReadonlyArray<{ target: Address; callData: Hex }>])[0];
        const results = folded.map((call) => {
          try {
            return { success: true, returnData: answer(chainId, call.target, call.callData, block) };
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
  return { fetch: fake as typeof fetch, reads, ownerReads };
}

/** A receipt for a transaction in `block`, with what viem's formatter reads. */
function receiptOf(hash: Hex, block: bigint) {
  return {
    transactionHash: hash,
    transactionIndex: '0x0',
    blockHash: `0x${'22'.repeat(32)}`,
    blockNumber: numberToHex(block),
    from: '0x3333333333333333333333333333333333333333',
    to: RECOVERY_MANAGER_ADDRESS,
    cumulativeGasUsed: '0x1',
    gasUsed: '0x1',
    effectiveGasPrice: '0x1',
    contractAddress: null,
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    type: '0x2',
  };
}

/** The manager's answer as core reports it, for a test's expected value. */
export function managerAnswer(chainId: number, held: ManagerHold): RecoveryRequestOnChain {
  if (held === 'fails') return { chainId, pending: null, executeAt: null };
  return held
    ? { chainId, pending: true, executeAt: new Date(Date.parse(held.executeAt)).toISOString() }
    : { chainId, pending: false, executeAt: null };
}
