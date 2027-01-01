// @vitest-environment jsdom
// The page answers the app over its real transport and encryption. The grant screen is stubbed, and
// reports a failure the way the real one does.
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decryptContent,
  deriveSharedSecret,
  encryptContent,
  exportKeyToHexString,
  generateKeyPair,
  importKeyFromHexString,
  standardErrors,
  type RPCResponseMessage,
} from '@jaw.id/core';
import { CryptoHandler } from '../lib/crypto-handler';

const ORIGIN = 'https://app.example';

type GrantScreen = { onError?: (error: Error, code?: number) => void };
let grantScreen: GrantScreen;
vi.mock('../components/PermissionModal', () => ({
  PermissionModal: (props: GrantScreen) => {
    grantScreen = props;
    return null;
  },
}));

vi.mock('../hooks', async (importActual) => ({
  ...(await importActual<typeof import('../hooks')>()),
  useAuth: () => ({
    isAuthenticated: true,
    walletAddress: '0x1111111111111111111111111111111111111111',
    refetch: async () => ({}),
  }),
  usePasskeys: () => ({ accounts: [], isLoading: false, refetchAccounts: async () => ({ data: [] }) }),
}));

const { default: KeysJawIdApp } = await import('./page');

let root: Root;
let app: { postMessage: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  grantScreen = {};
  app = { postMessage: vi.fn() };
  vi.stubGlobal('opener', app);
  vi.spyOn(document, 'referrer', 'get').mockReturnValue(`${ORIGIN}/`);
  vi.stubGlobal('close', () => undefined);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function send(data: object) {
  const event = new MessageEvent('message', { data, origin: ORIGIN });
  Object.defineProperty(event, 'source', { value: app });
  window.dispatchEvent(event);
}

/** jsdom hands out ArrayBuffers of its own realm, which WebCrypto refuses; a Buffer is accepted. */
function readable({ iv, cipherText }: Parameters<typeof decryptContent>[0]) {
  return { iv, cipherText: Buffer.from(new Uint8Array(cipherText)) as unknown as ArrayBuffer };
}

describe('the answer the page sends to a grant that failed', () => {
  it('carries the fee permission left to revoke', async () => {
    const feeRefill = { ready: false, permission: { permissionId: '0xfee' } };
    const keys = await generateKeyPair();
    const sender = await exportKeyToHexString('public', keys.publicKey);
    const popup = new CryptoHandler();
    await popup.ensureSession(ORIGIN, sender);
    const popupKey = await importKeyFromHexString('public', (await popup.getPopupPublicKey())!);
    const secret = await deriveSharedSecret(keys.privateKey, popupKey);
    const request = {
      action: { method: 'wallet_grantPermissions', params: [{}] },
      chain: { id: 8453, rpcUrl: 'https://rpc.example' },
    };

    root.render(<KeysJawIdApp />);
    await vi.waitFor(() => expect(app.postMessage).toHaveBeenCalled());
    const encrypted = readable(await encryptContent(request as never, secret));
    send({ id: 'req-1', correlationId: 'corr-1', sender, content: { encrypted }, timestamp: new Date() });
    await vi.waitFor(() => expect(grantScreen.onError).toBeDefined());
    grantScreen.onError?.(standardErrors.rpc.internal({ message: 'not saved', data: { feeRefill } }), -32603);

    const answers = () =>
      app.postMessage.mock.calls.map(([message]) => message as RPCResponseMessage).filter((m) => m.requestId);
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    const { content } = answers()[0];
    if (!('encrypted' in content)) throw new Error('The page answered in the clear');
    expect(await decryptContent(readable(content.encrypted), secret)).toMatchObject({
      result: { error: { code: -32603, message: 'not saved', data: { feeRefill } } },
    });
  });
});
