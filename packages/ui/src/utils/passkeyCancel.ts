/**
 * True when the error, or any error in its `cause` chain, is the WebAuthn
 * NotAllowedError DOMException the browser throws when the person dismisses the
 * passkey prompt. ox wraps it in Authentication.SignFailedError, so the name on
 * top is never the one to check.
 *
 * The chain is read by shape, and a DOMException also by its tag, because one
 * from another realm (jsdom's, for one) fails `instanceof Error`. Requiring an
 * error keeps out a JSON-RPC error body that a bundler sends with
 * `name: 'NotAllowedError'`, which viem puts in `cause` as a plain object.
 */
export function isPasskeyCancel(error: unknown): boolean {
  const seen = new Set<unknown>();
  let e = error as { name?: unknown; cause?: unknown } | null | undefined;
  while (typeof e === 'object' && e !== null && !seen.has(e)) {
    if (e.name === 'NotAllowedError' && (e instanceof Error || isDOMException(e))) return true;
    seen.add(e);
    e = e.cause as typeof e;
  }
  return false;
}

const isDOMException = (e: object) => Object.prototype.toString.call(e) === '[object DOMException]';
