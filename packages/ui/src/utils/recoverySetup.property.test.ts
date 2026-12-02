// The setup screen's folds over every status core and the relayer can send: each reads as a
// label, the outcome never says recovery is on unless a network took the change, and a wait is
// said in whole human units, exactly. The status lists are written out here, not read from this
// package's own maps, so a status a map forgets shows up.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { AdminBatchStatus, RecoveryNetworkStatus, RecoverySkippedNetwork } from '@jaw.id/core';
import {
  RECOVERY_NETWORK_NOTE_TEXT,
  RECOVERY_RELAY_STATE_TEXT,
  formatRecoveryDelay,
  recoveryNetworkNote,
  recoveryRelayState,
  recoverySetupOutcome,
  recoverySetupOutcomeTitle,
} from './recoverySetup';

fc.configureGlobal({ seed: 0x5e7, numRuns: 500 });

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

const NETWORK_STATUSES = [
  'ready',
  'not-deployed',
  'not-available',
  'not-owner',
  'behind',
  'out-of-sync',
  'unreachable',
] as const satisfies readonly RecoveryNetworkStatus[];

const SKIP_REASONS = [
  'behind',
  'out-of-sync',
  'not-owner',
  'unreachable',
] as const satisfies readonly RecoverySkippedNetwork['reason'][];

/** The statuses that mean a network holds the change: it landed, or held it already. */
const APPLIED: readonly AdminBatchStatus[] = ['COMPLETED', 'SKIPPED'];

const chains = fc.array(
  fc.record({ chainId: fc.integer({ min: 1, max: 100_000 }), status: fc.constantFrom(...ADMIN_STATUSES) }),
  { maxLength: 8 }
);

describe('no status reads as an undefined label', () => {
  it('names every relayer status on the outcome list', () => {
    fc.assert(
      fc.property(fc.constantFrom(...ADMIN_STATUSES), (status) => {
        const label = RECOVERY_RELAY_STATE_TEXT[recoveryRelayState(status)];
        expect(typeof label).toBe('string');
        expect(label.length).toBeGreaterThan(0);
      })
    );
  });

  it('says in a sentence naming it why every network left out of a change is left out', () => {
    fc.assert(
      fc.property(fc.constantFrom(...NETWORK_STATUSES), fc.boolean(), (status, enabledByTransaction) => {
        const note = recoveryNetworkNote({ status, ...(enabledByTransaction && { enabledByTransaction }) }, 'Base');
        if (status === 'ready' || status === 'not-deployed') {
          expect(note).toBeNull();
          return;
        }
        expect(note).toContain('Base');
        expect(note).not.toMatch(/undefined|after your next transaction|covered/i);
      })
    );
  });

  it('says why for every reason a change was not relayed to a network', () => {
    fc.assert(
      fc.property(fc.constantFrom(...SKIP_REASONS), (reason) => {
        expect(RECOVERY_NETWORK_NOTE_TEXT[reason]('Base')).toContain('Base');
      })
    );
  });

  it('titles every outcome of a setup or an edit', () => {
    fc.assert(
      fc.property(chains, fc.boolean(), (list, isFirstSetup) => {
        const title = recoverySetupOutcomeTitle(
          recoverySetupOutcome(list.map((c) => ({ ...c, txHash: null }))),
          isFirstSetup
        );
        expect(typeof title).toBe('string');
        expect(title.length).toBeGreaterThan(0);
      })
    );
  });
});

describe('the outcome says recovery is on only when a network took the change', () => {
  it('never says "on" or "updated" while no network holds it', () => {
    fc.assert(
      fc.property(chains, fc.boolean(), (list, isFirstSetup) => {
        const title = recoverySetupOutcomeTitle(
          recoverySetupOutcome(list.map((c) => ({ ...c, txHash: null }))),
          isFirstSetup
        );
        const applied = list.some((chain) => APPLIED.includes(chain.status));
        if (!applied) {
          expect(title).not.toBe('Recovery is on');
          expect(title).not.toBe('Recovery updated');
        }
        if (applied) expect(['Recovery is on', 'Recovery updated']).toContain(title);
      })
    );
  });

  it('says it wasn’t changed once nothing holds it and nothing is on its way', () => {
    const settledUnapplied = fc.array(
      fc.record({
        chainId: fc.nat(),
        status: fc.constantFrom<AdminBatchStatus>('EXPIRED', 'DEAD', 'NOT_DELIVERED', 'DISABLED'),
      }),
      { maxLength: 6 }
    );
    fc.assert(
      fc.property(settledUnapplied, fc.boolean(), (list, isFirstSetup) => {
        const outcome = recoverySetupOutcome(list.map((c) => ({ ...c, txHash: null })));
        expect(recoverySetupOutcomeTitle(outcome, isFirstSetup)).toBe('Recovery wasn’t changed');
      })
    );
  });
});

/** The seconds a wait as the screens say it stands for, read back from its words. */
function secondsOf(text: string): number {
  if (text === 'no wait') return 0;
  const units: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86_400 };
  const parts = [...text.matchAll(/(\d+) (second|minute|hour|day)s?/g)];
  expect(parts.map((part) => part[0]).join(' ')).toBe(text);
  return parts.reduce((sum, [, count, unit]) => sum + Number(count) * units[unit], 0);
}

describe('a wait is said in whole human units', () => {
  // Every wait the manager can store: a uint32 of seconds.
  const wait = fc.oneof(
    fc.integer({ min: 0, max: 0xffffffff }),
    fc.integer({ min: 0, max: 400 }).map((days) => days * 86_400),
    fc.integer({ min: 0, max: 200 }).map((hours) => hours * 3600)
  );

  it('never as "0h", a fractional hour or an abbreviation, and always exactly', () => {
    fc.assert(
      fc.property(wait, (seconds) => {
        const text = formatRecoveryDelay(seconds);
        expect(text).not.toMatch(/\b0h\b|\d\.\d|\dh\b|\bmin\b|\d s\b/);
        expect(secondsOf(text)).toBe(seconds);
      })
    );
  });
});
