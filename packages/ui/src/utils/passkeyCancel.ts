/**
 * True when the error, or any error in its `cause` chain, is the WebAuthn
 * NotAllowedError the browser throws when the person dismisses the passkey prompt.
 * ox wraps that error in Authentication.SignFailedError, so the name on top is
 * never the one to check. The chain is read by shape because an error from
 * another realm, such as a DOMException, can fail `instanceof Error`.
 */
export function isPasskeyCancel(error: unknown): boolean {
  const seen = new Set<unknown>();
  let e = error as { name?: unknown; cause?: unknown } | null | undefined;
  while (typeof e === 'object' && e !== null && !seen.has(e)) {
    if (e.name === 'NotAllowedError') return true;
    seen.add(e);
    e = e.cause as typeof e;
  }
  return false;
}
