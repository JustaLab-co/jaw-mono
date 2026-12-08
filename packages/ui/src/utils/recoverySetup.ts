import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  planRecoverySync,
  recoveryRequestCode,
  standardErrorCodes,
  type Account,
  type AdminBatchChain,
  type AdminBatchStatus,
  type ReachableRecoveryChainConfig,
  type RecoveryChange,
  type RecoveryMethod,
  type RecoveryMethodInput,
  type RecoveryNetwork,
  type RecoveryAcknowledgement,
  type RecoveryNetworksPlan,
  type RecoveryOpenableRequest,
  type RecoverySyncPlan,
  type TransactionCall,
} from '@jaw.id/core';
import { size, zeroAddress, type Address, type Hex } from 'viem';
import { formatAddress } from './formatAddress';

// ============================================================================
// Recovery setup: the vocabulary the setup and manage screens speak.
//
// The sibling of `permissionExecution.ts` for recovery. Core owns the networks read and the change
// planner; what lives here is UI vocabulary: the named reasons a setup can't go ahead, the
// guardrails on the time to cancel, how a wait and a method are labelled, and how each network
// reads before and after a relayed change.
// ============================================================================

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Under this the time to cancel counts as short, and the screen says so. */
export const SHORT_RECOVERY_DELAY_SECONDS = 24 * HOUR;

/** Something worth saying before a recovery setup. Every member blocks Continue. */
export type RecoverySetupProblem =
  /** The networks read failed (network, server error, missing key, an owner read). */
  'lookup-failed';

/** Short label and the detail behind it, one sentence pair per problem. */
export const RECOVERY_SETUP_PROBLEM_TEXT: Record<RecoverySetupProblem, { text: string; detail: string }> = {
  'lookup-failed': {
    text: 'Recovery settings couldn’t be loaded',
    detail:
      'The account’s current recovery settings couldn’t be read, so a change can’t be built against them. Close this and try again.',
  },
};

/**
 * What the time to cancel is worth saying (O8). Advice only: the user may pick any wait.
 * - `zero`: recovery can complete instantly. Confirmed on the next screen.
 * - `short`: under 24h to notice and cancel.
 */
export type RecoveryDelayWarning = 'zero' | 'short';

export function recoveryDelayWarning(minimumDelay: number | null): RecoveryDelayWarning | null {
  if (minimumDelay === null) return null;
  if (minimumDelay === 0) return 'zero';
  if (minimumDelay < SHORT_RECOVERY_DELAY_SECONDS) return 'short';
  return null;
}

export const RECOVERY_DELAY_WARNING_TEXT: Record<RecoveryDelayWarning, { text: string; detail: string }> = {
  zero: {
    text: 'No waiting period',
    detail: 'Recovery can complete instantly, with no chance to cancel. You’ll be asked to confirm this choice.',
  },
  short: {
    text: 'You’d have less than a day to cancel a recovery.',
    detail: 'A shorter wait leaves less time to cancel a recovery you didn’t ask for.',
  },
};

/** "1 day", "2 days": a whole count of a unit, singular for one. */
function count(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? '' : 's'}`;
}

/**
 * A wait as the screens say it: "no wait", "30 seconds", "36 hours", "2 days", "1 hour 30 minutes".
 * Whole days read as days; anything else as hours, then minutes, then seconds, leaving out a unit
 * that is zero. The chain stores seconds, so a proposal can carry any value; this says it exactly,
 * never rounded to a longer or a shorter wait.
 */
export function formatRecoveryDelay(seconds: number): string {
  if (seconds <= 0) return 'no wait';
  if (seconds % DAY === 0) return count(seconds / DAY, 'day');
  const hours = Math.floor(seconds / HOUR);
  const minutes = Math.floor((seconds % HOUR) / MINUTE);
  const rest = seconds % MINUTE;
  return [hours > 0 && count(hours, 'hour'), minutes > 0 && count(minutes, 'minute'), rest > 0 && count(rest, 'second')]
    .filter(Boolean)
    .join(' ');
}

/**
 * How many guardians must approve a recovery, as a sentence: "2 of 3 guardians must approve".
 */
export function formatRecoveryApprovals(threshold: number, guardians: number): string {
  return guardians === 1
    ? `${threshold} of 1 guardian must approve`
    : `${threshold} of ${guardians} guardians must approve`;
}

/**
 * How a recovery method approves, as the row's pill says it. A provider this SDK doesn't know shows
 * as its short address rather than a guessed name.
 */
export function recoveryMethodLabel(provider: string, commitment: Hex): string {
  if (provider.toLowerCase() !== SIGNATURE_RECOVERY_PROVIDER_ADDRESS.toLowerCase()) return formatAddress(provider);
  return size(commitment) === 64 ? 'Passkey' : 'Wallet';
}

/** The address a 32-byte commitment pads, or null for a passkey's 64-byte public key. */
export function recoveryMethodAddress(commitment: Hex): Hex | null {
  return size(commitment) === 32 ? `0x${commitment.slice(-40)}` : null;
}

/**
 * A relayed change on one network, as the status list shows it. `paused`: recovery is switched off
 * there, so the change has not landed; it waits there until recovery is back on or the change
 * expires.
 */
export type RecoveryRelayState = 'updating' | 'active' | 'up-to-date' | 'failed' | 'paused';

export function recoveryRelayState(status: AdminBatchStatus): RecoveryRelayState {
  switch (status) {
    case 'PENDING':
    case 'CLAIMED':
    case 'SUBMITTED':
      return 'updating';
    case 'COMPLETED':
      return 'active';
    // Already satisfied, not enrolled there, or no longer pending: nothing left to do.
    case 'SKIPPED':
      return 'up-to-date';
    // NOT_DELIVERED: a cancel that expired before it was sent, so the request was not stopped there.
    case 'EXPIRED':
    case 'DEAD':
    case 'NOT_DELIVERED':
      return 'failed';
    case 'DISABLED':
      return 'paused';
  }
}

export const RECOVERY_RELAY_STATE_TEXT: Record<RecoveryRelayState, string> = {
  updating: 'Updating…',
  active: 'Active',
  'up-to-date': 'Already up to date',
  failed: 'Didn’t go through',
  paused: 'Paused, not applied',
};

/**
 * A relayed setup or edit as a whole, from its networks' latest statuses:
 * - `applied`: at least one network holds the change (it landed, or held it already).
 * - `in-flight`: none holds it yet, and one is still on its way.
 * - `not-applied`: none holds it and none is on its way: every network failed, was not delivered
 *   or is paused, or the change went to none.
 */
export type RecoverySetupOutcome = 'applied' | 'in-flight' | 'not-applied';

export function recoverySetupOutcome(chains: readonly AdminBatchChain[]): RecoverySetupOutcome {
  const states = chains.map((chain) => recoveryRelayState(chain.status));
  if (states.some((state) => state === 'active' || state === 'up-to-date')) return 'applied';
  if (states.some((state) => state === 'updating')) return 'in-flight';
  return 'not-applied';
}

/** The outcome screen's title: "on" only once a network holds the change. */
export function recoverySetupOutcomeTitle(outcome: RecoverySetupOutcome, isFirstSetup: boolean): string {
  switch (outcome) {
    case 'applied':
      return isFirstSetup ? 'Recovery is on' : 'Recovery updated';
    case 'in-flight':
      return isFirstSetup ? 'Turning recovery on' : 'Updating recovery';
    case 'not-applied':
      return 'Recovery wasn’t changed';
  }
}

/**
 * One guardian on the review screen: `added`, `removed`, a new wait (`delay`, with the old one),
 * or `null` for one that stays as it is.
 */
export type RecoveryGuardianRow = {
  method: Required<RecoveryMethodInput>;
  change: 'added' | 'removed' | 'delay' | null;
  fromDelay?: number;
  /**
   * Whether the method uses the verification contract this wallet checks approvals with. Every
   * method an app asks for does; a registered one may not, and is flagged wherever it shows.
   */
  recognized: boolean;
};

function sameMethod(a: { provider: string; commitment: string }, b: { provider: string; commitment: string }) {
  return (
    a.provider.toLowerCase() === b.provider.toLowerCase() && a.commitment.toLowerCase() === b.commitment.toLowerCase()
  );
}

/**
 * The guardians as one list: the end state the app asked for, each marked against the current
 * config, then the guardians it removes. A first setup (`current` null) marks nothing: every
 * guardian on it is new.
 */
export function recoveryGuardianRows(
  current: ReachableRecoveryChainConfig | null,
  desired: RecoveryMethodInput[]
): RecoveryGuardianRow[] {
  const wanted = desired.map((method) => ({
    ...method,
    provider: method.provider ?? SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  }));
  if (!current) return wanted.map((method) => ({ method, change: null, recognized: true }));

  const rows: RecoveryGuardianRow[] = wanted.map((method) => {
    const existing = current.recoveries.find((registered) => sameMethod(registered, method));
    if (!existing) return { method, change: 'added', recognized: true };
    if (existing.delay !== method.delay) {
      return { method, change: 'delay', fromDelay: existing.delay, recognized: true };
    }
    return { method, change: null, recognized: true };
  });

  for (const registered of current.recoveries) {
    if (!wanted.some((method) => sameMethod(registered, method))) {
      const { commitment, provider, delay } = registered;
      rows.push({ method: { commitment, provider, delay }, change: 'removed', recognized: isRecognized(registered) });
    }
  }

  return rows;
}

/**
 * Whether a registered method uses the official verification contract: core's own mark, and the
 * provider read again, so a method that carries no mark is never taken as recognized.
 */
function isRecognized(method: { provider: string; recognized?: boolean }): boolean {
  return (
    method.recognized === true && method.provider.toLowerCase() === SIGNATURE_RECOVERY_PROVIDER_ADDRESS.toLowerCase()
  );
}

/**
 * The registered methods that use another verification contract: what the setup screen flags,
 * whether or not the change removes them.
 */
export function unrecognizedRecoveryMethods(current: ReachableRecoveryChainConfig | null): RecoveryMethod[] {
  return current ? current.recoveries.filter((method) => !isRecognized(method)) : [];
}

/**
 * Why no network can take a change yet, judged on the connected network, where a transaction would
 * go. Null while some network can.
 * - `deploy`: one transaction deploys the account there, with what a change needs.
 * - `enable`: one transaction adds the owners a change needs there.
 * - `unsupported-network`: recovery doesn't run on the connected network.
 * - `not-owner`: the signing key isn't an owner of the account there.
 * - `not-available`: nothing turns recovery on for this account (created before recovery).
 * - `unreachable`: a network didn't answer the read. What the account holds there is unknown, and
 *   may be recovery already set up, so no transaction is offered until it answers.
 */
export type RecoveryUnavailable =
  | 'deploy'
  | 'enable'
  | 'unsupported-network'
  | 'not-owner'
  | 'not-available'
  | 'unreachable';

export function recoveryUnavailable(plan: RecoveryNetworksPlan, chainId: number): RecoveryUnavailable | null {
  if (plan.base) return null;
  if (plan.networks.some((network) => network.status === 'unreachable')) return 'unreachable';
  const connected = plan.networks.find((network) => network.chainId === chainId);
  if (!connected) return 'unsupported-network';
  if (connected.enabledByTransaction) return connected.status === 'not-deployed' ? 'deploy' : 'enable';
  return connected.status === 'not-owner' ? 'not-owner' : 'not-available';
}

/**
 * Short label and the detail behind it, for the connected network's name; for `unreachable`, the
 * names of the networks that didn't answer (`recoveryUnreachableNetworkIds`).
 */
export const RECOVERY_UNAVAILABLE_TEXT: Record<
  RecoveryUnavailable,
  { text: string; detail: (network: string) => string }
> = {
  deploy: {
    text: 'Your account isn’t on any network yet',
    detail: (network) => `Activate it on ${network} with one transaction, then set up recovery with one signature.`,
  },
  enable: {
    text: 'Recovery needs one transaction first',
    detail: (network) => `Activate recovery on ${network} with one transaction, then set it up with one signature.`,
  },
  'unsupported-network': {
    text: 'Recovery isn’t available on this network',
    detail: () => 'Switch to a network that supports recovery and try again.',
  },
  'not-owner': {
    text: 'This passkey can’t change recovery here',
    detail: (network) => `It isn’t an owner of this account on ${network}.`,
  },
  'not-available': {
    text: 'Recovery isn’t available for this account',
    detail: () => 'This account was created without recovery support, so it can’t turn recovery on.',
  },
  unreachable: {
    text: 'Some recovery settings couldn’t be read',
    detail: (networks) =>
      `${networks} didn’t answer, so recovery can’t be changed yet. Close this and try again in a moment.`,
  },
};

/** The networks of a plan that didn't answer the read, lowest id first. */
export function recoveryUnreachableNetworkIds(plan: RecoveryNetworksPlan): number[] {
  return plan.networks
    .filter((network) => network.status === 'unreachable')
    .map((network) => network.chainId)
    .sort((a, b) => a - b);
}

/**
 * Why a network does not take a change, as a sentence naming it; for a network the change was not
 * relayed to (`RecoverySetupResult.skipped`), the same words.
 */
export const RECOVERY_NETWORK_NOTE_TEXT: Record<
  Exclude<RecoveryNetwork['status'], 'ready' | 'not-deployed'>,
  (network: string) => string
> = {
  behind: (network) => `Not set up on ${network} yet. Your guardians can’t recover the account there.`,
  'out-of-sync': (network) => `${network} has different guardians.`,
  unreachable: (network) => `${network} couldn’t be reached.`,
  'not-owner': (network) => `This passkey doesn’t control the account on ${network}.`,
  'not-available': (network) => `Recovery isn’t turned on for this account on ${network}.`,
};

/**
 * Why a network is left out of a change, as a sentence naming it (`name`), or null for one it
 * reaches or the account isn't on.
 */
export function recoveryNetworkNote(network: Pick<RecoveryNetwork, 'status'>, name: string): string | null {
  if (network.status === 'ready' || network.status === 'not-deployed') return null;
  return RECOVERY_NETWORK_NOTE_TEXT[network.status](name);
}

/** The networks of a plan that a repair can bring into line: `behind` or `out-of-sync`. */
export function recoveryDriftedNetworks(plan: RecoveryNetworksPlan): RecoveryNetwork[] {
  return plan.networks.filter((network) => network.status === 'behind' || network.status === 'out-of-sync');
}

/**
 * The repair as a plan the screen can offer, or null when there is none to offer: the groups core
 * would sign (`planRecoverySync`), one confirmation each. Null as well when core can't copy the
 * base's guardians (one uses another verification contract, say), since nothing could be signed.
 */
export function recoverySyncOffer(plan: RecoveryNetworksPlan, chainIds?: readonly number[]): RecoverySyncPlan | null {
  try {
    const sync = planRecoverySync(plan, chainIds);
    return sync.groups.length > 0 ? sync : null;
  } catch {
    return null;
  }
}

/** A repair read for its review: what `Account.syncRecovery` signs for it, and where from. */
export type RecoveryRepairRead = {
  /** The networks it is for; every one that differs when absent */
  chainIds?: number[];
  /** The network whose guardian list the user picked to keep; the one most networks share when absent */
  baseChainId?: number;
  plan: RecoverySyncPlan;
  /** The networks as read planned from `baseChainId`, when it is set */
  networks?: RecoveryNetworksPlan;
};

/**
 * Reads the repair a screen is about to show for `chainIds`, as `Account.syncRecovery` would sign
 * it. With `baseChainId` (the list the user picked to keep), the networks and the repair are both
 * read planned from that network, and the repair is signed with it.
 */
export async function readRecoveryRepair(
  account: Pick<Account, 'getRecoveryNetworks' | 'getRecoverySyncPlan'>,
  chainIds?: number[],
  baseChainId?: number
): Promise<RecoveryRepairRead> {
  if (baseChainId === undefined) return { chainIds, plan: await account.getRecoverySyncPlan({ chainIds }) };
  const [networks, plan] = await Promise.all([
    account.getRecoveryNetworks({ baseChainId }),
    account.getRecoverySyncPlan({ chainIds, baseChainId }),
  ]);
  return { chainIds, baseChainId, plan, networks };
}

/**
 * What the repair action says: "Set up on Base and OP Mainnet" when every network it reaches holds
 * no guardians yet, else "Bring Base in line". `names` turns network ids into a sentence's names.
 */
export function recoverySyncActionText(
  plan: RecoveryNetworksPlan,
  sync: RecoverySyncPlan,
  names: (chainIds: number[]) => string
): string {
  const chainIds = sync.groups.flatMap((group) => group.chainIds).sort((a, b) => a - b);
  const behind = chainIds.every(
    (chainId) => plan.networks.find((network) => network.chainId === chainId)?.status === 'behind'
  );
  return behind ? `Set up on ${names(chainIds)}` : `Bring ${names(chainIds)} in line`;
}

/** How many confirmations a repair takes: "1 confirmation", "2 confirmations, one per group of networks". */
export function recoverySyncConfirmationsText(groups: number): string {
  return groups === 1 ? '1 confirmation' : `${groups} confirmations, one per group of networks`;
}

/**
 * The transaction behind "Activate on <network>": a call to the account itself with nothing in it.
 * The account's own sends do the rest around any call: deploy the account, and add the owners a
 * recovery change needs when it lacks them.
 */
export function recoveryActivationCalls(account: Address): TransactionCall[] {
  return [{ to: account, value: 0n, data: '0x' }];
}

/**
 * What a change does to one network's guardians, as rows: each guardian it adds, each it removes,
 * a new wait for one it keeps (core plans that as a removal and an addition of the same guardian),
 * and the number of approvals it sets, the last one when it sets more than one. A removal names the
 * guardian `current` holds under that id, and is shown as an entry it can't name otherwise.
 *
 * @param changes - The changes core planned (`RecoverySyncGroup.changes`, `RecoverySetupPlan.changes`)
 * @param current - The network's guardians now, which a removal is read against
 */
export function recoveryChangeRows(
  changes: readonly RecoveryChange[],
  current?: Pick<ReachableRecoveryChainConfig, 'recoveries'> | null
): { rows: RecoveryGuardianRow[]; threshold: number | null } {
  const removed = changes.flatMap((change) => {
    if (change.kind !== 'remove') return [];
    const known = current?.recoveries.find(
      (method) => method.recoveryId.toLowerCase() === change.recoveryId.toLowerCase()
    );
    return [{ recoveryId: change.recoveryId, known }];
  });
  const kept = new Set<string>();
  const rows: RecoveryGuardianRow[] = changes.flatMap((change): RecoveryGuardianRow[] => {
    if (change.kind !== 'add') return [];
    const swapped = removed.find((entry) => entry.known && sameMethod(entry.known, change.method));
    if (swapped?.known) {
      kept.add(swapped.recoveryId.toLowerCase());
      return [{ method: change.method, change: 'delay', fromDelay: swapped.known.delay, recognized: true }];
    }
    return [{ method: change.method, change: 'added', recognized: true }];
  });
  for (const { recoveryId, known } of removed) {
    if (kept.has(recoveryId.toLowerCase())) continue;
    rows.push(
      known
        ? {
            method: { commitment: known.commitment, provider: known.provider, delay: known.delay },
            change: 'removed',
            recognized: isRecognized(known),
          }
        : { method: { commitment: recoveryId, provider: zeroAddress, delay: 0 }, change: 'removed', recognized: false }
    );
  }
  const thresholds = changes.flatMap((change) => (change.kind === 'threshold' ? [change.threshold] : []));
  return { rows, threshold: thresholds.length > 0 ? thresholds[thresholds.length - 1] : null };
}

/**
 * Whether core refused a setup or a repair because the plan it would sign now is not the one the
 * screen showed (`expected`), or because a request whose approvals may be valid, or requests that
 * could not be read, now need acknowledging where the screen did not show them
 * (`data.openableRequests`, `data.unreadRequests`): nothing was signed, and the screen reads the
 * plan again, shows it and asks again.
 */
export function isRecoveryPlanChanged(error: unknown): boolean {
  const refusal = error as { code?: unknown; message?: unknown; data?: { openableRequests?: unknown } } | null;
  if (refusal?.code !== standardErrorCodes.rpc.invalidParams) return false;
  if (Array.isArray(refusal.data?.openableRequests)) return true;
  return typeof refusal.message === 'string' && /changed since it was shown/.test(refusal.message);
}

/** When a request's approvals end, as a time to sort by: one that can't be read sorts last. */
function approvalsEnd(request: RecoveryOpenableRequest): number {
  const end = Date.parse(request.expiry);
  return Number.isFinite(end) ? end : Number.POSITIVE_INFINITY;
}

/**
 * What a change does on the networks it writes to that can let a request be opened there: it adds
 * a guardian they don't hold, or lowers the number of approvals they need. A changed wait on a
 * guardian they hold adds none.
 */
export type RecoveryOpeningChange = { addsGuardians: boolean; lowersApprovals: boolean };

/**
 * What `changes` does over `current`, the guardians and threshold of the networks it writes to
 * (null where they hold none): the guardians it adds that they don't hold, and whether the
 * threshold it ends on is lower than theirs. The same two things core checks before it lets a
 * change go ahead while a request's approvals are valid.
 */
export function recoveryOpeningChange(
  changes: readonly RecoveryChange[],
  current: Pick<ReachableRecoveryChainConfig, 'recoveries' | 'threshold'> | null | undefined
): RecoveryOpeningChange {
  const { rows, threshold } = recoveryChangeRows(changes, current);
  return {
    addsGuardians: rows.some((row) => row.change === 'added'),
    lowersApprovals: threshold !== null && !!current && threshold < current.threshold,
  };
}

/** The title of the step before a change that would let a request be opened, as the change goes. */
export function recoveryOpenableRequestsTitle({ addsGuardians, lowersApprovals }: RecoveryOpeningChange): string {
  if (addsGuardians && lowersApprovals) return 'Before you add guardians and lower the approvals needed';
  if (lowersApprovals) return 'Before you lower the approvals needed';
  if (addsGuardians) return 'Before you add these guardians';
  return 'Before you make this change';
}

/** The label of the one button that goes ahead from that step, as the change goes. */
export function recoveryOpenableRequestsGoAhead({ addsGuardians, lowersApprovals }: RecoveryOpeningChange): string {
  if (addsGuardians) return 'Add anyway';
  if (lowersApprovals) return 'Lower anyway';
  return 'Continue anyway';
}

/** What the change does, as the subject of a line's second sentence. */
function openingChangeText({ addsGuardians, lowersApprovals }: RecoveryOpeningChange): string {
  if (addsGuardians && lowersApprovals) return 'Adding the same guardians and lowering the number of approvals needed';
  if (lowersApprovals) return 'Lowering the number of approvals needed';
  if (addsGuardians) return 'Adding the same guardians';
  return 'This change';
}

/**
 * The lines that ask the user to wait before a change: one per request whose approvals, still
 * valid, the change would let be opened, soonest end first. Each names its request as the other
 * screens do, by its code (core's `recoveryRequestCode`) and when it was started, where `started`
 * knows it, then says what the change does where the request could be opened. A request whose end
 * can't be read says its approvals may still be valid and that their end couldn't be checked, and
 * comes last. `names` turns network ids into a sentence's names, and `when` an ISO 8601 moment
 * into the words a row uses.
 *
 * @param words.change - What the change does on the networks a request could be opened on
 * @param words.started - When a request was started, in the words that follow "started"; null when not known
 */
export function recoveryOpenableRequestLines(
  requests: readonly RecoveryOpenableRequest[],
  names: (chainIds: number[]) => string,
  when: (iso: string) => string,
  words: {
    change: (chainIds: number[]) => RecoveryOpeningChange;
    started?: (requestId: Hex) => string | null;
  }
): string[] {
  return [...requests]
    .sort((a, b) => {
      const [left, right] = [approvalsEnd(a), approvalsEnd(b)];
      return left === right ? 0 : left < right ? -1 : 1;
    })
    .map((request) => {
      const chainIds = [...request.chainIds].sort((a, b) => a - b);
      const where = names(chainIds);
      const doing = openingChangeText(words.change(chainIds));
      const code = requestCodeOf(request.requestId);
      const started = words.started?.(request.requestId) ?? null;
      const which = `${code ? `Request ${code}` : 'A recovery request for this account'}${
        started ? `, started ${started},` : ''
      }`;
      return Number.isFinite(Date.parse(request.expiry))
        ? `${which} still has valid approvals until ${when(request.expiry)}. ${doing} on ${where} before then would let that request be opened there.`
        : `${which} may still have valid approvals, and when they end couldn’t be checked. ${doing} on ${where} could let that request be opened there.`;
    });
}

/** A request's short code, as every screen derives it; null for an id that is not 32 bytes of hex. */
function requestCodeOf(requestId: Hex): string | null {
  try {
    return recoveryRequestCode(requestId);
  } catch {
    return null;
  }
}

/**
 * The notice for a change that could let a request that was not read be opened (a plan's
 * `unreadRequests`): shown with the requests' lines, and acknowledged as `'unread-requests'`.
 */
export const RECOVERY_UNREAD_REQUESTS_TEXT =
  'Some recent recovery requests for this account couldn’t be checked. Adding guardians or lowering the number of approvals needed could let one of them be opened.';

/**
 * What a screen acknowledges once the user went ahead from the notices it showed: the id of each
 * request it listed, and `'unread-requests'` when it showed `RECOVERY_UNREAD_REQUESTS_TEXT`.
 * Nothing it didn't show.
 */
export function recoveryAcknowledgements(
  shown: readonly RecoveryOpenableRequest[],
  unreadShown: boolean
): RecoveryAcknowledgement[] {
  return [...shown.map((request) => request.requestId), ...(unreadShown ? (['unread-requests'] as const) : [])];
}

/**
 * A repair that leaves a network needing fewer approvals than it needs now, in plain words:
 * "Fewer approvals needed: 1 instead of 2", with the network's name when the row covers several.
 */
export function recoveryFewerApprovalsText(to: number, from: number, network?: string): string {
  return `Fewer approvals needed${network ? ` on ${network}` : ''}: ${to} instead of ${from}`;
}
