/** The two passkey prompts a page can start. */
export type PasskeyCeremony = 'get' | 'create';

/**
 * True when the browser refused a passkey prompt because Permissions Policy
 * does not allow WebAuthn in this document. Chromium says so when the embedding
 * page denies the feature, and the Bitwarden extension raises the same error
 * for any iframe that was not in the page when it loaded, whatever its `allow`
 * attribute says (bitwarden/clients#22777). A prompt the person cancels or lets
 * time out is a NotAllowedError too, with another message, so it does not match.
 */
function isRefusedByPermissionsPolicy(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'NotAllowedError' &&
    String((error as { message?: unknown }).message).includes('feature is not enabled in this document')
  );
}

/**
 * Catch the passkey prompts this document starts that Permissions Policy
 * refuses, so the request can continue in a popup instead of failing.
 *
 * Every prompt goes through navigator.credentials, whatever started it:
 * signing in, creating an account, or signing a request. A refused one calls
 * `onBlocked` and never settles, so no caller reads it as a cancel and answers
 * the request with a rejection. Once the request moves to the popup, the SDK
 * hides this iframe, which ends the flow here (see the DialogVisibility handler
 * in app/page.tsx) and reloads the iframe before its next use.
 *
 * Returns a function that puts the original functions back.
 */
export function holdBlockedPasskeyPrompts(
  credentials: CredentialsContainer,
  onBlocked: (ceremony: PasskeyCeremony) => void
): () => void {
  const { get, create } = credentials;
  const hold =
    <A extends unknown[], R>(ceremony: PasskeyCeremony, prompt: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await prompt.apply(credentials, args);
      } catch (error) {
        if (!isRefusedByPermissionsPolicy(error)) throw error;
        onBlocked(ceremony);
        return new Promise<never>(() => undefined);
      }
    };
  credentials.get = hold('get', get);
  credentials.create = hold('create', create);
  return () => {
    credentials.get = get;
    credentials.create = create;
  };
}
