import { describe, expect, it, vi } from 'vitest';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRecoveryId,
  planRecoveryChanges,
  recoveryRequestCode,
  standardErrors,
  toOwnerBytes,
  type AdminBatchStatus,
  type ReachableRecoveryChainConfig,
  type RecoveryNetwork,
  type RecoveryNetworksPlan,
  type RecoverySyncPlan,
} from '@jaw.id/core';
import {
  RECOVERY_DELAY_WARNING_TEXT,
  RECOVERY_RELAY_STATE_TEXT,
  RECOVERY_UNAVAILABLE_TEXT,
  RECOVERY_UNREAD_REQUESTS_TEXT,
  formatRecoveryApprovals,
  formatRecoveryDelay,
  isRecoveryPlanChanged,
  readRecoveryRepair,
  recoveryAcknowledgements,
  recoveryChangeRows,
  recoveryDelayWarning,
  recoveryFewerApprovalsText,
  recoveryOpenableRequestLines,
  recoveryOpenableRequestsGoAhead,
  recoveryOpenableRequestsTitle,
  recoveryOpeningChange,
  recoveryMethodAddress,
  recoveryMethodLabel,
  recoveryNetworkNote,
  recoveryRelayState,
  recoveryGuardianRows,
  recoveryDriftedNetworks,
  recoverySetupOutcome,
  recoverySetupOutcomeTitle,
  recoverySyncActionText,
  recoverySyncConfirmationsText,
  recoverySyncOffer,
  recoveryUnavailable,
  recoveryUnreachableNetworkIds,
  unrecognizedRecoveryMethods,
} from './recoverySetup';

const HOUR = 3600;
const ACCOUNT = '0x1111111111111111111111111111111111111111' as const;
const PROVIDER = SIGNATURE_RECOVERY_PROVIDER_ADDRESS;
const ALICE = toOwnerBytes('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
const BOB = toOwnerBytes('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
const CAROL = toOwnerBytes('0xcccccccccccccccccccccccccccccccccccccccc');
const PASSKEY = `0x${'44'.repeat(64)}` as const;

function registered(commitment: `0x${string}`, delay = 48 * HOUR) {
  return {
    recoveryId: computeRecoveryId(ACCOUNT, PROVIDER, commitment),
    provider: PROVIDER,
    commitment,
    delay,
    recognized: true,
  };
}

describe('formatRecoveryDelay', () => {
  it.each([
    [0, 'no wait'],
    [1, '1 second'],
    [30, '30 seconds'],
    [60, '1 minute'],
    [90, '1 minute 30 seconds'],
    [90 * 60, '1 hour 30 minutes'],
    [HOUR, '1 hour'],
    [36 * HOUR, '36 hours'],
    [24 * HOUR, '1 day'],
    [48 * HOUR, '2 days'],
    [72 * HOUR, '3 days'],
    [7 * 24 * HOUR, '7 days'],
    [14 * 24 * HOUR, '14 days'],
    [25 * HOUR + 61, '25 hours 1 minute 1 second'],
  ])('says %i seconds as %s', (seconds, text) => {
    expect(formatRecoveryDelay(seconds)).toBe(text);
  });
});

describe('how many guardians must approve', () => {
  it('says it as a sentence, never as a ratio', () => {
    expect(formatRecoveryApprovals(2, 3)).toBe('2 of 3 guardians must approve');
    expect(formatRecoveryApprovals(1, 1)).toBe('1 of 1 guardian must approve');
  });
});

describe('recoveryDelayWarning', () => {
  // Advice only: the user may pick any wait, one guardian alone included.
  it('says nothing at 24h or more, however many guardians must agree', () => {
    expect(recoveryDelayWarning(24 * HOUR)).toBeNull();
    expect(recoveryDelayWarning(4 * 24 * HOUR)).toBeNull();
  });

  it('flags no waiting period', () => {
    expect(recoveryDelayWarning(0)).toBe('zero');
  });

  it('warns under 24h, saying plainly how long there is to cancel', () => {
    expect(recoveryDelayWarning(60)).toBe('short');
    expect(recoveryDelayWarning(4 * HOUR)).toBe('short');
    expect(RECOVERY_DELAY_WARNING_TEXT.short.text).toBe('You’d have less than a day to cancel a recovery.');
    expect(JSON.stringify(RECOVERY_DELAY_WARNING_TEXT)).not.toMatch(/veto/i);
  });

  it('says nothing while the threshold is not met', () => {
    expect(recoveryDelayWarning(null)).toBeNull();
  });
});

describe('recovery method labels', () => {
  it('names the signature provider by what signs', () => {
    expect(recoveryMethodLabel(PROVIDER, ALICE)).toBe('Wallet');
    expect(recoveryMethodLabel(PROVIDER, PASSKEY)).toBe('Passkey');
  });

  it('shows an unknown provider as its short address', () => {
    expect(recoveryMethodLabel('0x9999999999999999999999999999999999999999', ALICE)).toBe('0x9999...9999');
  });

  it('reads the address back out of a padded commitment, and none out of a passkey', () => {
    expect(recoveryMethodAddress(ALICE)).toBe('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(recoveryMethodAddress(PASSKEY)).toBeNull();
  });
});

describe('recoveryRelayState', () => {
  it.each([
    ['PENDING', 'updating'],
    ['CLAIMED', 'updating'],
    ['SUBMITTED', 'updating'],
    ['COMPLETED', 'active'],
    ['SKIPPED', 'up-to-date'],
    ['EXPIRED', 'failed'],
    ['DEAD', 'failed'],
    // A cancel that expired before it was sent: it never reached the network.
    ['NOT_DELIVERED', 'failed'],
    // Recovery is switched off there: the change waits and has not landed.
    ['DISABLED', 'paused'],
  ] as const)('shows %s as %s', (status, state) => {
    expect(recoveryRelayState(status)).toBe(state);
  });

  it('says a paused network has not taken the change', () => {
    expect(RECOVERY_RELAY_STATE_TEXT.paused).toBe('Paused, not applied');
  });
});

describe('a network that did not answer the read', () => {
  const unreachable: RecoveryNetwork = {
    chainId: 8453,
    status: 'unreachable',
    config: { chainId: 8453, status: 'UNREACHABLE', deployed: null, enrolled: null, threshold: null, recoveries: null },
  };
  const notDeployed: RecoveryNetwork = {
    chainId: 84_532,
    status: 'not-deployed',
    enabledByTransaction: true,
    config: { chainId: 84_532, status: 'OK', deployed: false, enrolled: false, threshold: 1, recoveries: [] },
  };

  it('is noted as not reached, never as a network the account isn’t on', () => {
    expect(recoveryNetworkNote(unreachable, 'Base')).toBe('Base couldn’t be reached.');
  });

  it('is named, and offers no transaction, when the connected network did not answer', () => {
    const plan: RecoveryNetworksPlan = { networks: [unreachable] };

    expect(recoveryUnavailable(plan, 8453)).toBe('unreachable');
    expect(recoveryUnreachableNetworkIds(plan)).toEqual([8453]);
    expect(RECOVERY_UNAVAILABLE_TEXT.unreachable.detail('Base')).toBe(
      'Base didn’t answer, so recovery can’t be changed yet. Close this and try again in a moment.'
    );
  });

  // The account may hold recovery on the network that did not answer: an activation here could
  // cost a fee for nothing.
  it('offers no activation elsewhere while one did not answer', () => {
    expect(recoveryUnavailable({ networks: [notDeployed, unreachable] }, 84_532)).toBe('unreachable');
    expect(recoveryUnavailable({ networks: [notDeployed] }, 84_532)).toBe('deploy');
  });
});

describe('an account nothing turns recovery on for', () => {
  // Says why in terms of the account itself, never a date.
  it('tells the owner it was created without recovery support and can’t turn recovery on', () => {
    const notAvailable: RecoveryNetwork = {
      chainId: 84_532,
      status: 'not-available',
      config: { chainId: 84_532, status: 'OK', deployed: true, enrolled: false, threshold: 1, recoveries: [] },
    };

    expect(recoveryUnavailable({ networks: [notAvailable] }, 84_532)).toBe('not-available');
    expect(RECOVERY_UNAVAILABLE_TEXT['not-available'].text).toBe('Recovery isn’t available for this account');
    expect(RECOVERY_UNAVAILABLE_TEXT['not-available'].detail('Base Sepolia')).toBe(
      'This account was created without recovery support, so it can’t turn recovery on.'
    );
  });
});

describe('recoveryGuardianRows', () => {
  const current: ReachableRecoveryChainConfig = {
    chainId: 84_532,
    status: 'OK',
    deployed: true,
    enrolled: true,
    threshold: 2,
    recoveries: [registered(ALICE), registered(BOB)],
  };
  const rows = (recoveries: { commitment: `0x${string}`; delay: number }[]) =>
    recoveryGuardianRows(current, recoveries).map(({ method, change, fromDelay }) => ({
      commitment: method.commitment,
      change,
      ...(fromDelay !== undefined && { fromDelay }),
    }));

  // One list: the guardians after the change first, the ones it removes after them.
  it('lists the end state with what is new marked, then what goes', () => {
    expect(rows([{ commitment: CAROL, delay: 48 * HOUR }])).toEqual([
      { commitment: CAROL, change: 'added' },
      { commitment: ALICE, change: 'removed' },
      { commitment: BOB, change: 'removed' },
    ]);
  });

  it('leaves a guardian that stays unmarked', () => {
    expect(
      rows([
        { commitment: ALICE, delay: 48 * HOUR },
        { commitment: BOB, delay: 48 * HOUR },
        { commitment: CAROL, delay: 48 * HOUR },
      ])
    ).toEqual([
      { commitment: ALICE, change: null },
      { commitment: BOB, change: null },
      { commitment: CAROL, change: 'added' },
    ]);
  });

  it('marks a new wait with the old one', () => {
    expect(
      rows([
        { commitment: ALICE, delay: 72 * HOUR },
        { commitment: BOB, delay: 48 * HOUR },
      ])
    ).toEqual([
      { commitment: ALICE, change: 'delay', fromDelay: 48 * HOUR },
      { commitment: BOB, change: null },
    ]);
  });

  it('lists a first setup with nothing marked', () => {
    expect(recoveryGuardianRows(null, [{ commitment: CAROL, delay: 48 * HOUR }]).map((row) => row.change)).toEqual([
      null,
    ]);
  });
});

describe('a registered method using another verification contract', () => {
  const OTHER = '0x9999999999999999999999999999999999999999' as const;
  const foreign = {
    recoveryId: computeRecoveryId(ACCOUNT, OTHER, ALICE),
    provider: OTHER,
    commitment: ALICE,
    delay: 48 * HOUR,
    recognized: false,
  };
  const current: ReachableRecoveryChainConfig = {
    chainId: 84_532,
    status: 'OK',
    deployed: true,
    enrolled: true,
    threshold: 1,
    recoveries: [registered(BOB), foreign],
  };

  it('is listed as removed and unrecognized, while every method the app asks for is recognized', () => {
    const rows = recoveryGuardianRows(current, [{ commitment: BOB, delay: 48 * HOUR }]);

    expect(rows.map(({ method, change, recognized }) => ({ provider: method.provider, change, recognized }))).toEqual([
      { provider: PROVIDER, change: null, recognized: true },
      { provider: OTHER, change: 'removed', recognized: false },
    ]);
    expect(unrecognizedRecoveryMethods(current)).toEqual([foreign]);
  });

  it('is never taken as recognized when the read carries no mark', () => {
    const unmarked = { ...current, recoveries: [{ ...registered(BOB), recognized: undefined as unknown as boolean }] };

    expect(recoveryGuardianRows(unmarked, []).map((row) => row.recognized)).toEqual([false]);
  });
});

describe('why a network does not take a change', () => {
  const network = (status: RecoveryNetwork['status'], enabledByTransaction?: boolean): RecoveryNetwork => ({
    chainId: 8453,
    status,
    enabledByTransaction,
    config: { chainId: 8453, status: 'OK', deployed: true, enrolled: true, threshold: 1, recoveries: [] },
  });

  it.each([
    ['behind', 'Not set up on Base yet. Your guardians can’t recover the account there.'],
    ['out-of-sync', 'Base has different guardians.'],
    ['unreachable', 'Base couldn’t be reached.'],
    ['not-owner', 'This passkey doesn’t control the account on Base.'],
    ['not-available', 'Recovery isn’t turned on for this account on Base.'],
  ] as const)('says a network that is %s in a sentence naming it', (status, text) => {
    expect(recoveryNetworkNote(network(status), 'Base')).toBe(text);
    // A transaction would fix it, but nothing covers it until then.
    expect(recoveryNetworkNote(network(status, true), 'Base')).toBe(text);
  });

  it('says nothing about a network the change reaches or the account is not on', () => {
    expect(recoveryNetworkNote(network('ready'), 'Base')).toBeNull();
    expect(recoveryNetworkNote(network('not-deployed'), 'Base')).toBeNull();
  });
});

describe('a relayed setup as a whole', () => {
  const chain = (status: AdminBatchStatus) => ({ chainId: 8453, status, txHash: null });

  it('is on once one network holds the change, whatever the others say', () => {
    expect(recoverySetupOutcome([chain('DEAD'), chain('COMPLETED')])).toBe('applied');
    expect(recoverySetupOutcome([chain('DISABLED'), chain('SKIPPED')])).toBe('applied');
    expect(recoverySetupOutcomeTitle('applied', true)).toBe('Recovery is on');
    expect(recoverySetupOutcomeTitle('applied', false)).toBe('Recovery updated');
  });

  it('is on its way while none holds it and one is still moving', () => {
    expect(recoverySetupOutcome([chain('DEAD'), chain('SUBMITTED')])).toBe('in-flight');
    expect(recoverySetupOutcomeTitle('in-flight', true)).toBe('Turning recovery on');
  });

  it('was not changed when every network failed, was not delivered or is paused, or there was none', () => {
    expect(recoverySetupOutcome([chain('DEAD'), chain('EXPIRED'), chain('NOT_DELIVERED'), chain('DISABLED')])).toBe(
      'not-applied'
    );
    expect(recoverySetupOutcome([])).toBe('not-applied');
    expect(recoverySetupOutcomeTitle('not-applied', true)).toBe('Recovery wasn’t changed');
    expect(recoverySetupOutcomeTitle('not-applied', false)).toBe('Recovery wasn’t changed');
  });
});

describe('the repair the setup screen offers', () => {
  const base: ReachableRecoveryChainConfig = {
    chainId: 84_532,
    status: 'OK',
    deployed: true,
    enrolled: true,
    threshold: 1,
    recoveries: [registered(ALICE)],
  };
  const empty = (chainId: number): ReachableRecoveryChainConfig => ({ ...base, chainId, recoveries: [] });
  const other = (chainId: number): ReachableRecoveryChainConfig => ({
    ...base,
    chainId,
    recoveries: [registered(BOB)],
  });
  const plan = (networks: RecoveryNetwork[]): RecoveryNetworksPlan => ({
    base,
    networks: [{ chainId: base.chainId, status: 'ready', config: base }, ...networks],
  });
  const names = (chainIds: number[]) => chainIds.map((chainId) => `#${chainId}`).join(' and ');
  /** The repair offered for a plan, which these plans always have. */
  const offered = (from: RecoveryNetworksPlan) => {
    const offer = recoverySyncOffer(from);
    if (!offer) throw new Error('no repair offered');
    return offer;
  };

  it('is the groups core would sign, one confirmation each, named for networks that hold no guardians yet', () => {
    const behind = plan([
      { chainId: 8453, status: 'behind', config: empty(8453) },
      { chainId: 10, status: 'behind', config: empty(10) },
    ]);
    const offer = offered(behind);

    expect(offer.groups.map((group) => group.chainIds)).toEqual([[10, 8453]]);
    expect(recoverySyncActionText(behind, offer, names)).toBe('Set up on #10 and #8453');
    expect(recoverySyncConfirmationsText(offer.groups.length)).toBe('1 confirmation');
  });

  it('brings a network with different guardians in line, and counts one confirmation per group', () => {
    const mixed = plan([
      { chainId: 8453, status: 'behind', config: empty(8453) },
      { chainId: 10, status: 'out-of-sync', config: other(10) },
    ]);
    const offer = offered(mixed);

    expect(offer.groups).toHaveLength(2);
    expect(recoverySyncActionText(mixed, offer, names)).toBe('Bring #10 and #8453 in line');
    expect(recoverySyncConfirmationsText(2)).toBe('2 confirmations, one per group of networks');
    expect(recoveryDriftedNetworks(mixed).map((network) => network.chainId)).toEqual([8453, 10]);
  });

  it('is offered for the networks asked about only', () => {
    const mixed = plan([
      { chainId: 8453, status: 'behind', config: empty(8453) },
      { chainId: 10, status: 'out-of-sync', config: other(10) },
    ]);

    expect(recoverySyncOffer(mixed, [8453])?.groups.map((group) => group.chainIds)).toEqual([[8453]]);
  });

  it('is not offered when nothing differs, or when the base’s guardians can’t be copied', () => {
    expect(recoverySyncOffer(plan([]))).toBeNull();
    const foreign = {
      ...registered(CAROL),
      provider: '0x9999999999999999999999999999999999999999' as const,
      recognized: false,
    };
    const uncopyable: RecoveryNetworksPlan = {
      base: { ...base, recoveries: [foreign] },
      networks: [{ chainId: 8453, status: 'behind', config: empty(8453) }],
    };
    expect(recoverySyncOffer(uncopyable)).toBeNull();
  });
});

describe('what a planned change does to a network’s guardians', () => {
  const current: ReachableRecoveryChainConfig = {
    chainId: 10,
    status: 'OK',
    deployed: true,
    enrolled: true,
    threshold: 2,
    recoveries: [registered(ALICE), registered(BOB)],
  };

  it('lists what core planned: added, removed by the guardian the network holds under that id, and the approvals', () => {
    const changes = planRecoveryChanges(current, {
      recoveries: [
        { commitment: ALICE, delay: 48 * HOUR },
        { commitment: CAROL, delay: 48 * HOUR },
      ],
      threshold: 1,
    });

    expect(recoveryChangeRows(changes, current)).toEqual({
      rows: [
        { method: { commitment: CAROL, provider: PROVIDER, delay: 48 * HOUR }, change: 'added', recognized: true },
        { method: { commitment: BOB, provider: PROVIDER, delay: 48 * HOUR }, change: 'removed', recognized: true },
      ],
      threshold: 1,
    });
  });

  it('shows a new wait for a guardian kept, not its removal and addition, and the approvals it ends on', () => {
    const changes = planRecoveryChanges(current, {
      recoveries: [
        { commitment: ALICE, delay: 24 * HOUR },
        { commitment: BOB, delay: 48 * HOUR },
      ],
      threshold: 2,
    });

    expect(recoveryChangeRows(changes, current)).toEqual({
      rows: [
        {
          method: { commitment: ALICE, provider: PROVIDER, delay: 24 * HOUR },
          change: 'delay',
          fromDelay: 48 * HOUR,
          recognized: true,
        },
      ],
      threshold: 2,
    });
  });

  it('shows a removal the network holds no guardian for as an entry it can’t name', () => {
    const recoveryId = computeRecoveryId(ACCOUNT, PROVIDER, CAROL);

    expect(recoveryChangeRows([{ kind: 'remove', recoveryId }], current).rows).toEqual([
      {
        method: { commitment: recoveryId, provider: '0x0000000000000000000000000000000000000000', delay: 0 },
        change: 'removed',
        recognized: false,
      },
    ]);
  });
});

describe('a plan core refused because it is not the one shown', () => {
  it('is the refusal of a change planned differently, or of one that would let a request be opened', () => {
    const changed = standardErrors.rpc.invalidParams({
      message: 'The recovery change changed since it was shown: read it again and show the new one before signing',
    });
    const openable = standardErrors.rpc.invalidParams({
      message: 'This change would let recovery requests whose guardian approvals are still valid be opened',
      data: { openableRequests: [] },
    });

    const unread = standardErrors.rpc.invalidParams({
      message: 'Some of the account’s recent recovery requests could not be read',
      data: { openableRequests: [], unreadRequests: true },
    });

    expect(isRecoveryPlanChanged(changed)).toBe(true);
    expect(isRecoveryPlanChanged(openable)).toBe(true);
    expect(isRecoveryPlanChanged(unread)).toBe(true);
    expect(isRecoveryPlanChanged(standardErrors.rpc.invalidParams({ message: 'No network can take this' }))).toBe(
      false
    );
    expect(isRecoveryPlanChanged(standardErrors.rpc.internal({ message: 'changed since it was shown' }))).toBe(false);
    expect(isRecoveryPlanChanged(new Error('changed since it was shown'))).toBe(false);
  });
});

describe('the requests a change would let be opened', () => {
  const names = (chainIds: number[]) => chainIds.map((chainId) => `#${chainId}`).join(' and ');
  const FIRST = `0x${'01'.repeat(32)}` as const;
  const SECOND = `0x${'02'.repeat(32)}` as const;
  const THIRD = `0x${'03'.repeat(32)}` as const;
  const ADDS = { addsGuardians: true, lowersApprovals: false };
  const LOWERS = { addsGuardians: false, lowersApprovals: true };

  it('asks to wait, one line per request by its code, soonest first, naming when and where', () => {
    const lines = recoveryOpenableRequestLines(
      [
        { requestId: SECOND, expiry: '2026-12-20T10:00:00.000Z', chainIds: [8453] },
        { requestId: FIRST, expiry: '2026-12-10T10:00:00.000Z', chainIds: [8453, 10] },
      ],
      names,
      (iso) => iso.slice(0, 10),
      { change: () => ADDS }
    );

    expect(lines).toEqual([
      `Request ${recoveryRequestCode(FIRST)} still has valid approvals until 2026-12-10. Adding the same guardians on #10 and #8453 before then would let that request be opened there.`,
      `Request ${recoveryRequestCode(SECOND)} still has valid approvals until 2026-12-20. Adding the same guardians on #8453 before then would let that request be opened there.`,
    ]);
  });

  it('says when each request was started, where that is known', () => {
    const lines = recoveryOpenableRequestLines(
      [
        { requestId: FIRST, expiry: '2026-12-10T10:00:00.000Z', chainIds: [8453] },
        { requestId: SECOND, expiry: '2026-12-20T10:00:00.000Z', chainIds: [8453] },
      ],
      names,
      (iso) => iso.slice(0, 10),
      { change: () => ADDS, started: (requestId) => (requestId === FIRST ? 'on Nov 10 at 9:00 AM' : null) }
    );

    expect(lines).toEqual([
      `Request ${recoveryRequestCode(FIRST)}, started on Nov 10 at 9:00 AM, still has valid approvals until 2026-12-10. Adding the same guardians on #8453 before then would let that request be opened there.`,
      `Request ${recoveryRequestCode(SECOND)} still has valid approvals until 2026-12-20. Adding the same guardians on #8453 before then would let that request be opened there.`,
    ]);
  });

  it('says what the change does where the request could be opened: lowering the approvals needed, adding guardians, or both', () => {
    const line = (change: { addsGuardians: boolean; lowersApprovals: boolean }) =>
      recoveryOpenableRequestLines(
        [{ requestId: FIRST, expiry: '2026-12-10T10:00:00.000Z', chainIds: [8453] }],
        names,
        (iso) => iso.slice(0, 10),
        { change: () => change }
      )[0];

    expect(line(LOWERS)).toContain(
      'Lowering the number of approvals needed on #8453 before then would let that request be opened there.'
    );
    expect(line(LOWERS)).not.toMatch(/adding/i);
    expect(line({ addsGuardians: true, lowersApprovals: true })).toContain(
      'Adding the same guardians and lowering the number of approvals needed on #8453 before then would let that request be opened there.'
    );
    expect(line({ addsGuardians: false, lowersApprovals: false })).toContain(
      'This change on #8453 before then would let that request be opened there.'
    );
  });

  it('asks what the change does on the networks the request lists', () => {
    const asked: number[][] = [];
    recoveryOpenableRequestLines(
      [{ requestId: FIRST, expiry: '2026-12-10T10:00:00.000Z', chainIds: [8453, 10] }],
      names,
      (iso) => iso.slice(0, 10),
      {
        change: (chainIds) => {
          asked.push(chainIds);
          return LOWERS;
        },
      }
    );

    expect(asked).toEqual([[10, 8453]]);
  });

  it('never calls a request cancelled, since it may still be open', () => {
    const [line] = recoveryOpenableRequestLines(
      [{ requestId: FIRST, expiry: '2026-12-10T10:00:00.000Z', chainIds: [8453] }],
      names,
      (iso) => iso.slice(0, 10),
      { change: () => ADDS }
    );

    expect(line).not.toMatch(/cancel/i);
  });

  it('says approvals whose end can’t be read may still be valid, with no date and never as expired, after the others', () => {
    const when = (iso: string) => `on ${iso}`;
    const lines = recoveryOpenableRequestLines(
      [
        { requestId: THIRD, expiry: 'not a date', chainIds: [10] },
        { requestId: FIRST, expiry: '2026-12-10T10:00:00.000Z', chainIds: [8453] },
      ],
      names,
      when,
      { change: () => ADDS, started: (requestId) => (requestId === THIRD ? 'today at 9:00 AM' : null) }
    );

    expect(lines).toEqual([
      `Request ${recoveryRequestCode(FIRST)} still has valid approvals until on 2026-12-10T10:00:00.000Z. Adding the same guardians on #8453 before then would let that request be opened there.`,
      `Request ${recoveryRequestCode(THIRD)}, started today at 9:00 AM, may still have valid approvals, and when they end couldn’t be checked. Adding the same guardians on #10 could let that request be opened there.`,
    ]);
    expect(lines[1]).not.toMatch(/expired|not a date|until/i);
  });

  it('says some recent requests couldn’t be checked, and what could let one of them be opened', () => {
    expect(RECOVERY_UNREAD_REQUESTS_TEXT).toBe(
      'Some recent recovery requests for this account couldn’t be checked. Adding guardians or lowering the number of approvals needed could let one of them be opened.'
    );
  });
});

describe('what a change does that can let a request be opened', () => {
  const current = { recoveries: [registered(ALICE), registered(BOB)], threshold: 2 };

  it('adds a guardian when it adds one the networks don’t hold', () => {
    const changes = planRecoveryChanges(current as ReachableRecoveryChainConfig, {
      recoveries: [
        { commitment: ALICE, delay: 48 * HOUR },
        { commitment: BOB, delay: 48 * HOUR },
        { commitment: CAROL, delay: 48 * HOUR },
      ],
      threshold: 2,
    });

    expect(recoveryOpeningChange(changes, current)).toEqual({ addsGuardians: true, lowersApprovals: false });
  });

  it('lowers the approvals needed when it only removes a guardian and lowers the threshold', () => {
    const changes = planRecoveryChanges(current as ReachableRecoveryChainConfig, {
      recoveries: [{ commitment: ALICE, delay: 48 * HOUR }],
      threshold: 1,
    });

    expect(recoveryOpeningChange(changes, current)).toEqual({ addsGuardians: false, lowersApprovals: true });
  });

  it('does both when it adds a guardian and lowers the threshold', () => {
    const changes = planRecoveryChanges(current as ReachableRecoveryChainConfig, {
      recoveries: [
        { commitment: ALICE, delay: 48 * HOUR },
        { commitment: BOB, delay: 48 * HOUR },
        { commitment: CAROL, delay: 48 * HOUR },
      ],
      threshold: 1,
    });

    expect(recoveryOpeningChange(changes, current)).toEqual({ addsGuardians: true, lowersApprovals: true });
  });

  it('adds no guardian when it only changes the wait of one the networks hold', () => {
    const changes = planRecoveryChanges(current as ReachableRecoveryChainConfig, {
      recoveries: [
        { commitment: ALICE, delay: 72 * HOUR },
        { commitment: BOB, delay: 48 * HOUR },
      ],
      threshold: 2,
    });

    expect(recoveryOpeningChange(changes, current)).toEqual({ addsGuardians: false, lowersApprovals: false });
  });

  it('adds every guardian on networks that hold none yet', () => {
    const changes = planRecoveryChanges(
      { ...current, recoveries: [], threshold: 0 } as unknown as ReachableRecoveryChainConfig,
      {
        recoveries: [{ commitment: ALICE, delay: 48 * HOUR }],
        threshold: 1,
      }
    );

    expect(recoveryOpeningChange(changes, null)).toEqual({ addsGuardians: true, lowersApprovals: false });
  });

  it('is titled by what it does', () => {
    expect(recoveryOpenableRequestsTitle({ addsGuardians: true, lowersApprovals: false })).toBe(
      'Before you add these guardians'
    );
    expect(recoveryOpenableRequestsTitle({ addsGuardians: false, lowersApprovals: true })).toBe(
      'Before you lower the approvals needed'
    );
    expect(recoveryOpenableRequestsTitle({ addsGuardians: true, lowersApprovals: true })).toBe(
      'Before you add guardians and lower the approvals needed'
    );
    expect(recoveryOpenableRequestsTitle({ addsGuardians: false, lowersApprovals: false })).toBe(
      'Before you make this change'
    );
  });

  it('names its go-ahead button by what going ahead does', () => {
    expect(recoveryOpenableRequestsGoAhead({ addsGuardians: true, lowersApprovals: false })).toBe('Add anyway');
    expect(recoveryOpenableRequestsGoAhead({ addsGuardians: true, lowersApprovals: true })).toBe('Add anyway');
    expect(recoveryOpenableRequestsGoAhead({ addsGuardians: false, lowersApprovals: true })).toBe('Lower anyway');
    expect(recoveryOpenableRequestsGoAhead({ addsGuardians: false, lowersApprovals: false })).toBe('Continue anyway');
  });
});

describe('what a screen acknowledges when the user goes ahead', () => {
  const first = { requestId: `0x${'01'.repeat(32)}` as const, expiry: '2026-12-10T10:00:00.000Z', chainIds: [8453] };
  const second = { requestId: `0x${'02'.repeat(32)}` as const, expiry: '2026-12-20T10:00:00.000Z', chainIds: [10] };

  it('is the id of each request it showed, and nothing else', () => {
    expect(recoveryAcknowledgements([first, second], false)).toEqual([first.requestId, second.requestId]);
    expect(recoveryAcknowledgements([], false)).toEqual([]);
  });

  it('adds the unread requests only when it showed that they couldn’t be checked', () => {
    expect(recoveryAcknowledgements([first], true)).toEqual([first.requestId, 'unread-requests']);
    expect(recoveryAcknowledgements([], true)).toEqual(['unread-requests']);
  });
});

describe('a repair that leaves a network needing fewer approvals', () => {
  it('says so in plain words, naming the network when the row covers several', () => {
    expect(recoveryFewerApprovalsText(1, 2)).toBe('Fewer approvals needed: 1 instead of 2');
    expect(recoveryFewerApprovalsText(1, 3, 'Base')).toBe('Fewer approvals needed on Base: 1 instead of 3');
  });
});

describe('reading the repair a screen is about to show', () => {
  type Reader = Parameters<typeof readRecoveryRepair>[0];
  const syncPlan: RecoverySyncPlan = { groups: [], skipped: [] };
  const networks: RecoveryNetworksPlan = { networks: [] };

  it('reads the networks and the repair planned from the list the user picked', async () => {
    const account = {
      getRecoveryNetworks: vi.fn<Reader['getRecoveryNetworks']>(async () => networks),
      getRecoverySyncPlan: vi.fn<Reader['getRecoverySyncPlan']>(async () => syncPlan),
    };

    const read = await readRecoveryRepair(account, [8453], 10);

    expect(account.getRecoveryNetworks.mock.calls).toEqual([[{ baseChainId: 10 }]]);
    expect(account.getRecoverySyncPlan.mock.calls).toEqual([[{ chainIds: [8453], baseChainId: 10 }]]);
    expect(read).toEqual({ chainIds: [8453], baseChainId: 10, plan: syncPlan, networks });
  });

  it('reads only the repair, planned from the list most networks share, when none was picked', async () => {
    const account = {
      getRecoveryNetworks: vi.fn<Reader['getRecoveryNetworks']>(async () => networks),
      getRecoverySyncPlan: vi.fn<Reader['getRecoverySyncPlan']>(async () => syncPlan),
    };

    const read = await readRecoveryRepair(account, undefined);

    expect(account.getRecoveryNetworks).not.toHaveBeenCalled();
    expect(account.getRecoverySyncPlan.mock.calls).toEqual([[{ chainIds: undefined }]]);
    expect(account.getRecoverySyncPlan.mock.calls[0][0]).not.toHaveProperty('baseChainId');
    expect(read).toEqual({ chainIds: undefined, plan: syncPlan });
  });
});
