// @vitest-environment jsdom
// wallet_derivePrivacyKeys in keys: a page can post to keys without the SDK in
// between, so the modal checks the params and the origin itself before anything
// is shown, and binds the key to the verified origin, never to anything in the
// params. The dialog and the passkey are stubbed; the label is the real one.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { PrfUnavailableError } from '@jaw.id/core/internal';
import { privacyKeysLabel } from '../../lib/privacy-keys';

type DialogProps = {
  purpose?: string;
  origin?: string;
  errorMessage?: string;
  isProcessing?: boolean;
  mainnetRpcUrl?: string;
  accountAddress?: string;
  canApprove?: boolean;
  onApprove?: () => void;
  onCancel?: () => void;
};
let dialogProps: DialogProps | null = null;
vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    DeriveKeyDialog: (props: DialogProps) => {
      dialogProps = props;
      return null;
    },
  };
});

const auth: { credentialId: string | null; walletAddress: string | null; isLoading: boolean } = {
  credentialId: 'credential-1',
  walletAddress: '0x1111111111111111111111111111111111111111',
  isLoading: false,
};
vi.mock('../../hooks', () => ({ useAuth: () => auth }));

const derivePrfKeys = vi.fn();
vi.mock('../../lib/passkey-service', () => ({
  PasskeyService: class {
    derivePrfKeys = derivePrfKeys;
  },
}));

const { DerivePrivacyKeysModal, PRF_UNAVAILABLE_MESSAGE } = await import('./index');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = 'https://demo.example';
const PURPOSE = 'privacy-pools/v1';

let root: Root;
let container: HTMLDivElement;

async function render(props: { requestOrigin?: string; params?: unknown; apiKey?: string | null }) {
  const onSuccess = vi.fn();
  const onError = vi.fn();
  const onUnsupported = vi.fn();
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <DerivePrivacyKeysModal
        requestOrigin={props.requestOrigin ?? ORIGIN}
        params={props.params ?? [{ purpose: PURPOSE }]}
        apiKey={props.apiKey === null ? undefined : (props.apiKey ?? 'test-key')}
        onSuccess={onSuccess}
        onError={onError}
        onUnsupported={onUnsupported}
        onClose={onClose}
      />
    );
  });
  return { onSuccess, onError, onUnsupported, onClose };
}

beforeEach(() => {
  dialogProps = null;
  derivePrfKeys.mockReset();
  auth.credentialId = 'credential-1';
  auth.walletAddress = '0x1111111111111111111111111111111111111111';
  auth.isLoading = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DerivePrivacyKeysModal', () => {
  it('derives the key for the verified origin and wipes the bytes after sending', async () => {
    const bytes = new Uint8Array(32).fill(7);
    const label = privacyKeysLabel(ORIGIN, PURPOSE);
    derivePrfKeys.mockResolvedValue({ [label]: bytes });

    const { onSuccess, onError } = await render({});
    expect(dialogProps?.purpose).toBe(PURPOSE);
    expect(dialogProps?.origin).toBe(ORIGIN);

    await act(async () => dialogProps?.onApprove?.());

    expect(derivePrfKeys).toHaveBeenCalledWith('credential-1', [label]);
    expect(onSuccess).toHaveBeenCalledWith(`0x${'07'.repeat(32)}`);
    expect(bytes.every((b) => b === 0)).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores an origin named in the params: the key follows the message origin', async () => {
    derivePrfKeys.mockResolvedValue({ [privacyKeysLabel(ORIGIN, PURPOSE)]: new Uint8Array(32) });
    await render({ params: [{ purpose: PURPOSE, origin: 'https://victim.example' }] });
    await act(async () => dialogProps?.onApprove?.());
    expect(derivePrfKeys).toHaveBeenCalledWith('credential-1', [privacyKeysLabel(ORIGIN, PURPOSE)]);
  });

  it.each([
    ['a purpose outside the grammar', [{ purpose: 'Anything You Like' }]],
    ['a missing purpose', [{}]],
    ['no params', []],
    ['a purpose that is not a string', [{ purpose: 42 }]],
  ])('refuses %s with -32602 before showing anything', async (_what, params) => {
    const { onError, onSuccess } = await render({ params });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32602);
    expect(dialogProps).toBeNull();
    expect(derivePrfKeys).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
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

  it('answers 4001 when the user closes the passkey prompt', async () => {
    derivePrfKeys.mockRejectedValue(Object.assign(new Error('The operation was aborted'), { name: 'NotAllowedError' }));
    const { onError, onSuccess } = await render({});
    await act(async () => dialogProps?.onApprove?.());
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('answers 4200 as soon as the passkey turns out to have no PRF, and keeps the screen open', async () => {
    derivePrfKeys.mockRejectedValue(new PrfUnavailableError());
    const { onError, onSuccess, onUnsupported, onClose } = await render({});
    await act(async () => dialogProps?.onApprove?.());
    // Answered at once, so the app has its 4200 however the window closes next.
    expect(onUnsupported).toHaveBeenCalledTimes(1);
    expect(onUnsupported).toHaveBeenCalledWith(expect.any(PrfUnavailableError));
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // Still on screen with the reason; the same passkey cannot do better on a retry.
    expect(dialogProps?.errorMessage).toBe(PRF_UNAVAILABLE_MESSAGE);
    expect(dialogProps?.isProcessing).toBe(false);
    expect(dialogProps?.canApprove).toBe(false);
  });

  it('only closes when the user then presses Cancel or X: the app keeps its one 4200', async () => {
    derivePrfKeys.mockRejectedValue(new PrfUnavailableError());
    const { onError, onUnsupported, onClose } = await render({});
    await act(async () => dialogProps?.onApprove?.());
    act(() => dialogProps?.onCancel?.());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(onUnsupported).toHaveBeenCalledTimes(1);
  });

  it('sends nothing more when the window goes away without Cancel', async () => {
    derivePrfKeys.mockRejectedValue(new PrfUnavailableError());
    const { onError, onUnsupported, onClose } = await render({});
    await act(async () => dialogProps?.onApprove?.());
    // The window closing (or Escape in the iframe) unloads the screen without onCancel.
    act(() => {
      window.dispatchEvent(new Event('beforeunload'));
      root.unmount();
    });
    root = createRoot(container);
    expect(onUnsupported).toHaveBeenCalledTimes(1);
    expect(onUnsupported).toHaveBeenCalledWith(expect.any(PrfUnavailableError));
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('answers 4001 when the user cancels on the consent screen', async () => {
    const { onError } = await render({});
    act(() => dialogProps?.onCancel?.());
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
    expect(derivePrfKeys).not.toHaveBeenCalled();
  });

  it('shows any other failure on the screen and leaves the request open for a retry', async () => {
    derivePrfKeys.mockRejectedValue(new Error('The authenticator was busy'));
    const { onError, onSuccess } = await render({});
    await act(async () => dialogProps?.onApprove?.());
    expect(dialogProps?.errorMessage).toBe('The authenticator was busy');
    expect(dialogProps?.isProcessing).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('shows a generic message when the failure carries none', async () => {
    derivePrfKeys.mockRejectedValue('nope');
    await render({});
    await act(async () => dialogProps?.onApprove?.());
    expect(dialogProps?.errorMessage).toBe('Could not create the key');
  });

  it('ignores Cancel while the passkey prompt is open', async () => {
    derivePrfKeys.mockReturnValue(new Promise(() => undefined));
    const { onError } = await render({});
    await act(async () => {
      dialogProps?.onApprove?.();
    });
    expect(dialogProps?.isProcessing).toBe(true);
    act(() => dialogProps?.onCancel?.());
    expect(onError).not.toHaveBeenCalled();
  });

  it('derives nothing until a passkey is signed in', async () => {
    auth.credentialId = null;
    auth.walletAddress = null;
    const { onSuccess, onError } = await render({});
    expect(dialogProps?.canApprove).toBe(false);
    expect(dialogProps?.accountAddress).toBeUndefined();
    await act(async () => dialogProps?.onApprove?.());
    expect(derivePrfKeys).not.toHaveBeenCalled();
    expect(dialogProps?.isProcessing).toBe(false);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps Allow off while the session is still loading', async () => {
    auth.isLoading = true;
    await render({});
    expect(dialogProps?.canApprove).toBe(false);
  });

  it('still resolves the account name without an API key', async () => {
    await render({ apiKey: null });
    expect(dialogProps?.mainnetRpcUrl).not.toContain('api-key');
  });
});
