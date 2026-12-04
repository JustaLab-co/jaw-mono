// @vitest-environment jsdom
// The recovery setup screen in keys: it shows the plan core signs and hands that same plan back
// when the user confirms, and when core refuses it because the networks changed after it was
// shown, it shows the new plan and signs nothing until confirmed again. A change that would let a
// request whose approvals may still be valid be opened is acknowledged only with what the screen
// says it showed. It answers the app once, keeps the outcome per network on screen until Done, and
// offers the activation, the repair (planned from the guardian list the user picked, when they
// picked one) and the old passkey's removal as the SDK's own screen does.
// The dialog is stubbed and driven through its props; the account is a stub that plans and signs
// the way core does, from its own read of the networks, and refuses a plan other than the one shown.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import {
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  buildErc20PaymasterContext,
  computeRecoveryId,
  describeRecoveryError,
  diffRecoveryConfig,
  jawPaymasterUrl,
  planRecoveryNetworks,
  planRecoverySetup,
  planRecoverySync,
  RecoverySyncIncompleteError,
  standardErrorCodes,
  standardErrors,
  type TokenEstimate,
  type AdminOp,
  type Chain,
  type ReachableRecoveryChainConfig,
  type RecoveryAcknowledgement,
  type RecoveryConfig,
  type RecoveryNetwork,
  type RecoveryNetworksPlan,
  type RecoveryOpenableRequest,
  type RecoverySetupPlan,
  type RecoverySetupResult,
  type RecoveryShownBatch,
  type RecoverySyncPlan,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import {
  RecoveryErrorNotice,
  type FeeTokenOption,
  type RecoveryFailureView,
  type RecoverySyncOutcome,
} from '@jaw.id/ui';
import { recoveryAnswer } from '../../lib/recovery-error';

type Acknowledge = { acknowledgeOpenableRequests?: readonly RecoveryAcknowledgement[] };
type DialogProps = Record<string, unknown> & {
  plan: RecoveryNetworksPlan | null;
  setupPlan?: RecoverySetupPlan | null;
  syncPlan?: RecoverySyncPlan | null;
  syncNetworks?: RecoveryNetworksPlan | null;
  canEditGuardians?: boolean;
  config: RecoveryConfig;
  status?: string;
  failure?: RecoveryFailureView | null;
  result?: RecoverySetupResult | null;
  syncOutcome?: RecoverySyncOutcome | null;
  onConfirm: (options?: Acknowledge) => void;
  onRetry: () => void;
  onActivate: () => void;
  onSync: (chainIds?: number[], options?: Acknowledge) => void;
  onPlanRepair: (chainIds?: number[], options?: { baseChainId?: number }) => Promise<void>;
  onCancel: () => void;
  onDone: (result: RecoverySetupResult) => void;
};
let dialog: DialogProps | null = null;
/** What the fee estimate was last asked to price: the calls the activation shows a fee for. */
let priced: { transactionCalls: unknown[] } | null = null;
/** The token the user picked to pay the activation with, and the estimates the screen holds for it. */
let feeChoice: { selectedFeeToken: FeeTokenOption | null; tokenEstimates: TokenEstimate[] } = {
  selectedFeeToken: null,
  tokenEstimates: [],
};
/** What the capabilities read answers, per chain: the fee tokens the network takes. */
let capabilities: Record<string, unknown> = {};
/** The fee tokens the account holds, as the SDK's loader reads them. */
let heldFeeTokens: FeeTokenOption[] = [];

vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    RecoveryDialog: (props: DialogProps) => {
      dialog = props;
      return null;
    },
    useGasEstimation: (args: { transactionCalls: unknown[] }) => {
      priced = args;
      return {
        gasFee: '',
        gasFeeLoading: false,
        gasEstimationError: '',
        tokenEstimates: feeChoice.tokenEstimates,
        estimatingTokenCosts: false,
        selectedFeeToken: feeChoice.selectedFeeToken,
        setSelectedFeeToken: () => undefined,
        isPayingWithErc20: false,
        refetch: () => undefined,
      };
    },
    loadFeeTokenOptions: async () => heldFeeTokens,
  };
});

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return { ...actual, handleGetCapabilitiesRequest: async () => capabilities };
});

const ACCOUNT = '0x1111111111111111111111111111111111111111' as const;
const PROVIDER = SIGNATURE_RECOVERY_PROVIDER_ADDRESS;
const DAY = 86_400;
const ALICE = `0x${'00'.repeat(12)}${'aa'.repeat(20)}` as Hex;
const BOB = `0x${'00'.repeat(12)}${'bb'.repeat(20)}` as Hex;
const CAROL = `0x${'00'.repeat(12)}${'cc'.repeat(20)}` as Hex;

const method = (commitment: Hex) => ({
  recoveryId: computeRecoveryId(ACCOUNT, PROVIDER, commitment),
  provider: PROVIDER,
  commitment,
  delay: 2 * DAY,
  recognized: true,
});
const config = (chainId: number, guardians: Hex[], threshold = 1): ReachableRecoveryChainConfig => ({
  chainId,
  status: 'OK',
  deployed: true,
  enrolled: true,
  threshold,
  recoveries: guardians.map(method),
});
const network = (status: RecoveryNetwork['status'], value: ReachableRecoveryChainConfig): RecoveryNetwork => ({
  chainId: value.chainId,
  status,
  config: value,
});
/** The account on Base Sepolia and Base, both holding `guardians`. */
const planOf = (guardians: Hex[]): RecoveryNetworksPlan => ({
  base: config(84_532, guardians),
  networks: [network('ready', config(84_532, guardians)), network('ready', config(8453, guardians))],
});
const readyIds = (plan: RecoveryNetworksPlan) =>
  plan.networks.filter((entry) => entry.status === 'ready').map((entry) => entry.chainId);

/** What the app asks for: Alice and Bob, either one approving. */
const DESIRED = { recoveries: [ALICE, BOB].map((commitment) => ({ commitment, delay: 2 * DAY })), threshold: 1 };

/** The networks as they are now: what every read of them, core's own included, finds. */
let onChain: RecoveryNetworksPlan;
/** The requests whose valid approvals a change would let be opened, as core's plans name them. */
let openable: RecoveryOpenableRequest[];
/** Each signature core gave: the change and the networks, from its own read. */
let signed: Array<{ ops: AdminOp[]; chainIds: number[] }>;
/** The networks as core reads them, planned from `baseChainId` when one is named. */
const networksFor = (baseChainId?: number): RecoveryNetworksPlan =>
  baseChainId === undefined
    ? onChain
    : planRecoveryNetworks(
        onChain.networks.map((entry) => entry.config),
        new Map(onChain.networks.map((entry) => [entry.chainId, entry.status !== 'not-owner'])),
        84_532,
        baseChainId
      );
/** Core's plans, from its own read of the networks. */
const setupPlanOf = (desired: RecoveryConfig): RecoverySetupPlan => ({
  ...planRecoverySetup(onChain, desired, []),
  openableRequests: openable,
});
const syncPlanOf = (chainIds?: number[], baseChainId?: number): RecoverySyncPlan => ({
  ...planRecoverySync(networksFor(baseChainId), chainIds, []),
  openableRequests: openable,
});
const sameBatch = (a: RecoveryShownBatch, b: RecoveryShownBatch) =>
  JSON.stringify([a.ops, [...a.chainIds].sort()]) === JSON.stringify([b.ops, [...b.chainIds].sort()]);
/** What core refuses before any prompt: a plan other than the one shown, or an unacknowledged request. */
const CHANGED = () =>
  standardErrors.rpc.invalidParams({
    message: 'The recovery change changed since it was shown: read it again and show the new one before signing',
  });
const assertSigns = (
  shown: { groups?: readonly RecoveryShownBatch[] } | RecoveryShownBatch | undefined,
  planned: { groups: RecoveryShownBatch[] } | RecoveryShownBatch,
  acknowledged?: readonly RecoveryAcknowledgement[]
) => {
  if (shown) {
    const same =
      'groups' in planned
        ? (shown as { groups: RecoveryShownBatch[] }).groups.length === planned.groups.length &&
          planned.groups.every((group, i) => sameBatch((shown as { groups: RecoveryShownBatch[] }).groups[i], group))
        : sameBatch(shown as RecoveryShownBatch, planned);
    if (!same) throw CHANGED();
  }
  // Every request the plan names must be acknowledged by its id, as core does.
  const given = new Set((acknowledged ?? []).map((value) => value.toLowerCase()));
  const missing = openable.filter((request) => !given.has(request.requestId.toLowerCase()));
  if (missing.length > 0) {
    throw standardErrors.rpc.invalidParams({
      message: 'This change would let recovery requests whose guardian approvals are still valid be opened',
      data: { openableRequests: openable, unreadRequests: false },
    });
  }
};
const RELAYED = (chainIds: number[]): RecoverySetupResult => ({
  door: 'relay',
  batchId: `0x${'ba'.repeat(32)}`,
  chains: chainIds.map((chainId) => ({ chainId, status: 'PENDING' }) as RecoverySetupResult['chains'][number]),
});

const account = {
  address: ACCOUNT,
  getRecoveryNetworks: vi.fn(async (options?: { baseChainId?: number }) => networksFor(options?.baseChainId)),
  getRecoverySetupPlan: vi.fn(async (desired: RecoveryConfig) => setupPlanOf(desired)),
  getRecoverySyncPlan: vi.fn(async ({ chainIds, baseChainId }: { chainIds?: number[]; baseChainId?: number } = {}) =>
    syncPlanOf(chainIds, baseChainId)
  ),
  // As core does: plan again from its own read, refuse a plan other than the one shown, then sign
  // that change for the networks it reaches.
  setupRecovery: vi.fn(async (desired: RecoveryConfig, options?: { expected?: RecoveryShownBatch } & Acknowledge) => {
    const planned = setupPlanOf(desired);
    assertSigns(options?.expected, planned, options?.acknowledgeOpenableRequests);
    const ops = onChain.base ? diffRecoveryConfig(onChain.base, desired) : [];
    const chainIds = readyIds(onChain);
    signed.push({ ops, chainIds });
    return RELAYED(chainIds);
  }),
  syncRecovery: vi.fn(
    async ({
      chainIds,
      expected,
      acknowledgeOpenableRequests,
      baseChainId,
    }: {
      chainIds?: number[];
      expected?: { groups: readonly RecoveryShownBatch[] };
      baseChainId?: number;
    } & Acknowledge) => {
      const planned = syncPlanOf(chainIds, baseChainId);
      assertSigns(expected, planned, acknowledgeOpenableRequests);
      return {
        batches: planned.groups.map((group) => ({
          batchId: `0x${'5c'.repeat(32)}` as Hex,
          chainIds: group.chainIds,
          chains: [],
        })),
        skipped: planned.skipped,
      };
    }
  ),
  sendTransaction: vi.fn(async (_calls: unknown[]) => `0x${'7a'.repeat(32)}`),
  listOwners: vi.fn(async () => []),
  removeOwner: vi.fn(),
};

vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({
    account,
    isLoading: false,
    error: null,
    walletAddress: ACCOUNT,
    isAuthenticated: true,
  }),
}));

const { RecoveryModal, RECOVERY_PLAN_CHANGED_TEXT } = await import('./index');

const CHAIN = { id: 84_532, rpcUrl: 'https://rpc.example?api-key=test-key' } as Chain;

let root: Root;
let container: HTMLDivElement;
let onSetUp: ReturnType<typeof vi.fn>;
let onDone: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function open(params: unknown = [DESIRED]) {
  await act(async () => {
    root.render(
      <RecoveryModal
        params={params}
        chain={CHAIN}
        apiKey="test-key"
        origin="https://dapp.example"
        appName="Dapp"
        onSetUp={onSetUp}
        onDone={onDone}
        onError={onError}
      />
    );
  });
  await settle();
}

const shown = () => dialog as DialogProps;
/** Opens the repair's review as the screen does: core's repair for `chainIds` is read first. */
const openRepair = async (chainIds?: number[]) => {
  await act(async () => shown().onPlanRepair(chainIds));
  return shown().syncPlan;
};

/**
 * What the user reads in the failure the screen holds: the notice rendered as the dialog renders it,
 * with Details closed.
 */
async function failureText(): Promise<string> {
  const host = document.createElement('div');
  const view = shown().failure;
  if (!view) return '';
  const notice = createRoot(host);
  await act(async () => notice.render(<RecoveryErrorNotice failure={view} />));
  // The code sits under a closed Details disclosure, for support: not what the user reads.
  host.querySelector('details')?.remove();
  const text = host.textContent ?? '';
  act(() => notice.unmount());
  return text;
}

/** The code the app is answered with for the error the screen handed on. */
const answeredCode = (call = 0) => recoveryAnswer(onError.mock.calls[call][0]).code;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  dialog = null;
  priced = null;
  feeChoice = { selectedFeeToken: null, tokenEstimates: [] };
  capabilities = {};
  heldFeeTokens = [];
  onChain = planOf([ALICE]);
  openable = [];
  signed = [];
  vi.clearAllMocks();
  onSetUp = vi.fn();
  onDone = vi.fn();
  onError = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('signing what the screen shows', () => {
  it('signs exactly the change and the networks the screen rendered', async () => {
    await open();
    const { plan, config: rendered } = shown();
    expect(plan?.base).toBeDefined();

    await act(async () => shown().onConfirm());

    expect(signed).toHaveLength(1);
    expect(signed[0].ops).toEqual(diffRecoveryConfig(plan!.base!, rendered));
    expect(signed[0].chainIds).toEqual(readyIds(plan!));
  });

  it('shows the plan core reads for the config, and hands that very plan back when the user confirms', async () => {
    await open();
    const plan = shown().setupPlan;
    expect(plan).toEqual(setupPlanOf(DESIRED));
    expect(account.getRecoverySetupPlan).toHaveBeenCalledWith(DESIRED);

    await act(async () => shown().onConfirm());

    expect(account.setupRecovery.mock.calls).toEqual([[DESIRED, { expected: plan }]]);
    expect(account.setupRecovery.mock.calls[0][1]?.expected).toBe(plan);
  });

  it('acknowledges a request the change would let be opened only with the ids the screen says it showed', async () => {
    openable = [{ requestId: `0x${'0a'.repeat(32)}`, expiry: '2030-01-31T00:00:00.000Z', chainIds: [84_532, 8453] }];
    await open();
    const plan = shown().setupPlan;
    expect(plan?.openableRequests).toEqual(openable);

    await act(async () => shown().onConfirm({ acknowledgeOpenableRequests: [openable[0].requestId] }));

    expect(account.setupRecovery.mock.calls).toEqual([
      [DESIRED, { expected: plan, acknowledgeOpenableRequests: [openable[0].requestId] }],
    ]);
    expect(signed).toHaveLength(1);
  });

  it('tells the screen the app chose the guardians, so the person can go back but not edit them', async () => {
    await open();

    expect(shown().canEditGuardians).toBe(false);
  });

  it('signs nothing more and shows the new requests when core refuses for one the screen did not show', async () => {
    const first = { requestId: `0x${'0a'.repeat(32)}` as Hex, expiry: '2030-01-31T00:00:00.000Z', chainIds: [84_532] };
    const later = { requestId: `0x${'0b'.repeat(32)}` as Hex, expiry: '2030-02-28T00:00:00.000Z', chainIds: [8453] };
    openable = [first];
    await open();
    // A request is made after the screen read the plan.
    openable = [first, later];

    await act(async () => shown().onConfirm({ acknowledgeOpenableRequests: [first.requestId] }));
    await settle();

    expect(account.setupRecovery).toHaveBeenCalledTimes(1);
    expect(signed).toEqual([]);
    expect(onSetUp).not.toHaveBeenCalled();
    expect(shown().setupPlan?.openableRequests).toEqual([first, later]);
    expect(shown().status).toBe(RECOVERY_PLAN_CHANGED_TEXT);

    // Confirmed again on the new notice, with both requests it now shows.
    await act(async () => shown().onConfirm({ acknowledgeOpenableRequests: [first.requestId, later.requestId] }));
    expect(signed).toHaveLength(1);
  });

  it('hands core the config the screen rendered, once, and answers the request once with what was relayed', async () => {
    await open();
    const { config: rendered, plan } = shown();
    if (!plan?.base) throw new Error('the screen shows no network to plan the change from');

    await act(async () => {
      shown().onConfirm();
      shown().onConfirm();
    });
    const outcome = shown().result;
    if (!outcome) throw new Error('the screen shows no outcome');
    await act(async () => shown().onDone(outcome));
    await act(async () => shown().onCancel());

    expect(account.setupRecovery).toHaveBeenCalledTimes(1);
    expect(account.setupRecovery.mock.calls[0]).toEqual([rendered, { expected: shown().setupPlan }]);
    expect(rendered).toEqual(DESIRED);
    expect(signed).toEqual([{ ops: diffRecoveryConfig(plan.base, rendered), chainIds: readyIds(plan) }]);
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(onSetUp).toHaveBeenCalledWith(RELAYED(readyIds(plan)));
    expect(onError).not.toHaveBeenCalled();
  });

  it('sends the activation calls the fee was shown for, once, and the request is answered only when it closes', async () => {
    onChain = {
      networks: [
        {
          chainId: 84_532,
          status: 'not-deployed',
          enabledByTransaction: true,
          config: { chainId: 84_532, status: 'OK', deployed: false, enrolled: false, threshold: 1, recoveries: [] },
        },
      ],
    };
    await open();
    // The calls the screen priced and showed a fee for.
    const shownCalls = priced?.transactionCalls;
    expect(shownCalls).toEqual([{ to: ACCOUNT, value: 0n, data: '0x' }]);
    account.sendTransaction.mockImplementationOnce(async () => {
      onChain = planOf([ALICE]);
      return `0x${'7a'.repeat(32)}`;
    });

    await act(async () => {
      shown().onActivate();
      shown().onActivate();
    });
    await settle();

    expect(account.sendTransaction).toHaveBeenCalledTimes(1);
    expect(account.sendTransaction.mock.calls[0][0]).toEqual(shownCalls);
    // No paymaster: the screen showed a fee the account pays itself.
    expect(account.sendTransaction.mock.calls[0].slice(1)).toEqual([undefined, undefined]);
    expect(onSetUp).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    await act(async () => shown().onCancel());
    await act(async () => shown().onCancel());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(answeredCode()).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  it('repairs exactly the networks the screen offered, one confirmation per group, and answers the request once on close', async () => {
    onChain = {
      base: config(84_532, [ALICE]),
      networks: [
        network('ready', config(84_532, [ALICE])),
        network('behind', config(8453, [])),
        network('out-of-sync', config(10, [BOB])),
      ],
    };
    await open();
    const offer = await openRepair();
    expect(offer?.groups).toHaveLength(2);

    await act(async () => shown().onSync());

    // One call, which core takes a confirmation for per group, handed the repair on screen.
    expect(account.syncRecovery.mock.calls).toEqual([[{ chainIds: undefined, expected: offer }]]);
    expect(account.syncRecovery.mock.calls[0][0].expected).toBe(offer);
    expect(onSetUp).not.toHaveBeenCalled();

    await act(async () => shown().onCancel());
    await act(async () => shown().onCancel());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(answeredCode()).toBe(standardErrorCodes.provider.userRejectedRequest);
    expect(onSetUp).not.toHaveBeenCalled();
  });

  it('shows the plan as it is now and signs nothing when core finds it changed after the screen opened', async () => {
    await open();
    const before = shown().setupPlan;
    // Another device added Carol meanwhile.
    onChain = planOf([ALICE, CAROL]);

    await act(async () => shown().onConfirm());
    await settle();

    // Core was handed the plan shown, and refused it: nothing was signed.
    expect(account.setupRecovery.mock.calls).toEqual([[DESIRED, { expected: before }]]);
    expect(signed).toEqual([]);
    expect(onSetUp).not.toHaveBeenCalled();
    expect(shown().plan).toEqual(onChain);
    expect(shown().setupPlan).toEqual(setupPlanOf(DESIRED));
    expect(shown().setupPlan).not.toEqual(before);
    expect(shown().status).toBe(RECOVERY_PLAN_CHANGED_TEXT);
    expect(shown().failure).toBeFalsy();

    // Confirmed again, on the plan now on screen.
    await act(async () => shown().onConfirm());

    expect(account.setupRecovery.mock.calls[1]).toEqual([DESIRED, { expected: shown().setupPlan }]);
    expect(signed).toHaveLength(1);
    expect(signed[0].ops).toEqual(diffRecoveryConfig(shown().plan!.base!, shown().config));
    expect(signed[0].chainIds).toEqual(readyIds(shown().plan!));
  });
});

describe('answering the app', () => {
  it('answers once as soon as the change is relayed, keeps the outcome on screen, and Done only closes', async () => {
    await open();

    await act(async () => {
      shown().onConfirm();
      shown().onConfirm();
    });

    expect(account.setupRecovery).toHaveBeenCalledTimes(1);
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(onSetUp).toHaveBeenCalledWith(RELAYED([84_532, 8453]));
    // The outcome per network, not a closed window.
    expect(shown().result).toEqual(RELAYED([84_532, 8453]));
    expect(onDone).not.toHaveBeenCalled();

    await act(async () => shown().onDone({ ...RELAYED([84_532, 8453]), chains: [] }));
    await act(async () => shown().onCancel());

    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('answers nothing again when "Try again" on the outcome signs the change again', async () => {
    await open();
    await act(async () => shown().onConfirm());

    await act(async () => shown().onRetry());

    expect(account.setupRecovery).toHaveBeenCalledTimes(2);
    expect(onSetUp).toHaveBeenCalledTimes(1);
  });

  it('answers a config already in place once, with Done, signing nothing', async () => {
    onChain = planOf([ALICE, BOB]);
    await open();

    await act(async () => shown().onDone({ door: 'relay', chains: [] }));
    await act(async () => shown().onCancel());

    expect(account.setupRecovery).not.toHaveBeenCalled();
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(onSetUp).toHaveBeenCalledWith({ door: 'relay', chains: [] });
    expect(onError).not.toHaveBeenCalled();
  });

  it("goes back to the review on a cancelled passkey prompt, and answers the user's no once on close", async () => {
    account.setupRecovery.mockRejectedValueOnce(
      Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' })
    );
    await open();

    await act(async () => shown().onConfirm());
    // A dismissed prompt is no failure: nothing is said, and the review is there to confirm again.
    expect(onError).not.toHaveBeenCalled();
    expect(shown().failure).toBeFalsy();
    await act(async () => shown().onCancel());

    expect(onError).toHaveBeenCalledTimes(1);
    expect(answeredCode()).toBe(standardErrorCodes.provider.userRejectedRequest);
    expect(onSetUp).not.toHaveBeenCalled();
  });

  it("keeps core's -32602 on screen when it refuses the change before any prompt, and answers it once on close", async () => {
    account.setupRecovery.mockRejectedValueOnce(
      Object.assign(new Error('Guardian is a contract'), { code: standardErrorCodes.rpc.invalidParams })
    );
    await open();

    await act(async () => shown().onConfirm());
    expect(onError).not.toHaveBeenCalled();
    expect(await failureText()).toContain('This change can’t be sent as it is');

    await act(async () => shown().onCancel());
    await act(async () => shown().onCancel());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(answeredCode()).toBe(standardErrorCodes.rpc.invalidParams);
  });

  it('keeps a change the recovery service refused on screen in plain words, and answers it once on close', async () => {
    const refused = new RecoveryBackendError({
      code: 'quota_exceeded',
      status: 429,
      detail: 'account',
      route: 'SUBMIT_ADMIN_BATCH',
      retry: { kind: 'later' },
      stored: false,
    });
    account.setupRecovery.mockRejectedValueOnce(refused);
    await open();

    await act(async () => shown().onConfirm());

    const text = await failureText();
    expect(text).toContain('Today’s limit was reached');
    expect(text).toContain(
      'This account has reached today’s limit for recovery requests. Nothing was changed. Try again tomorrow.'
    );
    // A daily limit offers no retry now: the only button stays off.
    expect(shown().failure?.copy.action).toEqual({ kind: 'try-later' });
    expect(text).not.toContain('quota_exceeded: account');
    expect(onError).not.toHaveBeenCalled();
    expect(onSetUp).not.toHaveBeenCalled();

    await act(async () => shown().onCancel());
    await act(async () => shown().onCancel());
    expect(onError).toHaveBeenCalledTimes(1);
    const answer = recoveryAnswer(onError.mock.calls[0][0]);
    expect(answer).toMatchObject({
      code: standardErrorCodes.rpc.limitExceeded,
      data: { code: 'quota_exceeded', status: 429, detail: 'account', retry: { kind: 'later' }, stored: false },
    });
    expect(describeRecoveryError(answer)).toMatchObject({ kind: 'daily-limit', bucket: 'account' });
  });

  it('looks for a change whose answer never arrived before it offers to sign again', async () => {
    account.setupRecovery.mockRejectedValueOnce(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    await open();
    const reads = account.getRecoverySetupPlan.mock.calls.length;

    await act(async () => shown().onConfirm());
    await settle();

    // The plan was read again, and still plans the change: sending again is offered.
    expect(account.getRecoverySetupPlan.mock.calls.length).toBe(reads + 1);
    expect(shown().failure?.copy.title).toBe('The change isn’t there yet');
    expect(account.setupRecovery).toHaveBeenCalledTimes(1);
  });

  it('answers closing before anything is signed as a rejection, once', async () => {
    await open();

    await act(async () => {
      shown().onCancel();
      shown().onCancel();
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(answeredCode()).toBe(standardErrorCodes.provider.userRejectedRequest);
  });

  it('refuses a config that is not one with -32602, before anything shows', async () => {
    await open([{ recoveries: [], threshold: 1 }]);

    expect(dialog).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(answeredCode()).toBe(standardErrorCodes.rpc.invalidParams);
  });
});

describe('the rest of the setup screen', () => {
  it('sends the activation once on a double press, then reads the networks again', async () => {
    const notDeployed: RecoveryNetwork = {
      chainId: 84_532,
      status: 'not-deployed',
      enabledByTransaction: true,
      config: { chainId: 84_532, status: 'OK', deployed: false, enrolled: false, threshold: 1, recoveries: [] },
    };
    onChain = { networks: [notDeployed] };
    await open();
    const reads = account.getRecoveryNetworks.mock.calls.length;
    account.sendTransaction.mockImplementationOnce(async () => {
      // Once it lands, every network can take the change.
      onChain = planOf([ALICE]);
      return `0x${'7a'.repeat(32)}`;
    });

    await act(async () => {
      shown().onActivate();
      shown().onActivate();
    });
    await settle();

    expect(account.sendTransaction).toHaveBeenCalledTimes(1);
    expect(account.sendTransaction.mock.calls[0][0]).toEqual([{ to: ACCOUNT, value: 0n, data: '0x' }]);
    expect(account.getRecoveryNetworks.mock.calls.length).toBeGreaterThan(reads + 1);
    expect(shown().plan).toEqual(planOf([ALICE]));
    expect(onSetUp).not.toHaveBeenCalled();
  });

  it('says what is missing and where when the activation fee could not be paid, and answers nothing', async () => {
    const notDeployed: RecoveryNetwork = {
      chainId: 84_532,
      status: 'not-deployed',
      enabledByTransaction: true,
      config: { chainId: 84_532, status: 'OK', deployed: false, enrolled: false, threshold: 1, recoveries: [] },
    };
    onChain = { networks: [notDeployed] };
    account.sendTransaction.mockRejectedValueOnce(new Error("AA21 didn't pay prefund"));
    await open();

    await act(async () => shown().onActivate());

    expect(shown().status).toBe(
      'Error: This account doesn’t hold enough ETH on Base Sepolia to pay the network fee. Add ETH there, or pick another token to pay with, and try again.'
    );
    expect(onSetUp).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('brings a network that is behind into line only when the user starts it, as the screen showed it', async () => {
    onChain = {
      base: config(84_532, [ALICE]),
      networks: [network('ready', config(84_532, [ALICE])), network('behind', config(8453, []))],
    };
    await open();
    expect(account.syncRecovery).not.toHaveBeenCalled();
    const offer = await openRepair();
    expect(offer).toEqual(planRecoverySync(shown().plan!, undefined, []));

    await act(async () => shown().onSync());

    expect(account.syncRecovery).toHaveBeenCalledTimes(1);
    expect(account.syncRecovery).toHaveBeenCalledWith({ chainIds: undefined, expected: offer });
    expect(shown().syncOutcome).toEqual(
      expect.objectContaining({ notSent: [], batches: [expect.objectContaining({ chainIds: [8453] })] })
    );
    expect(onSetUp).not.toHaveBeenCalled();
  });

  it('goes back to the review with the networks read again after the repair, answering nothing', async () => {
    onChain = {
      base: config(84_532, [ALICE]),
      networks: [network('ready', config(84_532, [ALICE])), network('behind', config(8453, []))],
    };
    await open();
    await openRepair();
    await act(async () => shown().onSync());
    const reads = account.getRecoveryNetworks.mock.calls.length;
    onChain = planOf([ALICE]);

    await act(async () => (shown().onSyncDone as () => void)());
    await settle();

    expect(account.getRecoveryNetworks.mock.calls.length).toBe(reads + 1);
    expect(shown().syncOutcome).toBeNull();
    expect(shown().plan).toEqual(planOf([ALICE]));
    expect(onSetUp).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("offers to remove an old passkey from the account's own screen", async () => {
    await open();

    expect(shown().ownersSection).toBeTruthy();
  });
});

describe('closing the setup screen and its failures', () => {
  it('answers the failure on screen once when the window is closed, and nothing while it stays open', async () => {
    account.setupRecovery.mockRejectedValueOnce(
      Object.assign(new Error('Guardian is a contract'), { code: standardErrorCodes.rpc.invalidParams })
    );
    await open();
    await act(async () => shown().onConfirm());

    await act(async () => (shown().onOpenChange as (open: boolean) => void)(true));
    expect(onError).not.toHaveBeenCalled();

    await act(async () => (shown().onOpenChange as (open: boolean) => void)(false));
    await act(async () => (shown().onOpenChange as (open: boolean) => void)(false));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(answeredCode()).toBe(standardErrorCodes.rpc.invalidParams);
    expect(onSetUp).not.toHaveBeenCalled();
  });

  it('says the networks could not be read, reads them again from the notice, and shows them', async () => {
    account.getRecoveryNetworks.mockRejectedValueOnce(
      new RecoveryBackendError({
        code: 'unknown',
        status: 503,
        detail: null,
        route: 'GET_RECOVERY_CONFIG',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: false,
      })
    );
    await open();

    expect(shown().problem).toBe('lookup-failed');
    expect(shown().plan).toBeNull();
    expect(shown().failure?.copy.failed).toBe(true);

    await act(async () => (shown().failure?.onRetry as () => void)());
    await settle();

    expect(shown().failure).toBeNull();
    expect(shown().plan).toEqual(planOf([ALICE]));
    expect(onError).not.toHaveBeenCalled();
  });

  it('answers the read failure once when the screen is closed before the networks could be read', async () => {
    account.getRecoveryNetworks.mockRejectedValueOnce(
      new RecoveryBackendError({
        code: 'unknown',
        status: 503,
        detail: null,
        route: 'GET_RECOVERY_CONFIG',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: false,
      })
    );
    await open();

    await act(async () => shown().onCancel());
    await act(async () => shown().onCancel());

    expect(onError).toHaveBeenCalledTimes(1);
    expect(recoveryAnswer(onError.mock.calls[0][0]).data).toMatchObject({ code: 'unknown', status: 503 });
    expect(account.setupRecovery).not.toHaveBeenCalled();
  });

  it('takes a change whose answer never arrived as in place when a second look finds it, sending nothing again', async () => {
    account.setupRecovery.mockRejectedValueOnce(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    await open();
    // The look after the timeout gets no answer.
    account.getRecoverySetupPlan.mockRejectedValueOnce(new Error('offline'));

    await act(async () => shown().onConfirm());
    await settle();

    // The look failed, so whether it went through is still not known: the screen offers another.
    expect(shown().failure?.copy.check).toBe(true);
    expect(shown().failure?.onCheck).toBeDefined();

    // The change landed meanwhile.
    onChain = planOf([ALICE, BOB]);
    await act(async () => (shown().failure?.onCheck as () => void)());
    await settle();

    expect(shown().failure).toBeNull();
    expect(shown().plan).toEqual(planOf([ALICE, BOB]));
    expect(shown().setupPlan?.changes).toEqual([]);
    expect(account.setupRecovery).toHaveBeenCalledTimes(1);
    expect(onSetUp).not.toHaveBeenCalled();

    // The change went through: closing answers the app with it in place, never the failure.
    await act(async () => shown().onCancel());
    expect(onError).not.toHaveBeenCalled();
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(onSetUp).toHaveBeenCalledWith({ door: 'relay', chains: [], skipped: [] });
  });
});

describe('the activation transaction', () => {
  const notDeployed: RecoveryNetwork = {
    chainId: 84_532,
    status: 'not-deployed',
    enabledByTransaction: true,
    config: { chainId: 84_532, status: 'OK', deployed: false, enrolled: false, threshold: 1, recoveries: [] },
  };
  const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const usdc: FeeTokenOption = {
    uid: `84532:${USDC}`,
    symbol: 'USDC',
    address: USDC,
    decimals: 6,
    balance: 0n,
    balanceFormatted: '0',
    isNative: false,
    isSelectable: true,
  };

  it('is sent through the paymaster the app named, with its context, so the account pays no fee', async () => {
    onChain = { networks: [notDeployed] };
    const paymasterService = { url: 'https://paymaster.example/rpc', context: { policy: 'recovery' } };
    await open([{ ...DESIRED, capabilities: { paymasterService } }]);

    expect(shown().sponsored).toBe(true);
    await act(async () => shown().onActivate());

    expect(account.sendTransaction).toHaveBeenCalledTimes(1);
    expect(account.sendTransaction.mock.calls[0]).toEqual([
      [{ to: ACCOUNT, value: 0n, data: '0x' }],
      'https://paymaster.example/rpc',
      { policy: 'recovery' },
    ]);
  });

  it('is sent through JAW’s ERC-20 paymaster with the token the user picked and the fee it was quoted', async () => {
    onChain = { networks: [notDeployed] };
    const estimate = {
      tokenAddress: USDC,
      symbol: 'USDC',
      decimals: 6,
      tokenCost: 10_000n,
      tokenCostFormatted: '0.01',
      tokenCostMax: 20_000n,
      tokenCostMaxFormatted: '0.02',
      tokenCostApproved: 25_000n,
      tokenCostApprovedFormatted: '0.025',
      paymasterAddress: '0xcCE758d01775d6c9fc822A4e33B70f019DBDc963',
      exchangeRate: 1n,
      hasSufficientBalance: true,
    } as TokenEstimate;
    feeChoice = { selectedFeeToken: usdc, tokenEstimates: [estimate] };
    await open();

    await act(async () => shown().onActivate());

    expect(account.sendTransaction.mock.calls[0]).toEqual([
      [{ to: ACCOUNT, value: 0n, data: '0x' }],
      jawPaymasterUrl(84_532, 'test-key'),
      buildErc20PaymasterContext(estimate),
    ]);
  });

  it('names only the token before its fee is quoted, so core sizes the approval itself', async () => {
    onChain = { networks: [notDeployed] };
    feeChoice = { selectedFeeToken: usdc, tokenEstimates: [] };
    await open();

    await act(async () => shown().onActivate());

    expect(account.sendTransaction.mock.calls[0].slice(1)).toEqual([
      jawPaymasterUrl(84_532, 'test-key'),
      { token: USDC },
    ]);
  });

  it('names the token the fee could not be paid in when the account holds too little of it', async () => {
    onChain = { networks: [notDeployed] };
    feeChoice = { selectedFeeToken: usdc, tokenEstimates: [] };
    account.sendTransaction.mockRejectedValueOnce(new Error('ERC20: transfer amount exceeds balance'));
    await open();

    await act(async () => shown().onActivate());

    expect(shown().status).toBe(
      'Error: This account doesn’t hold enough USDC on Base Sepolia to pay the network fee. Add USDC there, or pick another token to pay with, and try again.'
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps any other activation failure in its own words, and answers nothing', async () => {
    onChain = { networks: [notDeployed] };
    account.sendTransaction.mockRejectedValueOnce(new Error('nonce too low'));
    await open();

    await act(async () => shown().onActivate());

    expect(shown().status).toBe('Error: nonce too low');
    expect(onSetUp).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('only shows the networks again, sending nothing, when they no longer need the activation', async () => {
    onChain = { networks: [notDeployed] };
    await open();
    // Activated elsewhere meanwhile.
    onChain = planOf([ALICE]);

    await act(async () => shown().onActivate());

    expect(account.sendTransaction).not.toHaveBeenCalled();
    expect(shown().plan).toEqual(planOf([ALICE]));
  });

  it('offers the fee tokens the account holds on the network, as the network takes them', async () => {
    onChain = { networks: [notDeployed] };
    capabilities = { '0x14a34': { feeToken: { supported: true, tokens: [{ address: USDC, symbol: 'USDC' }] } } };
    heldFeeTokens = [usdc];
    await open();

    expect(shown().feeTokens).toEqual([usdc]);
    expect(shown().showFeeTokenSelector).toBe(true);
    expect(shown().feeTokensLoading).toBe(false);
  });

  it('offers no fee token where the network takes none', async () => {
    onChain = { networks: [notDeployed] };
    capabilities = { '0x14a34': { feeToken: { supported: false } } };
    heldFeeTokens = [usdc];
    await open();

    expect(shown().feeTokens).toEqual([]);
    expect(shown().showFeeTokenSelector).toBe(false);
  });
});

describe('a repair the user starts', () => {
  const drifted = (): RecoveryNetworksPlan => ({
    base: config(84_532, [ALICE]),
    networks: [
      network('ready', config(84_532, [ALICE])),
      network('behind', config(8453, [])),
      network('out-of-sync', config(10, [BOB])),
    ],
  });

  // Core takes the groups' confirmations in turn; when a later one fails or is refused, it says
  // which batches it already sent.
  it.each([
    ['failed', new Error('relay down'), 'failed'],
    ['refused', Object.assign(new Error('The operation was not allowed.'), { name: 'NotAllowedError' }), 'refused'],
  ] as const)(
    'says exactly which networks were sent and which were not when a later confirmation %s',
    async (_how, cause, stopped) => {
      onChain = drifted();
      await open();
      const offer = await openRepair();
      const first = { batchId: `0x${'5c'.repeat(32)}` as Hex, chainIds: offer!.groups[0].chainIds, chains: [] };
      account.syncRecovery.mockRejectedValueOnce(new RecoverySyncIncompleteError([first], cause));

      await act(async () => shown().onSync());

      expect(shown().syncOutcome).toEqual({
        batches: [first],
        notSent: offer!.groups[1].chainIds,
        stopped,
        skipped: [],
      });
      expect(shown().failure).toBeFalsy();
      expect(onSetUp).not.toHaveBeenCalled();
    }
  );

  it('says nothing changed when the first confirmation is refused', async () => {
    onChain = drifted();
    await open();
    await openRepair();
    account.syncRecovery.mockRejectedValueOnce(
      Object.assign(new Error('The operation was not allowed.'), { name: 'NotAllowedError' })
    );

    await act(async () => shown().onSync());

    expect(shown().status).toBe('Error: The confirmation was refused. Nothing was changed.');
    expect(shown().syncOutcome).toBeNull();
  });

  it('looks for a repair whose answer never arrived before it offers to send it again', async () => {
    onChain = drifted();
    await open();
    await openRepair();
    account.syncRecovery.mockRejectedValueOnce(
      new RecoveryBackendError({
        code: 'timeout',
        status: null,
        detail: null,
        route: 'SUBMIT_ADMIN_BATCH',
        retry: { kind: 'soon', afterMs: 2_000 },
        stored: null,
      })
    );
    const reads = account.getRecoverySyncPlan.mock.calls.length;

    await act(async () => shown().onSync());
    await settle();

    // Read again: the networks are still out of line, so sending again is offered, in plain words.
    expect(account.getRecoverySyncPlan.mock.calls.length).toBe(reads + 1);
    expect(await failureText()).toContain('The change isn’t there yet');
    expect(shown().failure?.copy.action).toEqual({ kind: 'retry-now' });
    expect(account.syncRecovery).toHaveBeenCalledTimes(1);
    expect(onSetUp).not.toHaveBeenCalled();
  });

  it('signs nothing, shows the repair as it is now and asks again when core finds it changed after it was shown', async () => {
    onChain = drifted();
    await open();
    const before = await openRepair();
    // Another device brought Base into line meanwhile.
    onChain = {
      base: config(84_532, [ALICE]),
      networks: [
        network('ready', config(84_532, [ALICE])),
        network('ready', config(8453, [ALICE])),
        network('out-of-sync', config(10, [BOB])),
      ],
    };

    await act(async () => shown().onSync());
    await settle();

    expect(account.syncRecovery.mock.calls).toEqual([[{ chainIds: undefined, expected: before }]]);
    expect(shown().syncOutcome).toBeNull();
    expect(shown().syncPlan).toEqual(syncPlanOf());
    expect(shown().syncPlan?.groups.map((group) => group.chainIds)).toEqual([[10]]);
    expect(shown().status).toBe(RECOVERY_PLAN_CHANGED_TEXT);

    await act(async () => shown().onSync());
    expect(account.syncRecovery.mock.calls[1]).toEqual([{ chainIds: undefined, expected: shown().syncPlan }]);
    expect(shown().syncOutcome?.batches.map((batch) => batch.chainIds)).toEqual([[10]]);
  });

  it('acknowledges a request the repair would let be opened only with the ids the screen says it showed', async () => {
    onChain = drifted();
    openable = [{ requestId: `0x${'0a'.repeat(32)}`, expiry: '2030-01-31T00:00:00.000Z', chainIds: [8453] }];
    await open();
    const offer = await openRepair([8453]);

    await act(async () => shown().onSync([8453], { acknowledgeOpenableRequests: [openable[0].requestId] }));

    expect(account.syncRecovery.mock.calls).toEqual([
      [{ chainIds: [8453], expected: offer, acknowledgeOpenableRequests: [openable[0].requestId] }],
    ]);
    expect(shown().syncOutcome?.batches.map((batch) => batch.chainIds)).toEqual([[8453]]);
  });

  it('reads the networks and the repair planned from the list the user picked, and signs the repair with it', async () => {
    onChain = drifted();
    await open();
    account.getRecoveryNetworks.mockClear();

    await act(async () => shown().onPlanRepair(undefined, { baseChainId: 10 }));

    expect(account.getRecoveryNetworks.mock.calls).toEqual([[{ baseChainId: 10 }]]);
    expect(account.getRecoverySyncPlan.mock.calls).toEqual([[{ chainIds: undefined, baseChainId: 10 }]]);
    expect(shown().syncNetworks).toEqual(networksFor(10));
    const offer = shown().syncPlan;
    expect(offer?.base?.chainId).toBe(10);
    expect(offer?.groups.flatMap((group) => group.chainIds).sort((a, b) => a - b)).toEqual([8453, 84_532]);

    await act(async () => shown().onSync());

    expect(account.syncRecovery.mock.calls).toEqual([[{ chainIds: undefined, expected: offer, baseChainId: 10 }]]);
    expect(
      shown()
        .syncOutcome?.batches.flatMap((batch) => batch.chainIds)
        .sort((a, b) => a - b)
    ).toEqual([8453, 84_532]);
  });

  it('closes from the repair’s outcome once the change it followed was answered, answering nothing again', async () => {
    onChain = {
      base: config(84_532, [ALICE]),
      networks: [network('ready', config(84_532, [ALICE])), network('behind', config(8453, []))],
    };
    await open();
    await act(async () => shown().onConfirm());
    await openRepair();
    await act(async () => shown().onSync());

    await act(async () => (shown().onSyncDone as () => void)());

    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
