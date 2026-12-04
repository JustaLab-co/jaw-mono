// @vitest-environment jsdom
// wallet_getPrivacyAccount in keys: a page can post to keys without the SDK in
// between, so the modal checks the params and the origin itself before anything
// is shown, binds the account to the verified origin, and sends back only the
// read-only view. The dialog and the passkey are stubbed; the label and the
// derivation are the real ones.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { PrfUnavailableError } from '@jaw.id/core/internal';
import { privacyKeysLabel } from '../../lib/privacy-keys';
import { derivePrivacyAccount, PRIVACY_POOLS_PURPOSE } from '../../lib/privacy-account';

type DialogProps = {
  origin?: string;
  errorMessage?: string;
  isProcessing?: boolean;
  canApprove?: boolean;
  mainnetRpcUrl?: string;
  onApprove?: () => void;
  onCancel?: () => void;
};
let dialogProps: DialogProps | null = null;
vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    PrivacyAccountDialog: (props: DialogProps) => {
      dialogProps = props;
      return null;
    },
  };
});

const ACCOUNT = '0xD413CC41024B17c1DA4123292dA650CF5cD6056b';
let auth = { credentialId: 'credential-1' as string | null, walletAddress: ACCOUNT as string | null, isLoading: false };
vi.mock('../../hooks', () => ({ useAuth: () => auth }));

const derivePrfKeys = vi.fn();
vi.mock('../../lib/passkey-service', () => ({
  PasskeyService: class {
    derivePrfKeys = derivePrfKeys;
  },
}));

const { PrivacyAccountModal } = await import('./index');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = 'https://demo.example';
const LABEL = privacyKeysLabel(ORIGIN, PRIVACY_POOLS_PURPOSE);
const seed = () => new Uint8Array(32).map((_, i) => i + 1);

let root: Root;
let container: HTMLDivElement;

async function render(props: { requestOrigin?: string; params?: unknown; apiKey?: string | null } = {}) {
  const onSuccess = vi.fn();
  const onError = vi.fn();
  await act(async () => {
    root.render(
      <PrivacyAccountModal
        requestOrigin={props.requestOrigin ?? ORIGIN}
        params={'params' in props ? props.params : []}
        apiKey={props.apiKey === null ? undefined : (props.apiKey ?? 'test-key')}
        onSuccess={onSuccess}
        onError={onError}
      />
    );
  });
  return { onSuccess, onError };
}

async function approve() {
  await act(async () => dialogProps?.onApprove?.());
}

beforeEach(() => {
  dialogProps = null;
  auth = { credentialId: 'credential-1', walletAddress: ACCOUNT, isLoading: false };
  derivePrfKeys.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('PrivacyAccountModal', () => {
  it('sends back only read access to the account, and wipes the PRF output', async () => {
    const prfOutput = seed();
    derivePrfKeys.mockResolvedValue({ [LABEL]: prfOutput });

    const { onSuccess, onError } = await render();
    expect(dialogProps?.origin).toBe(ORIGIN);
    await approve();

    // The PRF runs for this site's label, under the connected account's passkey.
    expect(derivePrfKeys).toHaveBeenCalledWith('credential-1', [LABEL]);
    // Exactly what the derivation gives for that output: read access, never the revocable key.
    expect(onSuccess).toHaveBeenCalledWith(await derivePrivacyAccount(seed(), ACCOUNT));
    const sent = onSuccess.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(sent)).not.toEqual(expect.arrayContaining(['privateRevocableKey']));
    expect(Object.keys(sent)).not.toEqual(expect.arrayContaining(['revocableKey']));
    expect(Object.values(sent)).not.toContain(`0x${Buffer.from(seed()).toString('hex')}`);
    expect(prfOutput.every((b) => b === 0)).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['an origin, so an app cannot name another site', [{ origin: 'https://victim.example' }]],
    ['a purpose from the old derive method', [{ purpose: 'privacy-pools/v1' }]],
    ['two params', [{}, {}]],
    ['an object instead of a list', { origin: 'https://victim.example' }],
  ])('refuses %s with -32602 before showing anything', async (_what, params) => {
    const { onError, onSuccess } = await render({ params });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32602);
    expect(dialogProps).toBeNull();
    expect(derivePrfKeys).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('accepts no params at all', async () => {
    const { onError } = await render({ params: undefined });
    expect(onError).not.toHaveBeenCalled();
    expect(dialogProps).not.toBeNull();
  });

  it.each([
    ['a browser extension', 'chrome-extension://abcdefghijklmnop'],
    ['plain http on a public host', 'http://example.com'],
  ])('refuses %s with 4100 before showing anything', async (_what, requestOrigin) => {
    const { onError } = await render({ requestOrigin });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4100);
    expect(dialogProps).toBeNull();
    expect(derivePrfKeys).not.toHaveBeenCalled();
  });

  it('cannot be approved without a signed-in account address, which owns the notes', async () => {
    auth = { credentialId: 'credential-1', walletAddress: null, isLoading: false };
    await render();
    expect(dialogProps?.canApprove).toBe(false);
    await approve();
    expect(derivePrfKeys).not.toHaveBeenCalled();
  });

  it('answers 4001 when the user closes the passkey prompt', async () => {
    derivePrfKeys.mockRejectedValue(Object.assign(new Error('The operation was aborted'), { name: 'NotAllowedError' }));
    const { onError, onSuccess } = await render();
    await approve();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('answers 4200 for a passkey without PRF, so the app can explain it', async () => {
    derivePrfKeys.mockRejectedValue(new PrfUnavailableError());
    const { onError } = await render();
    await approve();
    expect(onError).toHaveBeenCalledWith(expect.any(PrfUnavailableError), 4200);
  });

  it('answers 4001 when the user cancels on the consent screen', async () => {
    const { onError } = await render();
    act(() => dialogProps?.onCancel?.());
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
    expect(derivePrfKeys).not.toHaveBeenCalled();
  });

  it('shows any other failure on the screen and leaves the request open for a retry', async () => {
    derivePrfKeys.mockRejectedValue(new Error('The authenticator was busy'));
    const { onError, onSuccess } = await render();
    await approve();
    expect(dialogProps?.errorMessage).toBe('The authenticator was busy');
    expect(dialogProps?.isProcessing).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('shows a generic message when the failure carries none', async () => {
    derivePrfKeys.mockRejectedValue('nope');
    await render();
    await approve();
    expect(dialogProps?.errorMessage).toBe('Could not open the private account');
  });

  it('ignores Cancel while the passkey prompt is open', async () => {
    derivePrfKeys.mockReturnValue(new Promise(() => undefined));
    const { onError } = await render();
    await act(async () => {
      dialogProps?.onApprove?.();
    });
    expect(dialogProps?.isProcessing).toBe(true);
    act(() => dialogProps?.onCancel?.());
    expect(onError).not.toHaveBeenCalled();
  });

  it('still resolves the account name without an API key', async () => {
    await render({ apiKey: null });
    expect(dialogProps?.mainnetRpcUrl).not.toContain('api-key');
  });
});
