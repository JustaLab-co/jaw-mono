/**
 * The playground's own page where guardians approve a recovery started in App-Specific mode. A
 * guardian's passkey there belongs to the playground's domain and cannot sign on keys.jaw.id, so
 * the SDK needs a page of this app's own: the `recoveryApproveUrl` preference, to which the
 * request id is appended as a path segment (`app/recover/approve/[requestId]`).
 */
export const RECOVERY_APPROVE_PATH = '/recover/approve';

/**
 * The `recoveryApproveUrl` preference for App-Specific mode: the guardian page on the origin the
 * playground is served from. Undefined during server rendering, where there is no origin; the SDK
 * the browser builds has it.
 */
export function playgroundRecoveryApproveUrl(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  return `${window.location.origin}${RECOVERY_APPROVE_PATH}`;
}

/**
 * The request id the guardian link carries as its last path segment: 32 bytes of hex. Undefined
 * for anything else, such as a link cut short when it was copied, so the page can say so before
 * the wallet is asked anything.
 */
export function parseRecoveryRequestId(segment: unknown): `0x${string}` | undefined {
  return typeof segment === 'string' && /^0x[0-9a-fA-F]{64}$/.test(segment) ? (segment as `0x${string}`) : undefined;
}

/** The provider the approve page asks: an EIP-1193 `request`. */
export type GuardianApproveProvider = {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
};

/** What a guardian's approval came to: the wallet's answer, or the message of its failure. */
export type GuardianApproveOutcome = { ok: true; approval: unknown } | { ok: false; message: string };

/**
 * The text of a failed approval: the error's own message, else its code. Never the error object
 * itself, which a provider may throw as a plain object with fields of its own.
 */
export function approveFailureMessage(error: unknown): string {
  const fields = typeof error === 'object' && error !== null ? (error as { message?: unknown; code?: unknown }) : {};
  if (typeof fields.message === 'string' && fields.message.trim()) return fields.message;
  if (typeof fields.code === 'number') return `The wallet refused the approval with code ${fields.code}.`;
  return 'The wallet refused the approval without saying why.';
}

/**
 * What an approval came to, in words: "You approved: 1 of 2." Null for an answer that does not
 * carry both counts.
 */
export function approvalSummary(approval: unknown): string | null {
  const { collected, threshold } = (typeof approval === 'object' && approval !== null ? approval : {}) as {
    collected?: unknown;
    threshold?: unknown;
  };
  return typeof collected === 'number' && typeof threshold === 'number'
    ? `You approved: ${collected} of ${threshold}.`
    : null;
}

/**
 * Asks the wallet to approve `requestId` as a guardian: wallet_approveRecovery, which signs the
 * guardian in and shows the approve screen. Resolves with the wallet's answer or the reason it
 * failed; never rejects.
 */
export async function approveRecoveryRequest(
  provider: GuardianApproveProvider,
  requestId: `0x${string}`
): Promise<GuardianApproveOutcome> {
  try {
    const approval = await provider.request({ method: 'wallet_approveRecovery', params: [{ requestId }] });
    return { ok: true, approval };
  } catch (error) {
    return { ok: false, message: approveFailureMessage(error) };
  }
}
