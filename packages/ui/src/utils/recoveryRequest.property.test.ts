// The folds from the backend's per-network statuses to what the screens say, over every status the
// backend can send. The status lists are written from the backend's runbook ("Statuses a client
// sees"), not read from this package's own maps, so a status a map forgets shows up here.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  recoveryCancelNetworks,
  type AdminBatchStatus,
  type CeremonyChain,
  type CeremonyChainStatus,
  type RecoveryCancelNetwork,
  type RecoveryChainConfig,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import {
  RECOVERY_REQUEST_ENDING_TEXT,
  RECOVERY_REQUEST_NETWORK_TEXT,
  guardianApprovalBlock,
  isRecoveryRequestSettled,
  recoveryCancelHeadline,
  recoveryCancelOutcomes,
  recoveryNothingToCancel,
  recoveryRequestStage,
  recoveryWarningStage,
  recoveryWarningText,
} from './recoveryRequest';
import { RECOVERY_RELAY_STATE_TEXT, recoveryRelayState } from './recoverySetup';

fc.configureGlobal({ seed: 0x7ec, numRuns: 300 });

const CEREMONY_STATUSES = [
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

/** The backend's `pending=true`: a network in one of these can still move. */
const LIVE: readonly CeremonyChainStatus[] = [
  'COLLECTING',
  'QUEUE_BLOCKED',
  'PENDING',
  'REQUESTED',
  'DISABLED',
  'CANCEL_NOT_DELIVERED',
];

const ADMIN_STATUSES = [
  'PENDING',
  'CLAIMED',
  'SUBMITTED',
  'COMPLETED',
  'SKIPPED',
  'EXPIRED',
  'DEAD',
  'NOT_DELIVERED',
  'DISABLED',
] as const satisfies readonly AdminBatchStatus[];

const status = fc.constantFrom(...CEREMONY_STATUSES);
const chain = (chainId: number, chainStatus: CeremonyChainStatus): CeremonyChain => ({
  chainId,
  status: chainStatus,
  executeAt: null,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});
/** One to five networks, each with any status. */
const chains = fc
  .array(status, { minLength: 1, maxLength: 5 })
  .map((statuses) => statuses.map((chainStatus, i) => chain(i + 1, chainStatus)));

/** The manager's answer on one network: holds the request, holds none, or could not be read. */
const onChainRead = (chainId: number) =>
  fc.constantFrom<boolean | null>(true, false, null).map(
    (pending): RecoveryRequestOnChain => ({
      chainId,
      pending,
      executeAt: pending ? '2030-01-01T00:00:00.000Z' : null,
    })
  );
/** Networks with any status, each with any answer from its manager. */
const networksRead = chains.chain((list) =>
  fc.tuple(fc.constant(list), fc.tuple(...list.map((entry) => onChainRead(entry.chainId))))
);
/** Any config read: on with code, on without code, switched off (absent), or unanswered. */
const configRead = (chainId: number) =>
  fc
    .constantFrom<'on' | 'no-code' | 'off' | 'unreachable'>('on', 'no-code', 'off', 'unreachable')
    .map((kind): RecoveryChainConfig | null =>
      kind === 'off'
        ? null
        : kind === 'unreachable'
          ? { chainId, status: 'UNREACHABLE', deployed: null, enrolled: null, threshold: null, recoveries: null }
          : { chainId, status: 'OK', deployed: kind === 'on', enrolled: kind === 'on', threshold: 1, recoveries: [] }
    );

const KEY = `0x${'51'.repeat(64)}` as Hex;
const guardians = [
  {
    recoveryId: `0x${'01'.repeat(32)}` as Hex,
    provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
    commitment: KEY,
    delay: 0,
    recognized: true,
    approvedAt: null,
  },
];
const ENDINGS = Object.keys(RECOVERY_REQUEST_ENDING_TEXT);

describe('the request folds', () => {
  it('labels every network status with words', () => {
    fc.assert(
      fc.property(status, (chainStatus) => {
        expect(RECOVERY_REQUEST_NETWORK_TEXT[chainStatus]).toMatch(/\w/);
      })
    );
  });

  it('keeps following a request while any network can still move, and only then', () => {
    fc.assert(
      fc.property(chains, (list) => {
        const live = list.some((entry) => LIVE.includes(entry.status));
        expect(isRecoveryRequestSettled({ chains: list })).toBe(!live);
      })
    );
  });

  it('never settles nor ends a request held back or paused on a network', () => {
    fc.assert(
      fc.property(chains, fc.constantFrom<CeremonyChainStatus>('QUEUE_BLOCKED', 'DISABLED'), (list, held) => {
        const withHeld = [...list, chain(99, held)];
        expect(isRecoveryRequestSettled({ chains: withHeld })).toBe(false);
        expect(ENDINGS).not.toContain(recoveryRequestStage({ chains: withHeld }));
      })
    );
  });

  it('lets a guardian approve a held request, and nobody while its guardians are unread', () => {
    fc.assert(
      fc.property(chains, (list) => {
        // A request executed on a network is recovered, whatever else is held.
        const held = [
          ...list.filter((entry) => entry.status !== 'COLLECTING' && entry.status !== 'EXECUTED'),
          chain(99, 'QUEUE_BLOCKED'),
        ];
        expect(recoveryRequestStage({ chains: held })).toBe('held');
        expect(guardianApprovalBlock({ chains: held, guardians }, KEY)).toBeNull();
        expect(guardianApprovalBlock({ chains: held, guardians: null }, KEY)).toBe('unreadable');
      })
    );
  });

  it('never lets anyone approve while the guardians could not be read', () => {
    fc.assert(
      fc.property(chains, fc.option(fc.constant(KEY), { nil: undefined }), (list, key) => {
        expect(guardianApprovalBlock({ chains: list, guardians: null }, key)).not.toBeNull();
      })
    );
  });

  it('decides nothing by a network the request never reached', () => {
    fc.assert(
      fc.property(chains, (list) => {
        const withLeftOut = [...list, chain(99, 'NOT_INCLUDED')];
        expect(recoveryRequestStage({ chains: withLeftOut })).toBe(recoveryRequestStage({ chains: list }));
        expect(isRecoveryRequestSettled({ chains: withLeftOut })).toBe(isRecoveryRequestSettled({ chains: list }));
      })
    );
  });

  it('folds any request with an executed network to recovered, whatever the others say', () => {
    fc.assert(
      fc.property(chains, fc.nat({ max: 5 }), (list, at) => {
        const withExecuted = [...list.slice(0, at), chain(99, 'EXECUTED'), ...list.slice(at)];
        expect(recoveryRequestStage({ chains: withExecuted })).toBe('recovered');
      })
    );
  });

  it('never leaves a request with no network it reaches collecting: it is unknown', () => {
    fc.assert(
      fc.property(fc.nat({ max: 3 }), (count) => {
        const leftOut = Array.from({ length: count }, (_, i) => chain(i + 1, 'NOT_INCLUDED'));
        expect(recoveryRequestStage({ chains: leftOut })).toBe('unknown');
      })
    );
  });
});

describe('the cancel folds', () => {
  it('never says there is nothing to cancel while a network is live on chain or could not be read', () => {
    fc.assert(
      fc.property(networksRead, ([list, reads]) => {
        const doubtful = reads.some((read) => read.pending !== false);
        if (doubtful) expect(recoveryNothingToCancel({ chains: list }, reads)).toBe(false);
      })
    );
  });

  it('sends a cancel only where the key owns the account, the request can be there, and recovery is on', () => {
    fc.assert(
      fc.property(
        networksRead.chain(([list, reads]) =>
          fc.tuple(
            fc.constant(list),
            fc.constant(reads),
            fc.tuple(...list.map((entry) => configRead(entry.chainId))),
            fc.tuple(...list.map(() => fc.constantFrom<boolean | null>(true, false, null)))
          )
        ),
        ([list, reads, configs, owners]) => {
          const owned = new Map(list.map((entry, i) => [entry.chainId, owners[i]]));
          const networks = recoveryCancelNetworks(
            { chains: list },
            reads,
            configs.filter((config): config is RecoveryChainConfig => config !== null),
            owned
          );
          expect(networks.map((network) => network.chainId)).toEqual(list.map((entry) => entry.chainId));
          networks.forEach((network, i) => {
            if (network.status !== 'cancel-requested') return;
            expect(owners[i]).toBe(true);
            expect(list[i].status).not.toBe('DISABLED');
            expect(configs[i]).toMatchObject({ status: 'OK', deployed: true });
            // Either the manager holds it, or the backend says it may still land or is waiting.
            if (reads[i].pending === false) expect(['PENDING', 'CANCEL_NOT_DELIVERED']).toContain(list[i].status);
          });
        }
      )
    );
  });

  it('reads cancelled only when every network that had the request reads cancelled', () => {
    const relayStatus = fc.constantFrom(...ADMIN_STATUSES);
    const network = fc.oneof(
      fc.constant<RecoveryCancelNetwork['status']>('cancel-requested'),
      fc.constant<RecoveryCancelNetwork['status']>('skipped')
    );
    fc.assert(
      fc.property(fc.array(fc.tuple(network, relayStatus, status), { minLength: 1, maxLength: 5 }), (entries) => {
        const networks = entries.map(
          ([kind], i): RecoveryCancelNetwork =>
            kind === 'cancel-requested'
              ? { chainId: i + 1, status: 'cancel-requested' }
              : { chainId: i + 1, status: 'skipped', reason: 'not-owner' }
        );
        const relayed = entries.map(([, adminStatus], i) => ({ chainId: i + 1, status: adminStatus, txHash: null }));
        const ceremony = { chains: entries.map(([, , chainStatus], i) => chain(i + 1, chainStatus)) };
        const outcomes = recoveryCancelOutcomes(networks, relayed, ceremony);
        if (recoveryCancelHeadline(outcomes) === 'cancelled') {
          for (const outcome of outcomes) expect(['cancelled', 'nothing-there']).toContain(outcome.outcome);
        }
        if (outcomes.some((outcome) => outcome.outcome === 'on-its-way')) {
          expect(recoveryCancelHeadline(outcomes)).not.toBe('cancelled');
        }
      })
    );
  });
});

describe('the warning folds', () => {
  const pending = (list: CeremonyChain[], reads: RecoveryRequestOnChain[]) => ({
    requestId: `0x${'7f'.repeat(32)}` as Hex,
    account: `0x${'2f'.repeat(20)}` as Hex,
    subject: `0x${'ab'.repeat(64)}` as Hex,
    expiry: '2030-01-31T00:00:00.000Z',
    createdAt: '2030-01-01T00:00:00.000Z',
    chains: list,
    onChain: reads,
    threshold: 2,
    collected: 1,
  });

  it('never says a request still needs approvals once a network is approved, and calls it waiting while one still waits', () => {
    fc.assert(
      fc.property(networksRead, ([list, reads]) => {
        const approved =
          list.some((entry) => entry.status === 'PENDING' || entry.status === 'REQUESTED') ||
          reads.some((read) => read.pending === true);
        if (!approved) return;
        const request = pending(list, reads);
        expect(recoveryWarningText(request, (ids) => ids.join(','))).not.toMatch(/needs .*approval|still needs/);
        // A network the backend reports waiting whose manager holds no request waits no more there.
        const readOf = (chainId: number) => reads.find((read) => read.chainId === chainId);
        const waiting =
          list.some(
            (entry) =>
              entry.status === 'PENDING' || (entry.status === 'REQUESTED' && readOf(entry.chainId)?.pending !== false)
          ) || reads.some((read) => read.pending === true);
        // A network holding it while the backend reports it closed there is said first, as open.
        if (waiting) expect(['waiting', 'cancel-failed', 'reported-closed']).toContain(recoveryWarningStage(request));
        else expect(recoveryWarningStage(request)).not.toBe('waiting');
      })
    );
  });

  it('always says something and never that nothing will change', () => {
    fc.assert(
      fc.property(networksRead, ([list, reads]) => {
        const text = recoveryWarningText(pending(list, reads), (ids) => ids.join(','));
        expect(text).toMatch(/\w/);
        expect(text).not.toMatch(/Nothing changes/);
      })
    );
  });
});

describe('the relayed change folds', () => {
  it('labels every relayer status with words', () => {
    fc.assert(
      fc.property(fc.constantFrom(...ADMIN_STATUSES), (adminStatus) => {
        expect(RECOVERY_RELAY_STATE_TEXT[recoveryRelayState(adminStatus)]).toMatch(/\w/);
      })
    );
  });

  it('never shows a change that did not land as applied, nor waits on it as in flight', () => {
    fc.assert(
      fc.property(fc.constantFrom<AdminBatchStatus>('NOT_DELIVERED', 'DISABLED'), (adminStatus) => {
        expect(['active', 'up-to-date', 'updating']).not.toContain(recoveryRelayState(adminStatus));
      })
    );
  });
});
