import { createWalletClient, custom, getAddress, isAddress, type Address, type Hex } from 'viem';
import {
  approveRecovery,
  assertCeremonyForRequest,
  describeRecoveryError,
  getCeremony,
  recoveryRequestCode,
  standardErrorCodes,
  type Ceremony,
  type RecoveryErrorKind,
} from '@jaw.id/core';
import { approveFailureMessage, type GuardianApproveOutcome } from './recovery-approve';

/**
 * The approve page's other way in: a guardian that is a wallet address approves with the browser
 * wallet holding it. The page reads the request the link names and checks it against its id, shows
 * it with the address that will sign, and then has core's `approveRecovery` sign that same request
 * with the wallet. Core checks the request's id, its expiry and that the signer is one of its
 * guardians before the wallet is asked to sign anything.
 */

/** An EIP-1193 wallet, as a browser injects it. */
export type BrowserWallet = {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
};

/** The reads and the approval the wallet way makes: core's, unless a test hands in its own. */
export type RecoveryBackend = {
  getCeremony: typeof getCeremony;
  approveRecovery: typeof approveRecovery;
};

const CORE: RecoveryBackend = { getCeremony, approveRecovery };

/** What the guardian sees before approving with a wallet, and what is then signed. */
export type WalletApprovalReview = {
  wallet: BrowserWallet;
  /** The request id from the link */
  requestId: Hex;
  /** The request as read for that id and checked against it: the one signed */
  ceremony: Ceremony;
  /** The account being recovered, checksummed */
  account: Address;
  /** The short code the owner can read out to confirm the request */
  code: string;
  /** The wallet's address: the guardian that signs */
  signer: Address;
};

export type WalletReviewOutcome = { ok: true; review: WalletApprovalReview } | { ok: false; message: string };

export const NO_WALLET_MESSAGE =
  'No browser wallet found. Open this page in a browser with a wallet extension, or in your wallet app’s browser.';

/** The wallet `scope` injects as `ethereum` (the page's window by default), or undefined when it has none. */
export function injectedWallet(scope: unknown = globalThis): BrowserWallet | undefined {
  const ethereum = (scope as { ethereum?: Partial<BrowserWallet> } | undefined)?.ethereum;
  return typeof ethereum?.request === 'function' ? (ethereum as BrowserWallet) : undefined;
}

/**
 * The first step of approving with a wallet: reads the request `requestId` names and checks it is
 * that request, then asks the wallet for its account. Nothing is signed. Resolves with what the
 * page shows, or with why it can't go on: no wallet, a request that can't be read or isn't the
 * one the id names, or a wallet that shares no account. Never rejects.
 */
export async function reviewWalletApproval(
  wallet: BrowserWallet | undefined,
  requestId: Hex,
  apiKey?: string,
  backend: RecoveryBackend = CORE
): Promise<WalletReviewOutcome> {
  if (!wallet) return { ok: false, message: NO_WALLET_MESSAGE };
  try {
    const ceremony = await backend.getCeremony(requestId, apiKey);
    assertCeremonyForRequest(ceremony, requestId);
    const accounts = await wallet.request({ method: 'eth_requestAccounts' });
    const first: unknown = Array.isArray(accounts) ? accounts[0] : undefined;
    if (typeof first !== 'string' || !isAddress(first, { strict: false })) {
      return { ok: false, message: 'Your wallet didn’t share an account. Try again.' };
    }
    return {
      ok: true,
      review: {
        wallet,
        requestId,
        ceremony,
        account: getAddress(ceremony.account),
        code: recoveryRequestCode(requestId),
        signer: getAddress(first),
      },
    };
  } catch (error) {
    return { ok: false, message: walletApprovalFailureMessage(error) };
  }
}

/**
 * Approves the request the guardian reviewed with the wallet that shared its account: core's
 * `approveRecovery` signs `review.ceremony`, the request on screen, as `review.signer`, with the
 * wallet's `eth_signTypedData_v4`, and posts the approval. The wallet is asked once per press.
 * Resolves with the recovery service's answer or the reason in plain words; never rejects.
 */
export async function approveWithWallet(
  review: WalletApprovalReview,
  apiKey?: string,
  backend: RecoveryBackend = CORE
): Promise<GuardianApproveOutcome> {
  const client = createWalletClient({ account: review.signer, transport: custom(review.wallet) });
  try {
    const approval = await backend.approveRecovery({
      requestId: review.requestId,
      ceremony: review.ceremony,
      apiKey,
      signer: { address: review.signer, signTypedData: (typedData) => client.signTypedData(typedData) },
    });
    return { ok: true, approval };
  } catch (error) {
    return { ok: false, message: walletApprovalFailureMessage(error) };
  }
}

const NOT_A_GUARDIAN =
  'This wallet isn’t a guardian of this account. Approve with the wallet the owner added as a guardian.';
const EXPIRED = 'This request has expired, so it can’t be approved. The owner has to start a new one.';

/** Core's refusals before any signing prompt (-32602), by what their message says. */
const CORE_REFUSALS: ReadonlyArray<[RegExp, string]> = [
  [/not a guardian/i, NOT_A_GUARDIAN],
  [/expired at/i, EXPIRED],
  [/does not match/i, 'What came back for this request isn’t the request its link names. Don’t approve it.'],
  [
    /could not be read|did not answer/i,
    'The request’s guardians couldn’t be read: its network didn’t answer. Try again in a moment.',
  ],
];

/** The recovery service's refusals, by the kind `describeRecoveryError` reads from them. */
const SERVICE_REFUSALS: Partial<Record<RecoveryErrorKind, string>> = {
  'not-a-guardian': NOT_A_GUARDIAN,
  'request-expired': EXPIRED,
  'request-closed':
    'This request isn’t taking approvals any more: it has the approvals it needs, or it was cancelled or completed. Nothing was approved.',
  'request-not-found': 'This request doesn’t exist or is no longer available. Check the link you were sent.',
  'invalid-approval': 'The recovery service didn’t accept your wallet’s signature. Nothing was approved.',
  'already-approved-held':
    'Your approval is recorded. A daily limit holds the request for now: approving again later sends it on.',
  'daily-limit': 'A daily limit was reached, so nothing was approved. Try again tomorrow.',
  busy: 'The recovery service is busy. Try again in a moment.',
  'no-connection':
    'The recovery service couldn’t be reached, so your approval may not have arrived. Try again: approving twice counts once.',
  'app-not-allowed': 'This app isn’t allowed to approve recovery requests. Check the playground’s API key.',
};

/**
 * A wallet approval that did not go through, in plain words: the guardian declined in the wallet,
 * core refused it before any prompt, or the recovery service refused it. Anything else says what
 * the error itself says.
 */
export function walletApprovalFailureMessage(error: unknown): string {
  const { code, message } = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    message?: unknown;
  };
  if (code === standardErrorCodes.provider.userRejectedRequest) {
    return 'You declined in your wallet. Nothing was approved.';
  }
  if (code === standardErrorCodes.rpc.invalidParams && typeof message === 'string') {
    const refusal = CORE_REFUSALS.find(([pattern]) => pattern.test(message));
    if (refusal) return refusal[1];
  }
  return SERVICE_REFUSALS[describeRecoveryError(error).kind] ?? approveFailureMessage(error);
}

/** A long hex value as a screen shows it, its start and its end: `0x1234…abcd`. */
export function shortHex(value: Hex): string {
  return value.length > 14 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}
