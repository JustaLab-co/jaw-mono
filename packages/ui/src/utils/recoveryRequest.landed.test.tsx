// @vitest-environment jsdom
// A request on a network where the backend says it landed, as the three readers of it see it: core's
// list of the account's open requests, the owner's warning built from that list, and the recovering
// user's status screen built from core's read of the request on each network. The backend and the
// network are faked at their edges, so core's own reads, the fold and the screens all run.
//
// The rule, for a network where the backend says the request landed and the manager holds none:
// the recovery completed there when its new key is an owner; it is closed there only when the read
// is shown to be from after it landed (the transaction that landed it is in the block read or an
// earlier one); anything else is a network that couldn't be checked, kept open.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { type AxiosAdapter } from 'axios';
import fc from 'fast-check';
import {
  computeRequestId,
  readRecoveryRequestNetworks,
  readRecoveryRequests,
  type Ceremony,
  type CeremonyChain,
  type CeremonyChainStatus,
  type CeremonyListEntry,
  type RecoveryChainConfig,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import { NODE_HEAD, recoveryManagerFetch, type ManagerHold, type NodeAnswers } from './recoveryManager.fixtures';
import {
  recoveryClosedOnChainIds,
  recoveryNetworkText,
  recoveryRequestStage,
  recoveryWarningStage,
  type PendingRecovery,
} from './recoveryRequest';

vi.mock('../hooks/useAddressIdentities', () => ({
  useAddressIdentities: (inputs: Array<{ address: string; chainId: number }>) =>
    Object.fromEntries(
      inputs.map(({ address, chainId }) => [`${address.toLowerCase()}:${chainId}`, { ensName: null, ensAvatar: null }])
    ),
}));
vi.mock('../hooks/useReverseIdentity', () => ({
  useReverseIdentity: () => ({ name: null, plainName: null, avatar: null }),
}));
vi.mock('../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));

const { RecoveryWarning } = await import('../components/RecoveryWarning');
const { RecoveryStatus } = await import('../components/RecoveryStartDialog/RecoveryStatus');

const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const SUBJECT = `0x${'ab'.repeat(64)}` as Hex;
const SALT = `0x${'01'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const LANDED_TX = `0x${'77'.repeat(32)}` as Hex;
/** Base: the network the request is on, and the one the new passkey signs in on. */
const CHAIN = 8453;
/** When the request can complete there: in two days, to the second, as the manager stores it. */
const EXECUTE_AT = new Date(Math.floor(Date.now() / 1000 + 2 * 86_400) * 1000).toISOString();

/**
 * The backend's word for the network: its status, and whether the request landed there by it (an
 * execute time, which the backend sets only once the request landed).
 */
const STATUSES = [
  { name: 'REQUESTED', status: 'REQUESTED', landed: true },
  { name: 'DISABLED after it landed', status: 'DISABLED', landed: true },
  { name: 'CANCEL_NOT_DELIVERED after it landed', status: 'CANCEL_NOT_DELIVERED', landed: true },
  { name: 'DISABLED before it landed', status: 'DISABLED', landed: false },
  { name: 'CANCEL_NOT_DELIVERED before it landed', status: 'CANCEL_NOT_DELIVERED', landed: false },
  { name: 'PENDING', status: 'PENDING', landed: false },
  { name: 'QUEUE_BLOCKED', status: 'QUEUE_BLOCKED', landed: false },
  { name: 'COLLECTING', status: 'COLLECTING', landed: false },
] as const;
const MANAGER = ['holds', 'holds nothing', 'unread'] as const;
const NEW_KEY = ['is an owner', 'is not an owner', 'unread'] as const;
/** The transaction that landed the request, as the backend names it and the node knows it. */
const EVIDENCE = ['at or before the read block', 'after the read block', 'unknown to the node', 'absent'] as const;

type Row = {
  status: (typeof STATUSES)[number];
  manager: (typeof MANAGER)[number];
  newKey: (typeof NEW_KEY)[number];
  evidence: (typeof EVIDENCE)[number];
};
const ROWS: Row[] = STATUSES.flatMap((status) =>
  MANAGER.flatMap((manager) =>
    NEW_KEY.flatMap((newKey) => EVIDENCE.map((evidence) => ({ status, manager, newKey, evidence })))
  )
);

/**
 * What the rule says of a row, written from it rather than from the code:
 * - `held`: the manager holds the request: open there.
 * - `still to send`: the backend has yet to land it there: open whatever the manager holds.
 * - `completed`: it landed, the manager holds none and the new key is an owner.
 * - `closed`: it landed, the manager holds none, the new key is not an owner, and the transaction
 *   that landed it is in the block read or an earlier one.
 * - `could not check`: anything else where it landed.
 */
function outcome(row: Row): 'held' | 'still to send' | 'completed' | 'closed' | 'could not check' {
  if (row.manager === 'holds') return 'held';
  if (!row.status.landed) return 'still to send';
  if (row.manager === 'unread') return 'could not check';
  if (row.newKey === 'is an owner') return 'completed';
  if (row.newKey === 'unread') return 'could not check';
  return row.evidence === 'at or before the read block' ? 'closed' : 'could not check';
}

/** The request as the backend holds it for a row. */
function ceremonyOf(row: Row): Ceremony {
  const chain: CeremonyChain = {
    chainId: CHAIN,
    status: row.status.status,
    executeAt: row.status.landed ? EXECUTE_AT : null,
    requestTxHash: row.evidence === 'absent' ? null : LANDED_TX,
    executeTxHash: null,
    reason: null,
  };
  return {
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: SUBJECT,
    salt: SALT,
    expiry: new Date(Date.now() + 29 * 86_400_000).toISOString(),
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
    configChainId: CHAIN,
    threshold: 2,
    collected: 2,
    guardians: [],
    chains: [chain],
  };
}

/** The network as the node answers it for a row. */
function networkOf(row: Row): { holds: ManagerHold; node: NodeAnswers } {
  return {
    holds:
      row.manager === 'holds' ? { account: ACCOUNT, executeAt: EXECUTE_AT } : row.manager === 'unread' ? 'fails' : null,
    node: {
      isOwner: (_chainId, _account, ownerBytes) =>
        ownerBytes.toLowerCase() !== SUBJECT.toLowerCase()
          ? false
          : row.newKey === 'unread'
            ? 'fails'
            : row.newKey === 'is an owner',
      landedIn: () =>
        row.evidence === 'at or before the read block'
          ? NODE_HEAD - 3n
          : row.evidence === 'after the read block'
            ? NODE_HEAD + 2n
            : null,
    },
  };
}

/** The backend's list of the account's requests: this one, whatever the filter. */
let listed: CeremonyListEntry[];
const original = axios.defaults.adapter;
const backend: AxiosAdapter = async (request) => {
  if (request.method === 'get' && request.url === '/recovery/v2/ceremonies') {
    return {
      data: { result: { data: { ceremonies: listed, nextCursor: null }, error: null } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: request,
    };
  }
  throw new Error(`unexpected ${request.method} ${request.url}`);
};
const CONFIG: RecoveryChainConfig[] = [
  { chainId: CHAIN, status: 'OK', deployed: true, enrolled: true, threshold: 2, recoveries: [] },
];

let container: HTMLDivElement;
let root: Root;
async function textOf(node: ReactNode): Promise<string> {
  await act(async () => root.render(<>{node}</>));
  return container.textContent ?? '';
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  axios.defaults.adapter = backend;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  axios.defaults.adapter = original;
  vi.unstubAllGlobals();
});

/** What core lists, what the owner's warning says from it, and what the status screen says, for one row. */
async function read(row: Row) {
  const ceremony = ceremonyOf(row);
  const { holds, node } = networkOf(row);
  vi.stubGlobal('fetch', recoveryManagerFetch(() => holds, node).fetch);
  listed = [ceremony];

  const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG, 'test-key');
  const requests: PendingRecovery[] = pending.map((request) => ({
    ...request,
    onChain: request.onChain ?? [],
    threshold: null,
    collected: null,
  }));
  const warning = await textOf(<RecoveryWarning requests={requests} onReview={() => undefined} />);
  const onChain = await readRecoveryRequestNetworks(ceremony, 'test-key');
  const status = await textOf(
    <RecoveryStatus
      ceremony={ceremony}
      onChain={onChain}
      mainnetRpcUrl="https://rpc"
      onDone={() => undefined}
      onStartAgain={() => undefined}
      onOpenAccount={() => undefined}
      chainId={CHAIN}
    />
  );
  return { open: requests.find((request) => request.requestId === REQUEST_ID), warning, status };
}

describe('a request on a network where the backend says it landed, by what core lists, the warning and the status screen', () => {
  it.each(ROWS.map((row) => [row.status.name, row.manager, row.newKey, row.evidence, row] as const))(
    'backend %s, manager %s, new key %s, landing transaction %s',
    async (_status, _manager, _newKey, _evidence, row) => {
      const { open, warning, status } = await read(row);

      switch (outcome(row)) {
        case 'completed':
          // As for an executed request: no longer open, nothing for the owner's warning, and the
          // recovering user is back in.
          expect(open).toBeUndefined();
          expect(warning).toBe('');
          expect(status).toContain('You’re back in.');
          break;
        case 'closed':
          expect(open).toBeUndefined();
          expect(warning).toBe('');
          expect(status).toContain('This request is no longer open.');
          expect(status).toContain('Closed on Base.');
          break;
        case 'could not check':
          expect(open?.uncheckedChainIds).toEqual([CHAIN]);
          expect(warning).toContain('Someone is recovering this account');
          expect(warning).toContain('We couldn’t check Base, so it may still be open there.');
          expect(status).not.toContain('no longer open');
          expect(status).not.toContain('You’re back in.');
          break;
        case 'held':
          expect(open).toBeDefined();
          expect(open?.uncheckedChainIds).toBeUndefined();
          expect(warning).toContain('Someone is recovering this account');
          expect(warning).not.toContain('couldn’t check');
          expect(status).not.toContain('no longer open');
          expect(status).not.toContain('You’re back in.');
          break;
        case 'still to send':
          expect(open).toBeDefined();
          expect(warning).toContain('Someone is recovering this account');
          expect(status).not.toContain('no longer open');
          expect(status).not.toContain('You’re back in.');
          break;
      }
    }
  );
});

describe('the fold over core’s marks', () => {
  const ALL_STATUSES = [
    'COLLECTING',
    'QUEUE_BLOCKED',
    'NOT_INCLUDED',
    'PENDING',
    'REQUESTED',
    'EXECUTED',
    'CANCELLED',
    'CANCEL_NOT_DELIVERED',
    'EXPIRED',
    'FAILED',
    'SKIPPED',
    'DISABLED',
  ] as const satisfies readonly CeremonyChainStatus[];
  /** Whether the backend says the request landed on a network and keeps it open there. */
  const landedAndOpen = (chain: CeremonyChain) =>
    chain.status === 'REQUESTED' ||
    ((chain.status === 'DISABLED' || chain.status === 'CANCEL_NOT_DELIVERED') && chain.executeAt !== null);

  /** A request on one to three networks, each with the backend's word and core's mark for it. */
  const request = fc.uniqueArray(fc.constantFrom(1, 10, 8453), { minLength: 1, maxLength: 3 }).chain((chainIds) =>
    fc.tuple(
      ...chainIds.map((chainId) =>
        fc.record({
          chain: fc.record({
            chainId: fc.constant(chainId),
            status: fc.constantFrom(...ALL_STATUSES),
            executeAt: fc.constantFrom(null, EXECUTE_AT),
            requestTxHash: fc.constantFrom(null, LANDED_TX),
            executeTxHash: fc.constant(null),
            reason: fc.constant(null),
          }),
          mark: fc.constantFrom<RecoveryRequestOnChain>(
            { chainId, pending: true, executeAt: EXECUTE_AT },
            { chainId, pending: false, executeAt: null },
            { chainId, pending: false, executeAt: null, executed: true },
            { chainId, pending: null, executeAt: null }
          ),
        })
      )
    )
  );

  it('never reads a network where the new key is an owner as closed or cancelled: the request reads as recovered', () => {
    fc.assert(
      fc.property(request, (networks) => {
        const ceremony = { chains: networks.map(({ chain }) => chain) };
        const onChain = networks.map(({ mark }) => mark);
        const executed = networks.filter(({ chain, mark }) => mark.executed === true && chain.status !== 'EXECUTED');
        for (const { chain, mark } of executed) {
          expect(recoveryClosedOnChainIds(ceremony, onChain)).not.toContain(chain.chainId);
          expect(recoveryNetworkText(chain, mark)).toBe('Recovered');
        }
        if (executed.length > 0) expect(recoveryRequestStage(ceremony, onChain)).toBe('recovered');
      })
    );
  });

  it('never reads a network that could not be read or proven as closed, and keeps the request off the endings', () => {
    fc.assert(
      fc.property(request, (networks) => {
        const ceremony = { chains: networks.map(({ chain }) => chain) };
        const onChain = networks.map(({ mark }) => mark);
        const unknown = networks.filter(({ chain, mark }) => mark.pending === null && landedAndOpen(chain));
        for (const { chain, mark } of unknown) {
          expect(recoveryClosedOnChainIds(ceremony, onChain)).not.toContain(chain.chainId);
          expect(recoveryNetworkText(chain, mark)).not.toBe('Closed');
        }
        const recovered = networks.some(({ chain, mark }) => chain.status === 'EXECUTED' || mark.executed === true);
        if (unknown.length > 0 && !recovered) {
          expect(['closed', 'cancelled', 'expired', 'failed']).not.toContain(recoveryRequestStage(ceremony, onChain));
          expect(['unchecked', 'open', 'collecting']).not.toContain(
            recoveryWarningStage({ chains: ceremony.chains, onChain, uncheckedChainIds: [] })
          );
        }
      })
    );
  });
});
