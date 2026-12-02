import { describe, expect, it } from 'vitest';
import { toWebAuthnAccount } from 'viem/account-abstraction';
import { isPasskeyCancel } from './passkeyCancel';

// What a passkey sign really rejects with when the credential request throws.
async function signFailure(thrown: unknown): Promise<unknown> {
  const owner = toWebAuthnAccount({
    credential: { id: 'test-credential', publicKey: `0x04${'11'.repeat(64)}` },
    rpId: 'app.example',
    getFn: async () => {
      throw thrown;
    },
  });
  return owner.sign({ hash: `0x${'00'.repeat(32)}` }).then(
    () => {
      throw new Error('expected the sign to fail');
    },
    (error: unknown) => error
  );
}

describe('isPasskeyCancel', () => {
  it('recognizes a dismissed prompt through the wrapper ox puts around it', async () => {
    const error = await signFailure(new DOMException('The operation was not allowed.', 'NotAllowedError'));
    expect((error as Error).name).not.toBe('NotAllowedError');
    expect(isPasskeyCancel(error)).toBe(true);
  });

  it('recognizes a bare NotAllowedError', () => {
    expect(isPasskeyCancel(new DOMException('not allowed', 'NotAllowedError'))).toBe(true);
  });

  it('does not treat other passkey failures as a cancel', async () => {
    expect(isPasskeyCancel(await signFailure(new DOMException('bad state', 'InvalidStateError')))).toBe(false);
    expect(isPasskeyCancel(await signFailure(new Error('network down')))).toBe(false);
  });

  it('returns false for values that are not errors', () => {
    expect(isPasskeyCancel(undefined)).toBe(false);
    expect(isPasskeyCancel(null)).toBe(false);
    expect(isPasskeyCancel('NotAllowedError')).toBe(false);
  });

  it('reads a DOMException from another realm by its tag', () => {
    // jsdom's DOMException is not an instance of the test's Error.
    const foreign = { name: 'NotAllowedError', message: 'not allowed', [Symbol.toStringTag]: 'DOMException' };
    expect(isPasskeyCancel(new Error('Failed to request credential.', { cause: foreign }))).toBe(true);
  });

  it('does not take an error body a server sent with that name for a cancel', () => {
    const body = { code: -32500, message: "AA21 didn't pay prefund", name: 'NotAllowedError' };
    expect(isPasskeyCancel(new Error('RPC Request failed.', { cause: body }))).toBe(false);
  });

  it('stops on a cause chain that loops', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    a.cause = b;
    expect(isPasskeyCancel(a)).toBe(false);
  });
});
