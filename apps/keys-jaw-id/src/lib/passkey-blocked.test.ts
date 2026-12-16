import { describe, expect, it, vi } from 'vitest';

import { holdBlockedPasskeyPrompts } from './passkey-blocked';

// The exact refusal Chromium gives, and the one the Bitwarden extension builds
// for an iframe it did not see at page load (bitwarden/clients#22777).
const policyRefusal = (feature: string) =>
  new DOMException(
    `The '${feature}' feature is not enabled in this document. Permissions Policy may be used to delegate Web Authentication capabilities to cross-origin child frames.`,
    'NotAllowedError'
  );
// What the browser gives when the person dismisses the prompt or lets it time out.
const cancelled = () => new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError');

const PENDING = Symbol('pending');
/** What the prompt has settled to once every queued task has run, or PENDING. */
async function outcome(prompt: Promise<unknown>) {
  const settled = prompt.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  return Promise.race([settled, new Promise((resolve) => setTimeout(() => resolve(PENDING), 20))]);
}

function credentialsThat(get: () => Promise<unknown>, create: () => Promise<unknown> = get) {
  return { get: vi.fn(get), create: vi.fn(create) } as unknown as CredentialsContainer;
}

describe('holdBlockedPasskeyPrompts', () => {
  it('reports a get refused by Permissions Policy and holds the prompt', async () => {
    const credentials = credentialsThat(async () => {
      throw policyRefusal('publickey-credentials-get');
    });
    const onBlocked = vi.fn();
    holdBlockedPasskeyPrompts(credentials, onBlocked);

    const prompt = credentials.get({ publicKey: {} as PublicKeyCredentialRequestOptions });

    expect(await outcome(prompt)).toBe(PENDING);
    expect(onBlocked).toHaveBeenCalledExactlyOnceWith('get');
  });

  it('reports a create refused by Permissions Policy as a create', async () => {
    const credentials = credentialsThat(async () => {
      throw policyRefusal('publickey-credentials-create');
    });
    const onBlocked = vi.fn();
    holdBlockedPasskeyPrompts(credentials, onBlocked);

    const prompt = credentials.create({ publicKey: {} as PublicKeyCredentialCreationOptions });

    expect(await outcome(prompt)).toBe(PENDING);
    expect(onBlocked).toHaveBeenCalledExactlyOnceWith('create');
  });

  it('passes a cancelled or timed-out prompt to the caller unchanged', async () => {
    const refusal = cancelled();
    const credentials = credentialsThat(async () => {
      throw refusal;
    });
    const onBlocked = vi.fn();
    holdBlockedPasskeyPrompts(credentials, onBlocked);

    expect(await outcome(credentials.get({}))).toEqual({ error: refusal });
    expect(await outcome(credentials.create({}))).toEqual({ error: refusal });
    expect(onBlocked).not.toHaveBeenCalled();
  });

  it('passes any other failure to the caller', async () => {
    const failure = new DOMException('The operation is insecure.', 'SecurityError');
    const credentials = credentialsThat(async () => {
      throw failure;
    });
    const onBlocked = vi.fn();
    holdBlockedPasskeyPrompts(credentials, onBlocked);

    expect(await outcome(credentials.get({}))).toEqual({ error: failure });
    expect(onBlocked).not.toHaveBeenCalled();
  });

  it('answers a prompt that succeeds with its credential', async () => {
    const credential = { id: 'credential' };
    const calls: { self: unknown; options: unknown }[] = [];
    const credentials = {
      get: async function (this: unknown, options: unknown) {
        calls.push({ self: this, options });
        return credential;
      },
      create: vi.fn(),
    } as unknown as CredentialsContainer;
    holdBlockedPasskeyPrompts(credentials, vi.fn());

    const options = { publicKey: {} as PublicKeyCredentialRequestOptions };
    expect(await outcome(credentials.get(options))).toEqual({ value: credential });
    // On the container, as the browser's own function requires.
    expect(calls).toHaveLength(1);
    expect(calls[0].self).toBe(credentials);
    expect(calls[0].options).toBe(options);
  });

  it('puts the browser functions back when uninstalled', () => {
    const credentials = credentialsThat(async () => null);
    const { get, create } = credentials;

    const uninstall = holdBlockedPasskeyPrompts(credentials, vi.fn());
    expect(credentials.get).not.toBe(get);
    uninstall();

    expect(credentials.get).toBe(get);
    expect(credentials.create).toBe(create);
  });
});
