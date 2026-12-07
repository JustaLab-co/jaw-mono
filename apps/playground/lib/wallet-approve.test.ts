import { describe, expect, it, vi } from 'vitest';
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import {
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  approveRecovery,
  computeRecoveryId,
  computeRequestId,
  recoverTypedData,
  recoveryRequestCode,
  toOwnerBytes,
  type ApproveRecoveryParams,
  type Ceremony,
  type RecoveryBackendCode,
} from '@jaw.id/core';
import {
  NO_WALLET_MESSAGE,
  approveWithWallet,
  injectedWallet,
  reviewWalletApproval,
  shortHex,
  walletApprovalFailureMessage,
  type BrowserWallet,
  type RecoveryBackend,
  type WalletApprovalReview,
} from './wallet-approve';

const GUARDIAN = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const STRANGER = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
const ACCOUNT: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SUBJECT: Hex = `0x${'44'.repeat(64)}`;
const SALT: Hex = `0x${'22'.repeat(32)}`;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const API_KEY = 'playground-key';
const DAY_MS = 24 * 3600 * 1000;

const NOT_A_GUARDIAN =
  'This wallet isn’t a guardian of this account. Approve with the wallet the owner added as a guardian.';
const EXPIRED = 'This request has expired, so it can’t be approved. The owner has to start a new one.';
const UNVERIFIED = 'What came back for this request isn’t the request its link names. Don’t approve it.';
const DECLINED = 'You declined in your wallet. Nothing was approved.';
const NO_ACCOUNT = 'Your wallet didn’t share an account. Try again.';

/** The request as the recovery service returns it, the account in lowercase, with GUARDIAN its one guardian. */
function ceremony(overrides: Partial<Ceremony> = {}): Ceremony {
  const commitment = toOwnerBytes(GUARDIAN.address);
  return {
    requestId: REQUEST_ID,
    account: ACCOUNT.toLowerCase() as Address,
    subject: SUBJECT,
    salt: SALT,
    expiry: new Date(Math.floor((Date.now() + 7 * DAY_MS) / 1000) * 1000).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 84_532,
    threshold: 2,
    collected: 0,
    guardians: [
      {
        recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, commitment),
        provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        commitment,
        delay: 172_800,
        recognized: true,
        approvedAt: null,
      },
    ],
    chains: [
      {
        chainId: 84_532,
        status: 'COLLECTING',
        executeAt: null,
        requestTxHash: null,
        executeTxHash: null,
        reason: null,
      },
    ],
    ...overrides,
  };
}

/**
 * A browser wallet holding `holder`: it shares the holder's address (as wallets do, in lowercase)
 * and signs the typed data it is asked for with the holder's key, recording every request.
 */
function browserWallet(
  holder: PrivateKeyAccount = GUARDIAN,
  answers: { accounts?: () => unknown; sign?: () => unknown } = {}
) {
  const asked: { method: string; params?: unknown }[] = [];
  const wallet: BrowserWallet = {
    request: async (args) => {
      asked.push(args);
      if (args.method === 'eth_requestAccounts') {
        return answers.accounts ? answers.accounts() : [holder.address.toLowerCase()];
      }
      if (args.method === 'eth_signTypedData_v4') {
        if (answers.sign) return answers.sign();
        const [address, typedData] = args.params as [Address, string];
        if (getAddress(address) !== holder.address) throw { code: 4100, message: 'Unknown account' };
        return holder.signTypedData(JSON.parse(typedData));
      }
      throw { code: 4200, message: `Unsupported method ${args.method}` };
    },
  };
  return { wallet, asked, methods: () => asked.map((request) => request.method) };
}

/** The recovery service as the page reaches it: it holds `shown`, and approves with `approve`. */
function service(shown: Ceremony, approve: RecoveryBackend['approveRecovery'] = approveRecovery) {
  return { getCeremony: vi.fn(async () => shown), approveRecovery: vi.fn(approve) };
}

/** A refusal the recovery service answers with `code`. */
const refused = (code: RecoveryBackendCode, stored: boolean | null = false) =>
  new RecoveryBackendError({
    code,
    status: 409,
    detail: null,
    route: 'APPROVE_CEREMONY',
    retry: { kind: 'no' },
    stored,
  });

/** What the guardian reviewed with `wallet`, as reviewWalletApproval hands it over. */
async function reviewed(wallet: BrowserWallet, backend: RecoveryBackend): Promise<WalletApprovalReview> {
  const outcome = await reviewWalletApproval(wallet, REQUEST_ID, API_KEY, backend);
  if (!outcome.ok) throw new Error(`no review: ${outcome.message}`);
  return outcome.review;
}

describe('injectedWallet', () => {
  it('is the wallet the browser injects as `ethereum`', () => {
    const { wallet } = browserWallet();

    expect(injectedWallet({ ethereum: wallet })).toBe(wallet);
  });

  it.each([
    ['no `ethereum` at all', {}],
    ['an `ethereum` that takes no requests', { ethereum: {} }],
    ['no window', undefined],
  ])('is none for %s', (_, scope) => {
    expect(injectedWallet(scope)).toBeUndefined();
  });

  it('reads the page’s own window by default, which injects none here', () => {
    expect(injectedWallet()).toBeUndefined();
  });
});

describe('reviewWalletApproval', () => {
  it('reads the request the link names, checks it against its id, and only then asks the wallet for its account', async () => {
    const shown = ceremony();
    const backend = service(shown);
    const { wallet, methods } = browserWallet();

    const outcome = await reviewWalletApproval(wallet, REQUEST_ID, API_KEY, backend);

    expect(backend.getCeremony).toHaveBeenCalledWith(REQUEST_ID, API_KEY);
    expect(methods()).toEqual(['eth_requestAccounts']);
    expect(outcome).toEqual({
      ok: true,
      review: {
        wallet,
        requestId: REQUEST_ID,
        ceremony: shown,
        account: ACCOUNT,
        code: recoveryRequestCode(REQUEST_ID),
        signer: GUARDIAN.address,
      },
    });
    if (outcome.ok) expect(outcome.review.ceremony).toBe(shown);
  });

  it('says no browser wallet was found, and reads nothing, when the browser has none', async () => {
    const backend = service(ceremony());

    await expect(reviewWalletApproval(undefined, REQUEST_ID, API_KEY, backend)).resolves.toEqual({
      ok: false,
      message: NO_WALLET_MESSAGE,
    });
    expect(NO_WALLET_MESSAGE).toBe(
      'No browser wallet found. Open this page in a browser with a wallet extension, or in your wallet app’s browser.'
    );
    expect(backend.getCeremony).not.toHaveBeenCalled();
  });

  it('refuses what came back for the id when it is another request, before the wallet is asked anything', async () => {
    const backend = service(ceremony({ salt: `0x${'33'.repeat(32)}` }));
    const { wallet, asked } = browserWallet();

    await expect(reviewWalletApproval(wallet, REQUEST_ID, API_KEY, backend)).resolves.toEqual({
      ok: false,
      message: UNVERIFIED,
    });
    expect(asked).toEqual([]);
  });

  it('says a request the recovery service does not have is not available, before the wallet is asked anything', async () => {
    const backend = service(ceremony());
    backend.getCeremony.mockRejectedValue(refused('ceremony_not_found'));
    const { wallet, asked } = browserWallet();

    await expect(reviewWalletApproval(wallet, REQUEST_ID, API_KEY, backend)).resolves.toEqual({
      ok: false,
      message: 'This request doesn’t exist or is no longer available. Check the link you were sent.',
    });
    expect(asked).toEqual([]);
  });

  it.each([
    ['no account', () => []],
    ['no list', () => null],
    ['something that is not an address', () => ['guardian.eth']],
  ])('asks again when the wallet shares %s', async (_, accounts) => {
    const { wallet } = browserWallet(GUARDIAN, { accounts });

    await expect(reviewWalletApproval(wallet, REQUEST_ID, API_KEY, service(ceremony()))).resolves.toEqual({
      ok: false,
      message: NO_ACCOUNT,
    });
  });

  it('says the guardian declined when they refuse to share an account', async () => {
    const { wallet } = browserWallet(GUARDIAN, {
      accounts: () => {
        throw { code: 4001, message: 'User rejected the request.' };
      },
    });

    await expect(reviewWalletApproval(wallet, REQUEST_ID, API_KEY, service(ceremony()))).resolves.toEqual({
      ok: false,
      message: DECLINED,
    });
  });
});

describe('approveWithWallet', () => {
  it('approves the request it showed, signed by the wallet’s account, and hands back the service’s answer', async () => {
    const approval = { collected: 1, threshold: 2, queued: false };
    const sent: { params: ApproveRecoveryParams; proof: Hex }[] = [];
    // The recovery service's side of core's approveRecovery: the proof the signer gives is posted.
    const backend = service(ceremony(), async (params) => {
      sent.push({ params, proof: await params.signer.signTypedData(recoverTypedData(params.ceremony as Ceremony)) });
      return approval;
    });
    const { wallet, asked } = browserWallet();
    const review = await reviewed(wallet, backend);

    const outcome = await approveWithWallet(review, API_KEY, backend);

    expect(outcome).toEqual({ ok: true, approval });
    expect(sent).toHaveLength(1);
    const [{ params, proof }] = sent;
    expect(params.requestId).toBe(REQUEST_ID);
    expect(params.ceremony).toBe(review.ceremony);
    expect(params.apiKey).toBe(API_KEY);
    expect(params.signer.address).toBe(GUARDIAN.address);
    expect(asked.filter((request) => request.method === 'eth_signTypedData_v4')).toEqual([
      { method: 'eth_signTypedData_v4', params: [GUARDIAN.address, expect.any(String)] },
    ]);
    await expect(recoverTypedDataAddress({ ...recoverTypedData(review.ceremony), signature: proof })).resolves.toBe(
      GUARDIAN.address
    );
  });

  it('is refused before the wallet is asked to sign when the wallet is not a guardian of the request', async () => {
    const backend = service(ceremony());
    const { wallet, methods } = browserWallet(STRANGER);

    const outcome = await approveWithWallet(await reviewed(wallet, backend), API_KEY, backend);

    expect(outcome).toEqual({ ok: false, message: NOT_A_GUARDIAN });
    expect(methods()).toEqual(['eth_requestAccounts']);
  });

  it('is refused before the wallet is asked to sign when the request has expired', async () => {
    const backend = service(ceremony({ expiry: new Date(Date.now() - DAY_MS).toISOString() }));
    const { wallet, methods } = browserWallet();

    const outcome = await approveWithWallet(await reviewed(wallet, backend), API_KEY, backend);

    expect(outcome).toEqual({ ok: false, message: EXPIRED });
    expect(methods()).toEqual(['eth_requestAccounts']);
  });

  it('says the guardian declined when they refuse to sign, with nothing sent', async () => {
    const backend = service(ceremony());
    const { wallet } = browserWallet(GUARDIAN, {
      sign: () => {
        throw { code: 4001, message: 'User rejected the request.' };
      },
    });

    const outcome = await approveWithWallet(await reviewed(wallet, backend), API_KEY, backend);

    expect(outcome).toEqual({ ok: false, message: DECLINED });
  });

  it('asks the wallet to sign once, however its refusal reads', async () => {
    const backend = service(ceremony());
    const { wallet, methods } = browserWallet(GUARDIAN, {
      sign: () => {
        throw { code: -32603, message: 'Internal error' };
      },
    });

    await approveWithWallet(await reviewed(wallet, backend), API_KEY, backend);

    expect(methods().filter((method) => method === 'eth_signTypedData_v4')).toHaveLength(1);
  });

  it('says a request that takes no more approvals is closed', async () => {
    const backend = service(ceremony(), async (params) => {
      await params.signer.signTypedData(recoverTypedData(params.ceremony as Ceremony));
      throw refused('ceremony_not_collecting');
    });
    const { wallet } = browserWallet();

    const outcome = await approveWithWallet(await reviewed(wallet, backend), API_KEY, backend);

    expect(outcome).toEqual({
      ok: false,
      message:
        'This request isn’t taking approvals any more: it has the approvals it needs, or it was cancelled or completed. Nothing was approved.',
    });
  });
});

describe('walletApprovalFailureMessage', () => {
  it.each([
    ['not_a_guardian', false, NOT_A_GUARDIAN],
    ['ceremony_expired', false, EXPIRED],
    [
      'ceremony_not_collecting',
      false,
      'This request isn’t taking approvals any more: it has the approvals it needs, or it was cancelled or completed. Nothing was approved.',
    ],
    [
      'ceremony_not_found',
      false,
      'This request doesn’t exist or is no longer available. Check the link you were sent.',
    ],
    ['invalid_proof', false, 'The recovery service didn’t accept your wallet’s signature. Nothing was approved.'],
    [
      'quota_exceeded',
      true,
      'Your approval is recorded. A daily limit holds the request for now: approving again later sends it on.',
    ],
    ['quota_exceeded', false, 'A daily limit was reached, so nothing was approved. Try again tomorrow.'],
    ['quota_busy', false, 'The recovery service is busy. Try again in a moment.'],
    [
      'timeout',
      null,
      'The recovery service couldn’t be reached, so your approval may not have arrived. Try again: approving twice counts once.',
    ],
    ['api_key_invalid', false, 'This app isn’t allowed to approve recovery requests. Check the playground’s API key.'],
  ] as const)('says what the recovery service’s %s refusal means (stored %s)', (code, stored, message) => {
    expect(walletApprovalFailureMessage(refused(code, stored))).toBe(message);
  });

  it.each([
    [`This signer is not a guardian of recovery request ${REQUEST_ID}`, NOT_A_GUARDIAN],
    [`Recovery request ${REQUEST_ID} expired at 2026-01-01T00:00:00.000Z; it can no longer be approved`, EXPIRED],
    [`Recovery request ${REQUEST_ID} does not match the ceremony returned for it`, UNVERIFIED],
    [
      `The guardians of recovery request ${REQUEST_ID} could not be read: chain 84532 did not answer; try again`,
      'The request’s guardians couldn’t be read: its network didn’t answer. Try again in a moment.',
    ],
  ])('says what core’s refusal before any prompt means: %s', (message, words) => {
    expect(walletApprovalFailureMessage({ code: -32602, message })).toBe(words);
  });

  it('says what any other refusal says itself', () => {
    expect(walletApprovalFailureMessage({ code: -32602, message: 'Recovery request has no valid expiry' })).toBe(
      'Recovery request has no valid expiry'
    );
    expect(walletApprovalFailureMessage(new Error('The wallet is locked'))).toBe('The wallet is locked');
    expect(walletApprovalFailureMessage(undefined)).toBe('The wallet refused the approval without saying why.');
  });
});

describe('shortHex', () => {
  it('keeps the start and the end of a long value', () => {
    expect(shortHex(SUBJECT)).toBe('0x4444…4444');
    expect(shortHex(`0x1234${'00'.repeat(60)}abcd`)).toBe('0x1234…abcd');
  });

  it('leaves a short value whole', () => {
    expect(shortHex('0x1234abcd')).toBe('0x1234abcd');
  });
});
