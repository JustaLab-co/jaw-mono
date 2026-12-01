// The folds from the backend's per-network statuses to what the screens say, over every status the
// backend can send. The status lists are written from the backend's runbook ("Statuses a client
// sees"), not read from this package's own maps, so a status a map forgets shows up here.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  type AdminBatchStatus,
  type CeremonyChain,
  type CeremonyChainStatus,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import {
  RECOVERY_REQUEST_ENDING_TEXT,
  RECOVERY_REQUEST_NETWORK_TEXT,
  guardianApprovalBlock,
  isRecoveryRequestSettled,
  recoveryCancellableChainIds,
  recoveryRequestStage,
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

const KEY = `0x${'51'.repeat(64)}` as Hex;
const guardians = [
  {
    recoveryId: `0x${'01'.repeat(32)}` as Hex,
    provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
    commitment: KEY,
    delay: 0,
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
        const held = [...list.filter((entry) => entry.status !== 'COLLECTING'), chain(99, 'QUEUE_BLOCKED')];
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

  it('cancels again where a cancel did not land, and never where recovery is paused, held or never reached', () => {
    fc.assert(
      fc.property(chains, (list) => {
        const cancellable = recoveryCancellableChainIds({ chains: list });
        for (const entry of list) {
          if (entry.status === 'CANCEL_NOT_DELIVERED') expect(cancellable).toContain(entry.chainId);
          if (['DISABLED', 'QUEUE_BLOCKED', 'NOT_INCLUDED'].includes(entry.status)) {
            expect(cancellable).not.toContain(entry.chainId);
          }
        }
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
