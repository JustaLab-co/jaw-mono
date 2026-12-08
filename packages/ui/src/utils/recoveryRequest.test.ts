// The guardian's and the owner's vocabulary: when a request was opened, the soonest it could
// finish, what stops a guardian approving, where a cancel goes and how it ended, what the owner's
// warning says, and where a request stands.
import { describe, it, expect } from 'vitest';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  RecoveryListIncompleteError,
  RecoveryNetworkCancelError,
  recoveryCancelNetworks,
  recoveryRequestCode,
  standardErrors,
  type CeremonyChain,
  type RecoveryChainConfig,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import {
  RECOVERY_REQUEST_NETWORK_TEXT,
  formatRecoveryCouldFinish,
  formatRecoveryLocale,
  formatRecoveryOpenUntil,
  formatRecoveryOpened,
  formatRecoveryOpenedAt,
  guardianApprovalBlock,
  guardianApprovalRefusal,
  isRecoveryRequestSettled,
  recoveryCancelAgainChainIds,
  recoveryCancelFound,
  recoveryCancelFoundResult,
  recoveryCancelHeadline,
  recoveryCancelOutcomes,
  recoveryCancelPausedChainIds,
  recoveryApproveLink,
  recoveryNetworkCancelOutcome,
  recoveryNetworkCancelResult,
  recoveryNetworkCancelRetryable,
  recoveryNetworkCancelText,
  recoveryNewPasskeyIsOwner,
  recoveryClosedOnChainIds,
  recoveryClosedOnText,
  recoveryCodeOf,
  recoveryNetworkText,
  recoveryNothingToCancel,
  recoveryOnNetworks,
  recoveryRequestEndingText,
  recoveryRequestStage,
  recoveryWarningDueAt,
  recoveryWarningSaysCancel,
  recoveryWarningStage,
  recoveryWarningText,
  sortRecoveryWarnings,
  type PendingRecovery,
} from './recoveryRequest';

const NOW = new Date(2026, 10, 4, 15, 0);
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).toISOString();
const chain = (chainId: number, status: CeremonyChain['status'], executeAt: string | null = null): CeremonyChain => ({
  chainId,
  status,
  executeAt,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});
const held = (chainId: number, executeAt: string | null): RecoveryRequestOnChain => ({
  chainId,
  pending: true,
  executeAt,
});
const gone = (chainId: number): RecoveryRequestOnChain => ({ chainId, pending: false, executeAt: null });
const unread = (chainId: number): RecoveryRequestOnChain => ({ chainId, pending: null, executeAt: null });
const names = (chainIds: number[]) => chainIds.map((chainId) => `#${chainId}`).join(' and ');

describe('when a request was opened', () => {
  // The reader's own locale: these runs read in American English, the runtime's default here.
  it('reads today, yesterday, then the date, in a row and inside a sentence', () => {
    expect(formatRecoveryOpened(at(4, 14, 36), {}, NOW)).toBe('Today, 2:36 PM');
    expect(formatRecoveryOpened(at(4, 14, 35), { midSentence: true }, NOW)).toBe('today, 2:35 PM');
    expect(formatRecoveryOpened(at(3, 9, 2), {}, NOW)).toBe('Yesterday, 9:02 AM');
    expect(formatRecoveryOpened(at(1, 9, 2), { midSentence: true }, NOW)).toBe('Nov 1, 9:02 AM');
    expect(formatRecoveryOpenedAt(at(4, 14, 36), NOW)).toBe('today at 2:36 PM');
    expect(formatRecoveryOpenedAt(at(1, 9, 2), NOW)).toBe('on Nov 1 at 9:02 AM');
  });
});

describe('dates and times on the recovery screens', () => {
  const when = new Date(2026, 11, 4, 14, 52);

  it('follow the reader’s locale through one formatter, never a pinned one', () => {
    const parts = { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' } as const;

    expect(formatRecoveryLocale(when, parts, 'en-US')).toBe('Fri, Dec 4, 2:52 PM');
    expect(formatRecoveryLocale(when, parts, 'en-GB')).toBe('Fri 4 Dec, 14:52');
    expect(formatRecoveryLocale(when, parts)).toBe(when.toLocaleString(undefined, parts));
  });

  it('say when a request closes in the reader’s locale', () => {
    expect(formatRecoveryOpenUntil(when.toISOString(), new Date(2026, 10, 4, 15, 0))).toBe(
      `${when.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} · 30 days`
    );
  });
});

describe('the soonest a request could finish', () => {
  const DAY2 = 172_800;

  it('counts the wait from the approvals still missing', () => {
    const collecting = { chains: [chain(8453, 'COLLECTING')], threshold: 3 };
    expect(formatRecoveryCouldFinish({ ...collecting, collected: 2 }, DAY2, NOW)).toBe(
      '2 days after the next approval'
    );
    expect(formatRecoveryCouldFinish({ ...collecting, collected: 0 }, DAY2, NOW)).toBe('2 days after 3 more approvals');
  });

  it('says a request with no wait can finish right after the approvals still missing, never "0h"', () => {
    const collecting = { chains: [chain(8453, 'COLLECTING')], threshold: 3 };
    expect(formatRecoveryCouldFinish({ ...collecting, collected: 2 }, 0, NOW)).toBe('Right after the next approval');
    expect(formatRecoveryCouldFinish({ ...collecting, collected: 1 }, 0, NOW)).toBe('Right after 2 more approvals');
    expect(formatRecoveryCouldFinish({ chains: [chain(8453, 'PENDING')], threshold: 1, collected: 1 }, 0, NOW)).toBe(
      'Any moment now'
    );
  });

  it('says the wait could not be loaded when the network the guardians are read from did not answer', () => {
    const unreadDetails = { chains: [chain(8453, 'COLLECTING')], threshold: null, collected: null };
    const text = formatRecoveryCouldFinish(unreadDetails, null, NOW);

    expect(text).toBe('Couldn’t be loaded');
    expect(text).not.toMatch(/NaN|Not set/);
    // A network already waiting out its delay still has its own due time.
    const due = { ...unreadDetails, chains: [chain(8453, 'REQUESTED', at(6, 13, 10))] };
    expect(formatRecoveryCouldFinish(due, null, NOW)).toBe('Fri 1:10 PM');
  });

  it('is the first network’s due time once one is waiting, else the wait from now', () => {
    const waiting = {
      chains: [chain(8453, 'REQUESTED', at(6, 14, 52)), chain(1, 'REQUESTED', at(6, 13, 10)), chain(10, 'PENDING')],
      collected: 2,
      threshold: 2,
    };
    expect(formatRecoveryCouldFinish(waiting, DAY2, NOW)).toBe('Fri 1:10 PM');
    expect(formatRecoveryCouldFinish({ ...waiting, chains: [chain(10, 'PENDING')] }, DAY2, NOW)).toBe(
      '2 days from now'
    );
  });

  // The backend calls the request failed on Base, still collecting elsewhere, while Base's manager
  // holds it: the time Base knows is when it can complete, not a wait after the next approval.
  it('is the time a network’s manager holds the request to, whatever the backend says there', () => {
    const collecting = { chains: [chain(8453, 'FAILED'), chain(1, 'COLLECTING')], collected: 1, threshold: 3 };

    expect(formatRecoveryCouldFinish(collecting, DAY2, NOW, [held(8453, at(5, 9, 30)), gone(1)])).toBe('Thu 9:30 AM');
    expect(formatRecoveryCouldFinish(collecting, DAY2, NOW, [gone(8453), gone(1)])).toBe(
      '2 days after 2 more approvals'
    );
  });

  it('is the time the backend knows for a request whose cancel did not land, or that is paused once queued', () => {
    const base = { collected: 1, threshold: 3 };

    expect(
      formatRecoveryCouldFinish({ ...base, chains: [chain(8453, 'CANCEL_NOT_DELIVERED', at(6, 8, 0))] }, DAY2, NOW)
    ).toBe('Fri 8:00 AM');
    expect(formatRecoveryCouldFinish({ ...base, chains: [chain(8453, 'DISABLED', at(5, 7, 0))] }, DAY2, NOW)).toBe(
      'Thu 7:00 AM'
    );
  });

  // A cancel sent straight to #8453's manager: the backend still reports it waiting there.
  it('leaves out the time of a network the backend reports waiting whose manager holds no request', () => {
    const waiting = {
      chains: [chain(8453, 'REQUESTED', at(5, 9, 30)), chain(1, 'REQUESTED', at(6, 13, 10))],
      collected: 2,
      threshold: 2,
    };

    expect(formatRecoveryCouldFinish(waiting, DAY2, NOW, [gone(8453), held(1, at(6, 13, 10))])).toBe('Fri 1:10 PM');
    expect(formatRecoveryCouldFinish(waiting, DAY2, NOW, [gone(8453), unread(1)])).toBe('Fri 1:10 PM');
  });

  it('counts the wait from now for a request a network holds with no time read', () => {
    const collecting = { chains: [chain(8453, 'COLLECTING')], collected: 1, threshold: 3 };

    expect(formatRecoveryCouldFinish(collecting, DAY2, NOW, [held(8453, null)])).toBe('2 days from now');
  });
});

describe('what stops a guardian approving', () => {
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

  it('a known key that is none of the guardians, then a request that moved on', () => {
    const collecting = { guardians, chains: [chain(8453, 'COLLECTING')] };
    expect(guardianApprovalBlock(collecting, KEY.toUpperCase().replace('0X', '0x') as Hex)).toBeNull();
    expect(guardianApprovalBlock(collecting, `0x${'8f'.repeat(64)}`)).toBe('not-guardian');
    // A key not known here is core's to judge.
    expect(guardianApprovalBlock(collecting)).toBeNull();
    expect(guardianApprovalBlock({ guardians, chains: [chain(8453, 'REQUESTED')] }, KEY)).toBe('closed');
    expect(guardianApprovalBlock({ guardians, chains: [chain(8453, 'CANCELLED')] }, KEY)).toBe('closed');
  });

  it('lets a guardian approve a request held back after enough approvals, since approving again sends it', () => {
    expect(guardianApprovalBlock({ guardians, chains: [chain(8453, 'QUEUE_BLOCKED')] }, KEY)).toBeNull();
    expect(
      guardianApprovalBlock({ guardians, chains: [chain(8453, 'QUEUE_BLOCKED'), chain(1, 'DISABLED')] })
    ).toBeNull();
  });

  it('lets nobody approve while the guardians could not be read', () => {
    expect(guardianApprovalBlock({ guardians: null, chains: [chain(8453, 'COLLECTING')] }, KEY)).toBe('unreadable');
    expect(guardianApprovalBlock({ guardians: null, chains: [chain(8453, 'QUEUE_BLOCKED')] })).toBe('unreadable');
    // A request that moved on says so, whatever its guardians.
    expect(guardianApprovalBlock({ guardians: null, chains: [chain(8453, 'EXPIRED')] }, KEY)).toBe('closed');
  });

  it('does not take approvals while recovery is paused everywhere the request would move', () => {
    expect(guardianApprovalBlock({ guardians, chains: [chain(8453, 'DISABLED')] }, KEY)).toBe('closed');
  });
});

describe('what core’s refusal of an approval says', () => {
  const refused = (message: string) => standardErrors.rpc.invalidParams({ message });

  it('names each refusal for what it is, and only a real "not a guardian" as that', () => {
    expect(guardianApprovalRefusal(refused('This signer is not a guardian of recovery request 0x01'))).toBe(
      'not-guardian'
    );
    expect(
      guardianApprovalRefusal(refused('Recovery request 0x01 expired at 2026-11-01; it can no longer be approved'))
    ).toBe('expired');
    expect(
      guardianApprovalRefusal(
        refused('The guardians of recovery request 0x01 could not be read: chain 8453 did not answer; try again')
      )
    ).toBe('unreadable');
    expect(guardianApprovalRefusal(refused('Recovery request 0x01 does not match the ceremony returned for it'))).toBe(
      'unverified'
    );
  });

  it('never takes a request whose expiry can’t be read as expired', () => {
    expect(guardianApprovalRefusal(refused('Recovery request 0x01 has no valid expiry'))).toBeNull();
  });

  it('is no refusal for an error that is not -32602, such as the network failing', () => {
    expect(guardianApprovalRefusal(new Error('Network Error'))).toBeNull();
    expect(guardianApprovalRefusal(new RecoveryListIncompleteError(`0x${'11'.repeat(20)}`))).toBeNull();
    expect(guardianApprovalRefusal(null)).toBeNull();
  });
});

describe('where a request stands', () => {
  it.each([
    ['held back after enough approvals', [chain(8453, 'QUEUE_BLOCKED'), chain(1, 'QUEUE_BLOCKED')], 'held'],
    ['paused on its only network', [chain(8453, 'DISABLED')], 'paused'],
    ['paused on one network and waiting on another', [chain(8453, 'DISABLED'), chain(1, 'REQUESTED')], 'waiting'],
    [
      'paused on one network and collecting on another',
      [chain(8453, 'DISABLED'), chain(1, 'COLLECTING')],
      'collecting',
    ],
    ['left out of one network and waiting on another', [chain(8453, 'NOT_INCLUDED'), chain(1, 'REQUESTED')], 'waiting'],
    [
      'left out of one network and recovered on another',
      [chain(8453, 'NOT_INCLUDED'), chain(1, 'EXECUTED')],
      'recovered',
    ],
    ['live where a cancel did not land', [chain(8453, 'CANCEL_NOT_DELIVERED'), chain(1, 'CANCELLED')], 'waiting'],
    ['recovered on one network and paused on another', [chain(8453, 'EXECUTED'), chain(1, 'DISABLED')], 'recovered'],
    [
      'recovered on one network and still waiting on another',
      [chain(8453, 'EXECUTED'), chain(1, 'REQUESTED')],
      'recovered',
    ],
    ['recovered on one network and failed on another', [chain(8453, 'FAILED'), chain(1, 'EXECUTED')], 'recovered'],
    // SKIPPED says only that the request is no longer pending there: cancelled, or completed by
    // someone else. Neither is claimed.
    ['found with nothing left to do on every network', [chain(8453, 'SKIPPED'), chain(1, 'SKIPPED')], 'closed'],
    [
      'with nothing left to do on its one network beside one it never reached',
      [chain(8453, 'SKIPPED'), chain(1, 'NOT_INCLUDED')],
      'closed',
    ],
    [
      'cancelled by an owner on one network and found closed on another',
      [chain(8453, 'CANCELLED'), chain(1, 'SKIPPED')],
      'cancelled',
    ],
    [
      'with nothing left to do on one network and failed on another',
      [chain(8453, 'SKIPPED'), chain(1, 'FAILED')],
      'failed',
    ],
    ['with no network at all', [], 'unknown'],
  ] as const)('a request %s', (_, chains, stage) => {
    expect(recoveryRequestStage({ chains: [...chains] })).toBe(stage);
  });

  // A cancel sent straight to the manager leaves the backend reporting REQUESTED until the wait
  // would have ended there, then SKIPPED.
  it('reads a network the backend reports waiting as closed where the manager was read and holds no request', () => {
    const waiting = { chains: [chain(8453, 'REQUESTED', at(6, 13, 10))] };

    expect(recoveryRequestStage(waiting, [gone(8453)])).toBe('closed');
    expect(recoveryRequestStage(waiting, [held(8453, at(6, 13, 10))])).toBe('waiting');
    expect(recoveryRequestStage(waiting, [unread(8453)])).toBe('waiting');
    expect(recoveryRequestStage(waiting, null)).toBe('waiting');
    expect(recoveryRequestStage(waiting)).toBe('waiting');
  });

  it('keeps a request waiting on its other networks when one of them is closed on chain', () => {
    const two = { chains: [chain(8453, 'REQUESTED'), chain(1, 'REQUESTED')] };

    expect(recoveryRequestStage(two, [gone(8453), held(1, null)])).toBe('waiting');
    expect(recoveryRequestStage(two, [gone(8453), gone(1)])).toBe('closed');
    expect(recoveryRequestStage({ chains: [chain(8453, 'REQUESTED'), chain(1, 'CANCELLED')] }, [gone(8453)])).toBe(
      'cancelled'
    );
  });

  it('names the networks the backend reports waiting whose manager holds no request, and none it could not read', () => {
    const request = {
      chains: [chain(8453, 'REQUESTED'), chain(1, 'REQUESTED'), chain(10, 'REQUESTED'), chain(42_161, 'PENDING')],
    };
    const onChain = [gone(8453), unread(1), held(10, null), gone(42_161)];

    expect(recoveryClosedOnChainIds(request, onChain)).toEqual([8453]);
    expect(recoveryClosedOnChainIds(request, null)).toEqual([]);
    expect(recoveryClosedOnText([8453, 1], names)).toBe('Closed on #8453 and #1.');
  });

  it('labels every network status in plain words', () => {
    expect(RECOVERY_REQUEST_NETWORK_TEXT.QUEUE_BLOCKED).toBe('On hold');
    expect(RECOVERY_REQUEST_NETWORK_TEXT.NOT_INCLUDED).toBe('Set up after this request');
    expect(RECOVERY_REQUEST_NETWORK_TEXT.SKIPPED).toBe('Closed');
    expect(RECOVERY_REQUEST_NETWORK_TEXT.CANCEL_NOT_DELIVERED).toBe('Cancel didn’t go through');
    expect(RECOVERY_REQUEST_NETWORK_TEXT.DISABLED).toBe('Paused');
  });

  it('labels a network the backend reports ended as still open where the manager holds the request', () => {
    expect(recoveryNetworkText(chain(1, 'FAILED'), held(1, at(6, 12)))).toBe('Still open');
    expect(recoveryNetworkText(chain(1, 'FAILED'), gone(1))).toBe('Didn’t go through');
    expect(recoveryNetworkText(chain(1, 'FAILED'))).toBe('Didn’t go through');
  });

  it('labels a network the backend reports waiting as closed where the manager holds no request', () => {
    expect(recoveryNetworkText(chain(1, 'REQUESTED', at(6, 12)), gone(1))).toBe('Closed');
    expect(recoveryNetworkText(chain(1, 'REQUESTED', at(6, 12)), unread(1))).toBe('Finishing…');
    expect(recoveryNetworkText(chain(1, 'REQUESTED', at(6, 12)), held(1, at(6, 12)))).toBe('Finishing…');
  });
});

describe('an ending as the status screen says it', () => {
  it('says nothing changed only while the manager holds the request on no network', () => {
    expect(recoveryRequestEndingText('failed', [gone(8453)], names, NOW).detail).toBe(
      'Something went wrong on the network. Nothing in the account changed.'
    );

    const open = recoveryRequestEndingText('failed', [gone(8453), held(1, at(6, 13, 10))], names, NOW);
    expect(open.title).toBe('Recovery didn’t finish.');
    expect(open.detail).toContain('The request is still open on #1, where it can complete from');
    expect(open.detail).not.toContain('Nothing in the account changed');
  });

  it('says a cancelled request is not cancelled everywhere while it is live on a network', () => {
    const open = recoveryRequestEndingText('cancelled', [gone(8453), held(1, null)], names, NOW);

    expect(open.title).toBe('Not cancelled everywhere.');
    expect(open.detail).toContain('The request is still open on #1.');
  });
});

describe('whether a request can still move', () => {
  it.each(['QUEUE_BLOCKED', 'DISABLED', 'CANCEL_NOT_DELIVERED'] as const)(
    'keeps following a request with a network %s',
    (status) => {
      expect(isRecoveryRequestSettled({ chains: [chain(8453, status), chain(1, 'CANCELLED')] })).toBe(false);
    }
  );

  it('stops once every network ended, a network the request never reached included', () => {
    expect(isRecoveryRequestSettled({ chains: [chain(8453, 'EXECUTED'), chain(1, 'NOT_INCLUDED')] })).toBe(true);
  });
});

describe('the networks a recovery can run on', () => {
  const method = {
    recoveryId: `0x${'01'.repeat(32)}` as Hex,
    provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
    commitment: `0x${'51'.repeat(64)}` as Hex,
    delay: 0,
    recognized: true,
  };

  it('leaves out a network that did not answer, as nothing is known there', () => {
    const networks = recoveryOnNetworks([
      { chainId: 8453, status: 'UNREACHABLE', deployed: null, enrolled: null, threshold: null, recoveries: null },
      { chainId: 1, status: 'OK', deployed: true, enrolled: true, threshold: 1, recoveries: [method] },
    ]);

    expect(networks.map((network) => network.chainId)).toEqual([1]);
  });
});

describe('where a cancel signed now goes, as core decides it', () => {
  const on = (chainId: number, deployed = true): RecoveryChainConfig => ({
    chainId,
    status: 'OK',
    deployed,
    enrolled: deployed,
    threshold: 1,
    recoveries: [],
  });
  const owned = (entries: Array<[number, boolean | null]>) => new Map(entries);
  const EXECUTE_AT = at(6, 13, 10);

  it('sends it where the request waits and the key owns the account, and says why each other is left out', () => {
    const networks = recoveryCancelNetworks(
      { chains: [chain(1, 'REQUESTED', EXECUTE_AT), chain(10, 'PENDING'), chain(8453, 'EXECUTED')] },
      [held(1, EXECUTE_AT), gone(10), gone(8453)],
      [on(1), on(10), on(8453)],
      owned([
        [1, true],
        [10, true],
      ])
    );

    expect(networks).toEqual([
      { chainId: 1, status: 'cancel-requested' },
      { chainId: 10, status: 'cancel-requested' },
      { chainId: 8453, status: 'skipped', reason: 'nothing-to-cancel' },
    ]);
  });

  it('leaves out a network where the signing key is not an owner, or its ownership could not be read', () => {
    const networks = recoveryCancelNetworks(
      { chains: [chain(1, 'REQUESTED', EXECUTE_AT), chain(10, 'REQUESTED', EXECUTE_AT)] },
      [held(1, EXECUTE_AT), held(10, EXECUTE_AT)],
      [on(1), on(10)],
      owned([
        [1, false],
        [10, null],
      ])
    );

    expect(networks).toEqual([
      { chainId: 1, status: 'skipped', reason: 'not-owner' },
      { chainId: 10, status: 'skipped', reason: 'unreachable' },
    ]);
  });

  it('leaves out a network where recovery is switched off, though the manager holds the request there', () => {
    const networks = recoveryCancelNetworks(
      { chains: [chain(1, 'DISABLED', EXECUTE_AT), chain(10, 'REQUESTED', EXECUTE_AT)] },
      [held(1, EXECUTE_AT), held(10, EXECUTE_AT)],
      // The config read lists only the networks where recovery is on.
      [on(10)],
      owned([[10, true]])
    );

    expect(networks).toEqual([
      { chainId: 1, status: 'skipped', reason: 'switched-off' },
      { chainId: 10, status: 'cancel-requested' },
    ]);
  });

  it.each(['FAILED', 'NOT_INCLUDED', 'SKIPPED', 'EXPIRED'] as const)(
    'sends it where the manager holds the request though the backend says %s there',
    (status) => {
      const [network] = recoveryCancelNetworks(
        { chains: [chain(10, status)] },
        [held(10, EXECUTE_AT)],
        [on(10)],
        owned([[10, true]])
      );
      expect(network).toEqual({ chainId: 10, status: 'cancel-requested' });
    }
  );

  it('never takes a network it could not read as having nothing to cancel', () => {
    const networks = recoveryCancelNetworks(
      { chains: [chain(1, 'FAILED'), chain(10, 'REQUESTED', EXECUTE_AT)] },
      [unread(1), unread(10)],
      [on(1), on(10)],
      owned([[10, true]])
    );

    expect(networks).toEqual([
      { chainId: 1, status: 'skipped', reason: 'unreachable' },
      { chainId: 10, status: 'cancel-requested' },
    ]);
  });

  it('leaves out a network where the account has no code, as one where the key owns nothing', () => {
    const [network] = recoveryCancelNetworks({ chains: [chain(1, 'PENDING')] }, [gone(1)], [on(1, false)], owned([]));
    expect(network).toEqual({ chainId: 1, status: 'skipped', reason: 'not-owner' });
  });
});

describe('whether there is nothing to cancel', () => {
  it('only when no network is cancellable by status and the manager holds the request on none', () => {
    expect(recoveryNothingToCancel({ chains: [chain(1, 'COLLECTING')] }, [gone(1)])).toBe(true);
    expect(recoveryNothingToCancel({ chains: [chain(1, 'EXECUTED'), chain(10, 'FAILED')] }, [gone(1), gone(10)])).toBe(
      true
    );
  });

  it('never while a network is live on chain, could not be read, or is cancellable by status', () => {
    expect(recoveryNothingToCancel({ chains: [chain(1, 'FAILED')] }, [held(1, null)])).toBe(false);
    expect(recoveryNothingToCancel({ chains: [chain(1, 'FAILED')] }, [unread(1)])).toBe(false);
    expect(recoveryNothingToCancel({ chains: [chain(1, 'REQUESTED')] }, [unread(1)])).toBe(false);
    expect(recoveryNothingToCancel({ chains: [chain(1, 'COLLECTING')] }, null)).toBe(false);
  });

  it.each(['PENDING', 'CANCEL_NOT_DELIVERED', 'DISABLED'] as const)(
    'never while the backend may still send the request on a network it reports %s, whatever the manager holds now',
    (status) => {
      expect(recoveryNothingToCancel({ chains: [chain(1, status)] }, [gone(1)])).toBe(false);
    }
  );

  it('once the manager holds no request on a network the backend still reports waiting out its delay', () => {
    expect(recoveryNothingToCancel({ chains: [chain(1, 'REQUESTED', at(6, 12))] }, [gone(1)])).toBe(true);
    expect(
      recoveryNothingToCancel({ chains: [chain(1, 'REQUESTED', at(6, 12)), chain(10, 'REQUESTED')] }, [
        gone(1),
        held(10, null),
      ])
    ).toBe(false);
  });
});

describe('how a relayed cancel ended', () => {
  const requested = (chainId: number) => ({ chainId, status: 'cancel-requested' as const });

  it('reads cancelled only once every network that had the request does', () => {
    const networks = [
      requested(1),
      requested(10),
      { chainId: 8453, status: 'skipped' as const, reason: 'nothing-to-cancel' as const },
    ];
    const relayed = [
      { chainId: 1, status: 'COMPLETED' as const, txHash: null },
      { chainId: 10, status: 'SUBMITTED' as const, txHash: null },
    ];

    const outcomes = recoveryCancelOutcomes(networks, relayed, null);
    expect(outcomes.map((network) => network.outcome)).toEqual(['cancelled', 'on-its-way', 'nothing-there']);
    expect(recoveryCancelHeadline(outcomes)).toBe('on-its-way');

    const landed = recoveryCancelOutcomes(networks, relayed, {
      chains: [chain(1, 'CANCELLED'), chain(10, 'CANCELLED'), chain(8453, 'EXECUTED')],
    });
    // The request's own word wins: executed on a network the cancel had nothing to do on.
    expect(landed.map((network) => network.outcome)).toEqual(['cancelled', 'cancelled', 'went-through']);
    expect(recoveryCancelHeadline(landed)).toBe('not-everywhere');
  });

  it('is not cancelled everywhere once one network did not, or will not, take it', () => {
    const outcomes = recoveryCancelOutcomes(
      [requested(1), { chainId: 10, status: 'skipped', reason: 'not-owner' }],
      [{ chainId: 1, status: 'COMPLETED', txHash: null }],
      null
    );

    expect(outcomes).toEqual([
      { chainId: 1, outcome: 'cancelled' },
      { chainId: 10, outcome: 'not-sent', reason: 'not-owner' },
    ]);
    expect(recoveryCancelHeadline(outcomes)).toBe('not-everywhere');
    expect(
      recoveryCancelHeadline(
        recoveryCancelOutcomes([requested(1)], [{ chainId: 1, status: 'NOT_DELIVERED', txHash: null }], null)
      )
    ).toBe('not-everywhere');
  });
});

describe('where a cancel can still go after one was relayed', () => {
  const outcomes = [
    { chainId: 1, outcome: 'not-cancelled' as const },
    { chainId: 10, outcome: 'not-sent' as const, reason: 'unreachable' as const },
    { chainId: 8453, outcome: 'paused' as const },
    { chainId: 42161, outcome: 'not-sent' as const, reason: 'switched-off' as const },
    { chainId: 137, outcome: 'not-sent' as const, reason: 'not-owner' as const },
  ];

  it('sends a relayed cancel again only where one can land: where the last ended without landing or was not read', () => {
    expect(recoveryCancelAgainChainIds(outcomes)).toEqual([1, 10]);
  });

  it('never offers a relayed cancel again where recovery is paused: only a transaction reaches it there', () => {
    expect(recoveryCancelAgainChainIds(outcomes.slice(2))).toEqual([]);
    expect(recoveryCancelPausedChainIds(outcomes)).toEqual([8453, 42161]);
  });
});

describe('whether a cancel whose answer was lost went through', () => {
  const cancelledHere = { chains: [chain(1, 'CANCELLED'), chain(10, 'NOT_INCLUDED')] };

  it('went through once the backend reads it cancelled and no network’s manager holds it', () => {
    expect(recoveryCancelFound(cancelledHere, [gone(1), gone(10)])).toBe(true);
  });

  it('did not while a network still holds the request, whatever the backend says, nor while one was not read', () => {
    expect(recoveryCancelFound(cancelledHere, [held(1, null), gone(10)])).toBe(false);
    expect(recoveryCancelFound(cancelledHere, [gone(1), held(10, null)])).toBe(false);
    expect(recoveryCancelFound(cancelledHere, [unread(1), gone(10)])).toBe(false);
    expect(recoveryCancelFound({ chains: [chain(1, 'CANCEL_NOT_DELIVERED')] }, [gone(1)])).toBe(false);
  });

  it('answers the app as a relayed cancel would: every network, cancel-requested where it reads cancelled', () => {
    expect(recoveryCancelFoundResult(cancelledHere)).toEqual({
      door: 'relay',
      chains: [],
      networks: [
        { chainId: 1, status: 'cancel-requested' },
        { chainId: 10, status: 'skipped', reason: 'nothing-to-cancel' },
      ],
    });
  });

  it('answers a cancel sent as a transaction with that network cancel-requested and the rest as shown', () => {
    const shown = [
      { chainId: 1, status: 'cancel-requested' as const },
      { chainId: 8453, status: 'skipped' as const, reason: 'switched-off' as const },
    ];

    expect(recoveryNetworkCancelResult(shown, 8453).networks).toEqual([
      { chainId: 1, status: 'cancel-requested' },
      { chainId: 8453, status: 'cancel-requested' },
    ]);
    // A network the request doesn't list is added.
    expect(recoveryNetworkCancelResult(shown, 10).networks).toEqual([
      ...shown,
      { chainId: 10, status: 'cancel-requested' },
    ]);
  });
});

describe('the owner’s warning', () => {
  const request = (overrides: Partial<PendingRecovery>): PendingRecovery => ({
    requestId: `0x${'7f'.repeat(32)}`,
    account: `0x${'2f'.repeat(20)}`,
    subject: `0x${'ab'.repeat(64)}`,
    expiry: at(30, 12),
    createdAt: at(4, 9),
    chains: [chain(1, 'COLLECTING')],
    onChain: [],
    threshold: 2,
    collected: 1,
    ...overrides,
  });

  it('says how many approvals a request still collecting needs', () => {
    expect(recoveryWarningText(request({}), names, NOW)).toBe(
      'Someone asked to add a new passkey to this account. It needs 1 more guardian approval.'
    );
    expect(recoveryWarningText(request({ collected: 0, threshold: 3 }), names, NOW)).toContain(
      'It needs 3 more guardian approvals.'
    );
    expect(recoveryWarningText(request({ collected: null, threshold: null }), names, NOW)).toContain(
      'It still needs guardian approvals.'
    );
  });

  it('says an approved request completes at its earliest time unless cancelled', () => {
    const waiting = request({
      chains: [chain(1, 'REQUESTED', at(6, 14, 52)), chain(10, 'PENDING')],
      onChain: [held(1, at(6, 13, 10)), gone(10)],
    });

    expect(recoveryWarningStage(waiting)).toBe('waiting');
    const text = recoveryWarningText(waiting, names, NOW);
    expect(text).toMatch(
      /^Your guardians approved a request to add a new passkey\. It completes on .+ unless you cancel it\.$/
    );
    expect(text).toContain('(46h 10m left)');
  });

  // A cancel sent straight to #1's manager: the backend still reports it waiting there.
  it('never takes a network the backend reports waiting as waiting where its manager holds no request', () => {
    const closedOnOne = request({
      chains: [chain(1, 'REQUESTED', at(5, 9)), chain(10, 'REQUESTED', at(6, 14, 52))],
      onChain: [gone(1), held(10, at(6, 13, 10))],
    });
    expect(recoveryWarningStage(closedOnOne)).toBe('waiting');
    expect(recoveryWarningDueAt(closedOnOne)).toBe(at(6, 13, 10));

    const uncheckedElsewhere = request({
      chains: [chain(1, 'REQUESTED', at(5, 9))],
      onChain: [gone(1), unread(10)],
      uncheckedChainIds: [10],
    });
    expect(recoveryWarningStage(uncheckedElsewhere)).toBe('unchecked');
    expect(recoveryWarningDueAt(uncheckedElsewhere)).toBeUndefined();
    expect(recoveryWarningText(uncheckedElsewhere, names, NOW)).toBe(
      'Someone asked to add a new passkey to this account. We couldn’t check #10, so it may still be open there.'
    );
  });

  it('never asks for more approvals for a request that reached a network, though its manager there holds none', () => {
    const reached = request({ chains: [chain(1, 'REQUESTED', at(5, 9)), chain(10, 'COLLECTING')], onChain: [gone(1)] });

    expect(recoveryWarningStage(reached)).not.toBe('collecting');
    expect(recoveryWarningText(reached, names, NOW)).not.toMatch(/needs .*approval|still needs/);
  });

  it('takes a request the manager holds as approved, whatever the backend says there', () => {
    expect(recoveryWarningStage(request({ chains: [chain(1, 'DISABLED')], onChain: [held(1, at(6, 13))] }))).toBe(
      'waiting'
    );
  });

  // The backend calls it failed on #1, or never listed it for #10, while that network's manager
  // holds it: anyone can complete it there once its wait ends.
  it('says a request a network holds although it was reported closed is open there, when it can complete, and to cancel it', () => {
    const failed = request({ chains: [chain(1, 'FAILED')], onChain: [held(1, at(6, 13, 10))] });
    const unlisted = request({ chains: [chain(1, 'COLLECTING')], onChain: [gone(1), held(10, at(5, 9))] });

    expect(recoveryWarningStage(failed)).toBe('reported-closed');
    expect(recoveryWarningText(failed, names, NOW)).toMatch(
      /^A recovery request is still open on #1 although it was reported as closed\. It can complete on .+ \(46h 10m left\)\. Cancel it now\.$/
    );
    expect(recoveryWarningStage(unlisted)).toBe('reported-closed');
    expect(recoveryWarningText(unlisted, names, NOW)).toMatch(
      /^A recovery request is still open on #10 although it was reported as closed\. It can complete on .+\. Cancel it now\.$/
    );
    expect(recoveryWarningText({ ...failed, onChain: [held(1, null)] }, names, NOW)).toBe(
      'A recovery request is still open on #1 although it was reported as closed. It can complete once its waiting period ends. Cancel it now.'
    );
  });

  it('names the network where a cancel did not go through', () => {
    const text = recoveryWarningText(
      request({ chains: [chain(1, 'CANCEL_NOT_DELIVERED'), chain(10, 'CANCELLED')] }),
      names,
      NOW
    );
    expect(text).toBe('A cancel didn’t go through on #1. The request is still open there.');
  });

  it('says what holding and pausing mean, with the time of day approving again can work', () => {
    expect(recoveryWarningText(request({ chains: [chain(1, 'QUEUE_BLOCKED')] }), names, NOW)).toContain(
      'it goes ahead if a guardian approves again later today'
    );
    expect(recoveryWarningText(request({ chains: [chain(1, 'DISABLED')] }), names, NOW)).toContain(
      'Recovery is paused on #1, so the request can’t move there until recovery is back on.'
    );
  });

  it('puts the request that can complete soonest first', () => {
    const later = request({ requestId: `0x${'01'.repeat(32)}`, chains: [chain(1, 'REQUESTED', at(9, 12))] });
    const sooner = request({ requestId: `0x${'02'.repeat(32)}`, chains: [chain(1, 'REQUESTED', at(5, 12))] });
    const collecting = request({ requestId: `0x${'03'.repeat(32)}`, createdAt: at(4, 14) });

    expect(sortRecoveryWarnings([collecting, later, sooner]).map((entry) => entry.requestId)).toEqual([
      sooner.requestId,
      later.requestId,
      collecting.requestId,
    ]);
  });

  // The backend calls it failed on #1, and #1 and #10 did not answer: a manager there may hold it,
  // so it counts as open and the owner is told where it could not be checked.
  it('shows a request open only because a network that may hold it could not be read, naming the networks it couldn’t check', () => {
    const unchecked = request({
      chains: [chain(1, 'FAILED')],
      onChain: [unread(1), unread(10)],
      uncheckedChainIds: [1, 10],
    });

    expect(recoveryWarningStage(unchecked)).toBe('unchecked');
    expect(recoveryWarningText(unchecked, names, NOW)).toBe(
      'Someone asked to add a new passkey to this account. We couldn’t check #1 and #10, so it may still be open there.'
    );
    // The warning still adds its "If this wasn't you, cancel it now."
    expect(recoveryWarningSaysCancel(unchecked)).toBe(false);
  });

  it('names the networks it couldn’t check whatever else it says about the request', () => {
    const collecting = request({ chains: [chain(1, 'COLLECTING')], uncheckedChainIds: [10] });
    const reportedClosed = request({
      chains: [chain(1, 'FAILED')],
      onChain: [held(1, null), unread(10)],
      uncheckedChainIds: [10],
    });

    expect(recoveryWarningStage(collecting)).toBe('collecting');
    expect(recoveryWarningText(collecting, names, NOW)).toBe(
      'Someone asked to add a new passkey to this account. It needs 1 more guardian approval. We couldn’t check #10, so it may still be open there.'
    );
    expect(recoveryWarningText(reportedClosed, names, NOW)).toBe(
      'A recovery request is still open on #1 although it was reported as closed. It can complete once its waiting period ends. We couldn’t check #10, so it may still be open there. Cancel it now.'
    );
  });

  it('puts a request it couldn’t check after the ones whose stage is known, and before one only listed as open', () => {
    const unchecked = request({
      requestId: `0x${'04'.repeat(32)}`,
      chains: [chain(1, 'FAILED')],
      uncheckedChainIds: [1],
      createdAt: at(4, 14),
    });
    const collecting = request({ requestId: `0x${'05'.repeat(32)}`, createdAt: at(4, 10) });
    const listed = request({ requestId: `0x${'06'.repeat(32)}`, chains: [chain(1, 'SKIPPED')], createdAt: at(4, 15) });

    expect(sortRecoveryWarnings([listed, unchecked, collecting]).map((entry) => entry.requestId)).toEqual([
      collecting.requestId,
      unchecked.requestId,
      listed.requestId,
    ]);
  });
});

describe('the link a guardian opens', () => {
  const ID = `0x${'7f'.repeat(32)}` as Hex;

  it('is the guardian page with the request id as its last path segment, and the page’s host', () => {
    expect(recoveryApproveLink('https://keys.jaw.id/recover/approve', ID)).toEqual({
      href: `https://keys.jaw.id/recover/approve/${ID}`,
      host: 'keys.jaw.id',
    });
  });

  it('puts one slash before the id after a page that ends with one', () => {
    expect(recoveryApproveLink('https://keys.jaw.id/recover/approve/', ID)?.href).toBe(
      `https://keys.jaw.id/recover/approve/${ID}`
    );
  });

  it('shows no link for a page with a query string or a fragment, even an empty one', () => {
    for (const page of [
      'https://keys.jaw.id/recover/approve?',
      'https://keys.jaw.id/recover/approve#x',
      'https://keys.jaw.id/recover/approve#',
      'https://keys.jaw.id/recover/approve?from=app',
    ]) {
      expect(recoveryApproveLink(page, ID)).toBeNull();
    }
  });

  it('shows no link for an id that is not 32 bytes of hex', () => {
    for (const id of ['ab/cd', '..', '', `0x${'7f'.repeat(31)}`]) {
      expect(recoveryApproveLink('https://keys.jaw.id/recover/approve', id as Hex)).toBeNull();
    }
  });

  it('shows no link for a page that is already a guardian link', () => {
    expect(recoveryApproveLink(`https://keys.jaw.id/recover/approve/${ID}`, ID)).toBeNull();
  });
});

describe('a cancel sent as a transaction on one network', () => {
  const reverted = new RecoveryNetworkCancelError(`0x${'7f'.repeat(32)}`, 1, `0x${'ee'.repeat(32)}`);

  it('is done only when the manager there no longer holds the request', () => {
    expect(recoveryNetworkCancelOutcome({ gone: true }, false)).toBe('done');
    expect(recoveryNetworkCancelOutcome({ gone: true }, null)).toBe('done');
    expect(recoveryNetworkCancelOutcome({ gone: false }, false)).toBe('still-open');
    expect(recoveryNetworkCancelOutcome({ gone: null }, null)).toBe('unchecked');
  });

  it('tells a transaction that reverted from one that failed some other way', () => {
    expect(recoveryNetworkCancelOutcome({ error: reverted }, false)).toBe('reverted');
    // As it crosses the provider, by its data.
    expect(recoveryNetworkCancelOutcome({ error: { code: -32003, data: reverted.data } }, null)).toBe('reverted');
    expect(recoveryNetworkCancelOutcome({ error: new Error('execution reverted') }, null)).toBe('failed');
  });

  it('says the recovery already completed once its new passkey owns the account there, whatever the transaction did', () => {
    expect(recoveryNetworkCancelOutcome({ error: reverted }, true)).toBe('completed');
    expect(recoveryNetworkCancelOutcome({ gone: true }, true)).toBe('completed');
    expect(recoveryNetworkCancelOutcome({ gone: null }, true)).toBe('completed');
  });

  it('reads the owners there and compares the new passkey case-insensitively', async () => {
    const subject = `0x04A1${'00'.repeat(60)}77C2` as Hex;
    const owners = (ownerBytes: Hex[]) => ({
      listOwners: async () => ownerBytes.map((bytes, index) => ({ index, ownerBytes: bytes, kind: 'other' as const })),
    });

    expect(await recoveryNewPasskeyIsOwner(owners([`0x04a1${'00'.repeat(60)}77c2`]), subject)).toBe(true);
    expect(await recoveryNewPasskeyIsOwner(owners([`0x${'cc'.repeat(64)}`]), subject)).toBe(false);
    expect(
      await recoveryNewPasskeyIsOwner(
        {
          listOwners: async () => {
            throw new Error('no code');
          },
        },
        subject
      )
    ).toBeNull();
  });

  it('offers to send it again unless the request is gone or the recovery completed there', () => {
    expect(recoveryNetworkCancelRetryable('done')).toBe(false);
    expect(recoveryNetworkCancelRetryable('completed')).toBe(false);
    for (const outcome of ['still-open', 'unchecked', 'reverted', 'failed'] as const) {
      expect(recoveryNetworkCancelRetryable(outcome)).toBe(true);
    }
  });

  it('says cancelled only for a request that is gone, and plainly what happened otherwise', () => {
    expect(recoveryNetworkCancelText('done', 'Ethereum')).toBe(
      'Cancelled on Ethereum. The request can no longer complete there.'
    );
    expect(recoveryNetworkCancelText('completed', 'Ethereum')).toBe(
      'The recovery already completed on Ethereum. Its new passkey is an owner of this account there.'
    );
    expect(recoveryNetworkCancelText('still-open', 'Ethereum')).toBe(
      'The transaction went through, but the request is still open on Ethereum. Try again to cancel it there.'
    );
    expect(recoveryNetworkCancelText('unchecked', 'Ethereum')).toBe(
      'The transaction went through, but we couldn’t check Ethereum afterwards, so the request may still be open there. Try again to cancel it there.'
    );
    expect(recoveryNetworkCancelText('reverted', 'Ethereum')).toBe(
      'The cancel didn’t go through on Ethereum. The request is still open there. Try again to cancel it there.'
    );
    expect(recoveryNetworkCancelText('failed', 'Ethereum')).toBe('The cancel may not have gone through on Ethereum.');
    for (const outcome of ['still-open', 'unchecked', 'reverted', 'failed'] as const) {
      expect(recoveryNetworkCancelText(outcome, 'Ethereum')).not.toContain('Cancelled');
    }
  });
});

describe('the request code', () => {
  it('is core’s code for the request, and none for an id no request has', () => {
    const requestId = `0x${'7f'.repeat(32)}` as Hex;
    expect(recoveryCodeOf(requestId)).toBe(recoveryRequestCode(requestId));
    expect(recoveryCodeOf(requestId)).toMatch(/^[0-9A-Z]{3}-[0-9A-Z]{3}$/);
    expect(recoveryCodeOf('0x1234' as Hex)).toBeNull();
  });
});
