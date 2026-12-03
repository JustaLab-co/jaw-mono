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
